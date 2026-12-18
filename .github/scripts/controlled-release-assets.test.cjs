const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const { createRequire } = require("node:module");
const { parse } = createRequire(path.resolve("scripts/package.json"))("yaml");
const {
  verifyControlledReleaseAssets,
} = require("../../scripts/verify-controlled-release-assets.cjs");

for (const [version, channel, prerelease] of [
  ["1.2.3", "stable", "false"],
  ["1.2.3-rc.1", "stable", "true"],
  ["1.2.3-preview.1", "preview", "true"],
  ["v1.2.3-preview", "preview", "true"],
  ["1.2.3-nightly.20261017.1", null, null],
  ["1.2.3-nightly-invalid", null, null],
]) {
  test(
    `resolves ${version} before evaluating the announcement guard`,
    { skip: os.platform() === "win32" },
    (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-channel-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const output = path.join(root, "output");
      const workflow = parse(
        fs.readFileSync(path.resolve(".github/workflows/release.yml"), "utf8"),
      );
      const resolver = workflow.jobs.resolve_release.steps.find(
        (step) => step.id === "release_meta",
      );
      const result = cp.spawnSync("bash", ["-e", "-o", "pipefail", "-c", resolver.run], {
        encoding: "utf8",
        timeout: 5_000,
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: "workflow_dispatch",
          DISPATCH_VERSION: version,
          GITHUB_OUTPUT: output,
        },
      });
      if (channel === null) {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /Nightly/);
        return;
      }
      assert.equal(result.status, 0, result.stderr);
      const resolved = Object.fromEntries(
        fs
          .readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
      assert.equal(resolved.release_channel, channel);
      assert.equal(resolved.is_prerelease, prerelease);
      assert.equal(resolved.make_latest, prerelease === "false" ? "true" : "false");
      const announce = new Function(
        "github",
        "inputs",
        "needs",
        "always",
        "cancelled",
        `return (${workflow.jobs.announce_discord.if});`,
      );
      assert.equal(
        announce(
          { event_name: "workflow_dispatch" },
          { publish: true },
          {
            preflight: { result: "success", outputs: resolved },
            release: { result: "success" },
            finalize: { result: "success" },
          },
          () => true,
          () => false,
        ),
        channel !== "preview",
      );
    },
  );
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stable-assets-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const version = "0.3.4";
  const mac = `TritonAI-Harness-${version}-arm64`,
    win = `TritonAI-Harness-${version}-x64`;
  const linux = [`TritonAI-Harness-${version}-amd64.deb`, "TritonAI-Harness-x86_64.AppImage"];
  const artifacts = {};
  for (const name of [`${mac}.zip`, `${mac}.dmg`, `${win}.exe`, ...linux]) {
    const bytes = Buffer.from(name);
    fs.writeFileSync(path.join(root, name), bytes);
    if (!linux.includes(name)) fs.writeFileSync(path.join(root, `${name}.blockmap`), "blockmap");
    artifacts[name] = {
      fileName: name,
      size: bytes.length,
      sha512: crypto.createHash("sha512").update(bytes).digest("base64"),
    };
  }
  const save = (name, value) => fs.writeFileSync(path.join(root, name), JSON.stringify(value));
  for (const [name, names] of [
    ["latest-mac.yml", [`${mac}.zip`, `${mac}.dmg`]],
    ["latest-ucsd-mac.yml", [`${mac}.zip`, `${mac}.dmg`]],
    ["latest-linux.yml", linux],
    ["latest.yml", [`${win}.exe`]],
  ])
    save(name, {
      version,
      files: names.map((n) => ({ url: n, size: artifacts[n].size, sha512: artifacts[n].sha512 })),
      path: names[0],
      sha512: artifacts[names[0]].sha512,
    });
  const composition = { kind: "tritonai-harness-plugin-composition", packages: [{ id: "github" }] };
  save("tritonai-plugin-composition-linux-x64.json", {
    ...composition,
    artifacts: linux.map((name) => artifacts[name]),
  });
  for (const [platform, name] of [
    ["mac-arm64", `${mac}.dmg`],
    ["win-x64", `${win}.exe`],
  ])
    save(`tritonai-plugin-composition-${platform}.json`, {
      ...composition,
      artifacts: [artifacts[name]],
    });
  return { root, version, mac, win, save };
}

