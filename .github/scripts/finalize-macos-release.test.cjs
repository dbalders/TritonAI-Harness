"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const net = require("node:net");

const { test } = require("node:test");
const { createRequire } = require("node:module");
const { initSync, parse } = createRequire(
  path.resolve(__dirname, "../../packages/shared/package.json"),
)("es-module-lexer");
initSync();
const parseImports = (source) => parse(source)[0];
const {
  failureExitCode,
  MAC_UPDATE_SIGNING_TEAM_IDS,
  macUpdateRequirement,
  resolveLegacyBridgeManifest,
} = require("./finalize-macos-release.cjs");
const {
  macReleaseIdentity,
  findKeptStage,
  verifyPluginPayload: verifyPluginPayloadWithImports,
  isolatedBootEnvironment,
  withMountedDmg,
  verifyPackagedBoot,
  finalizeMacRelease,
  trackBootProcesses,
  validateAccepted,
} = require("./finalize-macos-release.cjs");
const verifyPluginPayload = (...args) => verifyPluginPayloadWithImports(...args, parseImports);

function fixture(t, version = "0.3.4") {
  const { productName } = macReleaseIdentity(version);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "local-release-mac-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stageRoot = path.join(root, "stage");
  const stageApp = path.join(stageRoot, "t3code-desktop-mac-stage-fixture", "app");
  const app = path.join(root, `${productName}.app`);
  const release = path.join(root, "custom-output");
  fs.mkdirSync(stageApp, { recursive: true });
  fs.mkdirSync(path.join(app, "Contents", "Resources"), { recursive: true });
  fs.mkdirSync(release);
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ packageManager: "pnpm@11.10.0" }),
  );
  fs.writeFileSync(path.join(app, "Contents", "Resources", "app.asar"), "fixture-archive");
  fs.writeFileSync(
    path.join(stageApp, "package.json"),
    JSON.stringify({
      version,
      t3codeCommitHash: "b".repeat(12),
      build: { appId: "edu.ucsd.tritonai.harness", productName, mac: { target: ["zip"] } },
    }),
  );
  const composition = {
    version: 2,
    kind: "tritonai-harness-plugin-composition",
    source: {
      repository: "https://github.com/dbalders/TritonAI-Plugins.git",
      ref: "refs/tags/v0.1.0",
      commit: "a".repeat(40),
    },
    packages: [{ id: "github", name: "@tritonai/plugin-github", version: "0.1.0" }],
  };
  const pluginsPath = "apps/server/dist/production-integrations";
  const entries = {
    "package.json": Buffer.from(JSON.stringify({ version })),
    "apps/server/dist/bin.mjs": Buffer.from(
      'export const plugins = "github production-integrations tritonai-harness-plugin-composition";',
    ),
    [`${pluginsPath}/packages/github/.tritonai-plugin/plugin.json`]: Buffer.from(
      JSON.stringify({ id: "github", version: "0.1.0" }),
    ),
    [`${pluginsPath}/packages/github/package.json`]: Buffer.from(
      JSON.stringify({ name: "@tritonai/plugin-github", version: "0.1.0" }),
    ),
  };
  const archivePaths = () => {
    const names = new Set(Object.keys(entries));
    for (const name of Object.keys(entries)) {
      for (
        let parent = path.posix.dirname(name);
        parent !== ".";
        parent = path.posix.dirname(parent)
      )
        names.add(parent);
    }
    return [...names];
  };
  const asar = {
    extractFile: (_archive, entry) => {
      entry = entry.replaceAll("\\", "/");
      assert(entries[entry], `Missing entry ${entry}`);
      return entries[entry];
    },
    listPackage: () => archivePaths().map((entry) => `/${entry}`),
    statFile: (_archive, entry) => {
      entry = entry.replaceAll("\\", "/");
      assert(archivePaths().includes(entry), `Missing entry ${entry}`);
      return entries[entry] ? { size: entries[entry].length } : { files: {} };
    },
  };
  const snapshot = path.join(path.dirname(stageApp), "plugin-composition-input");
  fs.mkdirSync(snapshot);
  fs.writeFileSync(path.join(snapshot, "manifest.json"), JSON.stringify(composition));
  fs.writeFileSync(
    path.join(release, ".tritonai-plugin-composition-mac-arm64.json.input"),
    JSON.stringify(composition),
  );
  const key = path.join(root, "AuthKey.p8");
  fs.writeFileSync(key, "test-key");
  const env = {
    DEVELOPER_ID_APPLICATION: "Developer ID Application: Fixture (DTZW32QN7F)",
    APPLE_API_KEY: key,
    APPLE_API_KEY_ID: "KEY",
    APPLE_API_ISSUER: "ISSUER",
  };
  return {
    version,
    productName,
    root,
    stageRoot,
    stageApp,
    app,
    release,
    composition,
    entries,
    asar,
    env,
  };
}

test("selects only the unique exact candidate stage with matching version", (t) => {
  const f = fixture(t);
  assert.equal(findKeptStage(f.stageRoot, "0.3.4"), f.stageApp);
  assert.throws(() => findKeptStage(f.stageRoot, "0.3.5"), /version\/product/);
  fs.mkdirSync(path.join(f.stageRoot, "t3code-desktop-mac-stage-old"));
  assert.throws(() => findKeptStage(f.stageRoot, "0.3.4"), /found 2/);
});

test("checks ASAR plugin manifests against the external composition without requiring an embedded manifest", (t) => {
  const f = fixture(t);
  assert.equal(verifyPluginPayload(f.app, f.composition, f.asar, "0.3.4").fileCount, 2);
  const pluginManifest =
    "apps/server/dist/production-integrations/packages/github/.tritonai-plugin/plugin.json";
  f.entries[pluginManifest] = Buffer.from(JSON.stringify({ id: "github", version: "9.9.9" }));
  assert.throws(
    () => verifyPluginPayload(f.app, f.composition, f.asar, "0.3.4"),
    /manifest differs/,
  );
});

test("verifies plugin markers through reachable lazy and re-exported backend chunks", (t) => {
  const f = fixture(t);
  const entry = "apps/server/dist/bin.mjs";
  const cli = "apps/server/dist/binCli-candidate.mjs";
  const builtins = "apps/server/dist/production-builtins.mjs";
  const markers = f.entries[entry];
  f.entries[entry] = Buffer.from(`/** @import {Options} from "../index.js" */
const example = 'import("./missing.mjs")'; const cli = await import("./binCli-candidate.mjs"); cli.run();`);
  f.entries[cli] = Buffer.from('export { run } from "./production-builtins.mjs";');
  f.entries[builtins] = Buffer.from(`import "./binCli-candidate.mjs";\n${markers}`);
  assert.equal(verifyPluginPayload(f.app, f.composition, f.asar, "0.3.4").fileCount, 2);
  delete f.entries[builtins];
  assert.throws(
    () => verifyPluginPayload(f.app, f.composition, f.asar, "0.3.4"),
    /backend module.*production-builtins/,
  );
});

