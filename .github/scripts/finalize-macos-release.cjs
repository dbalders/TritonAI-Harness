#!/usr/bin/env node
/* Native release tooling runs outside the Effect application runtime. */
/* eslint-disable t3code/no-global-process-runtime */
"use strict";

// Run from the exact Harness source used to stage the app. Packaging libraries
// and the release policy belong to that same frozen Harness tree.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");
const { spawn, spawnSync } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");
const net = require("node:net");
const { verifyPluginArchive } = require("./managed-plugins/verify-plugin-archive.cjs");
const failureExitCode = (error) =>
  error.exitCode === 130 || error.exitCode === 143 ? error.exitCode : 1;
const { measureSync } = require("./release-timing.cjs");

const APP_NAME = "TritonAI Harness";
const MAC_LEGACY_SIGNING_TEAM_ID = "DTZW32QN7F";
const MAC_STABLE_LEGACY_UPDATER_FILE = "latest-mac.yml";
const MAC_STABLE_UCSD_UPDATER_FILE = "latest-ucsd-mac.yml";
const MAC_LEGACY_BRIDGE_MANIFEST_RELPATH = path.join(
  ".github",
  "release",
  "macos-legacy-bridge-manifest.yml",
);

function parseStableSemver(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareStableSemver(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

function parseYamlDocument(raw) {
  const { parse } = createRequire(path.resolve(__dirname, "../../scripts/package.json"))("yaml");
  return parse(raw);
}

function macReleaseIdentity(version) {
  const core = "(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)";
  const nightly = new RegExp(`^${core}-nightly\\.\\d{8}\\.[1-9]\\d*$`).test(version);
  if (!nightly && !new RegExp(`^${core}$`).test(version))
    throw new Error("A stable or dated nightly release version is required.");
  return {
    nightly,
    productName: nightly ? `${APP_NAME} (Nightly)` : APP_NAME,
    updaterFile: nightly ? "nightly-mac.yml" : MAC_STABLE_UCSD_UPDATER_FILE,
    legacyUpdaterFile: nightly ? null : MAC_STABLE_LEGACY_UPDATER_FILE,
    rendererUrl: nightly ? "tritonai-harness-nightly://app/" : "t3code://app/",
  };
}

// Squirrel.Mac rejects updates that fail the installed app's designated requirement, so
// releases accept every team listed here. DTZW32QN7F signed before UC San Diego (G789749RTK).
// A team must be listed in a shipped release before it signs one.
const MAC_UPDATE_SIGNING_TEAM_IDS = [MAC_LEGACY_SIGNING_TEAM_ID, "G789749RTK"];

function macUpdateRequirement(bundleIdentifier) {
  if (typeof bundleIdentifier !== "string" || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(bundleIdentifier))
    throw new Error("The kept macOS stage needs a valid appId for its signing requirement.");
  const teams = MAC_UPDATE_SIGNING_TEAM_IDS.map((team) => `certificate leaf[subject.OU] = ${team}`);
  return [
    `designated => identifier "${bundleIdentifier}"`,
    "anchor apple generic",
    // Apple's Developer ID intermediate and leaf markers, as in codesign's default requirement.
    "certificate 1[field.1.2.840.113635.100.6.2.6]",
    "certificate leaf[field.1.2.840.113635.100.6.1.13]",
    teams.length === 1 ? teams[0] : `(${teams.join(" or ")})`,
  ].join(" and ");
}

// codesign prints the requirement with `/* exists */` annotations.
const normalizeRequirement = (text) =>
  text
    .replace(/\/\*.*?\*\//g, "")
    .replace(/\s+/g, " ")
    .trim();

function assertListedSigningTeam(identity) {
  const team = /\(([A-Z0-9]{10})\)$/.exec(identity)?.[1];
  if (!team || !MAC_UPDATE_SIGNING_TEAM_IDS.includes(team)) {
    throw new Error(
      "DEVELOPER_ID_APPLICATION must name a team in MAC_UPDATE_SIGNING_TEAM_IDS. Ship a release that lists a new team before that team signs.",
    );
  }
  return team;
}

function validateLegacyBridgeManifest(raw, currentVersion) {
  let manifest;
  try {
    manifest = parseYamlDocument(raw);
  } catch {
    throw new Error(`Invalid YAML in ${MAC_LEGACY_BRIDGE_MANIFEST_RELPATH}.`);
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`${MAC_LEGACY_BRIDGE_MANIFEST_RELPATH} must define a YAML mapping.`);
  }
  const pinSemver =
    typeof manifest.version === "string" ? parseStableSemver(manifest.version) : null;
  const currentSemver = parseStableSemver(currentVersion);
  if (!pinSemver || !currentSemver || compareStableSemver(pinSemver, currentSemver) >= 0) {
    throw new Error(
      `${MAC_LEGACY_BRIDGE_MANIFEST_RELPATH} must pin a stable bridge version older than ${currentVersion}.`,
    );
  }
  const expectedZip = `../v${manifest.version}/TritonAI-Harness-${manifest.version}-arm64.zip`;
  const expectedDmg = `../v${manifest.version}/TritonAI-Harness-${manifest.version}-arm64.dmg`;
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error(`${MAC_LEGACY_BRIDGE_MANIFEST_RELPATH} must list the bridge release files.`);
  }
  const allowedUrls = new Set([expectedZip, expectedDmg]);
  let zipEntry = null;
  for (const entry of manifest.files) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.url !== "string" ||
      !allowedUrls.has(entry.url) ||
      typeof entry.sha512 !== "string" ||
      entry.sha512.trim().length === 0 ||
      typeof entry.size !== "number" ||
      !Number.isInteger(entry.size) ||
      entry.size <= 0
    ) {
      throw new Error(
        `${MAC_LEGACY_BRIDGE_MANIFEST_RELPATH} contains an invalid bridge artifact entry.`,
      );
    }
    if (entry.url === expectedZip) zipEntry = entry;
  }
  if (!zipEntry || manifest.path !== expectedZip || manifest.sha512 !== zipEntry.sha512) {
    throw new Error(
      `${MAC_LEGACY_BRIDGE_MANIFEST_RELPATH} must point path and sha512 to ${expectedZip}.`,
    );
  }
  if (manifest.releaseName !== `v${manifest.version}`) {
    throw new Error(
      `${MAC_LEGACY_BRIDGE_MANIFEST_RELPATH} must set releaseName to v${manifest.version}.`,
    );
  }
  return raw;
}

