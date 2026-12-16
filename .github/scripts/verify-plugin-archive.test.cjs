const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const {
  findPluginPackageRoots,
  verifyPluginArchive: verifyArchiveAtRoot,
} = require("./managed-plugins/verify-plugin-archive.cjs");

const desktopRequire = createRequire(path.resolve(__dirname, "../../apps/desktop/package.json"));
const builderRequire = createRequire(
  createRequire(desktopRequire.resolve("electron-builder/package.json")).resolve(
    "app-builder-lib/package.json",
  ),
);

const asar = builderRequire("@electron/asar");
const expectedRoot = "apps/server/dist/production-integrations/packages";

const verifyPluginArchive = (archive, asarModule, composition) =>
  verifyArchiveAtRoot(archive, asarModule, composition, expectedRoot);

async function fixture(t, modify = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-payload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const plugins = path.join(source, "apps/server/dist/production-integrations");
  const pkgRoot = path.join(plugins, "packages/github");
  fs.mkdirSync(path.join(pkgRoot, ".tritonai-plugin"), { recursive: true });
  fs.writeFileSync(
    path.join(pkgRoot, ".tritonai-plugin/plugin.json"),
    JSON.stringify({ id: "github", version: "1.0.0" }),
  );
  fs.writeFileSync(
    path.join(pkgRoot, "package.json"),
    JSON.stringify({ name: "@tritonai/plugin-github", version: "1.0.0" }),
  );
  const composition = {
    version: 2,
    kind: "tritonai-harness-plugin-composition",
    source: {
      repository: "https://github.com/dbalders/TritonAI-Plugins.git",
      ref: "a".repeat(40),
      commit: "a".repeat(40),
    },
    packages: [{ id: "github", name: "@tritonai/plugin-github", version: "1.0.0" }],
  };
  modify(plugins, source, composition);
  const archive = path.join(root, "payload.asar");
  await asar.createPackage(source, archive);
  return { archive, composition, root };
}

test("current Harness ASAR packages verify against the external manifest without embedding it", async (t) => {
  const { archive, composition } = await fixture(t, (_plugins, source) =>
    fs.writeFileSync(path.join(source, "résumé.txt"), "unrelated app resource"),
  );
  assert.deepEqual(findPluginPackageRoots(archive, asar), [
    "apps/server/dist/production-integrations/packages",
  ]);
  assert.deepEqual(verifyPluginArchive(archive, asar, composition), {
    files: 2,
    pluginIds: ["github"],
  });
});

