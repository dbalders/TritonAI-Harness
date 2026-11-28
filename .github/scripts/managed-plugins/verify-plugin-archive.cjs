"use strict";
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { ACCEPTED_PLUGIN_REPOSITORY_URLS } = require("./plugin-provenance.cjs");

function safeRelativePath(value) {
  return (
    typeof value === "string" &&
    /^[\x20-\x7e]+$/.test(value) &&
    !/[\\:]/.test(value) &&
    value.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

function assertRecordKeys(value, keys, label) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  ) {
    throw new Error(`Invalid frozen plugin ${label}.`);
  }
}

function validateFrozenComposition(composition) {
  assertRecordKeys(composition, ["version", "kind", "source", "packages"], "composition");
  assertRecordKeys(composition.source, ["repository", "ref", "commit"], "source");
  const { source } = composition;
  const commit = /^[a-f0-9]{40}$/;
  if (
    composition.version !== 2 ||
    composition.kind !== "tritonai-harness-plugin-composition" ||
    !ACCEPTED_PLUGIN_REPOSITORY_URLS.includes(source.repository) ||
    typeof source.commit !== "string" ||
    !commit.test(source.commit) ||
    typeof source.ref !== "string" ||
    !(
      commit.test(source.ref) ||
      /^refs\/(?:heads|tags)\/[A-Za-z0-9][A-Za-z0-9._/-]{0,180}$/.test(source.ref)
    ) ||
    source.ref.includes("..") ||
    source.ref.includes("@{") ||
    source.ref.includes("//") ||
    /(?:\/|\.|\.lock)$/.test(source.ref) ||
    (commit.test(source.ref) && source.ref !== source.commit) ||
    !Array.isArray(composition.packages) ||
    !composition.packages.length
  ) {
    throw new Error("Invalid frozen plugin composition identity.");
  }
  let previousId = "";
  for (const plugin of composition.packages) {
    assertRecordKeys(plugin, ["id", "name", "version"], "package");
    if (
      typeof plugin.id !== "string" ||
      !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(plugin.id) ||
      plugin.id <= previousId ||
      plugin.name !== `@tritonai/plugin-${plugin.id}` ||
      typeof plugin.version !== "string" ||
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(plugin.version)
    ) {
      throw new Error(
        "Frozen plugin composition contains invalid, unsorted, or duplicate packages.",
      );
    }
    previousId = plugin.id;
  }
}

function archiveEntries(archive, asar) {
  const entries = asar
    .listPackage(archive)
    .map((name) => name.replace(/^[/\\]/, "").replaceAll("\\", "/"));
  if (
    entries.some(
      (name) =>
        /[\x00-\x1f:]/.test(name) ||
        name.split("/").some((part) => !part || part === "." || part === ".."),
    ) ||
    new Set(entries).size !== entries.length
  ) {
    throw new Error("Packaged archive contains unsafe or duplicate paths.");
  }
  return entries;
}

function packageRoots(entries) {
  const roots = new Set();
  for (const name of entries) {
    const parts = name.split("/");
    for (let index = 0; index < parts.length; index++) {
      if (parts[index] === "production-integrations") {
        roots.add(`${parts.slice(0, index + 1).join("/")}/packages`);
      }
    }
  }
  return [...roots];
}

function findPluginPackageRoots(archive, asar) {
  return packageRoots(archiveEntries(archive, asar));
}