test("does not accept plugin markers or selected IDs from unreferenced backend chunks", (t) => {
  const f = fixture(t);
  const entry = "apps/server/dist/bin.mjs";
  f.entries["apps/server/dist/decoy.mjs"] = f.entries[entry];
  f.entries[entry] = Buffer.from("export {};");
  assert.throws(
    () => verifyPluginPayload(f.app, f.composition, f.asar, "0.3.4"),
    /missing plugin marker/,
  );
  f.entries[entry] = Buffer.from(
    'export const plugins = "production-integrations tritonai-harness-plugin-composition";',
  );
  assert.throws(
    () => verifyPluginPayload(f.app, f.composition, f.asar, "0.3.4"),
    /missing selected plugin: github/,
  );
});

test("rejects backend imports that escape the packaged server directory", (t) => {
  const f = fixture(t);
  f.entries["apps/server/dist/bin.mjs"] = Buffer.from('export { run } from "../unrelated.mjs";');
  f.entries["apps/server/unrelated.mjs"] = Buffer.from(
    'export const plugins = "github production-integrations tritonai-harness-plugin-composition";',
  );
  assert.throws(
    () => verifyPluginPayload(f.app, f.composition, f.asar, "0.3.4"),
    /outside the packaged server/,
  );
});

test("rejects unlisted packaged plugins and different manifests", (t) => {
  const f = fixture(t);
  f.entries["apps/server/dist/production-integrations/packages/unselected/index.js"] =
    Buffer.from("extra");
  assert.throws(
    () => verifyPluginPayload(f.app, f.composition, f.asar, "0.3.4"),
    /Unexpected packaged plugin entry/,
  );
  delete f.entries["apps/server/dist/production-integrations/packages/unselected/index.js"];
  f.entries["apps/server/dist/production-integrations/manifest.json"] = Buffer.from(
    JSON.stringify(f.composition),
  );
  assert.equal(verifyPluginPayload(f.app, f.composition, f.asar, "0.3.4").fileCount, 2);
  f.entries["apps/server/dist/production-integrations/manifest.json"] = Buffer.from("{}");
  assert.throws(
    () => verifyPluginPayload(f.app, f.composition, f.asar, "0.3.4"),
    /manifest differs/,
  );
});

test("boot environment isolates all user state and excludes ambient credentials", () => {
  const environment = isolatedBootEnvironment("/tmp/candidate-home", {
    HOME: "/Users/live",
    PATH: "/usr/bin",
    OPENAI_API_KEY: "secret",
    GH_TOKEN: "secret",
    ELECTRON_RUN_AS_NODE: "1",
    NODE_OPTIONS: "--require unsafe",
    TRITONAI_HOME: "/Users/live/.tritonai-harness",
  });
  assert.equal(environment.HOME, "/tmp/candidate-home");
  assert.equal(environment.TRITONAI_HOME, path.join("/tmp/candidate-home", "harness-state"));
  assert.equal(environment.PATH, "/usr/bin");
  for (const key of ["OPENAI_API_KEY", "GH_TOKEN", "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS"])
    assert.equal(environment[key], undefined);
});

test("retains an attached mountpoint on failed detach", async (t) => {
  const f = fixture(t);
  let mount;
  await assert.rejects(
    withMountedDmg(
      "fixture.dmg",
      f.stageRoot,
      (_command, args) => {
        if (args[0] === "attach") mount = args.at(-1);
        if (args[0] === "detach") throw new Error("detach failed");
      },
      () => undefined,
    ),
    /detach failed/,
  );
  assert(fs.existsSync(mount), "mounted volume must not be recursively removed");
});

function bootMocks(
  f,
  {
    version = "0.3.4",
    rendererUrl = "t3code://app/",
    unsafeUserData = false,
    foreignListener = false,
    noEndpoint = false,
    changedRenderer = false,
    hidden = false,
    exitEarly = false,
    multipleRenderers = false,
    hungEvaluation = false,
    hungClose = false,
    stuckBackend = false,
    reusedBackend = false,
    forkDuringCleanup = false,
    closeSignal,
  } = {},
) {
  let launchOptions;
  let closed = false;
  const child = Object.assign(new EventEmitter(), { pid: 100, exitCode: null, signalCode: null });
  const signals = new EventEmitter();
  const evaluationReceipt = Promise.withResolvers();
  const killedGroups = [];
  const signaledGroups = [];
  let processes = [
    { pid: 100, ppid: 50, pgid: 100, status: "S", started: "Wed Sep 9 16:00:00 2026" },
    { pid: 200, ppid: 100, pgid: 200, status: "S", started: "Wed Sep 9 16:00:01 2026" },
    { pid: 201, ppid: 200, pgid: 200, status: "S", started: "Wed Sep 9 16:00:02 2026" },
    { pid: 300, ppid: 100, pgid: 100, status: "S", started: "Wed Sep 9 16:00:02 2026" },
    { pid: 900, ppid: 50, pgid: 900, status: "S", started: "Wed Sep 9 16:00:00 2026" },
  ];
  let stable = false;
  const page = {
    url: () => rendererUrl,
    evaluate: async () => {
      evaluationReceipt.resolve();
      return hungEvaluation ? new Promise(() => {}) : { version, ready: true };
    },
  };
  const browser = {
    contexts: () => [{ pages: () => [page] }],
    close: async () => {
      closed = true;
      if (closeSignal) signals.emit(closeSignal);
      if (reusedBackend)
        processes = processes
          .filter((p) => p.pid !== 201)
          .map((p) => (p.pid === 200 ? { ...p, ppid: 1, started: "Wed Sep 9 16:05:00 2026" } : p));
      if (hungClose) return new Promise(() => {});
      processes = processes.filter((p) => p.pid === 900);
      child.exitCode = 0;
      child.emit("exit", 0);
    },
  };
  return {
    evaluationStarted: evaluationReceipt.promise,
    spawnApp: (executablePath, args, options) => {
      launchOptions = { executablePath, args, ...options };
      child.stderr = new EventEmitter();
      child.kill = (signal) => {
        assert.equal(signal, "SIGTERM");
        child.signalCode = signal;
        processes = processes.filter((p) => p.pid === 900);
        child.emit("exit", null, signal);
        return true;
      };
      queueMicrotask(() => {
        if (exitEarly) {
          processes = processes.filter((p) => p.pid === 900);
          child.exitCode = 1;
          child.emit("exit", 1);
          return;
        }
        if (noEndpoint) return;
        child.stderr.emit("data", "DevTools listening on ws://127.0.0.1:52345/devtools/browser/ab");
        child.stderr.emit("data", "cd-1234\n");
      });
      return child;
    },
    chromium: {
      connectOverCDP: async (endpoint) => {
        assert.equal(endpoint, "ws://127.0.0.1:52345/devtools/browser/abcd-1234");
        return browser;
      },
    },
    runCommand: (command, args) => {
      if (command.endsWith("ditto")) fs.cpSync(args.at(-2), args.at(-1), { recursive: true });
      if (command.endsWith("osascript")) {
        assert.equal(args.at(-1), "100");
        return { stdout: hidden === true || (stable && hidden === "later") ? "[]" : "[88]" };
      }
      if (command.endsWith("lsof")) {
        if (args.includes("-iTCP:52345"))
          return { stdout: foreignListener ? "p900\n" : "p100\nf12\n" };
        return { stdout: "p200\n" };
      }
      if (args.includes("pid=,command=")) {
        if (multipleRenderers)
          return { stdout: "300 Helper --type=renderer --x\n200 Helper --type=renderer --x\n" };
        const profile = path.join(
          launchOptions.env.HOME,
          "Library",
          "Application Support",
          "tritonai-harness",
        );
        fs.mkdirSync(profile, { recursive: true });
        return {
          stdout: `  ${stable && changedRenderer ? 301 : 300} Helper --type=renderer --user-data-dir=${unsafeUserData ? f.root : profile} --lang=en-US\n`,
        };
      }
      return { stdout: "100\n" };
    },
    wait: async (ms) => {
      if (ms === 5000) {
        stable = true;
        if (changedRenderer) processes.find((entry) => entry.pid === 300).pid = 301;
      }
    },
    assertAlive: () => {},
    fetchResponse: async (url) => {
      assert.equal(
        url,
        `http://127.0.0.1:${launchOptions.env.T3CODE_PORT}/.well-known/t3/environment`,
      );
      return { ok: true };
    },
    readProcessSnapshot: () => structuredClone(processes),
    killGroup: (pid, signal) => {
      assert([100, 200, 400, 500].includes(pid), "must never signal an unrelated process group");
      signaledGroups.push([pid, signal]);
      if (signal === "SIGSTOP") {
        // Simulate a detached fork after the snapshot, just before its parent
        // receives SIGSTOP. The new group must be found on the next pass.
        if (forkDuringCleanup && [200, 400].includes(pid)) {
          const next = pid === 200 ? 400 : 500;
          if (!processes.some((p) => p.pid === next))
            processes.push({
              pid: next,
              ppid: pid,
              pgid: next,
              status: "S",
              started: `Wed Sep 9 16:00:0${next / 100} 2026`,
            });
        }
        processes = processes.map((p) => (p.pgid === pid ? { ...p, status: "T" } : p));
        return;
      }
      if (signal === "SIGCONT") {
        processes = processes.map((p) => (p.pgid === pid ? { ...p, status: "S" } : p));
        return;
      }
      assert.equal(signal, "SIGKILL");
      assert(
        processes
          .filter((p) => p.pid !== 900 && p.pid !== (reusedBackend ? 200 : -1))
          .every((p) => p.status.startsWith("T")),
        "must freeze every owned process before the first kill",
      );
      killedGroups.push(pid);
      if (pid === 200 && stuckBackend) return;
      processes = processes.filter((p) => p.pgid !== pid);
      if (pid === child.pid) {
        child.signalCode = "SIGKILL";
        child.emit("exit", null, "SIGKILL");
      }
    },
    signals,
    getState: () => ({
      launchOptions,
      closed,
      child,
      signals,
      killedGroups,
      signaledGroups,
      processes,
    }),
  };
}

