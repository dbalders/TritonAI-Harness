const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { verifyDesktopAssets } = require("./lib/verify-desktop-assets.ts");
const { NIGHTLY_TAG } = require("../.github/scripts/nightly-release.cjs");

async function validateNightlyAssets(root, version, sourceSha) {
  assert(NIGHTLY_TAG.test(`v${version}`), "Stable versions cannot pass the nightly asset gate.");
  assert(/^[a-f0-9]{40}$/.test(sourceSha), "An exact source commit is required.");
  const { checksums, windowsReport, macReport } = await verifyDesktopAssets(
    root,
    version,
    "nightly",
  );
  const windows = JSON.parse(windowsReport);
  assert.equal(windows.version, version);
  assert.equal(windows.sourceCommit, sourceSha);
  assert.equal(windows.packagedBoot, true);
  assert.equal(windows.signingMode, "signed", "Nightly Windows artifacts must be signed.");
  const report = JSON.parse(macReport);
  assert.equal(report.version, version);
  assert.equal(report.sourceCommit, sourceSha);
  assert.equal(report.notarization.status, "Accepted");
  for (const key of ["packaged", "visibleWindow", "rendererReady", "isolatedUserData"])
    assert.equal(report.boot[key], true);
  assert.equal(report.boot.version, version);
  assert(report.boot.healthyForMs >= 5000);
  return checksums;
}

module.exports = { validateNightlyAssets };
if (require.main === module) {
  const [root, version, sourceSha] = process.argv.slice(2);
  validateNightlyAssets(root, version, sourceSha)
    .then((checksums) => {
      fs.writeFileSync(path.join(root, "SHA256SUMS.txt"), checksums);
      console.log(
        "Verified exact nightly assets, checksums, updater metadata, plugin composition, and signed Mac boot proof.",
      );
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