function resolveLegacyBridgeManifest(
  harnessRoot,
  currentVersion,
  signingTeam,
  listedTeams = MAC_UPDATE_SIGNING_TEAM_IDS,
) {
  const pinPath = path.join(harnessRoot, MAC_LEGACY_BRIDGE_MANIFEST_RELPATH);
  const pinExists = fs.existsSync(pinPath);
  const legacyTeamBridged = listedTeams.includes(MAC_LEGACY_SIGNING_TEAM_ID);

  if (!legacyTeamBridged) {
    if (pinExists) {
      throw new Error(
        `Remove ${MAC_LEGACY_BRIDGE_MANIFEST_RELPATH} when ${MAC_LEGACY_SIGNING_TEAM_ID} is no longer listed in MAC_UPDATE_SIGNING_TEAM_IDS.`,
      );
    }
    return null;
  }

  if (!pinExists) {
    if (signingTeam !== MAC_LEGACY_SIGNING_TEAM_ID) {
      throw new Error(
        `Signing Stable with a new team while ${MAC_LEGACY_SIGNING_TEAM_ID} is bridged requires ${MAC_LEGACY_BRIDGE_MANIFEST_RELPATH}. Commit the shipped personally-signed bridge manifest before flipping Stable signing.`,
      );
    }
    return null;
  }

  if (!fs.lstatSync(pinPath).isFile()) {
    throw new Error(`${MAC_LEGACY_BRIDGE_MANIFEST_RELPATH} must be a regular file.`);
  }
  // Match verify-desktop-assets.ts: whenever the committed bridge pin is present, emit it to
  // latest-mac.yml regardless of whether secrets have rotated yet.
  return validateLegacyBridgeManifest(fs.readFileSync(pinPath, "utf8"), currentVersion);
}

function readLegacyBridgeManifest(harnessRoot, currentVersion) {
  const pinPath = path.join(harnessRoot, MAC_LEGACY_BRIDGE_MANIFEST_RELPATH);
  if (!fs.existsSync(pinPath) || !fs.lstatSync(pinPath).isFile()) {
    throw new Error(
      `Signing Stable with a new team while ${MAC_LEGACY_SIGNING_TEAM_ID} is bridged requires ${MAC_LEGACY_BRIDGE_MANIFEST_RELPATH}. Commit the shipped personally-signed bridge manifest before flipping Stable signing.`,
    );
  }
  return validateLegacyBridgeManifest(fs.readFileSync(pinPath, "utf8"), currentVersion);
}

const PROOF_NAME = "tritonai-plugin-composition-mac-arm64.json";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(command, args, options = {}) {
  const { label = path.basename(command), capture = false, ...spawnOptions } = options;
  process.stdout.write(`[harness-mac] ${label}\n`);
  return measureSync(label, () => {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      maxBuffer: 8 * 1024 * 1024,
      ...spawnOptions,
    });
    // Do not interpolate arguments or environment: notary arguments contain
    // credential references and must not leak into the release report.
    if (result.error || result.status !== 0) {
      throw Object.assign(
        new Error(
          `${label} failed (${result.error?.code || `exit ${result.status}`}). See the stage log.`,
        ),
        { result },
      );
    }
    return result;
  });
}

function regularFile(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error(`Expected a regular file: ${file}`);
  return file;
}

function findKeptStage(stageRoot, version) {
  const root = fs.realpathSync(stageRoot);
  const candidates = fs
    .readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && /^t3code-desktop-mac-stage-[A-Za-z0-9_-]+$/.test(entry.name),
    )
    .map((entry) => path.join(root, entry.name, "app"));
  if (candidates.length !== 1) {
    throw new Error(
      `Expected exactly one kept macOS stage in the candidate stage root; found ${candidates.length}.`,
    );
  }
  const appRoot = candidates[0];
  if (!fs.lstatSync(appRoot).isDirectory())
    throw new Error("Kept macOS stage app must be a real directory.");
  const metadata = JSON.parse(
    fs.readFileSync(regularFile(path.join(appRoot, "package.json")), "utf8"),
  );
  if (
    metadata.version !== version ||
    metadata.build?.productName !== macReleaseIdentity(version).productName
  ) {
    throw new Error("Kept macOS stage does not match the requested Harness version/product.");
  }
  return appRoot;
}