test("boot the isolated package through Chromium without the Electron Node inspector", async (t) => {
  const f = fixture(t);
  const mock = bootMocks(f);
  const result = await verifyPackagedBoot({
    appPath: f.app,
    stageRoot: f.stageRoot,
    version: f.version,
    env: f.env,
    ...mock,
  });
  const { launchOptions, closed } = mock.getState();
  assert.equal(launchOptions.detached, true);
  assert(launchOptions.args.includes("--remote-debugging-port=0"));
  assert(launchOptions.args.includes("--remote-debugging-address=127.0.0.1"));
  assert(launchOptions.args.includes("--use-mock-keychain"));
  assert(!launchOptions.args.some((arg) => arg.startsWith("--inspect")));
  assert.equal(launchOptions.env.APPLE_API_KEY, undefined);
  assert.equal(result.rendererPid, 300);
  assert.equal(result.backendPid, 200);
  assert.equal(closed, true);
});

test("an early exit preserves the profile while an untracked backend still listens", async (t) => {
  const f = fixture(t);
  const mock = bootMocks(f, { exitEarly: true });
  const backend = net.createServer();
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  t.after(() => backend.close());

  await assert.rejects(
    verifyPackagedBoot({
      appPath: f.app,
      stageRoot: f.stageRoot,
      version: f.version,
      env: f.env,
      ...mock,
      selectPort: async () => backend.address().port,
    }),
    /exited before Chromium opened/,
  );
  assert(fs.existsSync(mock.getState().launchOptions.env.HOME));
  assert(backend.listening);
  assert.deepEqual(mock.getState().signaledGroups, []);
});

for (const [name, options, failure] of [
  ["missing Chromium endpoint", { noEndpoint: true }, /Chromium endpoint timed out/],
  ["another process's endpoint", { foreignListener: true }, /candidate process/],
  ["an early exit", { exitEarly: true }, /exited before Chromium opened/],
  ["a window hidden after startup", { hidden: "later" }, /window disappeared/],
  ["a replaced renderer", { changedRenderer: true }, /window disappeared/],
  ["the wrong app version", { version: "0.3.5" }, /isolated candidate/],
]) {
  test(`boot gate rejects ${name} and cleans up the candidate`, async (t) => {
    const f = fixture(t);
    const mock = bootMocks(f, options);
    await assert.rejects(
      verifyPackagedBoot({
        appPath: f.app,
        stageRoot: f.stageRoot,
        version: f.version,
        env: f.env,
        ...mock,
        launchTimeoutMs: 50,
      }),
      failure,
    );
    assert(!fs.existsSync(mock.getState().launchOptions.env.HOME));
    assert.deepEqual(
      mock.getState().processes.map((p) => p.pid),
      [900],
    );
  });
}

for (const [name, options] of [
  ["a hidden native window even when the DOM reports visible", { hidden: true }],
  ["multiple candidate renderers", { multipleRenderers: true }],
]) {
  test(`boot gate waits for a single on-screen window with ${name}`, async (t) => {
    const f = fixture(t);
    const mock = bootMocks(f, options);
    await assert.rejects(
      verifyPackagedBoot({
        appPath: f.app,
        stageRoot: f.stageRoot,
        version: f.version,
        env: f.env,
        ...mock,
        wait: async (ms) => {
          assert.equal(ms, 500);
          throw new Error("still waiting for a visible renderer");
        },
        fetchResponse: async () => assert.fail("must not verify the backend yet"),
      }),
      /still waiting for a visible renderer/,
    );
  });
}

for (const [version, rendererUrl] of [
  ["0.3.4-nightly.20260915.42", "t3code://app/"],
  ["0.3.4", "tritonai-harness-nightly://app/"],
]) {
  test(`boot gate rejects the other channel protocol for ${version}`, async (t) => {
    const f = fixture(t, version);
    const mock = bootMocks(f, { version, rendererUrl });
    await assert.rejects(
      verifyPackagedBoot({
        appPath: f.app,
        stageRoot: f.stageRoot,
        version,
        env: f.env,
        ...mock,
        wait: async (ms) => {
          assert.equal(ms, 500, "must keep polling instead of accepting the renderer");
          throw new Error("stop rejected renderer polling");
        },
        fetchResponse: async () => {
          assert.fail("wrong-channel renderer must not reach backend verification");
        },
      }),
      /stop rejected renderer polling/,
    );
  });
}

