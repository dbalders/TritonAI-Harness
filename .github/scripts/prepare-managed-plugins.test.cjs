"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const {
  assertCanonicalPluginRepository,
  CANONICAL_PLUGIN_REPOSITORY_URL,
} = require("./managed-plugins/plugin-provenance.cjs");
const {
  validateManagedPluginBundleManifest,
} = require("./managed-plugins/plugin-bundle-manifest.cjs");
const {
  assertCatalogComposition,
  readManagedPluginCatalog,
  validateManagedPluginCatalog,
} = require("./managed-plugins/plugin-catalog.cjs");
const {
  assertRemoteRefResolvesToCommit,
  createLocalCandidatePluginCatalog,
  markLocalReleaseCandidate,
  materializeSelectedPluginTrees,
  parseArguments,
  parseSelectedPluginIds,
  readPluginCatalogSelection,
  readPluginSourceEnvironment,
  selectPluginSourceInput,
  stagePluginsFromSource,
  validatePluginManifest,
  validateSourceInput,
} = require("./prepare-managed-plugins.cjs");

const COMMIT = "a".repeat(40);
const managedPluginCatalogPath = path.resolve(
  __dirname,
  "../../config/managed-plugin-catalog.json",
);
const nightlyPluginCatalogPath = path.resolve(
  __dirname,
  "../../config/managed-plugin-catalog.nightly.json",
);

function assertLocalCandidateCatalogSelection() {
  withTempRoot("tritonai-local-candidate-catalog-", (tempRoot) => {
    const sourceRoot = path.join(tempRoot, "source");
    const vendorDir = path.join(tempRoot, "vendor", "plugins");
    const catalogPath = path.join(tempRoot, "candidate-plugins.json");
    writeSkillPlugin(sourceRoot, "alpha-reader", "1.2.3");
    const composition = stagePluginsFromSource({
      sourceRoot,
      vendorDir,
      selectedIds: ["alpha-reader"],
      source: { ...sourceIdentity(), ref: COMMIT },
    });
    const candidateCatalog = createLocalCandidatePluginCatalog(composition);
    assertCatalogComposition(candidateCatalog, composition);
    fs.writeFileSync(catalogPath, `${JSON.stringify(candidateCatalog)}\n`);
    const production = { production: true };
    const env = {
      TRITONAI_LOCAL_RELEASE_CANDIDATE: "1",
      TRITONAI_PLUGIN_CATALOG_PATH: catalogPath,
      TRITONAI_PLUGINS_SOURCE: sourceRoot,
    };
    const selection = readPluginCatalogSelection(env, production);
    assert.strictEqual(selection.localCandidate, true);
    assert.deepStrictEqual(selection.catalog, candidateCatalog);
    assert.strictEqual(
      selection.catalogSha256,
      crypto.createHash("sha256").update(fs.readFileSync(catalogPath)).digest("hex"),
    );
    const input = selectPluginSourceInput(
      readPluginSourceEnvironment(env),
      { ...production, localCandidate: selection.localCandidate },
      selection.catalog,
    );
    assert.strictEqual(input.ref, COMMIT);
    assert.strictEqual(input.commit, COMMIT);
    assert.strictEqual(input.localSource, sourceRoot);
    assert.deepStrictEqual(input.selectedIds, ["alpha-reader"]);
    for (const override of [
      { TRITONAI_PLUGINS_REF: "refs/heads/main" },
      { TRITONAI_PLUGINS_COMMIT: "b".repeat(40) },
      { TRITONAI_PLUGIN_IDS: "zeta-reader" },
    ]) {
      assert.throws(
        () =>
          selectPluginSourceInput(
            readPluginSourceEnvironment({ ...env, ...override }),
            { ...production, localCandidate: true },
            selection.catalog,
          ),
        /source overrides must be unset/,
      );
    }
    for (const invalidEnv of [
      { TRITONAI_PLUGIN_CATALOG_PATH: catalogPath },
      { TRITONAI_LOCAL_RELEASE_CANDIDATE: "1" },
      { ...env, TRITONAI_LOCAL_RELEASE_CANDIDATE: "true" },
    ]) {
      assert.throws(
        () => readPluginCatalogSelection(invalidEnv, production),
        /requires --production/,
      );
    }
    assert.throws(
      () => readPluginCatalogSelection(env, { production: false }),
      /requires --production/,
    );
    assert.throws(
      () =>
        readPluginCatalogSelection(
          { ...env, TRITONAI_PLUGIN_CATALOG_PATH: "candidate.json" },
          production,
        ),
      /absolute path/,
    );
    assert.throws(
      () =>
        readPluginCatalogSelection(
          { ...env, TRITONAI_PLUGIN_CATALOG_PATH: managedPluginCatalogPath },
          production,
        ),
      /separate from the reviewed/,
    );
    const link = path.join(tempRoot, "catalog-link.json");
    fs.symlinkSync(catalogPath, link);
    assert.throws(
      () => readPluginCatalogSelection({ ...env, TRITONAI_PLUGIN_CATALOG_PATH: link }, production),
      /regular file/,
    );
    const markerPath = markLocalReleaseCandidate(selection, tempRoot);
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    assert.deepStrictEqual(marker.pluginCatalog, {
      path: catalogPath,
      sha256: selection.catalogSha256,
    });
    assert.throws(
      () =>
        readPluginCatalogSelection(
          { ...env, TRITONAI_PLUGIN_CATALOG_PATH: nightlyPluginCatalogPath },
          production,
        ),
      /separate from the reviewed/,
    );
    assert.throws(
      () => readPluginCatalogSelection(env, { production: true, nightly: true }),
      /cannot be combined with --nightly/,
    );
    assert.strictEqual(readPluginCatalogSelection({}, production).localCandidate, false);
    assert.strictEqual(
      readPluginCatalogSelection({}, production).catalogPath,
      managedPluginCatalogPath,
    );
    assert.strictEqual(
      readPluginCatalogSelection({}, { production: true, nightly: true }).catalogPath,
      nightlyPluginCatalogPath,
    );
  });
}