function getNotaryConfig(
  env,
  configPath = path.join(os.homedir(), ".agents", "secrets", "appstore", "config.json"),
) {
  let config = {};
  // An individual key is complete without an issuer. Never borrow one from a local team key.
  if (!(env.APPLE_API_KEY && env.APPLE_API_KEY_ID) && fs.existsSync(configPath)) {
    try {
      config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch {
      throw new Error("Local App Store notarization configuration is invalid JSON.");
    }
  }
  const key =
    env.APPLE_API_KEY || (config.keyFile && path.resolve(path.dirname(configPath), config.keyFile));
  const keyId = env.APPLE_API_KEY_ID || config.keyId;
  const issuer = env.APPLE_API_ISSUER || config.issuerId;
  const credentials = issuer == null || issuer === "" ? [key, keyId] : [key, keyId, issuer];
  if (!credentials.every((value) => typeof value === "string" && value.trim())) {
    throw new Error(
      "Set APPLE_API_KEY and APPLE_API_KEY_ID, or configure ~/.agents/secrets/appstore/config.json. Team keys also require APPLE_API_ISSUER.",
    );
  }
  regularFile(key);
  return { key: path.resolve(key), keyId, issuer };
}

function resolvePackagingTools(harnessRoot) {
  const desktopRequire = createRequire(path.join(harnessRoot, "apps", "desktop", "package.json"));
  const builderRequire = createRequire(desktopRequire.resolve("electron-builder/package.json"));
  const libraryRequire = createRequire(builderRequire.resolve("app-builder-lib/package.json"));
  const sharedRequire = createRequire(path.join(harnessRoot, "packages", "shared", "package.json"));
  const lexer = sharedRequire("es-module-lexer");
  lexer.initSync();
  return {
    parseImports: (source) => lexer.parse(source)[0],
    asar: libraryRequire("@electron/asar"),
    // Electron Builder 26.15 owns this implementation; app-builder-bin no longer exists.
    buildBlockMap: libraryRequire("./out/targets/blockmap/blockmap.js").buildBlockMap,
    // The same 7za archiver Electron Builder used for the original updater ZIP.
    archive: libraryRequire("./out/targets/archive.js").archive,
    chromium: desktopRequire("playwright-core").chromium,
  };
}

function verifySignedApp(app, { identity, requirement }, runCommand) {
  runCommand("codesign", ["--verify", "--deep", "--strict", "--verbose=4", app], {
    label: "Verify candidate app signature",
  });
  const signature = runCommand("codesign", ["--display", "--verbose=4", app], {
    capture: true,
    label: "Verify pinned Developer ID signer",
  });
  const details = `${signature.stdout || ""}\n${signature.stderr || ""}`;
  if (!details.split(/\r?\n/).includes(`Authority=Developer ID Application: ${identity}`)) {
    throw new Error(
      "Packaged Harness app was not signed by the pinned Developer ID Application identity.",
    );
  }
  const requirements = runCommand("codesign", ["--display", "--requirements", "-", app], {
    capture: true,
    label: "Verify update signing requirement",
  });
  const designated = `${requirements.stdout || ""}\n${requirements.stderr || ""}`
    .split(/\r?\n/)
    .find((line) => line.startsWith("designated => "));
  if (!designated || normalizeRequirement(designated) !== normalizeRequirement(requirement)) {
    throw new Error(
      "Packaged Harness app does not accept updates from every team in MAC_UPDATE_SIGNING_TEAM_IDS.",
    );
  }
}

function notarize(file, label, notary, exec) {
  const result = exec(
    "xcrun",
    [
      "notarytool",
      "submit",
      file,
      "--key",
      notary.key,
      "--key-id",
      notary.keyId,
      ...(notary.issuer ? ["--issuer", notary.issuer] : []),
      "--wait",
      "--timeout",
      "45m",
      "--output-format",
      "json",
    ],
    {
      capture: true,
      timeout: 50 * 60 * 1000,
      killSignal: "SIGKILL",
      label: `Notarize ${label} and wait for Apple`,
    },
  );
  let receipt;
  try {
    receipt = JSON.parse(result.stdout);
  } catch {
    throw new Error("Apple notarization did not return a valid JSON receipt.");
  }
  if (receipt.status !== "Accepted")
    throw new Error(`Apple notarization did not accept the ${label}.`);
  return receipt;
}

async function runAcceptedStapler(action, file, receipt, label, exec, wait = sleep) {
  if (receipt?.status !== "Accepted")
    throw new Error("Stapler requires an Accepted notarization receipt.");
  const delays = [10000, 30000, 60000];
  for (let attempt = 0; ; attempt++) {
    try {
      const result = exec("xcrun", ["stapler", action, file], {
        capture: true,
        timeout: 60000,
        killSignal: "SIGKILL",
        label,
      });
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      return;
    } catch (error) {
      const result = error.result;
      if (result?.stdout) process.stdout.write(result.stdout);
      if (result?.stderr) process.stderr.write(result.stderr);
      const diagnostics = `${result?.stdout || ""}\n${result?.stderr || ""}`;
      // EX_NOHOST alone can mean an unnotarized artifact. Retry only an explicit
      // network failure or a ticket lookup that has not caught up with Accepted.
      const network =
        result?.status === 68 &&
        /NSURLErrorDomain\s+Code=-(?:1001|1003|1004|1005|1006|1009)\b/.test(diagnostics);
      const missingTicket =
        [65, 68].includes(result?.status) &&
        /CloudKit query[^\n]*failed due to ["']Record not found["']/.test(diagnostics);
      if (result?.error || (!network && !missingTicket) || attempt === delays.length) throw error;
      process.stdout.write(
        `[harness-mac] ${label}: transient ticket lookup failure; retry ${attempt + 1}/${delays.length} in ${delays[attempt] / 1000}s using the same accepted artifact.\n`,
      );
      await wait(delays[attempt]);
    }
  }
}

function stapleAccepted(file, receipt, label, exec, wait) {
  return runAcceptedStapler("staple", file, receipt, label, exec, wait);
}

function validateAccepted(file, receipt, label, exec, wait) {
  return runAcceptedStapler("validate", file, receipt, label, exec, wait);
}

async function fileInfo(file) {
  regularFile(file);
  const sha256 = crypto.createHash("sha256");
  const sha512 = crypto.createHash("sha512");
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    size += chunk.length;
    sha256.update(chunk);
    sha512.update(chunk);
  }
  return {
    fileName: path.basename(file),
    size,
    sha256: sha256.digest("hex"),
    sha512: sha512.digest("base64"),
  };
}

function verifyPluginPayload(appPath, composition, asar, version, parseImports) {
  const archive = regularFile(path.join(appPath, "Contents", "Resources", "app.asar"));
  const read = (entry) => asar.extractFile(archive, entry);
  const metadata = JSON.parse(read("package.json").toString("utf8"));
  if (metadata.version !== version)
    throw new Error("Packaged Harness app version does not match the candidate.");
  // Harness packages plugin files; the external manifest records source and package identity.
  // Verify the expected plugin directories, manifests, and entrypoints in the archive.
  const verified = verifyPluginArchive(
    archive,
    asar,
    composition,
    "apps/server/dist/production-integrations/packages",
  );
  // The thin CLI entry loads the server lazily. Follow only literal ESM
  // imports/re-exports emitted by the bundler; unrelated archive files cannot
  // satisfy this check just because they contain a plugin marker.
  const serverRoot = "apps/server/dist/";
  const pending = [`${serverRoot}bin.mjs`],
    visited = new Set(),
    modules = [];
  while (pending.length) {
    const entry = pending.pop();
    if (visited.has(entry)) continue;
    visited.add(entry);
    let source;
    try {
      source = read(path.normalize(entry)).toString("utf8");
    } catch (cause) {
      throw new Error(`Packaged backend module is missing: ${entry}`, { cause });
    }
    modules.push(source);
    for (const { n: specifier } of parseImports(source)) {
      if (!specifier?.startsWith(".")) continue;
      if (!/\.[cm]?js$/.test(specifier)) continue;
      const dependency = path.posix.normalize(
        path.posix.join(path.posix.dirname(entry), specifier),
      );
      if (!dependency.startsWith(serverRoot))
        throw new Error(`Backend import is outside the packaged server: ${specifier}`);
      pending.push(dependency);
    }
  }
  const server = modules.join("\n");
  for (const marker of ["production-integrations", "tritonai-harness-plugin-composition"]) {
    if (!server.includes(marker))
      throw new Error(`Packaged backend is missing plugin marker: ${marker}`);
  }
  for (const id of verified.pluginIds) {
    if (!server.includes(id)) throw new Error(`Packaged backend is missing selected plugin: ${id}`);
  }
  return {
    packages: composition.packages.map(({ id, version: pluginVersion }) => ({
      id,
      version: pluginVersion,
    })),
    fileCount: verified.files,
  };
}

function detachAndClean(mountPoint, scratch, runCommand) {
  // Never recursively delete a mountpoint if detach failed: retain it for recovery.
  runCommand("hdiutil", ["detach", mountPoint, "-force"], { label: "Detach candidate disk image" });
  fs.rmSync(scratch, { recursive: true, force: true });
}

function createSignedDmg(sourceApp, targetDmg, stageRoot, runCommand) {
  const productName = path.basename(sourceApp, ".app");
  const scratch = fs.mkdtempSync(path.join(stageRoot, "signed-dmg-"));
  const contents = path.join(scratch, "contents");
  const compressed = path.join(scratch, "compressed.dmg");
  fs.mkdirSync(contents);
  try {
    // Build from a plain directory so CI does not hold a writable mounted volume
    // while copying the large app. Final read-only mounts still verify the image.
    fs.writeFileSync(path.join(contents, ".metadata_never_index"), "");
    runCommand(
      "/usr/bin/ditto",
      ["--noextattr", "--noqtn", sourceApp, path.join(contents, `${productName}.app`)],
      { label: "Stage signed Harness for candidate DMG" },
    );
    fs.symlinkSync("/Applications", path.join(contents, "Applications"));
    runCommand(
      "hdiutil",
      [
        "create",
        "-srcfolder",
        contents,
        "-fs",
        "HFS+",
        "-volname",
        productName,
        "-format",
        "UDZO",
        "-ov",
        compressed,
      ],
      { label: "Create compressed signed candidate DMG" },
    );
    fs.renameSync(compressed, targetDmg);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function withMountedDmg(dmg, stageRoot, runCommand, action, productName = APP_NAME) {
  const mountPoint = fs.mkdtempSync(path.join(stageRoot, "verify-dmg-"));
  let mounted = false;
  try {
    runCommand("hdiutil", ["attach", dmg, "-nobrowse", "-readonly", "-mountpoint", mountPoint], {
      label: "Mount final candidate DMG",
    });
    mounted = true;
    return await action(path.join(mountPoint, `${productName}.app`));
  } finally {
    if (mounted) detachAndClean(mountPoint, mountPoint, runCommand);
    else fs.rmSync(mountPoint, { recursive: true, force: true });
  }
}

function isolatedBootEnvironment(home, env) {
  const result = {};
  for (const key of ["PATH", "LANG", "LC_ALL", "TMPDIR", "__CF_USER_TEXT_ENCODING"]) {
    if (env[key]) result[key] = env[key];
  }
  return {
    ...result,
    HOME: home,
    SHELL: "/bin/zsh",
    TRITONAI_HOME: path.join(home, "harness-state"),
    T3CODE_HOME: path.join(home, "harness-state"),
    CODEX_HOME: path.join(home, ".codex"),
    APPDATA: path.join(home, "appdata"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
  };
}

function ownsProcess(pid, ancestor, runCommand) {
  let current = pid;
  const seen = new Set();
  while (current > 1 && !seen.has(current)) {
    if (current === ancestor) return true;
    seen.add(current);
    current = Number(
      runCommand("/bin/ps", ["-p", String(current), "-o", "ppid="], {
        capture: true,
        label: "Check candidate backend ownership",
      }).stdout.trim(),
    );
  }
  return false;
}

function availablePort(requestedPort = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function bounded(promise, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${milliseconds} ms.`)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function processSnapshot(runCommand) {
  const output = runCommand("/bin/ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], {
    capture: true,
    timeout: 2000,
    label: "Read candidate process ownership",
  }).stdout;
  return output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const fields = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
      if (!fields) throw new Error("Could not parse candidate process ownership snapshot.");
      return {
        pid: Number(fields[1]),
        ppid: Number(fields[2]),
        pgid: Number(fields[3]),
        status: fields[4],
        started: fields[5].trim().replace(/\s+/g, " "),
      };
    });
}

function trackBootProcesses(child, readSnapshot, signalGroup, receipt, freezeTimeoutMs = 2000) {
  const owned = new Map();
  const groups = new Map();
  const matches = (a, b) => a.pid === b.pid && a.pgid === b.pgid && a.started === b.started;
  const tracker = {
    stopped: false,
    capture() {
      const current = readSnapshot();
      const live = current.filter((entry) => !entry.status.startsWith("Z"));
      const descendants = new Map();
      if (!owned.size) {
        const root = live.find((entry) => entry.pid === child.pid);
        if (
          !root ||
          root.pgid !== child.pid ||
          child.exitCode !== null ||
          child.signalCode !== null
        ) {
          throw new Error("Could not establish the launched candidate process group.");
        }
        descendants.set(root.pid, 0);
      }
      for (const entry of live) {
        const previous = owned.get(entry.pid);
        if (previous && matches(previous, entry)) descendants.set(entry.pid, previous.depth);
      }
      let changed = true;
      while (changed) {
        changed = false;
        for (const entry of live)
          if (!descendants.has(entry.pid) && descendants.has(entry.ppid)) {
            descendants.set(entry.pid, descendants.get(entry.ppid) + 1);
            changed = true;
          }
      }
      for (const entry of live)
        if (descendants.has(entry.pid)) {
          const record = { ...entry, depth: descendants.get(entry.pid) };
          owned.set(entry.pid, record);
          if (entry.pid === entry.pgid) groups.set(entry.pgid, record.depth);
        }
      fs.writeFileSync(receipt, `${JSON.stringify([...owned.values()], null, 2)}\n`, {
        mode: 0o600,
      });
      return live.filter((entry) => owned.has(entry.pid) && matches(owned.get(entry.pid), entry));
    },
    forceStop() {
      const deadline = Date.now() + freezeTimeoutMs;
      const paused = new Set();
      const activeGroups = (remaining) =>
        [...groups].filter(([pgid]) => remaining.some((entry) => entry.pgid === pgid));
      try {
        let remaining = tracker.capture();
        // Keep ancestry intact while stopping forks. A child can enter a new
        // detached group between a snapshot and SIGSTOP, so discover again
        // until every owned live process is observed stopped before any kill.
        while (remaining.some((entry) => !entry.status.startsWith("T"))) {
          if (Date.now() >= deadline)
            throw new Error(
              "Could not freeze the owned candidate process tree; retained the boot fixture.",
            );
          for (const [pgid] of activeGroups(remaining).sort((a, b) => a[1] - b[1])) {
            if (!remaining.some((entry) => entry.pgid === pgid && !entry.status.startsWith("T")))
              continue;
            try {
              signalGroup(pgid, "SIGSTOP");
              paused.add(pgid);
            } catch (error) {
              if (error.code !== "ESRCH") throw error;
            }
          }
          remaining = tracker.capture();
        }
        let failure;
        for (const [pgid] of activeGroups(remaining).sort((a, b) => b[1] - a[1])) {
          try {
            signalGroup(pgid, "SIGKILL");
          } catch (error) {
            if (error.code !== "ESRCH") failure ||= error;
          }
        }
        if (failure) throw failure;
      } catch (error) {
        // Restore only groups we paused and can still identify. A failed proof
        // leaves the fixture for recovery rather than silently deleting it.
        for (const [pgid] of activeGroups(tracker.capture()))
          if (paused.has(pgid)) {
            try {
              signalGroup(pgid, "SIGCONT");
            } catch {
              /* preserve original failure */
            }
          }
        throw error;
      }
    },
    async waitForExit(milliseconds) {
      const deadline = Date.now() + milliseconds;
      while (tracker.capture().length) {
        if (Date.now() >= deadline)
          throw new Error(
            "Owned candidate processes remain after shutdown; retained the boot fixture.",
          );
        await sleep(25);
      }
      tracker.stopped = true;
    },
  };
  return tracker;
}

function listenerPids(port, runCommand) {
  const output = runCommand("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], {
    capture: true,
    timeout: 2000,
    label: "Verify candidate listener",
  }).stdout;
  return [...new Set([...output.matchAll(/^p(\d+)$/gm)].map((match) => Number(match[1])))];
}

// Packaged Electron disables the Node inspector. Only attach to the loopback
// Chromium endpoint announced by this launch, after checking its listener.
async function bootEndpoint(child, runCommand, timeout) {
  const endpoint = Promise.withResolvers();
  let pending = "";
  const onData = (chunk) => {
    pending += chunk.toString();
    const match =
      /^DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/[\da-f-]+)\r?\n/m.exec(
        pending,
      );
    if (match) endpoint.resolve({ url: match[1], port: match[2] });
    pending = pending.slice(-512);
  };
  const failed = () =>
    endpoint.reject(new Error("Packaged Harness exited before Chromium opened."));
  child.stderr.on("data", onData);
  child.once("exit", failed);
  child.once("error", failed);
  try {
    const { url, port } = await bounded(endpoint.promise, timeout, "Chromium endpoint");
    const owners = listenerPids(port, runCommand);
    if (owners.length !== 1 || owners[0] !== child.pid)
      throw new Error("Chromium listener does not belong to the candidate process.");
    return url;
  } finally {
    child.stderr.off("data", onData);
    child.off("exit", failed);
    child.off("error", failed);
  }
}

// During splash handoff more than one renderer can exist. Only accept a
// single owned renderer and its actual Electron profile, not the switch
// passed to the parent (Harness can override that path on startup).
function bootRendererPid(owned, parentPid, home, runCommand) {
  const children = owned.filter((p) => p.ppid === parentPid).map((p) => p.pid);
  if (!children.length) return;
  const output = runCommand("/bin/ps", ["-ww", "-p", children.join(","), "-o", "pid=,command="], {
    capture: true,
    timeout: 2000,
    label: "Verify candidate renderer and profile",
  }).stdout;
  const renderers = output.split("\n").filter((line) => line.includes(" --type=renderer "));
  if (renderers.length !== 1) return;
  const pid = Number(renderers[0].trim().split(/\s/, 1)[0]);
  const profile = / --user-data-dir=(.+?)(?= --|$)/.exec(renderers[0])?.[1];
  if (
    !children.includes(pid) ||
    !profile ||
    !fs.realpathSync(profile).startsWith(fs.realpathSync(home) + path.sep)
  )
    throw new Error("Packaged Harness did not use the isolated candidate profile.");
  return pid;
}

// Harness disables background throttling, so a hidden BrowserWindow can
// report a visible document. Ask WindowServer about this process only.
// This uses window metadata, without screen capture or UI automation.
function visibleWindowId(pid, runCommand) {
  const script = `function run([pid]) {
    ObjC.import("CoreGraphics");
    const windows = $.CGWindowListCopyWindowInfo(
      $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID);
    return JSON.stringify(ObjC.deepUnwrap(ObjC.castRefToObject(windows))
      .filter(w => w.kCGWindowOwnerPID === Number(pid) && w.kCGWindowLayer === 0 &&
        w.kCGWindowIsOnscreen && w.kCGWindowAlpha > 0 &&
        w.kCGWindowBounds.Width > 0 && w.kCGWindowBounds.Height > 0)
      .map(w => w.kCGWindowNumber));
  }`;
  const windows = JSON.parse(
    runCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, String(pid)], {
      capture: true,
      timeout: 5000,
      label: "Verify on-screen candidate window",
    }).stdout,
  );
  return windows.length === 1 && windows[0];
}

async function readWindow(page) {
  return page.evaluate(async () => ({
    ready:
      document.visibilityState === "visible" &&
      document.readyState === "complete" &&
      Boolean(document.body?.innerText.trim()),
    version: (await window.desktopBridge.getUpdateState()).currentVersion,
  }));
}

async function closeBootApplication(child, browser, tracker, milliseconds) {
  let ownershipError;
  try {
    tracker.capture();
  } catch (error) {
    ownershipError = error;
  }
  try {
    if (browser) await bounded(browser.close(), milliseconds, "Packaged Harness shutdown");
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      if (child.kill("SIGTERM")) await bounded(exited, milliseconds, "Packaged Harness exit");
    }
  } finally {
    tracker.forceStop();
    await tracker.waitForExit(milliseconds);
  }
  if (ownershipError) throw ownershipError;
}

async function verifyPackagedBoot({
  appPath,
  stageRoot,
  version,
  chromium,
  spawnApp = spawn,
  launchTimeoutMs = 60_000,
  env,
  runCommand = run,
  wait = sleep,
  selectPort = availablePort,
  fetchResponse = fetch,
  expectedPluginIds = [],
  assertAlive = (pid) => process.kill(pid, 0),
  operationTimeoutMs = 10_000,
  closeTimeoutMs = 5000,
  killGroup = (pid, signal) => process.kill(-pid, signal),
  readProcessSnapshot = () => processSnapshot(runCommand),
  signals = process,
}) {
  const productName = path.basename(appPath, ".app");
  const { rendererUrl } = macReleaseIdentity(version);
  const scratch = fs.mkdtempSync(path.join(stageRoot, "packaged-boot-"));
  const home = path.join(scratch, "home");
  const installedApp = path.join(scratch, `${productName}.app`);
  const bootLog = `${scratch}.log`;
  const pluginReportPath = path.join(scratch, "managed-plugins.json");
  fs.mkdirSync(home);
  let backendPort;
  let browser;
  let child;
  let processes;
  let bootError;
  let bootResult;
  let cleanupError;
  let interruption;
  let loggedBytes = 0;
  const captureOutput = (chunk) => {
    const bytes = Buffer.from(chunk).subarray(0, Math.max(0, 2 * 1024 * 1024 - loggedBytes));
    if (bytes.length) fs.appendFileSync(bootLog, bytes);
    loggedBytes += bytes.length;
  };
  const onInterruption = (signal) => {
    interruption ||= Object.assign(new Error(`Packaged Harness boot interrupted by ${signal}.`), {
      code: "EINTR",
      signal,
      exitCode: signal === "SIGINT" ? 130 : 143,
    });
    // Do not wait for an Electron main thread that may be blocked in native UI.
    if (processes) {
      try {
        processes.forceStop();
      } catch (error) {
        process.stderr.write(
          `[harness-mac] Candidate interruption cleanup failed: ${error.message}\n`,
        );
      }
    }
  };
  const interrupt = () => onInterruption("SIGINT");
  const terminate = () => onInterruption("SIGTERM");
  try {
    backendPort = await selectPort();
    runCommand("/usr/bin/ditto", ["--noextattr", "--noqtn", appPath, installedApp], {
      label: "Install exact candidate in isolated boot directory",
    });
    regularFile(path.join(installedApp, "Contents", "Resources", "app.asar"));
    fs.writeFileSync(bootLog, "", { flag: "wx", mode: 0o600 });
    child = spawnApp(
      path.join(installedApp, "Contents", "MacOS", productName),
      [
        "--remote-debugging-port=0",
        "--remote-debugging-address=127.0.0.1",
        "--use-mock-keychain",
        `--user-data-dir=${path.join(home, "Library", "Application Support", "tritonai-harness")}`,
      ],
      {
        env: {
          ...isolatedBootEnvironment(home, env),
          T3CODE_PORT: String(backendPort),
          TRITONAI_PLUGIN_BOOT_REPORT_PATH: pluginReportPath,
        },
        cwd: home,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (!child.pid) await new Promise((_, reject) => child.once("error", reject));
    processes = trackBootProcesses(
      child,
      readProcessSnapshot,
      killGroup,
      `${scratch}.processes.json`,
    );
    processes.capture();
    child.stdout?.on("data", captureOutput);
    child.stderr?.on("data", captureOutput);
    signals.on("SIGINT", interrupt);
    signals.on("SIGTERM", terminate);
    process.stdout.write(
      `[harness-mac] Isolated packaged boot process ${child.pid}; log ${bootLog}\n`,
    );
    const endpoint = await bootEndpoint(child, runCommand, launchTimeoutMs);
    browser = await chromium.connectOverCDP(endpoint, { timeout: operationTimeoutMs });
    const deadline = Date.now() + 60_000;
    let result;
    let page;
    let windowId;
    while (Date.now() < deadline) {
      if (interruption) throw interruption;
      const owned = processes.capture();
      page = browser
        .contexts()
        .flatMap((context) => context.pages())
        .find((p) => p.url().startsWith(rendererUrl));
      if (page) {
        const state = await bounded(
          readWindow(page),
          operationTimeoutMs,
          "Packaged Harness renderer evaluation",
        );
        if (state.version !== version)
          throw new Error("Packaged Harness did not use the isolated candidate version.");
        const rendererPid = state.ready && bootRendererPid(owned, child.pid, home, runCommand);
        windowId = rendererPid && visibleWindowId(child.pid, runCommand);
        if (windowId) {
          // Harness serves the client through its channel-specific protocol and exposes
          // this unauthenticated readiness descriptor on its separate backend.
          const response = await fetchResponse(
            `http://127.0.0.1:${backendPort}/.well-known/t3/environment`,
            { signal: AbortSignal.timeout(5000), redirect: "error" },
          );
          if (!response.ok)
            throw new Error("Packaged Harness backend did not return a healthy renderer response.");
          await response.body?.cancel();
          const backendPid = listenerPids(backendPort, runCommand).find(
            (pid) => pid !== child.pid && ownsProcess(pid, child.pid, runCommand),
          );
          if (!backendPid)
            throw new Error(
              "Candidate backend listener is not a child of the packaged Harness process.",
            );
          assertAlive(rendererPid);
          result = {
            version,
            packaged: true,
            visibleWindow: true,
            rendererReady: true,
            rendererPid,
            backendPid,
            backendPort,
            isolatedUserData: true,
          };
          break;
        }
      }
      await wait(500);
    }
    if (!result)
      throw new Error(
        "Packaged Harness did not open a visible, live renderer with its own backend within 60 seconds.",
      );
    await wait(5000);
    assertAlive(result.rendererPid);
    assertAlive(result.backendPid);
    const stable = await bounded(
      readWindow(page),
      operationTimeoutMs,
      "Packaged Harness window stability evaluation",
    );
    if (
      !stable.ready ||
      visibleWindowId(child.pid, runCommand) !== windowId ||
      stable.version !== version ||
      !page.url().startsWith(rendererUrl) ||
      bootRendererPid(processes.capture(), child.pid, home, runCommand) !== result.rendererPid
    )
      throw new Error("Packaged Harness window disappeared during the boot stability check.");
    if (interruption) throw interruption;
    let pluginIds = [];
    if (expectedPluginIds.length > 0) {
      if (!fs.existsSync(pluginReportPath)) {
        throw new Error("Packaged Harness did not report its loaded managed plugins.");
      }
      const report = JSON.parse(fs.readFileSync(pluginReportPath, "utf8"));
      const expected = expectedPluginIds.toSorted();
      if (
        report?.version !== 1 ||
        report.pid !== result.backendPid ||
        !Array.isArray(report.pluginIds) ||
        !isDeepStrictEqual(report.pluginIds.toSorted(), expected)
      ) {
        throw new Error(
          `Packaged Harness did not load the expected managed plugins: ${expected.join(", ")}.`,
        );
      }
      pluginIds = expected;
    }
    bootResult = {
      ...result,
      pluginIds,
      keychain: "mock-for-isolated-boot",
      credentialStorage: "not-verified",
      healthyForMs: 5000,
      verifiedAt: new Date().toISOString(),
    };
  } catch (error) {
    bootError = error;
  } finally {
    try {
      if (processes) await closeBootApplication(child, browser, processes, closeTimeoutMs);
    } catch (error) {
      cleanupError = error;
    }
    try {
      signals.off("SIGINT", interrupt);
      signals.off("SIGTERM", terminate);
      child?.stdout?.off("data", captureOutput);
      child?.stderr?.off("data", captureOutput);
      // A backend can outlive an early launcher exit before we record its PID.
      // Require the loopback port to be free, without signaling an unknown owner.
      if (processes?.stopped) {
        await availablePort(backendPort).catch((cause) => {
          throw new Error("Could not confirm backend shutdown. Retained the boot fixture.", {
            cause,
          });
        });
      }
      if (!child?.pid || processes?.stopped) fs.rmSync(scratch, { recursive: true, force: true });
    } catch (error) {
      cleanupError ||= error;
    }
    if (cleanupError && (bootError || interruption)) {
      process.stderr.write(`[harness-mac] ${cleanupError.message}\n`);
    }
  }
  if (interruption) throw interruption;
  if (bootError) throw bootError;
  if (cleanupError) throw cleanupError;
  return bootResult;
}

