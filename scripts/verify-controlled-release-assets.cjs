const assert = require("node:assert/strict");
const { verifyDesktopAssets } = require("./verify-desktop-assets.cjs");
const { verifyMacosUpdateZip } = require("./verify-macos-update-zip.cjs");

function verifyControlledReleaseAssets(root, version) {
  assert(
    /^\d+\.\d+\.\d+(?:-(?!nightly)[0-9A-Za-z.-]+)?$/.test(version),
    "Nightly releases must use the nightly publication workflow.",
  );
  return verifyDesktopAssets(root, version, "latest").macZip;
}

module.exports = { verifyControlledReleaseAssets };
if (require.main === module) {
  const [root, version] = process.argv.slice(2);
  Promise.resolve()
    .then(() => verifyMacosUpdateZip(verifyControlledReleaseAssets(root, version)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