function assertReleaseModeSelection() {
  const catalog = syntheticCatalog();
  assert.deepStrictEqual(parseArguments([]), {
    production: false,
    nightly: false,
    followRef: false,
  });
  assert.deepStrictEqual(parseArguments(["--production"]), {
    production: true,
    nightly: false,
    followRef: false,
  });
  assert.deepStrictEqual(parseArguments(["--production", "--nightly"]), {
    production: true,
    nightly: true,
    followRef: false,
  });
  assert.deepStrictEqual(parseArguments(["--production", "--nightly", "--follow-ref"]), {
    production: true,
    nightly: true,
    followRef: true,
  });
  assert.throws(() => parseArguments(["--nightly"]), /requires --production/);
  assert.throws(() => parseArguments(["--follow-ref"]), /requires --production --nightly/);
  assert.throws(
    () => parseArguments(["--production", "--follow-ref"]),
    /requires --production --nightly/,
  );
  assert.throws(() => parseArguments(["--production", "--nightly", "--nightly"]), /only once/);
  assert.throws(() => parseArguments(["--production", "--production"]), /only once/);
  assert.throws(() => parseArguments(["--latest"]), /Unsupported/);

  const emptyInput = readPluginSourceEnvironment({});
  const pinnedProduction = selectPluginSourceInput(emptyInput, { production: true }, catalog);
  assert.strictEqual(pinnedProduction.ref, catalog.source.commit);
  assert.strictEqual(pinnedProduction.commit, catalog.source.commit);
  assert.deepStrictEqual(pinnedProduction.selectedIds, catalog.plugins);

  let resolverCalls = 0;
  const followed = selectPluginSourceInput(
    emptyInput,
    { production: true, nightly: true, followRef: true },
    catalog,
    (repository, ref) => {
      resolverCalls += 1;
      assert.strictEqual(repository, CANONICAL_PLUGIN_REPOSITORY_URL);
      assert.strictEqual(ref, "refs/heads/main");
      return "c".repeat(40);
    },
  );
  assert.strictEqual(resolverCalls, 1);
  assert.strictEqual(followed.ref, "refs/heads/main");
  assert.strictEqual(followed.commit, "c".repeat(40));
  assert.deepStrictEqual(followed.selectedIds, catalog.plugins);

  const stableCatalogWithoutBranch = validateManagedPluginCatalog({
    ...catalog,
    source: { repository: catalog.source.repository, commit: catalog.source.commit },
  });
  assert.throws(
    () =>
      selectPluginSourceInput(
        emptyInput,
        { production: true, nightly: true, followRef: true },
        stableCatalogWithoutBranch,
      ),
    /refs\/heads\/\*/,
  );

  const explicit = readPluginSourceEnvironment({
    TRITONAI_PLUGINS_REF: "refs/tags/v1.2.3",
    TRITONAI_PLUGINS_COMMIT: "d".repeat(40),
    TRITONAI_PLUGIN_IDS: "zeta-reader",
  });
  assert.throws(
    () => selectPluginSourceInput(explicit, { production: true }, catalog),
    /source overrides must be unset/,
  );
}