async function finalizeMacRelease({
  harnessRoot,
  stageRoot,
  version,
  env = process.env,
  runCommand = run,
  packagingTools,
  verifyBoot = verifyPackagedBoot,
  platform = process.platform,
  configPath,
  outputDir,
  wait = sleep,
}) {
  if (platform !== "darwin") throw new Error("Harness macOS finalization must run on macOS.");
  const { nightly, productName, updaterFile, legacyUpdaterFile } = macReleaseIdentity(version);
  harnessRoot = fs.realpathSync(harnessRoot);
  stageRoot = fs.realpathSync(stageRoot);
  const stageApp = findKeptStage(stageRoot, version);
  const identity = env.DEVELOPER_ID_APPLICATION?.replace(
    /^Developer ID Application:\s*/,
    "",
  ).trim();
  if (!identity) throw new Error("DEVELOPER_ID_APPLICATION must pin the signing identity.");
  const signingTeam = assertListedSigningTeam(identity);
  // Fail before signing/notarizing if the committed bridge pin state disagrees with the release.
  const legacyBridgeManifest = nightly
    ? null
    : resolveLegacyBridgeManifest(harnessRoot, version, signingTeam);
  const notary = getNotaryConfig(env, configPath);
  const output = path.resolve(
    outputDir || env.T3CODE_DESKTOP_OUTPUT_DIR || path.join(harnessRoot, "release"),
  );
  const inputPath = regularFile(path.join(output, `.${PROOF_NAME}.input`));
  const composition = JSON.parse(fs.readFileSync(inputPath, "utf8"));
  const snapshot = JSON.parse(
    fs.readFileSync(
      path.join(path.dirname(stageApp), "plugin-composition-input", "manifest.json"),
      "utf8",
    ),
  );
  if (!isDeepStrictEqual(composition, snapshot))
    throw new Error("Kept macOS stage plugin snapshot differs from the frozen build proof.");
  const tools = packagingTools || resolvePackagingTools(harnessRoot);
  const exec = (command, args, options) =>
    runCommand(command, args, { cwd: harnessRoot, env, ...options });
  const commit = exec("git", ["rev-parse", "HEAD"], {
    capture: true,
    label: "Verify kept stage source commit",
  }).stdout.trim();
  const stageMetadata = JSON.parse(fs.readFileSync(path.join(stageApp, "package.json"), "utf8"));
  // Harness embeds its 12-character source identifier in the stage package.
  if (!/^[a-f0-9]{40}$/.test(commit) || stageMetadata.t3codeCommitHash !== commit.slice(0, 12)) {
    throw new Error("Kept macOS stage source commit differs from the frozen Harness worktree.");
  }
  const dist = path.join(stageApp, "dist");
  // These are generated outputs of the unique candidate stage, never source or another candidate.
  fs.rmSync(dist, { recursive: true, force: true });
  const packageManager = JSON.parse(
    fs.readFileSync(path.join(harnessRoot, "package.json"), "utf8"),
  ).packageManager;
  if (!/^pnpm@\d+\.\d+\.\d+$/.test(packageManager))
    throw new Error("Expected the pinned Harness pnpm version.");
  const signer = { identity, requirement: macUpdateRequirement(stageMetadata.build.appId) };
  stageMetadata.build.mac.sign = path.join(harnessRoot, "scripts/sign-macos.ts");
  fs.writeFileSync(
    path.join(stageApp, "package.json"),
    JSON.stringify(stageMetadata, null, 2) + "\n",
  );
  const signingEnv = {
    ...env,
    CSC_IDENTITY_AUTO_DISCOVERY: "true",
    CSC_NAME: identity,
    // scripts/sign-macos.ts applies this to the app bundle.
    TRITONAI_MAC_DESIGNATED_REQUIREMENT: signer.requirement,
    npm_config_user_agent: packageManager.replace("@", "/"),
  };
  for (const key of [
    "CSC_LINK",
    "CSC_KEY_PASSWORD",
    "APPLE_API_KEY",
    "APPLE_API_KEY_ID",
    "APPLE_API_ISSUER",
  ])
    delete signingEnv[key];
  exec(
    "vp",
    [
      "exec",
      "--filter",
      "@t3tools/desktop",
      "--",
      "electron-builder",
      "--projectDir",
      stageApp,
      "--mac",
      "--arm64",
      "--publish",
      "never",
    ],
    { env: signingEnv, label: "Sign staged Harness and build updater ZIP" },
  );
  exec(process.execPath, ["scripts/verify-macos-desktop-package.ts", dist, productName], {
    label: "Verify signed Harness update configuration and native binaries",
  });
  const signedApp = path.join(dist, "mac-arm64", `${productName}.app`);
  verifySignedApp(signedApp, signer, exec);
  const stagedProof = verifyPluginPayload(
    signedApp,
    composition,
    tools.asar,
    version,
    tools.parseImports,
  );
  const zipName = `TritonAI-Harness-${version}-arm64.zip`;
  const zip = path.join(output, zipName);
  const dmg = path.join(output, `TritonAI-Harness-${version}-arm64.dmg`);
  // Staple the app before packaging so offline Gatekeeper works for Installer and updater ZIPs.
  // Notarize Electron Builder’s ZIP of that signed app; it also supplies app-update.yml.
  // Stapling fails if the notarized archive contained different code hashes.
  const appSubmission = regularFile(path.join(dist, zipName));
  const appReceipt = notarize(appSubmission, "signed app", notary, exec);
  fs.writeFileSync(
    path.join(stageRoot, "notarization-app.json"),
    `${JSON.stringify(appReceipt, null, 2)}\n`,
    { mode: 0o600 },
  );
  await stapleAccepted(signedApp, appReceipt, "Staple accepted signed app", exec, wait);
  await validateAccepted(signedApp, appReceipt, "Validate stapled app notarization", exec, wait);
  verifySignedApp(signedApp, signer, exec);
  // Electron Builder's ZIP predates the staple; rebuild it (and its blockmap) from the stapled app.
  fs.rmSync(zip, { force: true });
  await tools.archive("zip", zip, signedApp, {
    compression: "normal",
    withoutDir: false,
    preserveSymlinks: true,
  });
  await tools.buildBlockMap(zip, "gzip", `${zip}.blockmap`);
  createSignedDmg(signedApp, dmg, stageRoot, exec);
  await withMountedDmg(
    dmg,
    stageRoot,
    exec,
    (app) => {
      verifySignedApp(app, signer, exec);
      verifyPluginPayload(app, composition, tools.asar, version, tools.parseImports);
    },
    productName,
  );
  exec(
    "codesign",
    ["--force", "--sign", `Developer ID Application: ${identity}`, "--timestamp", dmg],
    { label: "Sign candidate DMG" },
  );
  const receipt = notarize(dmg, "candidate DMG", notary, exec);
  fs.writeFileSync(
    path.join(stageRoot, "notarization-dmg.json"),
    `${JSON.stringify(receipt, null, 2)}\n`,
    { mode: 0o600 },
  );
  await stapleAccepted(dmg, receipt, "Staple accepted candidate DMG", exec, wait);
  await validateAccepted(dmg, receipt, "Validate stapled notarization", exec, wait);
  exec(
    "spctl",
    ["--assess", "--type", "open", "--context", "context:primary-signature", "--verbose=4", dmg],
    { label: "Assess candidate DMG with Gatekeeper" },
  );
  exec("hdiutil", ["verify", dmg], { label: "Verify final DMG integrity" });
  const boot = await withMountedDmg(
    dmg,
    stageRoot,
    exec,
    async (app) => {
      verifySignedApp(app, signer, exec);
      await validateAccepted(app, appReceipt, "Validate stapled app inside final DMG", exec, wait);
      verifyPluginPayload(app, composition, tools.asar, version, tools.parseImports);
      return verifyBoot({
        appPath: app,
        stageRoot,
        version,
        chromium: tools.chromium,
        expectedPluginIds: composition.packages.map(({ id }) => id),
        env,
        runCommand: exec,
      });
    },
    productName,
  );
  const zipScratch = fs.mkdtempSync(path.join(stageRoot, "verify-zip-"));
  try {
    exec("/usr/bin/ditto", ["-x", "-k", zip, zipScratch], {
      label: "Extract final updater ZIP for verification",
    });
    const zipApp = path.join(zipScratch, `${productName}.app`);
    verifySignedApp(zipApp, signer, exec);
    await validateAccepted(
      zipApp,
      appReceipt,
      "Validate stapled app inside final updater ZIP",
      exec,
      wait,
    );
    verifyPluginPayload(zipApp, composition, tools.asar, version, tools.parseImports);
    const [zipAsar, signedAsar] = await Promise.all(
      [zipApp, signedApp].map((app) =>
        fileInfo(path.join(app, "Contents", "Resources", "app.asar")),
      ),
    );
    if (zipAsar.sha256 !== signedAsar.sha256)
      throw new Error("Updater ZIP differs from the signed candidate app.");
  } finally {
    fs.rmSync(zipScratch, { recursive: true, force: true });
  }
  await tools.buildBlockMap(dmg, "gzip", `${dmg}.blockmap`);
  const [zipInfo, dmgInfo] = await Promise.all([fileInfo(zip), fileInfo(dmg)]);
  const latest = `version: ${version}\nfiles:\n  - url: ${zipInfo.fileName}\n    sha512: ${zipInfo.sha512}\n    size: ${zipInfo.size}\n  - url: ${dmgInfo.fileName}\n    sha512: ${dmgInfo.sha512}\n    size: ${dmgInfo.size}\npath: ${zipInfo.fileName}\nsha512: ${zipInfo.sha512}\nreleaseDate: '${new Date().toISOString()}'\n`;
  exec(
    process.execPath,
    [
      "scripts/finalize-managed-plugin-proof.ts",
      "--platform",
      "mac",
      "--arch",
      "arm64",
      "--artifact",
      dmg,
      "--output-dir",
      output,
    ],
    { label: "Bind plugin proof to final DMG bytes" },
  );
  const proof = JSON.parse(fs.readFileSync(path.join(output, PROOF_NAME), "utf8"));
  const { artifacts, ...boundComposition } = proof;
  if (
    !isDeepStrictEqual(boundComposition, composition) ||
    !isDeepStrictEqual(artifacts, [
      { fileName: dmgInfo.fileName, size: dmgInfo.size, sha512: dmgInfo.sha512 },
    ])
  ) {
    throw new Error("Final plugin proof is not bound to the exact verified candidate DMG.");
  }
  regularFile(`${dmg}.blockmap`);
  fs.writeFileSync(path.join(output, updaterFile), latest);
  if (legacyUpdaterFile !== null) {
    fs.writeFileSync(path.join(output, legacyUpdaterFile), legacyBridgeManifest ?? latest);
  }
  const report = {
    schemaVersion: 1,
    version,
    sourceCommit: commit,
    platform: "macos-arm64",
    verifiedAt: new Date().toISOString(),
    notarization: { status: receipt.status, id: receipt.id },
    appNotarization: { status: appReceipt.status, id: appReceipt.id },
    pluginSource: composition.source,
    plugins: stagedProof,
    artifacts: [dmgInfo, zipInfo],
    boot,
  };
  fs.writeFileSync(
    path.join(output, "harness-mac-verification.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  return report;
}

module.exports = {
  failureExitCode,
  macReleaseIdentity,
  MAC_LEGACY_SIGNING_TEAM_ID,
  MAC_STABLE_LEGACY_UPDATER_FILE,
  MAC_STABLE_UCSD_UPDATER_FILE,
  MAC_LEGACY_BRIDGE_MANIFEST_RELPATH,
  MAC_UPDATE_SIGNING_TEAM_IDS,
  macUpdateRequirement,
  validateLegacyBridgeManifest,
  resolveLegacyBridgeManifest,
  readLegacyBridgeManifest,
  findKeptStage,
  getNotaryConfig,
  resolvePackagingTools,
  fileInfo,
  verifyPluginPayload,
  processSnapshot,
  trackBootProcesses,
  createSignedDmg,
  withMountedDmg,
  isolatedBootEnvironment,
  ownsProcess,
  verifyPackagedBoot,
  finalizeMacRelease,
  stapleAccepted,
  validateAccepted,
};

if (require.main === module) {
  const [harnessRoot, stageRoot, version, outputDir, ...extra] = process.argv.slice(2);
  if (!harnessRoot || !stageRoot || !version || extra.length) {
    process.stderr.write(
      "Usage: node .github/scripts/finalize-macos-release.cjs <harness-worktree> <stage-root> <version> [output-dir]\n",
    );
    process.exitCode = 1;
  } else {
    finalizeMacRelease({ harnessRoot, stageRoot, version, outputDir })
      .then(() => {
        process.stdout.write(
          "[harness-mac] Signed, notarized, payload-verified and boot-verified macOS Harness is ready.\n",
        );
      })
      .catch((error) => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = failureExitCode(error);
      });
  }
}
