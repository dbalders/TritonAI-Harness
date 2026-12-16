"use strict";
const fs = require("fs");

const {
  ACCEPTED_PLUGIN_REPOSITORY_URLS,
  assertCanonicalPluginRepository,
} = require("./plugin-provenance.cjs");

const CATALOG_KIND = "tritonai-managed-plugin-catalog";
const CATALOG_VERSION = 2;
const COMMIT = /^[a-f0-9]{40}$/;
const ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SAFE_REF = /^refs\/(?:heads|tags)\/[A-Za-z0-9][A-Za-z0-9._/-]{0,180}$/;

function readManagedPluginCatalog(file) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Managed plugin catalog is not valid JSON: ${error.message}`, { cause: error });
  }
  return validateManagedPluginCatalog(value);
}

function validateManagedPluginCatalog(value) {
  assertRecord(value, "Managed plugin catalog");
  assertOnlyKeys(value, ["version", "kind", "source", "plugins"], "Managed plugin catalog");
  if (value.version !== CATALOG_VERSION || value.kind !== CATALOG_KIND) {
    throw new Error("Managed plugin catalog has an unsupported version or kind.");
  }
  assertRecord(value.source, "Managed plugin catalog source");
  assertOnlyKeys(value.source, ["repository", "ref", "commit"], "Managed plugin catalog source");
  assertCanonicalPluginRepository(
    value.source.repository,
    "Managed plugin catalog source.repository",
  );
  if (typeof value.source.commit !== "string" || !COMMIT.test(value.source.commit)) {
    throw new Error(
      "Managed plugin catalog source.commit must be a full lowercase Git commit SHA.",
    );
  }
  if (value.source.ref !== undefined) {
    if (!isSafeRef(value.source.ref)) {
      throw new Error("Managed plugin catalog source.ref is unsafe.");
    }
    if (COMMIT.test(value.source.ref) && value.source.ref !== value.source.commit) {
      throw new Error("Managed plugin catalog commit ref must match source.commit.");
    }
  }
  if (!Array.isArray(value.plugins) || value.plugins.length === 0) {
    throw new Error("Managed plugin catalog must approve at least one plugin.");
  }
  let previousId = "";
  for (const pluginId of value.plugins) {
    if (typeof pluginId !== "string" || !ID.test(pluginId) || pluginId <= previousId) {
      throw new Error("Managed plugin catalog plugins must be unique, sorted stable ids.");
    }
    previousId = pluginId;
  }
  return value;
}

function assertCatalogComposition(catalog, composition, options = {}) {
  const approved = validateManagedPluginCatalog(catalog);
  const allowedRefs = new Set([approved.source.commit]);
  if (approved.source.ref) allowedRefs.add(approved.source.ref);
  if (
    // New compositions record the dbalders URL; a catalog may already record the UCSD one.
    !ACCEPTED_PLUGIN_REPOSITORY_URLS.includes(composition?.source?.repository) ||
    !ACCEPTED_PLUGIN_REPOSITORY_URLS.includes(approved.source.repository)
  ) {
    throw new Error("Prepared managed plugins do not match the approved catalog source.");
  }
  if (options.followRef) {
    if (composition.source.ref !== approved.source.ref) {
      throw new Error("Prepared managed plugins do not match the tracked catalog branch.");
    }
  } else if (
    !allowedRefs.has(composition.source.ref) ||
    composition.source.commit !== approved.source.commit
  ) {
    throw new Error("Prepared managed plugins do not match the approved catalog source.");
  }
  if (
    !Array.isArray(composition.packages) ||
    composition.packages.length !== approved.plugins.length
  ) {
    throw new Error("Prepared managed plugin count does not match the approved catalog.");
  }
  for (let index = 0; index < approved.plugins.length; index += 1) {
    const expectedId = approved.plugins[index];
    const actual = composition.packages[index];
    if (!actual || actual.id !== expectedId) {
      throw new Error(
        `Prepared managed plugin ${expectedId} does not match the approved catalog selection.`,
      );
    }
  }
  return composition;
}

function isSafeRef(value) {
  return (
    typeof value === "string" &&
    (COMMIT.test(value) || SAFE_REF.test(value)) &&
    !value.includes("..") &&
    !value.includes("@{") &&
    !value.includes("//") &&
    !value.endsWith("/") &&
    !value.endsWith(".") &&
    !value.endsWith(".lock")
  );
}

function assertRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
}

function assertOnlyKeys(value, keys, label) {
  const allowed = new Set(keys);
  const unsupported = Object.keys(value).filter((key) => !allowed.has(key));
  if (unsupported.length > 0) {
    throw new Error(`${label} contains unsupported fields: ${unsupported.join(", ")}.`);
  }
}

module.exports = {
  CATALOG_KIND,
  CATALOG_VERSION,
  assertCatalogComposition,
  readManagedPluginCatalog,
  validateManagedPluginCatalog,
};
