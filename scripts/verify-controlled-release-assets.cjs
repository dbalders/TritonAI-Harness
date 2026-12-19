const assert = require("node:assert/strict");
const { verifyDesktopAssets } = require("./lib/verify-desktop-assets.ts");
const { verifyMacosUpdateZip } = require("./verify-macos-update-zip.cjs");

async function verifyControlledReleaseAssets(root, version, options) {
  assert(
    /^\d+\.\d+\.\d+(?:-(?!nightly)[0-9A-Za-z.-]+)?$/.test(version),
    "Nightly releases must use the nightly publication workflow.",
  );
  return (await verifyDesktopAssets(root, version, "latest", options)).macZip;
}

module.exports = { verifyControlledReleaseAssets };
if (require.main === module) {
  const [root, version] = process.argv.slice(2);
  verifyControlledReleaseAssets(root, version)
    .then((zip) => verifyMacosUpdateZip(zip))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