test("boot gate requires the expected managed plugins from the running backend", async (t) => {
  const f = fixture(t);
  const boot = (pluginIds) => {
    const mock = bootMocks(f);
    return verifyPackagedBoot({
      appPath: f.app,
      stageRoot: f.stageRoot,
      version: "0.3.4",
      env: f.env,
      expectedPluginIds: ["github", "n8n"],
      ...mock,
      wait: async () => {
        if (pluginIds) {
          fs.writeFileSync(
            mock.getState().launchOptions.env.TRITONAI_PLUGIN_BOOT_REPORT_PATH,
            JSON.stringify({ version: 1, pid: 200, pluginIds }),
          );
        }
      },
    });
  };
  await assert.rejects(boot(), /did not report its loaded managed plugins/);
  await assert.rejects(boot(["github"]), /did not load the expected managed plugins/);
  const result = await boot(["n8n", "github"]);
  assert.deepEqual(result.pluginIds, ["github", "n8n"]);
});

test("forced cleanup repeatedly freezes detached descendants born between discovery and signaling", async (t) => {
  const f = fixture(t);
  const mock = bootMocks(f, { hungEvaluation: true, hungClose: true, forkDuringCleanup: true });
  await assert.rejects(
    verifyPackagedBoot({
      appPath: f.app,
      stageRoot: f.stageRoot,
      version: "0.3.4",
      env: f.env,
      ...mock,
      operationTimeoutMs: 10,
      closeTimeoutMs: 10,
    }),
    /renderer evaluation timed out/,
  );
  assert.deepEqual(mock.getState().killedGroups, [500, 400, 200, 100]);
  assert.deepEqual(
    mock.getState().processes.map((p) => p.pid),
    [900],
  );
  assert(!fs.existsSync(mock.getState().launchOptions.env.HOME));
});

test("cleanup refuses to kill when owned processes cannot be frozen and resumes groups it paused", async (t) => {
  const f = fixture(t);
  const child = { pid: 100, exitCode: null, signalCode: null };
  const processes = [
    { pid: 100, ppid: 50, pgid: 100, status: "S", started: "Wed Sep 9 16:00:00 2026" },
  ];
  const signals = [];
  const tracker = trackBootProcesses(
    child,
    () => structuredClone(processes),
    (pid, signal) => signals.push([pid, signal]),
    path.join(f.root, "unfrozen.json"),
    10,
  );
  assert.throws(() => tracker.forceStop(), /Could not freeze/);
  assert(signals.some(([, signal]) => signal === "SIGSTOP"));
  assert.equal(signals.at(-1)[1], "SIGCONT");
  assert(!signals.some(([, signal]) => signal === "SIGKILL"));
  assert.equal(tracker.stopped, false);
});

for (const [signal, exitCode] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  const assertCancellation = (error) => {
    assert.equal(error.code, "EINTR");
    assert.equal(error.signal, signal);
    assert.equal(error.exitCode, exitCode);
    assert.equal(failureExitCode(error), exitCode);
    return true;
  };

  test(`${signal} during cleanup cancels a pending successful boot result`, async (t) => {
    const f = fixture(t);
    const mock = bootMocks(f, { hungClose: true, closeSignal: signal });
    await assert.rejects(
      verifyPackagedBoot({
        appPath: f.app,
        stageRoot: f.stageRoot,
        version: "0.3.4",
        env: f.env,
        ...mock,
        operationTimeoutMs: 20,
        closeTimeoutMs: 10,
      }),
      assertCancellation,
    );
    assert.deepEqual(mock.getState().killedGroups, [200, 100]);
    assert(!fs.existsSync(mock.getState().launchOptions.env.HOME));
    assert.equal(mock.signals.listenerCount("SIGINT"), 0);
    assert.equal(mock.signals.listenerCount("SIGTERM"), 0);
  });
}

test("forced cleanup rejects reused backend PIDs and preserves unrelated process groups", async (t) => {
  const f = fixture(t);
  const mock = bootMocks(f, { hungEvaluation: true, hungClose: true, reusedBackend: true });
  await assert.rejects(
    verifyPackagedBoot({
      appPath: f.app,
      stageRoot: f.stageRoot,
      version: "0.3.4",
      env: f.env,
      ...mock,
      operationTimeoutMs: 10,
      closeTimeoutMs: 10,
    }),
    /renderer evaluation timed out/,
  );
  assert.deepEqual(mock.getState().killedGroups, [100]);
  assert.deepEqual(
    mock.getState().processes.map((p) => p.pid),
    [200, 900],
  );
});

test("boot gate fails closed if Electron resolves the live user-data directory", async (t) => {
  const f = fixture(t);
  const mock = bootMocks(f, { unsafeUserData: true });
  await assert.rejects(
    verifyPackagedBoot({
      appPath: f.app,
      stageRoot: f.stageRoot,
      version: "0.3.4",
      env: f.env,
      ...mock,
    }),
    /isolated candidate/,
  );
  assert.equal(mock.getState().closed, true);
});

// codesign's rendering of the release requirement, checked on macOS 27 (2026-12-18).
const DECOMPILED_REQUIREMENT =
  'designated => identifier "edu.ucsd.tritonai.harness" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and (certificate leaf[subject.OU] = DTZW32QN7F or certificate leaf[subject.OU] = G789749RTK)';

test("release requirement lets installs accept updates from the personal and UC San Diego teams", () => {
  assert.deepEqual(MAC_UPDATE_SIGNING_TEAM_IDS, ["DTZW32QN7F", "G789749RTK"]);
  assert.equal(
    macUpdateRequirement("edu.ucsd.tritonai.harness"),
    DECOMPILED_REQUIREMENT.replaceAll(" /* exists */", ""),
  );
  assert.throws(() => macUpdateRequirement(undefined), /valid appId/);
  assert.throws(() => macUpdateRequirement('x" or anchor trusted'), /valid appId/);
});