function assertReviewedPluginCatalog() {
  const nightlyCatalog = readManagedPluginCatalog(nightlyPluginCatalogPath);
  assert.strictEqual(validateManagedPluginCatalog(nightlyCatalog), nightlyCatalog);
  assert.strictEqual(nightlyCatalog.source.ref, "refs/heads/main");
  assert(nightlyCatalog.plugins.includes("tableau"));

  const catalog = readManagedPluginCatalog(managedPluginCatalogPath);
  assert.strictEqual(validateManagedPluginCatalog(catalog), catalog);
  assert.strictEqual(catalog.source.ref, undefined);
  assert(!catalog.plugins.includes("tableau"));

  const composition = {
    version: 2,
    kind: "tritonai-harness-plugin-composition",
    source: { ...catalog.source, ref: catalog.source.commit },
    packages: catalog.plugins.map((pluginId) => ({
      id: pluginId,
      name: `@tritonai/plugin-${pluginId}`,
      version: "1.0.0",
    })),
  };
  assert.strictEqual(assertCatalogComposition(catalog, composition), composition);

  const nightlyFollowed = {
    version: 2,
    kind: "tritonai-harness-plugin-composition",
    source: {
      repository: nightlyCatalog.source.repository,
      ref: "refs/heads/main",
      commit: "f".repeat(40),
    },
    packages: nightlyCatalog.plugins.map((pluginId) => ({
      id: pluginId,
      name: `@tritonai/plugin-${pluginId}`,
      version: "1.0.0",
    })),
  };
  assert.strictEqual(
    assertCatalogComposition(nightlyCatalog, nightlyFollowed, { followRef: true }),
    nightlyFollowed,
  );
  assert.throws(
    () => assertCatalogComposition(nightlyCatalog, nightlyFollowed),
    /approved catalog source/,
  );

  const ucsdCatalog = {
    ...catalog,
    source: { ...catalog.source, repository: "https://github.com/UCSD/TritonAI-Plugins.git" },
  };
  assert.strictEqual(assertCatalogComposition(ucsdCatalog, composition), composition);
  assert.throws(
    () =>
      assertCatalogComposition(catalog, {
        ...composition,
        source: {
          ...composition.source,
          repository: "https://github.com/someone/TritonAI-Plugins.git",
        },
      }),
    /approved catalog source/,
  );
  assert.throws(
    () =>
      assertCatalogComposition(catalog, {
        ...composition,
        packages: composition.packages.map((plugin, index) =>
          index === 0 ? { ...plugin, id: "unexpected-plugin" } : plugin,
        ),
      }),
    /approved catalog selection/,
  );
  assert.throws(
    () => validateManagedPluginCatalog({ ...catalog, unexpected: true }),
    /unsupported fields/,
  );
  assert.throws(
    () =>
      validateManagedPluginCatalog({
        ...catalog,
        plugins: [...catalog.plugins].reverse(),
      }),
    /sorted stable ids/,
  );
}

function assertCanonicalProvenance() {
  for (const repository of [
    CANONICAL_PLUGIN_REPOSITORY_URL,
    "ssh://git@github.com/dbalders/TritonAI-Plugins.git",
    "git@github.com:dbalders/TritonAI-Plugins.git",
  ]) {
    assert.strictEqual(assertCanonicalPluginRepository(repository), "dbalders/TritonAI-Plugins");
  }
  for (const repository of [
    "https://github.com/UCSD/TritonAI-Plugins.git",
    "https://github.com/ucsd/TritonAI-Plugins",
    "git@github.com:UCSD/TritonAI-Plugins.git",
  ]) {
    assert.strictEqual(assertCanonicalPluginRepository(repository), "UCSD/TritonAI-Plugins");
  }
  for (const repository of [
    "https://github.com/UCSD-evil/TritonAI-Plugins.git",
    "https://github.com/UCSD/TritonAI-Plugins-fork.git",
    "https://github.com/someone/TritonAI-Plugins.git",
    "https://github.com/dbalders/TritonAI-Plugin.git",
    "https://github.com.evil.example/dbalders/TritonAI-Plugins.git",
    "https://gitlab.com/dbalders/TritonAI-Plugins.git",
    "file:///tmp/TritonAI-Plugins",
    "/tmp/TritonAI-Plugins",
  ]) {
    assert.throws(
      () => assertCanonicalPluginRepository(repository),
      /not accepted as managed plugin provenance/,
    );
  }
  assert.throws(
    () =>
      assertCanonicalPluginRepository(
        "https://secret@github.com/dbalders/TritonAI-Plugins.git?token=private",
      ),
    (error) => !error.message.includes("secret") && !error.message.includes("private"),
  );
  assert.throws(
    () =>
      assertCanonicalPluginRepository(
        "https://build-token@github.com:bad/dbalders/TritonAI-Plugins.git",
      ),
    (error) =>
      !error.message.includes("build-token") && error.message.includes("invalid-repository-url"),
  );
}