// regression: #236 fix(desktop): harden macOS updates and release validation
test("accepts complete Stable assets but blocks a corrupt updater ZIP", async (t) => {
  const f = fixture(t);
  assert.equal(
    await verifyControlledReleaseAssets(f.root, f.version),
    path.join(f.root, `${f.mac}.zip`),
  );
  fs.appendFileSync(path.join(f.root, `${f.mac}.zip`), "corrupt");
  await assert.rejects(() => verifyControlledReleaseAssets(f.root, f.version), /size differs/);
});
// regression: #236 fix(desktop): harden macOS updates and release validation
test("blocks corrupt or missing platform assets", async (t) => {
  const f = fixture(t);
  const image = path.join(f.root, "TritonAI-Harness-x86_64.AppImage");
  const bytes = fs.readFileSync(image);
  fs.writeFileSync(image, Buffer.alloc(bytes.length));
  await assert.rejects(() => verifyControlledReleaseAssets(f.root, f.version), /checksum differs/);
  fs.writeFileSync(image, bytes);
  fs.unlinkSync(path.join(f.root, `${f.win}.exe`));
  await assert.rejects(() => verifyControlledReleaseAssets(f.root, f.version));
});
test(
  "rejects a symlink in place of a release file",
  { skip: os.platform() === "win32" },
  async (t) => {
    const f = fixture(t);
    const name = path.join(f.root, `${f.mac}.zip.blockmap`);
    fs.unlinkSync(name);
    fs.symlinkSync(`${f.mac}.dmg.blockmap`, name);
    await assert.rejects(verifyControlledReleaseAssets(f.root, f.version), /regular release asset/);
  },
);
for (const staleAsset of [
  "nightly-mac.yml",
  "TritonAI-Harness-0.3.3-x64.exe",
  "unexpected-build-output.json",
]) {
  test(`blocks an additional draft asset: ${staleAsset}`, async (t) => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.root, staleAsset), "stale draft content");
    await assert.rejects(
      () => verifyControlledReleaseAssets(f.root, f.version),
      /exact expected set/,
    );
  });
}
// regression: #236 fix(desktop): harden macOS updates and release validation
test("blocks a feed pointing at another version or the Nightly track", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    () => verifyControlledReleaseAssets(f.root, "0.3.4-nightly.20260916.1"),
    /Nightly releases/,
  );
  const file = path.join(f.root, "latest-mac.yml");
  const manifest = JSON.parse(fs.readFileSync(file));
  manifest.version = "0.3.3";
  f.save("latest-mac.yml", manifest);
  await assert.rejects(() => verifyControlledReleaseAssets(f.root, f.version), /wrong version/);
});

test("accepts a pinned legacy bridge latest-mac.yml when it matches the committed pin byte-for-byte", async (t) => {
  const f = fixture(t);
  const pinContents = [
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
  // Keep the pin outside the verified release asset directory.
  const pinRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-pin-"));
  t.after(() => fs.rmSync(pinRoot, { recursive: true, force: true }));
  const committedPin = path.join(pinRoot, "macos-legacy-bridge-manifest.yml");
  fs.writeFileSync(committedPin, pinContents);
  fs.writeFileSync(path.join(f.root, "latest-mac.yml"), pinContents);
  assert.equal(
    await verifyControlledReleaseAssets(f.root, f.version, {
      legacyBridgeManifestPath: committedPin,
    }),
    path.join(f.root, `${f.mac}.zip`),
  );
  fs.writeFileSync(path.join(f.root, "latest-mac.yml"), `${pinContents}\n`);
  await assert.rejects(
    () =>
      verifyControlledReleaseAssets(f.root, f.version, {
        legacyBridgeManifestPath: committedPin,
      }),
    /byte-for-byte/,
  );
});

// regression: #260 fix(release): leave controlled builds as drafts by default
test("controlled releases publish only after an explicit manual opt-in", () => {
  const workflow = parse(fs.readFileSync(path.resolve(".github/workflows/release.yml"), "utf8"));
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.equal(workflow.concurrency.queue, "max");
  assert.equal(workflow.jobs.resolve_release.permissions.contents, "write");
  assert(workflow.jobs.resolve_release.steps.every((step) => !step.uses));
  assert.equal(workflow.jobs.preflight.permissions.contents, "read");
  assert.deepEqual(workflow.jobs.preflight.needs, ["resolve_release"]);
  assert.equal(workflow.jobs.preflight.steps[0].with["persist-credentials"], false);
  assert.equal(workflow.on.workflow_dispatch.inputs.publish.type, "boolean");
  assert.equal(workflow.on.workflow_dispatch.inputs.publish.default, false);
  const publish = workflow.jobs.release.steps.find(
    (step) => step.name === "Publish controlled release",
  );
  const draft = workflow.jobs.release.steps.find(
    (step) => step.name === "Report draft ready for testing",
  );
  const evaluate = (expression, eventName, input) => {
    const condition = expression.replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/g, "");
    return new Function(
      "github",
      "inputs",
      "needs",
      "failure",
      "cancelled",
      "always",
      `return (${condition});`,
    )(
      { event_name: eventName },
      input === undefined ? {} : { publish: input },
      {
        preflight: { result: "success", outputs: { release_channel: "stable" } },
        release: { result: "success" },
        finalize: { result: "success" },
      },
      () => false,
      () => false,
      () => true,
    );
  };
  for (const [eventName, input, expected] of [
    ["push", undefined, false],
    ["push", true, false],
    ["workflow_dispatch", undefined, false],
    ["workflow_dispatch", false, false],
    ["workflow_dispatch", true, true],
  ]) {
    for (const condition of [
      workflow.jobs.release.steps.find((step) => step.id === "app_token").if,
      publish.if,
      workflow.jobs.finalize.if,
      workflow.jobs.announce_discord.if,
    ]) {
      assert.equal(
        evaluate(condition, eventName, input),
        expected,
        `${eventName}/${input}: ${condition}`,
      );
    }
    assert.equal(evaluate(draft.if, eventName, input), !expected);
  }
  // Draft mode must still verify the actual downloaded release bytes.
  const verify = workflow.jobs.release.steps.find(
    (step) => step.name === "Verify final controlled release assets",
  );
  assert.equal(verify.if, undefined);
});