function packagingMocks(f, status = "Accepted") {
  const calls = [];
  const signedApp = path.join(f.stageApp, "dist", "mac-arm64", `${f.productName}.app`);
  const command = (program, args, options = {}) => {
    calls.push({ program, args, options });
    if (program === "git") return { stdout: "b".repeat(40) };
    if (program === "codesign" && args[0] === "--display" && args[1] === "--requirements")
      return { stdout: `${DECOMPILED_REQUIREMENT}\n` };
    if (program === "codesign" && args[0] === "--display")
      return { stderr: "Authority=Developer ID Application: Fixture (DTZW32QN7F)\n" };
    if (program === "vp") {
      fs.cpSync(f.app, signedApp, { recursive: true });
      fs.writeFileSync(
        path.join(f.stageApp, "dist", `TritonAI-Harness-${f.version}-arm64.zip`),
        "zip",
      );
      fs.writeFileSync(
        path.join(f.stageApp, "dist", `TritonAI-Harness-${f.version}-arm64.zip.blockmap`),
        "zip-blockmap",
      );
    }
    if (program.endsWith("ditto")) {
      assert.notEqual(args[0], "-c", "the signed app must not be archived again");
      const target =
        args[0] === "-x" ? path.join(args.at(-1), `${f.productName}.app`) : args.at(-1);
      fs.cpSync(args[0] === "-x" ? signedApp : args.at(-2), target, { recursive: true });
    }
    if (program === "hdiutil") {
      if (args[0] === "create" || args[0] === "convert") fs.writeFileSync(args.at(-1), "dmg");
      if (args[0] === "attach" && args.includes("-readonly"))
        fs.cpSync(signedApp, path.join(args.at(-1), `${f.productName}.app`), { recursive: true });
    }
    if (program === "xcrun" && args[0] === "notarytool")
      return { stdout: JSON.stringify({ status, id: "notary-job" }) };
    if (program === "xcrun" && args[1] === "staple") {
      if (fs.statSync(args[2]).isDirectory())
        fs.writeFileSync(path.join(args[2], "Contents", "CodeResources"), "ticket");
      else fs.appendFileSync(args[2], "-stapled");
    }
    if (program === process.execPath && args.includes("--artifact")) {
      const dmg = args[args.indexOf("--artifact") + 1];
      const bytes = fs.readFileSync(dmg);
      fs.writeFileSync(
        path.join(f.release, "tritonai-plugin-composition-mac-arm64.json"),
        JSON.stringify({
          ...f.composition,
          artifacts: [
            {
              fileName: path.basename(dmg),
              size: bytes.length,
              sha512: crypto.createHash("sha512").update(bytes).digest("base64"),
            },
          ],
        }),
      );
    }
    return { stdout: "" };
  };
  return {
    calls,
    command,
    tools: {
      parseImports,
      asar: f.asar,
      buildBlockMap: async (input, format, output) => {
        assert.equal(format, "gzip");
        assert.match(fs.readFileSync(input, "utf8"), /-stapled$/);
        calls.push({ program: "buildBlockMap", args: [input] });
        fs.writeFileSync(output, "final-blockmap");
      },
      archive: async (format, output, appDir, options) => {
        assert.equal(format, "zip");
        assert.deepEqual(options, {
          compression: "normal",
          withoutDir: false,
          preserveSymlinks: true,
        });
        assert(
          fs.existsSync(path.join(appDir, "Contents", "CodeResources")),
          "the updater ZIP must be built from the stapled app",
        );
        calls.push({ program: "archive", args: [output, appDir] });
        fs.writeFileSync(output, "zip-from-app-stapled");
      },
    },
  };
}

test("full finalization binds metadata after stapling, verifies payload and boot, and uses explicit output", async (t) => {
  const f = fixture(t);
  const mock = packagingMocks(f);
  let bootVerified = false;
  const report = await finalizeMacRelease({
    harnessRoot: f.root,
    stageRoot: f.stageRoot,
    version: "0.3.4",
    outputDir: f.release,
    env: f.env,
    platform: "darwin",
    runCommand: mock.command,
    packagingTools: mock.tools,
    verifyBoot: async ({ appPath }) => {
      assert(fs.existsSync(path.join(appPath, "Contents", "Resources", "app.asar")));
      bootVerified = true;
      return { healthyForMs: 5000 };
    },
  });
  assert(bootVerified);
  assert.equal(report.notarization.status, "Accepted");
  assert(fs.existsSync(path.join(f.release, "harness-mac-verification.json")));
  assert.match(
    fs.readFileSync(path.join(f.release, "latest-mac.yml"), "utf8"),
    new RegExp(`size: ${"dmg-stapled".length}`),
  );
  const signing = mock.calls.find((call) => call.program === "vp");
  assert.equal(signing.options.env.CSC_NAME, "Fixture (DTZW32QN7F)");
  assert.equal(
    signing.options.env.TRITONAI_MAC_DESIGNATED_REQUIREMENT,
    macUpdateRequirement("edu.ucsd.tritonai.harness"),
  );
  assert.equal(
    mock.calls.filter((call) => call.program === "codesign" && call.args[1] === "--requirements")
      .length,
    mock.calls.filter((call) => call.program === "codesign" && call.args[0] === "--verify").length,
    "every verified app must carry the update signing requirement",
  );
  assert.equal(signing.options.env.npm_config_user_agent, "pnpm/11.10.0");
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(f.stageApp, "package.json"))).build.mac.sign,
    path.join(f.root, "scripts/sign-macos.ts"),
  );
  assert.equal(signing.options.env.APPLE_API_KEY, undefined);
  assert.equal(mock.calls.filter((call) => call.program === "vp").length, 1);
  const validation = mock.calls.findIndex(
    (call) => call.args[0] === "scripts/verify-macos-desktop-package.ts",
  );
  const notarization = mock.calls.findIndex(
    (call) => call.program === "xcrun" && call.args[0] === "notarytool",
  );
  assert(validation > 0 && validation < notarization);
  const teamArgs = mock.calls[notarization].args;
  assert.equal(teamArgs[teamArgs.indexOf("--issuer") + 1], "ISSUER");
  const finalizer = mock.calls.find((call) => call.args.includes("--artifact"));
  assert.equal(finalizer.args.at(-1), f.release);
  assert.equal(report.appNotarization.status, "Accepted");
  const appNotarization = mock.calls.findIndex(
    (call) =>
      call.program === "xcrun" &&
      call.args[0] === "notarytool" &&
      call.args[2] === path.join(f.stageApp, "dist", `TritonAI-Harness-${f.version}-arm64.zip`),
  );
  const appStaple = mock.calls.findIndex(
    (call) =>
      call.program === "xcrun" && call.args[1] === "staple" && call.args[2].endsWith(".app"),
  );
  const zipBuild = mock.calls.findIndex((call) => call.program === "archive");
  const dmgCreate = mock.calls.findIndex(
    (call) => call.program === "hdiutil" && call.args[0] === "create",
  );
  assert(
    validation < appNotarization &&
      appNotarization < appStaple &&
      appStaple < zipBuild &&
      zipBuild < dmgCreate,
    "the app must be notarized and stapled before the updater ZIP and DMG are built from it",
  );
  assert(
    mock.calls.some((call) => call.program === "buildBlockMap" && call.args[0].endsWith(".zip")),
    "the rebuilt ZIP needs a fresh blockmap",
  );
  const validations = mock.calls
    .filter((call) => call.program === "xcrun" && call.args[1] === "validate")
    .map((call) => call.args[2]);
  assert(
    validations.some((target) => target.includes("verify-zip-")),
    "the app inside the final ZIP must carry the staple",
  );
  assert(
    validations.filter((target) => target.endsWith(".app")).length >= 3,
    "signed, DMG, and ZIP apps must all validate",
  );
  assert.match(
    fs.readFileSync(path.join(f.release, "latest-ucsd-mac.yml"), "utf8"),
    new RegExp(`size: ${"zip-from-app-stapled".length}`),
  );
  assert.equal(
    fs.readFileSync(path.join(f.release, "latest-mac.yml"), "utf8"),
    fs.readFileSync(path.join(f.release, "latest-ucsd-mac.yml"), "utf8"),
  );
});

test("UCSD-signed Stable finalization refuses to sign without a committed legacy bridge pin", async (t) => {
  const f = fixture(t);
  const mock = packagingMocks(f);
  await assert.rejects(
    finalizeMacRelease({
      harnessRoot: f.root,
      stageRoot: f.stageRoot,
      version: "0.3.4",
      outputDir: f.release,
      env: {
        ...f.env,
        DEVELOPER_ID_APPLICATION: "Developer ID Application: University of California (G789749RTK)",
      },
      platform: "darwin",
      packagingTools: mock.tools,
      runCommand: mock.command,
    }),
    /macos-legacy-bridge-manifest\.yml/,
  );
  assert(!mock.calls.some((call) => call.program === "vp"));
});

