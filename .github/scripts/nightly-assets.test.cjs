const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { validateNightlyAssets } = require("../../scripts/validate-nightly-assets.cjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nightly-assets-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const version = "0.3.4-nightly.20260912.1",
    sha = "a".repeat(40);
  const mac = `TritonAI-Harness-${version}-arm64`,
    win = `TritonAI-Harness-${version}-x64`;
  const linux = [
    `TritonAI-Harness-${version}-amd64.deb`,
    "TritonAI-Harness-Nightly-x86_64.AppImage",
  ];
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
    ["nightly-mac.yml", [`${mac}.zip`, `${mac}.dmg`]],
    ["nightly-linux.yml", linux],
    ["nightly.yml", [`${win}.exe`]],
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
  save("tritonai-plugin-composition-mac-arm64.json", {
    ...composition,
    artifacts: [artifacts[`${mac}.dmg`]],
  });
  save("tritonai-plugin-composition-win-x64.json", {
    ...composition,
    artifacts: [artifacts[`${win}.exe`]],
  });
  save("harness-win-verification.json", {
    version,
    sourceCommit: sha,
    packagedBoot: true,
    signingMode: "signed",
  });
  const report = {
    version,
    sourceCommit: sha,
    notarization: { status: "Accepted" },
    boot: {
      version,
      packaged: true,
      visibleWindow: true,
      rendererReady: true,
      isolatedUserData: true,
      healthyForMs: 5000,
    },
    artifacts: [artifacts[`${mac}.zip`], artifacts[`${mac}.dmg`]],
  };
  save("harness-mac-verification.json", report);
  return { root, version, sha, mac, win, report, save };
}

test("validates all desktop artifacts and rejects corruption", async (t) => {
  const f = fixture(t);
  const checksums = fs
    .readdirSync(f.root)
    .sort()
    .map((name) => {
      const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(f.root, name)));
      return `${hash.digest("hex")}  ${name}\n`;
    })
    .join("");
  assert.equal(await validateNightlyAssets(f.root, f.version, f.sha), checksums);
  const proof = "tritonai-plugin-composition-linux-x64.json";
  const original = JSON.parse(fs.readFileSync(path.join(f.root, proof)));
  f.save(proof, { ...original, packages: [] });
  await assert.rejects(
    () => validateNightlyAssets(f.root, f.version, f.sha),
    /compositions differ/,
  );
  f.save(proof, original);
  fs.appendFileSync(path.join(f.root, `${f.win}.exe`), "changed");
  await assert.rejects(() => validateNightlyAssets(f.root, f.version, f.sha));
});

test("rejects stable metadata, missing platforms, and failed notarization or boot", async (t) => {
  const f = fixture(t);
  await assert.rejects(() => validateNightlyAssets(f.root, "0.3.4", f.sha));
  await assert.rejects(() => validateNightlyAssets(f.root, f.version, "b".repeat(40)));
  f.report.notarization.status = "Invalid";
  f.save("harness-mac-verification.json", f.report);
  await assert.rejects(() => validateNightlyAssets(f.root, f.version, f.sha));
  f.report.notarization.status = "Accepted";
  f.report.boot.rendererReady = false;
  f.save("harness-mac-verification.json", f.report);
  await assert.rejects(() => validateNightlyAssets(f.root, f.version, f.sha));
  f.report.boot.rendererReady = true;
  f.save("harness-mac-verification.json", f.report);
  fs.writeFileSync(path.join(f.root, "latest.yml"), "stable");
  await assert.rejects(() => validateNightlyAssets(f.root, f.version, f.sha));
  fs.unlinkSync(path.join(f.root, "latest.yml"));
  fs.unlinkSync(path.join(f.root, `${f.win}.exe`));
  await assert.rejects(() => validateNightlyAssets(f.root, f.version, f.sha));
});

test("rejects an unsigned Windows nightly", async (t) => {
  const f = fixture(t);
  f.save("harness-win-verification.json", {
    version: f.version,
    sourceCommit: f.sha,
    packagedBoot: true,
    signingMode: "unsigned",
  });
  await assert.rejects(() => validateNightlyAssets(f.root, f.version, f.sha), /must be signed/);
});

test("rejects a Mac report that repeats one artifact and omits the other", async (t) => {
  const f = fixture(t);
  f.report.artifacts[0] = f.report.artifacts[1];
  f.save("harness-mac-verification.json", f.report);
  await assert.rejects(validateNightlyAssets(f.root, f.version, f.sha), /DMG and ZIP/);
});
