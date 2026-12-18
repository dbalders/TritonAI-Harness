const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("yaml");

// AppImage embeds its block map. The Debian updater downloads the whole package.
function verifyDesktopAssets(root, version, channel) {
  const mac = `TritonAI-Harness-${version}-arm64`;
  const win = `TritonAI-Harness-${version}-x64`;
  const linux = [
    `TritonAI-Harness-${version}-amd64.deb`,
    channel === "nightly"
      ? "TritonAI-Harness-Nightly-x86_64.AppImage"
      : "TritonAI-Harness-x86_64.AppImage",
  ];
  const expectedAssets = [
    ...[`${mac}.dmg`, `${mac}.zip`, `${win}.exe`].flatMap((name) => [name, `${name}.blockmap`]),
    `${channel}-mac.yml`,
    `${channel}.yml`,
    "tritonai-plugin-composition-mac-arm64.json",
    "tritonai-plugin-composition-win-x64.json",
    ...linux,
    ...(channel === "nightly"
      ? ["harness-mac-verification.json", "harness-win-verification.json"]
      : []),
    `${channel}-linux.yml`,
    "tritonai-plugin-composition-linux-x64.json",
  ].sort();
  assert.deepEqual(
    fs.readdirSync(root).sort(),
    expectedAssets,
    "Release assets must match the exact expected set.",
  );
  const read = (name) => {
    assert.equal(path.basename(name), name, "Release assets must be flat file names.");
    assert(expectedAssets.includes(name), "Unexpected release asset name.");
    const file = path.join(root, name);
    assert(fs.lstatSync(file).isFile(), `Missing regular release asset: ${name}`);
    const bytes = fs.readFileSync(file);
    assert(bytes.length > 0, `Empty release asset: ${name}`);
    return bytes;
  };
  const verifyArtifact = (artifact) => {
    const bytes = read(artifact.fileName);
    assert.equal(artifact.size, bytes.length, "Release artifact size differs from metadata.");
    assert.equal(
      artifact.sha512,
      crypto.createHash("sha512").update(bytes).digest("base64"),
      "Release artifact checksum differs from metadata.",
    );
  };
  for (const [file, names] of [
    [`${channel}-mac.yml`, [`${mac}.dmg`, `${mac}.zip`]],
    [`${channel}.yml`, [`${win}.exe`]],
    [`${channel}-linux.yml`, linux],
  ]) {
    const manifest = parse(read(file).toString("utf8"));
    assert.equal(manifest.version, version, "Updater manifest has the wrong version.");
    assert.deepEqual(
      manifest.files.map((entry) => entry.url).sort(),
      names.toSorted(),
      "Updater manifest does not reference the required release artifacts.",
    );
    for (const entry of manifest.files) verifyArtifact({ ...entry, fileName: entry.url });
    assert(names.includes(manifest.path));
    assert.equal(
      manifest.sha512,
      crypto.createHash("sha512").update(read(manifest.path)).digest("base64"),
    );
  }
  for (const name of expectedAssets) {
    if (name.endsWith(".blockmap")) read(name);
  }
  let sharedComposition;
  for (const [file, names] of [
    ["tritonai-plugin-composition-mac-arm64.json", [`${mac}.dmg`]],
    ["tritonai-plugin-composition-win-x64.json", [`${win}.exe`]],
    ["tritonai-plugin-composition-linux-x64.json", linux],
  ]) {
    const { artifacts, ...composition } = JSON.parse(read(file));
    assert.equal(composition.kind, "tritonai-harness-plugin-composition");
    assert.deepEqual(
      artifacts.map((artifact) => artifact.fileName),
      names,
    );
    artifacts.forEach(verifyArtifact);
    sharedComposition ??= composition;
    assert.deepEqual(composition, sharedComposition, "Platform plugin compositions differ.");
  }
  return { expectedAssets, read, verifyArtifact, macZip: path.join(root, `${mac}.zip`) };
}

module.exports = { verifyDesktopAssets };