test("UCSD-signed Stable finalization emits latest-ucsd-mac.yml for the release and pins latest-mac.yml to the bridge", async (t) => {
  const f = fixture(t);
  const ucsdIdentity = "University of California (G789749RTK)";
  const env = {
    ...f.env,
    DEVELOPER_ID_APPLICATION: `Developer ID Application: ${ucsdIdentity}`,
  };
  const mock = packagingMocks({ ...f, env });
  const pinDir = path.join(f.root, ".github", "release");
  fs.mkdirSync(pinDir, { recursive: true });
  const bridgePin = [
    "version: 0.3.3",
    "files:",
    "  - url: ../v0.3.3/TritonAI-Harness-0.3.3-arm64.zip",
    "    sha512: bridgeZipSha512==",
    "    size: 123456",
    "path: ../v0.3.3/TritonAI-Harness-0.3.3-arm64.zip",
    "sha512: bridgeZipSha512==",
    "releaseName: v0.3.3",
    "releaseNotes: Bridge update for UC San Diego signing transition.",
    "releaseDate: '2026-12-18T00:00:00.000Z'",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(pinDir, "macos-legacy-bridge-manifest.yml"), bridgePin);
  await finalizeMacRelease({
    harnessRoot: f.root,
    stageRoot: f.stageRoot,
    version: "0.3.4",
    outputDir: f.release,
    env,
    platform: "darwin",
    runCommand: (program, args, options) => {
      if (program === "codesign" && args[0] === "--display" && args[1] === "--verbose=4") {
        return { stdout: `Authority=Developer ID Application: ${ucsdIdentity}\n` };
      }
      return mock.command(program, args, options);
    },
    packagingTools: mock.tools,
    verifyBoot: async () => ({ healthyForMs: 5000 }),
  });
  assert.match(
    fs.readFileSync(path.join(f.release, "latest-ucsd-mac.yml"), "utf8"),
    /^version: 0\.3\.4\b/m,
  );
  assert.equal(fs.readFileSync(path.join(f.release, "latest-mac.yml"), "utf8"), bridgePin);
});

test("personally-signed Stable finalization also emits the committed bridge pin when present, matching asset verification", async (t) => {
  const f = fixture(t);
  const mock = packagingMocks(f);
  const pinDir = path.join(f.root, ".github", "release");
  fs.mkdirSync(pinDir, { recursive: true });
  const bridgePin = [
    "version: 0.3.3",
    "files:",
    "  - url: ../v0.3.3/TritonAI-Harness-0.3.3-arm64.zip",
    "    sha512: bridgeZipSha512==",
    "    size: 123456",
    "path: ../v0.3.3/TritonAI-Harness-0.3.3-arm64.zip",
    "sha512: bridgeZipSha512==",
    "releaseName: v0.3.3",
    "releaseNotes: Bridge update for UC San Diego signing transition.",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(pinDir, "macos-legacy-bridge-manifest.yml"), bridgePin);
  await finalizeMacRelease({
    harnessRoot: f.root,
    stageRoot: f.stageRoot,
    version: "0.3.4",
    outputDir: f.release,
    env: f.env,
    platform: "darwin",
    runCommand: mock.command,
    packagingTools: mock.tools,
    verifyBoot: async () => ({ healthyForMs: 5000 }),
  });
  assert.match(
    fs.readFileSync(path.join(f.release, "latest-ucsd-mac.yml"), "utf8"),
    /^version: 0\.3\.4\b/m,
  );
  assert.equal(fs.readFileSync(path.join(f.release, "latest-mac.yml"), "utf8"), bridgePin);
  assert.throws(
    () => resolveLegacyBridgeManifest(f.root, "0.3.4", "G789749RTK", ["G789749RTK"]),
    /Remove \.github\/release\/macos-legacy-bridge-manifest\.yml/,
  );
});

test("finalization recovers a lost stapling connection on the accepted app and DMG without re-uploading", async (t) => {
  const f = fixture(t);
  const mock = packagingMocks(f);
  const attempts = new Map();
  const waits = [];
  const report = await finalizeMacRelease({
    harnessRoot: f.root,
    stageRoot: f.stageRoot,
    version: f.version,
    outputDir: f.release,
    env: f.env,
    platform: "darwin",
    packagingTools: mock.tools,
    wait: async (ms) => waits.push(ms),
    verifyBoot: async () => ({ healthyForMs: 5000 }),
    runCommand: (program, args, options) => {
      if (program === "xcrun" && args[1] === "staple") {
        const attempt = (attempts.get(args[2]) || 0) + 1;
        attempts.set(args[2], attempt);
        if (attempt === 1)
          throw Object.assign(new Error("Staple failed (exit 68)."), {
            result: {
              status: 68,
              stderr: 'Error Domain=NSURLErrorDomain Code=-1005 "The network connection was lost."',
            },
          });
        const receipt = path.join(
          f.stageRoot,
          args[2].endsWith(".app") ? "notarization-app.json" : "notarization-dmg.json",
        );
        assert.equal(JSON.parse(fs.readFileSync(receipt, "utf8")).status, "Accepted");
      }
      return mock.command(program, args, options);
    },
  });
  assert.deepEqual([...attempts.values()], [2, 2]);
  assert.deepEqual(waits, [10000, 10000]);
  assert.equal(
    mock.calls.filter((call) => call.program === "vp").length,
    1,
    "must not re-sign the app",
  );
  assert.equal(
    mock.calls.filter((call) => call.program === "xcrun" && call.args[0] === "notarytool").length,
    2,
    "must submit each artifact only once",
  );
  assert.deepEqual(report.appNotarization, { status: "Accepted", id: "notary-job" });
  assert.deepEqual(report.notarization, { status: "Accepted", id: "notary-job" });
});

function staplerFailure(status, stderr, extra = {}) {
  return Object.assign(new Error(`Stapler failed (exit ${status}).`), {
    result: { status, stderr, ...extra },
  });
}

const lostConnection = () =>
  staplerFailure(68, 'Error Domain=NSURLErrorDomain Code=-1005 "The network connection was lost."');

for (const [status, diagnostic] of [
  ...[1001, 1003, 1004, 1005, 1006, 1009].map((code) => [
    68,
    `Error Domain=NSURLErrorDomain Code=-${code}`,
  ]),
  ...[65, 68].map((status) => [
    status,
    'CloudKit query for ticket failed due to "Record not found".',
  ]),
]) {
  test(`validation recovers explicit transient ${status}: ${diagnostic}`, async () => {
    const calls = [];
    const waits = [];
    await validateAccepted(
      "accepted.dmg",
      { status: "Accepted" },
      "Validate fixture",
      (program, args, options) => {
        calls.push({ program, args, options });
        if (calls.length === 1) throw staplerFailure(status, "", { stdout: diagnostic });
        return { stdout: "The validate action worked!" };
      },
      async (ms) => waits.push(ms),
    );
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.program, "xcrun");
      assert.deepEqual(call.args, ["stapler", "validate", "accepted.dmg"]);
      assert.equal(call.options.capture, true);
      assert.equal(call.options.timeout, 60000);
      assert.equal(call.options.killSignal, "SIGKILL");
    }
    assert.deepEqual(waits, [10000]);
  });
}