function assertImmutableCommitSource() {
  withTempRoot("tritonai-immutable-source-", (sourceRoot) => {
    execFileSync("git", ["init", "-q"], { cwd: sourceRoot });
    const commitFile = (text) => {
      fs.writeFileSync(path.join(sourceRoot, "file"), text);
      execFileSync("git", ["add", "file"], { cwd: sourceRoot });
      execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", text],
        { cwd: sourceRoot },
      );
      return execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: sourceRoot,
        encoding: "utf8",
      }).trim();
    };
    const pinned = commitFile("pinned");
    commitFile("branch advanced");
    assertRemoteRefResolvesToCommit(sourceRoot, pinned, pinned);
    assert.throws(
      () => assertRemoteRefResolvesToCommit(sourceRoot, pinned, COMMIT),
      /does not match/,
    );
    assert.throws(
      () => assertRemoteRefResolvesToCommit(sourceRoot, COMMIT, COMMIT),
      /Could not verify/,
    );
    const catalog = syntheticCatalog();
    catalog.source.ref = catalog.source.commit = pinned;
    validateManagedPluginCatalog(catalog);
    validateSourceInput({ ...catalog.source, selectedIds: ["alpha-reader"] });
    assert.throws(
      () =>
        validateManagedPluginCatalog({ ...catalog, source: { ...catalog.source, commit: COMMIT } }),
      /must match/,
    );
    assert.throws(
      () =>
        validateSourceInput({ ...catalog.source, commit: COMMIT, selectedIds: ["alpha-reader"] }),
      /must match/,
    );
  });
}

function assertExplicitSourceContract() {
  assert.deepStrictEqual(parseSelectedPluginIds("zeta-reader,alpha-reader"), [
    "alpha-reader",
    "zeta-reader",
  ]);
  assert.throws(() => parseSelectedPluginIds("alpha-reader,alpha-reader"), /duplicate/);
  assert.throws(() => parseSelectedPluginIds("../escape"), /invalid plugin id/);
  const environment = readPluginSourceEnvironment({
    TRITONAI_PLUGINS_REF: "refs/tags/plugins-v1",
    TRITONAI_PLUGINS_COMMIT: COMMIT,
    TRITONAI_PLUGIN_IDS: "alpha-reader",
  });
  assert.strictEqual(environment.repository, CANONICAL_PLUGIN_REPOSITORY_URL);
  assert.strictEqual(environment.localSource, "", "nearby checkouts must never be inferred");
  assert.deepStrictEqual(environment.selectedIds, ["alpha-reader"]);
  assert.throws(() => validateSourceInput({ ...environment, ref: "" }), /TRITONAI_PLUGINS_REF/);
  assert.throws(
    () => validateSourceInput({ ...environment, ref: "plugins-v1" }),
    /TRITONAI_PLUGINS_REF/,
  );
  assert.throws(
    () => validateSourceInput({ ...environment, commit: "main" }),
    /TRITONAI_PLUGINS_COMMIT/,
  );
  assert.throws(
    () => validateSourceInput({ ...environment, selectedIds: [] }),
    /TRITONAI_PLUGIN_IDS/,
  );
}

function assertPinnedGitMaterializationIncludesSdkArtifact() {
  withTempRoot("tritonai-sdk-plugin-git-", (tempRoot) => {
    const sourceRoot = path.join(tempRoot, "source");
    const targetRoot = path.join(tempRoot, "target");
    const expected = writeSdkPluginArtifact(sourceRoot, "sdk-reader", "1.0.0");
    execFileSync("git", ["init", "-q"], { cwd: sourceRoot });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: sourceRoot });
    execFileSync("git", ["config", "user.name", "Installer Test"], { cwd: sourceRoot });
    execFileSync("git", ["add", "plugins", "artifacts"], { cwd: sourceRoot });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: sourceRoot });
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: sourceRoot,
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["clone", "-q", "--no-checkout", sourceRoot, targetRoot]);
    materializeSelectedPluginTrees(targetRoot, commit, ["sdk-reader"]);
    for (const [relative, contents] of expected) {
      assert.deepStrictEqual(
        fs.readFileSync(path.join(targetRoot, "artifacts", "sdk-reader", relative)),
        contents,
      );
    }
    assert(fs.existsSync(path.join(targetRoot, "plugins", "sdk-reader", "package.json")));
  });
}