test("verifies sealed SDK artifacts alongside legacy packages", async (t) => {
  const { archive, composition } = await fixture(t, (plugins, _source, value) => {
    const sdkRoot = path.join(plugins, "packages/lucid");
    fs.mkdirSync(path.join(sdkRoot, ".tritonai-plugin"), { recursive: true });
    fs.mkdirSync(path.join(sdkRoot, "skills/lucid-diagrams"), { recursive: true });
    fs.writeFileSync(
      path.join(sdkRoot, ".tritonai-plugin/plugin.json"),
      JSON.stringify({ id: "lucid", version: "1.0.0", skills: [{ name: "lucid-diagrams" }] }),
    );
    fs.writeFileSync(path.join(sdkRoot, "skills/lucid-diagrams/SKILL.md"), "# Lucid");
    fs.writeFileSync(path.join(sdkRoot, "artifact.json"), JSON.stringify({ artifactVersion: 1 }));
    fs.writeFileSync(
      path.join(sdkRoot, "plugin.mjs"),
      "export function createIntegrationProvider() {}",
    );
    value.packages.push({ id: "lucid", name: "@tritonai/plugin-lucid", version: "1.0.0" });
  });
  assert.deepEqual(verifyPluginArchive(archive, asar, composition), {
    files: 6,
    pluginIds: ["github", "lucid"],
  });

  const missingSdkSkill = await fixture(t, (plugins, _source, value) => {
    const sdkRoot = path.join(plugins, "packages/lucid");
    fs.mkdirSync(path.join(sdkRoot, ".tritonai-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(sdkRoot, ".tritonai-plugin/plugin.json"),
      JSON.stringify({ id: "lucid", version: "1.0.0", skills: [{ name: "lucid-diagrams" }] }),
    );
    fs.writeFileSync(path.join(sdkRoot, "artifact.json"), JSON.stringify({ artifactVersion: 1 }));
    fs.writeFileSync(
      path.join(sdkRoot, "plugin.mjs"),
      "export function createIntegrationProvider() {}",
    );
    value.packages.push({ id: "lucid", name: "@tritonai/plugin-lucid", version: "1.0.0" });
  });
  assert.throws(
    () => verifyPluginArchive(missingSdkSkill.archive, asar, missingSdkSkill.composition),
    /Missing packaged plugin lucid skill lucid-diagrams/,
  );
});

test("frozen compositions from either repository owner verify; other owners do not", async (t) => {
  for (const repository of [
    "https://github.com/dbalders/TritonAI-Plugins.git",
    "https://github.com/UCSD/TritonAI-Plugins.git",
  ]) {
    const { archive, composition } = await fixture(t, (_plugins, _source, value) => {
      value.source.repository = repository;
    });
    assert.deepEqual(verifyPluginArchive(archive, asar, composition).pluginIds, ["github"]);
  }
  for (const repository of [
    "https://github.com/someone/TritonAI-Plugins.git",
    "https://github.com/ucsd/TritonAI-Plugins.git",
    "https://github.com/UCSD/TritonAI-Plugins",
  ]) {
    const { archive, composition } = await fixture(t, (_plugins, _source, value) => {
      value.source.repository = repository;
    });
    assert.throws(() => verifyPluginArchive(archive, asar, composition), /Invalid frozen plugin/);
  }
});

test("optional embedded manifest is accepted only when it matches the frozen composition", async (t) => {
  const matching = await fixture(t, (plugins, _source, composition) =>
    fs.writeFileSync(path.join(plugins, "manifest.json"), JSON.stringify(composition)),
  );
  assert.equal(verifyPluginArchive(matching.archive, asar, matching.composition).files, 2);
  const mismatched = await fixture(t, (plugins) =>
    fs.writeFileSync(path.join(plugins, "manifest.json"), "{}"),
  );
  assert.throws(
    () => verifyPluginArchive(mismatched.archive, asar, mismatched.composition),
    /manifest differs/,
  );
  const linked = await fixture(t, (plugins, source, composition) => {
    fs.writeFileSync(path.join(source, "proof.json"), JSON.stringify(composition));
    fs.symlinkSync("../../../../proof.json", path.join(plugins, "manifest.json"));
  });
  assert.throws(
    () => verifyPluginArchive(linked.archive, asar, linked.composition),
    /not regular|symbolic link/,
  );
});

test("actual ASAR rejects manifest version drift, symlinks, missing markers, and extra packages", async (t) => {
  const drifted = await fixture(t, (plugins) =>
    fs.writeFileSync(
      path.join(plugins, "packages/github/.tritonai-plugin/plugin.json"),
      JSON.stringify({ id: "github", version: "9.9.9" }),
    ),
  );
  assert.throws(
    () => verifyPluginArchive(drifted.archive, asar, drifted.composition),
    /manifest differs/,
  );

  const symlinked = await fixture(t, (plugins) => {
    const original = path.join(plugins, "packages/github/package.json");
    const target = path.join(plugins, "shared.json");
    fs.renameSync(original, target);
    fs.symlinkSync("../../shared.json", original);
  });
  assert.throws(
    () => verifyPluginArchive(symlinked.archive, asar, symlinked.composition),
    /symbolic link|not regular/,
  );

  const missing = await fixture(t, (plugins) =>
    fs.rmSync(path.join(plugins, "packages/github/package.json")),
  );
  assert.throws(
    () => verifyPluginArchive(missing.archive, asar, missing.composition),
    /Missing packaged plugin github package\.json/,
  );

  const missingEntrypoint = await fixture(t, (plugins) => {
    fs.writeFileSync(
      path.join(plugins, "packages/github/.tritonai-plugin/plugin.json"),
      JSON.stringify({ id: "github", version: "1.0.0", tools: [{ name: "github.read" }] }),
    );
  });
  assert.throws(
    () => verifyPluginArchive(missingEntrypoint.archive, asar, missingEntrypoint.composition),
    /Missing packaged plugin github entrypoint/,
  );

  const missingSkill = await fixture(t, (plugins) => {
    fs.writeFileSync(
      path.join(plugins, "packages/github/.tritonai-plugin/plugin.json"),
      JSON.stringify({ id: "github", version: "1.0.0", skills: [{ name: "github-issues" }] }),
    );
  });
  assert.throws(
    () => verifyPluginArchive(missingSkill.archive, asar, missingSkill.composition),
    /Missing packaged plugin github skill github-issues/,
  );

  for (const name of ["packages/unselected", "unlisted"]) {
    const extra = await fixture(t, (plugins) =>
      fs.mkdirSync(path.join(plugins, name), { recursive: true }),
    );
    assert.throws(
      () => verifyPluginArchive(extra.archive, asar, extra.composition),
      /Unexpected packaged/,
    );
  }
});

test("actual ASAR requires one complete package root and regular ancestor directories", async (t) => {
  const duplicate = await fixture(t, (plugins, source) =>
    fs.cpSync(plugins, path.join(source, "duplicate/production-integrations"), { recursive: true }),
  );
  assert.throws(
    () => verifyPluginArchive(duplicate.archive, asar, duplicate.composition),
    /exactly one.*root/,
  );
  const misplaced = await fixture(t, (plugins) =>
    fs.renameSync(path.join(plugins, "packages"), path.join(plugins, "wrong-root")),
  );
  assert.throws(
    () => verifyPluginArchive(misplaced.archive, asar, misplaced.composition),
    /Unexpected packaged|Missing packaged plugin directory/,
  );
  const linked = await fixture(t, (plugins, source) => {
    fs.renameSync(path.join(plugins, "packages"), path.join(source, "aliased-packages"));
    fs.symlinkSync("../../../../aliased-packages", path.join(plugins, "packages"));
  });
  assert.throws(
    () => verifyPluginArchive(linked.archive, asar, linked.composition),
    /symbolic link|not regular|Missing packaged plugin directory/,
  );
  const noRoot = await fixture(t, (plugins) => fs.rmSync(plugins, { recursive: true }));
  assert.throws(
    () => verifyPluginArchive(noRoot.archive, asar, noRoot.composition),
    /exactly one.*root/,
  );
});

test("identical plugin bytes relocated outside the runtime path cannot pass verification", async (t) => {
  const relocated = await fixture(t, (plugins, source) => {
    fs.mkdirSync(path.join(source, "wrong"));
    fs.renameSync(plugins, path.join(source, "wrong/production-integrations"));
  });
  assert.deepEqual(findPluginPackageRoots(relocated.archive, asar), [
    "wrong/production-integrations/packages",
  ]);
  assert.throws(
    () => verifyPluginArchive(relocated.archive, asar, relocated.composition),
    /outside the expected runtime root/,
  );
  const canonical = await fixture(t);
  assert.throws(
    () => verifyArchiveAtRoot(canonical.archive, asar, canonical.composition),
    /explicit safe.*runtime root/,
  );
});

test("frozen composition rejects duplicate packages and invalid metadata", async (t) => {
  const { archive, composition } = await fixture(t);
  const duplicate = structuredClone(composition);
  duplicate.packages.push(duplicate.packages[0]);
  assert.throws(() => verifyPluginArchive(archive, asar, duplicate), /duplicate packages/);
  assert.throws(
    () => verifyPluginArchive(archive, asar, { packages: composition.packages }),
    /Invalid frozen plugin/,
  );
});

test("malformed and duplicate ASAR inventory paths cannot alias the expected root", async (t) => {
  const { archive, composition } = await fixture(t);
  for (const extra of [
    "/apps/server/dist/../production-integrations/packages",
    "//production-integrations/packages",
    "/apps/server/dist/production-integrations/packages",
  ]) {
    const malformed = { ...asar, listPackage: (file) => [...asar.listPackage(file), extra] };
    assert.throws(
      () => verifyPluginArchive(archive, malformed, composition),
      /unsafe or duplicate paths/,
    );
  }
});
