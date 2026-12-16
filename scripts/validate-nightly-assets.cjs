const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { verifyDesktopAssets } = require("./verify-desktop-assets.cjs");
const { NIGHTLY_TAG } = require("../.github/scripts/nightly-release.cjs");

function validateNightlyAssets(root, version, sourceSha) {
  assert(NIGHTLY_TAG.test(`v${version}`), "Stable versions cannot pass the nightly asset gate.");
  assert(/^[a-f0-9]{40}$/.test(sourceSha), "An exact source commit is required.");
  const { expectedAssets, read, verifyArtifact } = verifyDesktopAssets(root, version, "nightly");
  const windows = JSON.parse(read("harness-win-verification.json"));
  assert.equal(windows.version, version);
  assert.equal(windows.sourceCommit, sourceSha);
  assert.equal(windows.packagedBoot, true);
  assert.equal(windows.signingMode, "signed", "Nightly Windows artifacts must be signed.");
  const report = JSON.parse(read("harness-mac-verification.json"));
  assert.equal(report.version, version);
  assert.equal(report.sourceCommit, sourceSha);
  assert.equal(report.notarization.status, "Accepted");
  for (const key of ["packaged", "visibleWindow", "rendererReady", "isolatedUserData"])
    assert.equal(report.boot[key], true);
  assert.equal(report.boot.version, version);
  assert(report.boot.healthyForMs >= 5000);
  assert.equal(report.artifacts.length, 2);
  report.artifacts.forEach(verifyArtifact);
  const checksums =
    expectedAssets
      .map((name) => `${crypto.createHash("sha256").update(read(name)).digest("hex")}  ${name}`)
      .join("\n") + "\n";
  return checksums;
}

module.exports = { validateNightlyAssets };
if (require.main === module) {
  const [root, version, sourceSha] = process.argv.slice(2);
  const checksums = validateNightlyAssets(root, version, sourceSha);
  fs.writeFileSync(path.join(root, "SHA256SUMS.txt"), checksums);
  console.log(
    "Verified exact nightly assets, checksums, updater metadata, plugin composition, and signed Mac boot proof.",
  );
}