function assertDeterministicSelectionAndStaging() {
  withTempRoot("tritonai-plugin-stage-", (tempRoot) => {
    const sourceRoot = path.join(tempRoot, "source");
    const vendorDir = path.join(tempRoot, "vendor", "plugins");
    writeSkillPlugin(sourceRoot, "zeta-reader", "1.2.3");
    writeSkillPlugin(sourceRoot, "alpha-reader", "1.0.0");
    fs.mkdirSync(path.join(sourceRoot, "plugins", "alpha-reader", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(sourceRoot, "plugins", "alpha-reader", "src", "provider.ts"),
      "not packaged\n",
    );
    fs.mkdirSync(path.join(sourceRoot, "plugins", "alpha-reader", "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(sourceRoot, "plugins", "alpha-reader", "tests", "provider.test.ts"),
      "not packaged\n",
    );
    const first = stagePluginsFromSource({
      sourceRoot,
      vendorDir,
      selectedIds: ["alpha-reader", "zeta-reader"],
      source: sourceIdentity(),
    });
    assert.deepStrictEqual(
      first.packages.map((plugin) => plugin.id),
      ["alpha-reader", "zeta-reader"],
    );
    assert(!fs.existsSync(path.join(vendorDir, "packages", "alpha-reader", "src")));
    assert(!fs.existsSync(path.join(vendorDir, "packages", "alpha-reader", "tests")));
    const persisted = JSON.parse(fs.readFileSync(path.join(vendorDir, "manifest.json"), "utf8"));
    assert.deepStrictEqual(persisted, first);
    assert.strictEqual(validateManagedPluginBundleManifest(persisted), persisted);
    const firstBytes = fs.readFileSync(path.join(vendorDir, "manifest.json"), "utf8");
    const second = stagePluginsFromSource({
      sourceRoot,
      vendorDir,
      selectedIds: ["alpha-reader", "zeta-reader"],
      source: sourceIdentity(),
    });
    assert.deepStrictEqual(second, first);
    assert.strictEqual(fs.readFileSync(path.join(vendorDir, "manifest.json"), "utf8"), firstBytes);
  });
}

function assertCatalogValidationPrecedesActivation() {
  withTempRoot("tritonai-plugin-catalog-transaction-", (tempRoot) => {
    const sourceRoot = path.join(tempRoot, "source");
    const vendorDir = path.join(tempRoot, "vendor", "plugins");
    writeSkillPlugin(sourceRoot, "alpha-reader", "1.0.0");
    stagePluginsFromSource({
      sourceRoot,
      vendorDir,
      selectedIds: ["alpha-reader"],
      source: sourceIdentity(),
    });
    const previousManifest = fs.readFileSync(path.join(vendorDir, "manifest.json"));
    const previousSkill = fs.readFileSync(
      path.join(vendorDir, "packages", "alpha-reader", "skills", "alpha-reader", "SKILL.md"),
    );
    writeSkillPlugin(sourceRoot, "alpha-reader", "2.0.0");
    fs.appendFileSync(
      path.join(sourceRoot, "plugins", "alpha-reader", "skills", "alpha-reader", "SKILL.md"),
      "\nCandidate v2 guidance.\n",
    );
    assert.throws(
      () =>
        stagePluginsFromSource({
          sourceRoot,
          vendorDir,
          selectedIds: ["alpha-reader"],
          source: sourceIdentity(),
          assertComposition: () => {
            throw new Error("simulated catalog mismatch");
          },
        }),
      /simulated catalog mismatch/,
    );
    assert.deepStrictEqual(
      fs.readFileSync(path.join(vendorDir, "manifest.json")),
      previousManifest,
      "catalog rejection must preserve the previous vendor manifest",
    );
    assert.deepStrictEqual(
      fs.readFileSync(
        path.join(vendorDir, "packages", "alpha-reader", "skills", "alpha-reader", "SKILL.md"),
      ),
      previousSkill,
      "catalog rejection must preserve the previous vendor payloads",
    );
  });
}

function assertProviderPackageStaging() {
  withTempRoot("tritonai-provider-plugin-stage-", (tempRoot) => {
    const sourceRoot = path.join(tempRoot, "source");
    const vendorDir = path.join(tempRoot, "vendor", "plugins");
    writeProviderPlugin(sourceRoot, "provider-reader", "1.0.0");
    const composition = stagePluginsFromSource({
      sourceRoot,
      vendorDir,
      selectedIds: ["provider-reader"],
      source: sourceIdentity(),
    });
    assert.deepStrictEqual(composition.packages, [
      { id: "provider-reader", name: "@tritonai/plugin-provider-reader", version: "1.0.0" },
    ]);
    const stagedPackage = JSON.parse(
      fs.readFileSync(path.join(vendorDir, "packages", "provider-reader", "package.json"), "utf8"),
    );
    assert.deepStrictEqual(stagedPackage.exports["."], {
      types: "./dist/index.d.ts",
      default: "./dist/index.js",
    });
    fs.rmSync(path.join(sourceRoot, "plugins", "provider-reader", "dist", "index.d.ts"));
    assert.throws(
      () =>
        stagePluginsFromSource({
          sourceRoot,
          vendorDir,
          selectedIds: ["provider-reader"],
          source: sourceIdentity(),
        }),
      /composed package is missing dist\/index\.d\.ts/,
    );
  });
}

function assertSdkArtifactPassThrough() {
  withTempRoot("tritonai-sdk-plugin-stage-", (tempRoot) => {
    const sourceRoot = path.join(tempRoot, "source");
    const vendorDir = path.join(tempRoot, "vendor", "plugins");
    const expected = writeSdkPluginArtifact(sourceRoot, "sdk-reader", "1.0.0");
    const composition = stagePluginsFromSource({
      sourceRoot,
      vendorDir,
      selectedIds: ["sdk-reader"],
      source: sourceIdentity(),
    });
    assert.deepStrictEqual(composition.packages, [
      { id: "sdk-reader", name: "@tritonai/plugin-sdk-reader", version: "1.0.0" },
    ]);
    const stagedRoot = path.join(vendorDir, "packages", "sdk-reader");
    for (const [relative, contents] of expected) {
      assert.deepStrictEqual(fs.readFileSync(path.join(stagedRoot, relative)), contents);
    }
    assert(!fs.existsSync(path.join(stagedRoot, "package.json")));
    assert(!fs.existsSync(path.join(stagedRoot, "README.md")));
    fs.rmSync(path.join(sourceRoot, "artifacts", "sdk-reader", "plugin.mjs"));
    assert.throws(
      () =>
        stagePluginsFromSource({
          sourceRoot,
          vendorDir,
          selectedIds: ["sdk-reader"],
          source: sourceIdentity(),
        }),
      /sealed SDK artifact is missing plugin\.mjs/,
    );
  });
}

function assertRejectsUnsafePackages() {
  withTempRoot("tritonai-plugin-reject-", (tempRoot) => {
    const sourceRoot = path.join(tempRoot, "source");
    const vendorDir = path.join(tempRoot, "vendor", "plugins");
    writeSkillPlugin(sourceRoot, "alpha-reader", "1.0.0");
    const packageFile = path.join(sourceRoot, "plugins", "alpha-reader", "package.json");
    const packageJson = JSON.parse(fs.readFileSync(packageFile, "utf8"));
    packageJson.files.push("src");
    fs.writeFileSync(packageFile, JSON.stringify(packageJson));
    assert.throws(
      () =>
        stagePluginsFromSource({
          sourceRoot,
          vendorDir,
          selectedIds: ["alpha-reader"],
          source: sourceIdentity(),
        }),
      /allowlist includes source/,
    );
    packageJson.files = packageJson.files.filter((entry) => entry !== "src");
    packageJson.files.push("assets");
    fs.writeFileSync(packageFile, JSON.stringify(packageJson));
    assert.throws(
      () =>
        stagePluginsFromSource({
          sourceRoot,
          vendorDir,
          selectedIds: ["alpha-reader"],
          source: sourceIdentity(),
        }),
      /unsupported entry assets/,
    );
    packageJson.files = packageJson.files.filter((entry) => entry !== "assets");
    packageJson.version = "2.0.0";
    fs.writeFileSync(packageFile, JSON.stringify(packageJson));
    assert.throws(
      () =>
        stagePluginsFromSource({
          sourceRoot,
          vendorDir,
          selectedIds: ["alpha-reader"],
          source: sourceIdentity(),
        }),
      /package\/manifest version drift/,
    );
    packageJson.version = "1.0.0";
    fs.writeFileSync(packageFile, JSON.stringify(packageJson));
    const nestedModules = path.join(
      sourceRoot,
      "plugins",
      "alpha-reader",
      "skills",
      "alpha-reader",
      "node_modules",
    );
    fs.mkdirSync(nestedModules, { recursive: true });
    fs.writeFileSync(path.join(nestedModules, "injected.js"), "injected\n");
    assert.throws(
      () =>
        stagePluginsFromSource({
          sourceRoot,
          vendorDir,
          selectedIds: ["alpha-reader"],
          source: sourceIdentity(),
        }),
      /cannot contain node_modules content/,
    );
    fs.rmSync(nestedModules, { recursive: true, force: true });
    const nonPortable = path.join(
      sourceRoot,
      "plugins",
      "alpha-reader",
      "skills",
      "alpha-reader",
      "notes-é.md",
    );
    fs.writeFileSync(nonPortable, "non-ascii filename\n");
    assert.throws(
      () =>
        stagePluginsFromSource({
          sourceRoot,
          vendorDir,
          selectedIds: ["alpha-reader"],
          source: sourceIdentity(),
        }),
      /non-portable path entry/,
    );
    fs.rmSync(nonPortable, { force: true });
    const link = path.join(
      sourceRoot,
      "plugins",
      "alpha-reader",
      "skills",
      "alpha-reader",
      "linked.md",
    );
    try {
      fs.symlinkSync("SKILL.md", link);
      assert.throws(
        () =>
          stagePluginsFromSource({
            sourceRoot,
            vendorDir,
            selectedIds: ["alpha-reader"],
            source: sourceIdentity(),
          }),
        /symbolic links/,
      );
    } catch (error) {
      if (!error || !["EPERM", "EACCES"].includes(error.code)) throw error;
    }
    const badManifest = pluginManifest("alpha-reader", "1.0.0");
    badManifest.unsupported = true;
    assert.throws(() => validatePluginManifest(badManifest, "alpha-reader"), /unsupported fields/);
    const previousContract = pluginManifest("alpha-reader", "1.0.0");
    previousContract.apiVersion = "tritonai.harness/v1";
    previousContract.manifestVersion = 1;
    assert.throws(
      () => validatePluginManifest(previousContract, "alpha-reader"),
      /unsupported Harness/,
    );
    const missingAccess = pluginManifest("alpha-reader", "1.0.0");
    delete missingAccess.capabilities[0].access;
    assert.throws(() => validatePluginManifest(missingAccess, "alpha-reader"), /capabilities/);
  });
}

function assertAtomicVendorRollback() {
  withTempRoot("tritonai-plugin-rollback-", (tempRoot) => {
    const sourceRoot = path.join(tempRoot, "source");
    const vendorDir = path.join(tempRoot, "vendor", "plugins");
    writeSkillPlugin(sourceRoot, "alpha-reader", "1.0.0");
    fs.mkdirSync(vendorDir, { recursive: true });
    fs.writeFileSync(path.join(vendorDir, "previous"), "owned previous vendor\n");
    const originalRename = fs.renameSync;
    let failed = false;
    fs.renameSync = (source, target) => {
      if (
        !failed &&
        target === vendorDir &&
        path.basename(source).startsWith(".managed-plugins-vendor-")
      ) {
        failed = true;
        throw new Error("simulated plugin vendor activation failure");
      }
      return originalRename(source, target);
    };
    try {
      assert.throws(
        () =>
          stagePluginsFromSource({
            sourceRoot,
            vendorDir,
            selectedIds: ["alpha-reader"],
            source: sourceIdentity(),
          }),
        /simulated plugin vendor activation failure/,
      );
    } finally {
      fs.renameSync = originalRename;
    }
    assert.strictEqual(
      fs.readFileSync(path.join(vendorDir, "previous"), "utf8"),
      "owned previous vendor\n",
    );
    const originalRenameForRollbackFailure = fs.renameSync;
    let activationFailed = false;
    fs.renameSync = (source, target) => {
      if (
        !activationFailed &&
        target === vendorDir &&
        path.basename(source).startsWith(".managed-plugins-vendor-")
      ) {
        activationFailed = true;
        throw new Error("simulated plugin vendor activation failure");
      }
      if (activationFailed && target === vendorDir && path.basename(source) === "previous-vendor") {
        throw new Error("simulated plugin vendor rollback failure");
      }
      return originalRenameForRollbackFailure(source, target);
    };
    try {
      assert.throws(
        () =>
          stagePluginsFromSource({
            sourceRoot,
            vendorDir,
            selectedIds: ["alpha-reader"],
            source: sourceIdentity(),
          }),
        /rollback failed: simulated plugin vendor rollback failure; previous release state kept at .*\.managed-plugins-vendor-backup-/,
      );
    } finally {
      fs.renameSync = originalRenameForRollbackFailure;
    }
  });
}

function assertCompositionContract() {
  withTempRoot("tritonai-plugin-composition-", (tempRoot) => {
    const sourceRoot = path.join(tempRoot, "source");
    const vendorDir = path.join(tempRoot, "vendor", "plugins");
    writeSkillPlugin(sourceRoot, "alpha-reader", "1.0.0");
    const expected = stagePluginsFromSource({
      sourceRoot,
      vendorDir,
      selectedIds: ["alpha-reader"],
      source: sourceIdentity(),
    });
    assert.deepStrictEqual(validateManagedPluginBundleManifest(expected), expected);
    const artifact = {
      fileName: "TritonAI-Harness-0.2.7-arm64.dmg",
      sha512: `${"A".repeat(86)}==`,
      size: 1234,
    };
    const bound = { ...structuredClone(expected), artifacts: [artifact] };
    assert.deepStrictEqual(validateManagedPluginBundleManifest(bound), bound);
    const legacyRange = structuredClone(expected);
    legacyRange.packages[0].compatibility = { harness: { min: "0.3.0", maxExclusive: "0.4.0" } };
    assert.throws(() => validateManagedPluginBundleManifest(legacyRange), /unsupported fields/);
  });
}

function writeSkillPlugin(sourceRoot, id, version) {
  const packageRoot = path.join(sourceRoot, "plugins", id);
  fs.mkdirSync(path.join(packageRoot, ".tritonai-plugin"), { recursive: true });
  fs.mkdirSync(path.join(packageRoot, "skills", id), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, "README.md"), `# ${id}\n`);
  fs.writeFileSync(path.join(packageRoot, "SECURITY.md"), "# Security\n");
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    `${JSON.stringify(
      {
        name: `@tritonai/plugin-${id}`,
        version,
        files: [".tritonai-plugin", "skills", "README.md", "SECURITY.md"],
      },
      null,
      2,
    )}\n`,
  );
  fs.writeFileSync(
    path.join(packageRoot, ".tritonai-plugin", "plugin.json"),
    `${JSON.stringify(pluginManifest(id, version), null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(packageRoot, "skills", id, "SKILL.md"),
    `---\nname: ${id}\ndescription: Read ${id} data.\n---\n# ${id}\n`,
  );
}