for (const label of [
  "Validate stapled app notarization",
  "Validate stapled notarization",
  "Validate stapled app inside final DMG",
  "Validate stapled app inside final updater ZIP",
]) {
  for (const outcome of ["recovery", "exhaustion", "permanent failure"]) {
    test(`${label}: ${outcome} preserves the accepted artifact and publication gate`, async (t) => {
      const f = fixture(t, "0.4.2-nightly.20261103.125");
      const mock = packagingMocks(f);
      const attempts = [];
      const waits = [];
      const failure =
        outcome === "permanent failure"
          ? staplerFailure(65, "The stapled ticket is invalid.")
          : lostConnection();
      let originalBytes;
      const finalization = finalizeMacRelease({
        harnessRoot: f.root,
        stageRoot: f.stageRoot,
        version: f.version,
        outputDir: f.release,
        env: f.env,
        platform: "darwin",
        packagingTools: mock.tools,
        wait: async (ms) => waits.push(ms),
        verifyBoot: async () => ({ healthyForMs: 5000 }),
        runCommand: (program, args, options) => {
          if (options.label === label) {
            assert.equal(program, "xcrun");
            assert.deepEqual(args.slice(0, 2), ["stapler", "validate"]);
            const target = args[2];
            attempts.push(target);
            const isApp = target.endsWith(".app");
            const receipt = path.join(
              f.stageRoot,
              isApp ? "notarization-app.json" : "notarization-dmg.json",
            );
            assert.equal(JSON.parse(fs.readFileSync(receipt, "utf8")).status, "Accepted");
            const bytes = isApp
              ? ["CodeResources", "Resources/app.asar"].map((entry) =>
                  fs.readFileSync(path.join(target, "Contents", entry)),
                )
              : fs.readFileSync(target);
            originalBytes ??= bytes;
            assert.deepEqual(bytes, originalBytes);
            if (outcome !== "recovery" || attempts.length === 1) throw failure;
            if (attempts.length === 2)
              throw staplerFailure(
                65,
                'CloudKit query for ticket failed due to "Record not found".',
              );
          }
          return mock.command(program, args, options);
        },
      });
      if (outcome === "recovery") {
        const report = await finalization;
        assert.equal(report.notarization.status, "Accepted");
        assert(fs.existsSync(path.join(f.release, "nightly-mac.yml")));
      } else {
        await assert.rejects(finalization, (error) => error === failure);
        for (const name of ["nightly-mac.yml", "harness-mac-verification.json"])
          assert(!fs.existsSync(path.join(f.release, name)));
        assert(!mock.calls.some((call) => call.args.includes("--artifact")));
      }
      assert.equal(attempts.length, outcome === "recovery" ? 3 : outcome === "exhaustion" ? 4 : 1);
      assert.equal(new Set(attempts).size, 1, "every attempt must validate the identical path");
      assert.deepEqual(
        waits,
        outcome === "recovery"
          ? [10000, 30000]
          : outcome === "exhaustion"
            ? [10000, 30000, 60000]
            : [],
      );
      assert.equal(mock.calls.filter((call) => call.program === "vp").length, 1);
      const submissions = mock.calls.filter((call) => call.args[0] === "notarytool");
      assert.equal(
        submissions.length,
        label === "Validate stapled app notarization" && outcome !== "recovery" ? 1 : 2,
      );
      assert.equal(new Set(submissions.map((call) => call.args[2])).size, submissions.length);
      const staples = mock.calls.filter((call) => call.args[1] === "staple");
      assert.equal(staples.length, submissions.length, "validation must not re-staple");
      if (label === "Validate stapled app inside final DMG" && outcome !== "recovery")
        assert.equal(mock.calls.filter((call) => call.args[0] === "detach").length, 2);
    });
  }
}

for (const [name, failure] of [
  ["bare EX_NOHOST", staplerFailure(68, "The validate action failed! Error 68.")],
  ["invalid signature", staplerFailure(65, "The code signature is invalid.")],
  ["missing file", staplerFailure(66, "The file could not be found.")],
  ["malformed arguments", staplerFailure(64, "Usage: stapler validate path")],
  ["TLS trust failure", staplerFailure(68, "Error Domain=NSURLErrorDomain Code=-1200")],
  ["unclassified URL error", staplerFailure(68, "Error Domain=NSURLErrorDomain Code=-1000")],
  ["wrong exit status", staplerFailure(65, "Error Domain=NSURLErrorDomain Code=-1005")],
  [
    "spawn error",
    staplerFailure(68, "Error Domain=NSURLErrorDomain Code=-1005", {
      error: new Error("spawn failed"),
    }),
  ],
]) {
  test(`validation does not retry ${name}`, async () => {
    let attempts = 0;
    const waits = [];
    await assert.rejects(
      validateAccepted(
        "accepted.dmg",
        { status: "Accepted" },
        "Validate fixture",
        () => {
          attempts++;
          throw failure;
        },
        async (ms) => waits.push(ms),
      ),
      (error) => error === failure,
    );
    assert.equal(attempts, 1);
    assert.deepEqual(waits, []);
  });
}

test("validation requires an Accepted receipt before invoking Apple", async () => {
  for (const receipt of [undefined, {}, { status: "Invalid" }, { status: "In Progress" }]) {
    await assert.rejects(
      validateAccepted("candidate.dmg", receipt, "Validate fixture", () =>
        assert.fail("must not run"),
      ),
      /Accepted notarization receipt/,
    );
  }
});

test("successful staple recovery still requires strict ticket validation before packaging", async (t) => {
  const f = fixture(t),
    mock = packagingMocks(f);
  let attempts = 0,
    validations = 0;
  await assert.rejects(
    finalizeMacRelease({
      harnessRoot: f.root,
      stageRoot: f.stageRoot,
      version: f.version,
      outputDir: f.release,
      env: f.env,
      platform: "darwin",
      packagingTools: mock.tools,
      wait: async () => {},
      runCommand: (program, args, options) => {
        if (program === "xcrun" && args[1] === "staple" && ++attempts === 1)
          throw Object.assign(new Error("Staple failed"), {
            result: {
              status: 68,
              stderr:
                'Error Domain=NSURLErrorDomain Code=-1005 "The network connection was lost."\n',
            },
          });
        if (program === "xcrun" && args[1] === "validate") {
          validations++;
          throw new Error("Stapled ticket validation failed");
        }
        return mock.command(program, args, options);
      },
    }),
    /ticket validation failed/,
  );
  assert.equal(attempts, 2);
  assert.equal(validations, 1, "must not retry an unclassified validation failure");
  assert(!mock.calls.some((call) => call.program === "archive"));
  assert(!fs.existsSync(path.join(f.release, "harness-mac-verification.json")));
});

test("rejected notarization cannot emit successful proof or updater metadata", async (t) => {
  const f = fixture(t);
  const mock = packagingMocks(f, "Invalid");
  const waits = [];
  await assert.rejects(
    finalizeMacRelease({
      harnessRoot: f.root,
      stageRoot: f.stageRoot,
      version: "0.3.4",
      outputDir: f.release,
      env: f.env,
      platform: "darwin",
      runCommand: mock.command,
      packagingTools: mock.tools,
      wait: async (ms) => waits.push(ms),
    }),
    /did not accept/,
  );
  assert.deepEqual(waits, []);
  assert(!mock.calls.some((call) => call.args[0] === "stapler"));
  assert(!fs.existsSync(path.join(f.release, "latest-mac.yml")));
  assert(!fs.existsSync(path.join(f.release, "harness-mac-verification.json")));
  assert(!mock.calls.some((call) => call.args.includes("--artifact")));
});