function verifyPluginArchive(archive, asar, composition, expectedRoot) {
  if (!safeRelativePath(expectedRoot)) {
    throw new Error("An explicit safe packaged plugin runtime root is required.");
  }
  validateFrozenComposition(composition);
  const entries = archiveEntries(archive, asar);
  const entrySet = new Set(entries);
  const roots = packageRoots(entries);
  if (roots.length !== 1) throw new Error("Expected exactly one packaged plugin package root.");
  if (roots[0] !== expectedRoot) {
    throw new Error(`Packaged plugins are outside the expected runtime root: ${expectedRoot}`);
  }
  const root = roots[0];
  const integrationRoot = path.posix.dirname(root);
  const stat = (name) => asar.statFile(archive, path.normalize(name), false);
  const readJson = (name, label) => {
    try {
      return JSON.parse(asar.extractFile(archive, path.normalize(name)).toString("utf8"));
    } catch (cause) {
      throw new Error(`Packaged ${label} is not valid JSON: ${name}`, { cause });
    }
  };
  const requireRegularFile = (name, label) => {
    if (!entrySet.has(name)) throw new Error(`Missing packaged ${label}: ${name}`);
    const entry = stat(name);
    if (Object.hasOwn(entry, "link") || entry.files) {
      throw new Error(`Packaged ${label} is not regular: ${name}`);
    }
  };

  const manifestEntry = `${integrationRoot}/manifest.json`;
  if (entrySet.has(manifestEntry)) {
    requireRegularFile(manifestEntry, "plugin manifest");
    if (!isDeepStrictEqual(readJson(manifestEntry, "plugin manifest"), composition)) {
      throw new Error("Packaged plugin manifest differs from frozen input.");
    }
  }

  const expectedIds = new Set(composition.packages.map((plugin) => plugin.id));
  const integrationPrefix = `${integrationRoot}/`;
  const packagesPrefix = `${root}/`;
  let fileCount = 0;

  for (const name of entries) {
    if (name !== integrationRoot && !name.startsWith(integrationPrefix)) continue;
    const entry = stat(name);
    if (Object.hasOwn(entry, "link")) {
      throw new Error(`Packaged plugin entry is a symbolic link: ${name}`);
    }
    if (name === integrationRoot || name === root) {
      if (!entry.files) throw new Error(`Packaged plugin directory is not regular: ${name}`);
      continue;
    }
    if (name === manifestEntry) continue;
    if (!name.startsWith(packagesPrefix)) {
      throw new Error(`Unexpected packaged plugin entry: ${name}`);
    }
    const relativeToPackages = name.slice(packagesPrefix.length);
    const pluginId = relativeToPackages.split("/")[0];
    if (!expectedIds.has(pluginId)) {
      throw new Error(`Unexpected packaged plugin entry: ${name}`);
    }
    if (!entry.files) fileCount += 1;
  }

  for (const plugin of composition.packages) {
    const pluginDir = `${root}/${plugin.id}`;
    if (!entrySet.has(pluginDir)) {
      throw new Error(`Missing packaged plugin directory: ${pluginDir}`);
    }
    const dirEntry = stat(pluginDir);
    if (Object.hasOwn(dirEntry, "link") || !dirEntry.files) {
      throw new Error(`Packaged plugin directory is not regular: ${pluginDir}`);
    }

    const pluginManifestPath = `${pluginDir}/.tritonai-plugin/plugin.json`;
    requireRegularFile(pluginManifestPath, `plugin ${plugin.id} manifest`);
    const pluginManifest = readJson(pluginManifestPath, `plugin ${plugin.id} manifest`);
    if (pluginManifest?.id !== plugin.id || pluginManifest?.version !== plugin.version) {
      throw new Error(`Packaged plugin ${plugin.id} manifest differs from frozen input.`);
    }

    const artifactPath = `${pluginDir}/artifact.json`;
    if (entrySet.has(artifactPath)) {
      requireRegularFile(artifactPath, `plugin ${plugin.id} SDK artifact`);
      requireRegularFile(`${pluginDir}/plugin.mjs`, `plugin ${plugin.id} SDK entrypoint`);
    } else {
      const packageJsonPath = `${pluginDir}/package.json`;
      requireRegularFile(packageJsonPath, `plugin ${plugin.id} package.json`);
      const packageJson = readJson(packageJsonPath, `plugin ${plugin.id} package.json`);
      if (packageJson?.name !== plugin.name || packageJson?.version !== plugin.version) {
        throw new Error(`Packaged plugin ${plugin.id} package.json differs from frozen input.`);
      }
      if (Array.isArray(pluginManifest.tools) && pluginManifest.tools.length > 0) {
        requireRegularFile(`${pluginDir}/dist/index.js`, `plugin ${plugin.id} entrypoint`);
      }
      if (Array.isArray(pluginManifest.skills)) {
        for (const skill of pluginManifest.skills) {
          if (typeof skill?.name === "string" && skill.name) {
            requireRegularFile(
              `${pluginDir}/skills/${skill.name}/SKILL.md`,
              `plugin ${plugin.id} skill ${skill.name}`,
            );
          }
        }
      }
    }
  }

  return { files: fileCount, pluginIds: composition.packages.map((p) => p.id) };
}

module.exports = { findPluginPackageRoots, verifyPluginArchive };