function writeProviderPlugin(sourceRoot, id, version) {
  writeSkillPlugin(sourceRoot, id, version);
  const packageRoot = path.join(sourceRoot, "plugins", id);
  const packageFile = path.join(packageRoot, "package.json");
  const packageJson = JSON.parse(fs.readFileSync(packageFile, "utf8"));
  packageJson.files.push("dist");
  packageJson.exports = {
    ".": {
      types: "./dist/index.d.ts",
      default: "./dist/index.js",
    },
  };
  fs.writeFileSync(packageFile, `${JSON.stringify(packageJson, null, 2)}\n`);
  const manifestFile = path.join(packageRoot, ".tritonai-plugin", "plugin.json");
  const manifest = pluginManifest(id, version);
  manifest.provider = `${id}.provider`;
  manifest.tools = [
    {
      name: `${id}.records.list`,
      displayName: "List records",
      description: "List bounded records.",
      capabilities: [`${id}.read`],
      effect: "read",
    },
  ];
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  const distributionRoot = path.join(packageRoot, "dist");
  fs.mkdirSync(distributionRoot, { recursive: true });
  fs.writeFileSync(
    path.join(distributionRoot, "index.js"),
    "export const manifest = {}; export function createIntegrationProvider() { return {}; }\n",
  );
  fs.writeFileSync(
    path.join(distributionRoot, "index.d.ts"),
    "export declare const manifest: unknown; export declare function createIntegrationProvider(input: unknown): unknown;\n",
  );
}