for (const failure of ["malformed configuration", "invalid signature"]) {
  test(`${failure} stops before notarization without retries or success metadata`, async (t) => {
    const f = fixture(t);
    const mock = packagingMocks(f);
    const configPath = path.join(f.root, "invalid-config.json");
    fs.writeFileSync(configPath, "{");
    const waits = [];
    await assert.rejects(
      finalizeMacRelease({
        harnessRoot: f.root,
        stageRoot: f.stageRoot,
        version: f.version,
        outputDir: f.release,
        env:
          failure === "malformed configuration"
            ? { DEVELOPER_ID_APPLICATION: f.env.DEVELOPER_ID_APPLICATION }
            : f.env,
        configPath,
        platform: "darwin",
        packagingTools: mock.tools,
        wait: async (ms) => waits.push(ms),
        runCommand: (program, args, options) => {
          if (program === "codesign" && args[0] === "--verify")
            throw new Error("The code signature is invalid.");
          return mock.command(program, args, options);
        },
      }),
      failure === "malformed configuration"
        ? /configuration is invalid JSON/
        : /signature is invalid/,
    );
    assert.deepEqual(waits, []);
    assert(!mock.calls.some((call) => call.args[0] === "notarytool"));
    for (const name of ["latest-mac.yml", "harness-mac-verification.json"])
      assert(!fs.existsSync(path.join(f.release, name)));
  });
}

for (const version of ["0.3.4", "0.3.4-nightly.20260912.42"]) {
  for (const failure of ["command", "binding"]) {
    test(`${version} ${failure} proof failure cannot emit updater or success metadata`, async (t) => {
      const f = fixture(t, version),
        mock = packagingMocks(f);
      await assert.rejects(
        finalizeMacRelease({
          harnessRoot: f.root,
          stageRoot: f.stageRoot,
          version,
          outputDir: f.release,
          env: f.env,
          platform: "darwin",
          packagingTools: mock.tools,
          verifyBoot: async () => ({ healthyForMs: 5000 }),
          runCommand: (program, args, options) => {
            if (program === process.execPath && args.includes("--artifact")) {
              if (failure === "command") throw new Error("fixture: proof command failed");
              const result = mock.command(program, args, options);
              const proofPath = path.join(f.release, "tritonai-plugin-composition-mac-arm64.json");
              const proof = JSON.parse(fs.readFileSync(proofPath, "utf8"));
              proof.artifacts[0].size += 1;
              fs.writeFileSync(proofPath, JSON.stringify(proof));
              return result;
            }
            return mock.command(program, args, options);
          },
        }),
        failure === "command" ? /proof command failed/ : /not bound to the exact/,
      );
      assert(!fs.existsSync(path.join(f.release, "latest-mac.yml")));
      assert(!fs.existsSync(path.join(f.release, "nightly-mac.yml")));
      assert(!fs.existsSync(path.join(f.release, "harness-mac-verification.json")));
    });
  }
}

test("signed payload validation failure stops before ZIP copying, notarization, or success proof", async (t) => {
  const f = fixture(t),
    mock = packagingMocks(f);
  await assert.rejects(
    finalizeMacRelease({
      harnessRoot: f.root,
      stageRoot: f.stageRoot,
      version: "0.3.4",
      outputDir: f.release,
      env: f.env,
      platform: "darwin",
      packagingTools: mock.tools,
      runCommand: (program, args, options) => {
        if (args[0] === "scripts/verify-macos-desktop-package.ts")
          throw new Error("fixture: native binary missing");
        return mock.command(program, args, options);
      },
    }),
    /native binary missing/,
  );
  assert(!mock.calls.some((call) => call.args[0] === "notarytool"));
  assert(!fs.existsSync(path.join(f.release, "TritonAI-Harness-0.3.4-arm64.zip")));
  assert(!fs.existsSync(path.join(f.release, "harness-mac-verification.json")));
});

test("finalization refuses a signing team that installs would not accept before signing", async (t) => {
  const f = fixture(t),
    mock = packagingMocks(f);
  await assert.rejects(
    finalizeMacRelease({
      harnessRoot: f.root,
      stageRoot: f.stageRoot,
      version: "0.3.4",
      outputDir: f.release,
      env: { ...f.env, DEVELOPER_ID_APPLICATION: "Developer ID Application: Other (ABCDE12345)" },
      platform: "darwin",
      packagingTools: mock.tools,
      runCommand: mock.command,
    }),
    /MAC_UPDATE_SIGNING_TEAM_IDS/,
  );
  assert(!mock.calls.some((call) => call.program === "vp"));
});

test("a signed app without the update requirement stops before notarization", async (t) => {
  const f = fixture(t),
    mock = packagingMocks(f);
  await assert.rejects(
    finalizeMacRelease({
      harnessRoot: f.root,
      stageRoot: f.stageRoot,
      version: "0.3.4",
      outputDir: f.release,
      env: f.env,
      platform: "darwin",
      packagingTools: mock.tools,
      runCommand: (program, args, options) => {
        if (program === "codesign" && args[1] === "--requirements")
          return {
            stdout:
              'designated => identifier "edu.ucsd.tritonai.harness" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = DTZW32QN7F\n',
          };
        return mock.command(program, args, options);
      },
    }),
    /does not accept updates from every team/,
  );
  assert(!mock.calls.some((call) => call.program === "xcrun" && call.args[0] === "notarytool"));
});

test("nightly finalization preserves product identity and writes only the nightly updater", async (t) => {
  const version = "0.3.4-nightly.20260912.42";
  const f = fixture(t, version);
  const mock = packagingMocks(f);
  const configPath = path.join(f.root, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ issuerId: "UNRELATED-TEAM" }));
  const report = await finalizeMacRelease({
    harnessRoot: f.root,
    stageRoot: f.stageRoot,
    version,
    outputDir: f.release,
    env: { ...f.env, APPLE_API_ISSUER: "" },
    configPath,
    platform: "darwin",
    runCommand: mock.command,
    packagingTools: mock.tools,
    verifyBoot: async ({ appPath }) => {
      assert.equal(path.basename(appPath), "TritonAI Harness (Nightly).app");
      return { healthyForMs: 5000 };
    },
  });
  assert.equal(report.version, version);
  const submissions = mock.calls.filter((call) => call.args[0] === "notarytool");
  assert.equal(submissions.length, 2);
  for (const { args } of submissions) {
    assert.equal(args[args.indexOf("--key-id") + 1], "KEY");
    assert(!args.includes("--issuer"));
  }
  assert.match(
    fs.readFileSync(path.join(f.release, "nightly-mac.yml"), "utf8"),
    /0\.3\.4-nightly\.20260912\.42/,
  );
  assert.equal(fs.existsSync(path.join(f.release, "latest-mac.yml")), false);
  assert.equal(fs.existsSync(path.join(f.release, "latest-ucsd-mac.yml")), false);
  assert(mock.calls.some((c) => c.args.includes("TritonAI Harness (Nightly)")));
  for (const invalid of ["0.3.4-nightly", "0.3.4-nightly.20260912", "0.3.4-rc.1"])
    assert.throws(() => macReleaseIdentity(invalid), /release version/);
});