function writeSdkPluginArtifact(sourceRoot, id, version) {
  const packageRoot = path.join(sourceRoot, "plugins", id);
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, "README.md"), "Source documentation is not staged.\n");
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    `${JSON.stringify({ name: `@tritonai/plugin-${id}`, version, private: true }, null, 2)}\n`,
  );
  const artifactRoot = path.join(sourceRoot, "artifacts", id);
  const files = new Map([
    [
      "artifact.json",
      Buffer.from('{"artifactVersion":1,"format":"tritonai.plugin-artifact/v1"}\n'),
    ],
    [
      ".tritonai-plugin/plugin.json",
      Buffer.from(`{"apiVersion":"tritonai.plugin/v1","id":"${id}","version":"${version}"}\n`),
    ],
    [
      "plugin.mjs",
      Buffer.from('throw new Error("Installer must not import sealed plugin code");\n'),
    ],
    [
      `skills/${id}/SKILL.md`,
      Buffer.from(`---\nname: ${id}\ndescription: Read sealed fixture data.\n---\n`),
    ],
  ]);
  for (const [relative, contents] of files) {
    const target = path.join(artifactRoot, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
  return files;
}

function syntheticCatalog() {
  return validateManagedPluginCatalog({
    version: 2,
    kind: "tritonai-managed-plugin-catalog",
    source: {
      repository: CANONICAL_PLUGIN_REPOSITORY_URL,
      ref: "refs/heads/main",
      commit: "e".repeat(40),
    },
    plugins: ["alpha-reader", "zeta-reader"],
  });
}

function pluginManifest(id, version) {
  return {
    apiVersion: "tritonai.harness/v2",
    kind: "IntegrationPlugin",
    manifestVersion: 2,
    id,
    name: id,
    description: `Read ${id} data.`,
    version,
    capabilities: [
      { id: `${id}.read`, displayName: "Read", description: "Read data.", access: "default" },
    ],
    tools: [],
    skills: [{ name: id, description: `Read ${id} data.`, capabilities: [`${id}.read`] }],
  };
}

function sourceIdentity() {
  return {
    repository: CANONICAL_PLUGIN_REPOSITORY_URL,
    ref: "refs/tags/plugins-v1",
    commit: COMMIT,
  };
}

function withTempRoot(prefix, callback) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    callback(tempRoot);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

test("canonical provenance", assertCanonicalProvenance);
test("reviewed plugin catalog", assertReviewedPluginCatalog);
test("local candidate catalog selection", assertLocalCandidateCatalogSelection);
test("release mode selection", assertReleaseModeSelection);
test("explicit source contract", assertExplicitSourceContract);
test("immutable commit source", assertImmutableCommitSource);
test(
  "pinned git materialization includes sdk artifact",
  assertPinnedGitMaterializationIncludesSdkArtifact,
);
test("deterministic selection and staging", assertDeterministicSelectionAndStaging);
test("catalog validation precedes activation", assertCatalogValidationPrecedesActivation);
test("provider package staging", assertProviderPackageStaging);
test("sdk artifact pass through", assertSdkArtifactPassThrough);
test("rejects unsafe packages", assertRejectsUnsafePackages);
test("atomic vendor rollback", assertAtomicVendorRollback);
test("composition contract", assertCompositionContract);
