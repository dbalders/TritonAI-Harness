// @effect-diagnostics nodeBuiltinImport:off - Release composition is verified before an Effect runtime exists.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { validateIntegrationManifest } from "@t3tools/contracts";
import { resolvePluginHostRuntimeDependencies } from "@t3tools/shared/pluginHostRuntime";
import { hasPluginSdkArtifact, verifyPluginSdkArtifact } from "@t3tools/shared/pluginSdkArtifact";
import effectPackageJson from "effect/package.json" with { type: "json" };

export const MANAGED_PLUGIN_COMPOSITION_KIND = "tritonai-harness-plugin-composition";
export const MANAGED_PLUGIN_COMPOSITION_VERSION = 2;
export const MANAGED_PLUGIN_VALIDATION_RECEIPT_KIND = "tritonai-managed-plugin-validation";
export const MANAGED_PLUGIN_VALIDATION_RECEIPT_VERSION = 1;
export const PRODUCTION_PLUGIN_SOURCE_ENV = "TRITONAI_PLUGIN_COMPOSITION_SOURCE";
export const PRODUCTION_PLUGIN_CONFIGURATION_ENV = "TRITONAI_PLUGIN_CONFIGURATION_JSON";

const CANONICAL_PLUGIN_REPOSITORY = "https://github.com/dbalders/TritonAI-Plugins.git";
// The Plugins repository is moving from dbalders to the UCSD organization. New
// compositions still record the current owner; verification accepts either owner.
const ACCEPTED_PLUGIN_REPOSITORIES = [
  CANONICAL_PLUGIN_REPOSITORY,
  "https://github.com/UCSD/TritonAI-Plugins.git",
] as const;
type AcceptedPluginRepository = (typeof ACCEPTED_PLUGIN_REPOSITORIES)[number];

export function isAcceptedPluginRepository(value: unknown): value is AcceptedPluginRepository {
  return (ACCEPTED_PLUGIN_REPOSITORIES as ReadonlyArray<unknown>).includes(value);
}

const MANAGED_PLUGIN_SOURCE_MANIFEST_FILE = "manifest.json";
const MANAGED_PLUGIN_ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const SAFE_REF = /^refs\/(?:heads|tags)\/[A-Za-z0-9][A-Za-z0-9._/-]{0,180}$/u;
const STABLE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const MAX_PLUGIN_ID_LENGTH = 64;
const MAX_PLUGIN_CONFIGURATION_BYTES = 16 * 1024;
const MAX_PLUGIN_FILES = 512;
const MAX_PLUGIN_DIRECTORIES = 256;
const MAX_PLUGIN_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PLUGIN_PACKAGE_BYTES = 64 * 1024 * 1024;

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export interface ManagedPluginPackage {
  readonly id: string;
  readonly name: string;
  readonly version: string;
}

export interface ManagedPluginComposition {
  readonly version: typeof MANAGED_PLUGIN_COMPOSITION_VERSION;
  readonly kind: typeof MANAGED_PLUGIN_COMPOSITION_KIND;
  readonly source: {
    readonly repository: AcceptedPluginRepository;
    readonly ref: string;
    readonly commit: string;
  };
  readonly packages: ReadonlyArray<ManagedPluginPackage>;
}

export interface ManagedPluginValidationReceipt {
  readonly kind: typeof MANAGED_PLUGIN_VALIDATION_RECEIPT_KIND;
  readonly version: typeof MANAGED_PLUGIN_VALIDATION_RECEIPT_VERSION;
  readonly source: ManagedPluginComposition["source"];
  readonly compositionSha256: string;
  readonly configurationSha256: string;
}

export type ManagedPluginConfiguration = Readonly<
  Record<string, Readonly<Record<string, unknown>>>
>;

export interface ManagedPluginArtifact {
  readonly fileName: string;
  readonly sha512: string;
  readonly size: number;
}

export interface ArtifactBoundManagedPluginComposition extends ManagedPluginComposition {
  readonly artifacts: ReadonlyArray<ManagedPluginArtifact>;
}

export function managedPluginProofFileName(
  platform: "mac" | "win" | "linux",
  arch: string,
): string {
  if (!/^(?:arm64|x64|universal)$/u.test(arch)) {
    throw new Error(`Managed plugin proof architecture is unsupported: ${arch}.`);
  }
  return `tritonai-plugin-composition-${platform}-${arch}.json`;
}

export function managedPluginProofInputFileName(
  platform: "mac" | "win" | "linux",
  arch: string,
): string {
  return `.${managedPluginProofFileName(platform, arch)}.input`;
}

function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
}

function assertOnlyKeys(
  value: Record<string, unknown>,
  allowed: ReadonlyArray<string>,
  label: string,
): void {
  const supported = new Set(allowed);
  const unexpected = Object.keys(value).filter((key) => !supported.has(key));
  if (unexpected.length > 0) {
    throw new Error(`${label} contains unsupported fields: ${unexpected.join(", ")}.`);
  }
}

function assertProviderlessRuntimeMetadata(
  packageJson: Record<string, unknown>,
  pluginId: string,
): void {
  const dependencyMetadata = [
    packageJson.dependencies,
    packageJson.peerDependencies,
    packageJson.optionalDependencies,
  ];
  const bundledMetadata = [packageJson.bundledDependencies, packageJson.bundleDependencies];
  if (
    dependencyMetadata.some(
      (value) =>
        value !== undefined &&
        (!value ||
          typeof value !== "object" ||
          Array.isArray(value) ||
          Object.keys(value).length > 0),
    ) ||
    bundledMetadata.some(
      (value) => value !== undefined && (!Array.isArray(value) || value.length > 0),
    )
  ) {
    throw new Error(
      `Managed plugin ${pluginId} cannot declare runtime metadata without a provider.`,
    );
  }
}

function assertRealDirectory(path: string, label: string): void {
  const stat = NodeFS.lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a real directory.`);
  }
}

function assertRegularFile(path: string, label: string): void {
  const stat = NodeFS.lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file.`);
  }
}

function readPackageFiles(
  root: string,
): ReadonlyArray<{ readonly path: string; readonly contents: Uint8Array }> {
  const result: Array<{ readonly path: string; readonly contents: Uint8Array }> = [];
  const pendingDirectories = [""];
  let directoryCount = 0;
  let totalBytes = 0;

  while (pendingDirectories.length > 0) {
    const relative = pendingDirectories.pop()!;
    for (const entry of NodeFS.readdirSync(NodePath.join(root, relative), {
      withFileTypes: true,
    })) {
      if (entry.name.toLowerCase() === "node_modules") {
        throw new Error(`Managed plugin package cannot contain node_modules content.`);
      }
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const child = NodePath.join(root, childRelative);
      const stat = NodeFS.lstatSync(child);
      if (stat.isSymbolicLink()) {
        throw new Error(`Managed plugin package cannot contain symbolic links: ${childRelative}.`);
      }
      if (stat.isDirectory()) {
        directoryCount += 1;
        if (directoryCount > MAX_PLUGIN_DIRECTORIES) {
          throw new Error(
            `Managed plugin package exceeds the ${MAX_PLUGIN_DIRECTORIES}-directory limit.`,
          );
        }
        pendingDirectories.push(childRelative);
      } else if (stat.isFile()) {
        if (result.length >= MAX_PLUGIN_FILES) {
          throw new Error(`Managed plugin package exceeds the ${MAX_PLUGIN_FILES}-file limit.`);
        }
        if (stat.size > MAX_PLUGIN_FILE_BYTES) {
          throw new Error(
            `Managed plugin file exceeds the ${MAX_PLUGIN_FILE_BYTES}-byte limit: ${childRelative}.`,
          );
        }
        totalBytes += stat.size;
        if (totalBytes > MAX_PLUGIN_PACKAGE_BYTES) {
          throw new Error(
            `Managed plugin package exceeds the ${MAX_PLUGIN_PACKAGE_BYTES}-byte package limit.`,
          );
        }
        result.push({ path: childRelative, contents: NodeFS.readFileSync(child) });
      } else {
        throw new Error(`Managed plugin package contains a special file: ${childRelative}.`);
      }
    }
  }
  return result.toSorted((left, right) => compareText(left.path, right.path));
}

function validatePackage(
  sourceRoot: string,
  value: unknown,
  previousId: string,
): ManagedPluginPackage {
  assertRecord(value, "Managed plugin package");
  assertOnlyKeys(value, ["id", "name", "version"], "Managed plugin package");
  const { id, name, version } = value;
  if (typeof id !== "string" || id.length > MAX_PLUGIN_ID_LENGTH || !MANAGED_PLUGIN_ID.test(id)) {
    throw new Error(`Managed plugin package has an invalid id: ${String(id)}.`);
  }
  if (id <= previousId) throw new Error("Managed plugin packages must be unique and sorted by id.");
  if (
    name !== `@tritonai/plugin-${id}` ||
    typeof version !== "string" ||
    !STABLE_SEMVER.test(version)
  ) {
    throw new Error(`Managed plugin ${id} has invalid package metadata.`);
  }

  const packageRoot = NodePath.join(sourceRoot, "packages", id);
  assertRealDirectory(packageRoot, `Managed plugin ${id} package root`);
  const files = readPackageFiles(packageRoot);
  if (files.length === 0) {
    throw new Error(`Managed plugin ${id} has no package files.`);
  }

  if (hasPluginSdkArtifact(files)) {
    const artifact = verifyPluginSdkArtifact(files, { hostNodeVersion: null });
    if (artifact.sdkManifest.id !== id || artifact.sdkManifest.version !== version) {
      throw new Error(`Managed plugin ${id} SDK artifact does not match its composition.`);
    }
    return { id, name, version };
  }

  const packageJsonFile = files.find((file) => file.path === "package.json");
  if (!packageJsonFile) {
    throw new Error(`Managed plugin ${id} package.json is missing.`);
  }
  const packageJson = JSON.parse(Buffer.from(packageJsonFile.contents).toString("utf8")) as unknown;
  assertRecord(packageJson, `Managed plugin ${id} package.json`);
  if (packageJson.name !== name || packageJson.version !== version) {
    throw new Error(`Managed plugin ${id} package.json does not match its composition.`);
  }
  const manifestFile = files.find((file) => file.path === ".tritonai-plugin/plugin.json");
  if (!manifestFile) {
    throw new Error(`Managed plugin ${id} manifest is missing.`);
  }
  const manifest = validateIntegrationManifest(
    JSON.parse(Buffer.from(manifestFile.contents).toString("utf8")),
  );
  if (manifest.id !== id || manifest.version !== version) {
    throw new Error(`Managed plugin ${id} manifest does not match its composition.`);
  }
  if (manifest.provider === undefined) {
    assertProviderlessRuntimeMetadata(packageJson, id);
  } else {
    try {
      resolvePluginHostRuntimeDependencies(packageJson, effectPackageJson.version);
    } catch (error) {
      throw new Error(`Managed plugin ${id} has an incompatible host runtime contract.`, {
        cause: error,
      });
    }
  }
  return { id, name, version };
}

export function readManagedPluginComposition(sourceRoot: string): ManagedPluginComposition {
  const absoluteRoot = NodePath.resolve(sourceRoot);
  const rootStat = NodeFS.lstatSync(absoluteRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Managed plugin composition source must be a real directory.");
  }
  const rootEntries = NodeFS.readdirSync(absoluteRoot).toSorted();
  if (!NodeUtil.isDeepStrictEqual(rootEntries, [MANAGED_PLUGIN_SOURCE_MANIFEST_FILE, "packages"])) {
    throw new Error("Managed plugin composition source contains unsupported root entries.");
  }
  const manifestPath = NodePath.join(absoluteRoot, MANAGED_PLUGIN_SOURCE_MANIFEST_FILE);
  const packagesRoot = NodePath.join(absoluteRoot, "packages");
  assertRegularFile(manifestPath, "Managed plugin composition manifest");
  assertRealDirectory(packagesRoot, "Managed plugin composition packages root");
  const value = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as unknown;
  assertRecord(value, "Managed plugin composition");
  assertOnlyKeys(value, ["version", "kind", "source", "packages"], "Managed plugin composition");
  if (
    value.version !== MANAGED_PLUGIN_COMPOSITION_VERSION ||
    value.kind !== MANAGED_PLUGIN_COMPOSITION_KIND
  ) {
    throw new Error("Managed plugin composition has an unsupported version or kind.");
  }
  assertRecord(value.source, "Managed plugin composition source");
  assertOnlyKeys(
    value.source,
    ["repository", "ref", "commit"],
    "Managed plugin composition source",
  );
  const repository = value.source.repository;
  if (!isAcceptedPluginRepository(repository)) {
    throw new Error(
      "Managed plugin composition must come from the canonical TritonAI-Plugins repository.",
    );
  }
  if (
    typeof value.source.ref !== "string" ||
    (!SAFE_REF.test(value.source.ref) && !COMMIT.test(value.source.ref)) ||
    value.source.ref.includes("..") ||
    value.source.ref.includes("@{") ||
    value.source.ref.includes("//") ||
    typeof value.source.commit !== "string" ||
    !COMMIT.test(value.source.commit)
  ) {
    throw new Error("Managed plugin composition must pin a safe Git ref and full commit SHA.");
  }
  if (COMMIT.test(value.source.ref) && value.source.ref !== value.source.commit) {
    throw new Error("Managed plugin composition SHA ref must match its pinned commit.");
  }
  if (!Array.isArray(value.packages) || value.packages.length === 0) {
    throw new Error("Managed plugin composition must select at least one production package.");
  }
  let previousId = "";
  const packages = value.packages.map((plugin) => {
    const normalized = validatePackage(absoluteRoot, plugin, previousId);
    previousId = normalized.id;
    return normalized;
  });
  const packageEntries = NodeFS.readdirSync(packagesRoot).toSorted();
  const expectedPackageEntries = packages.map(({ id }) => id);
  if (!NodeUtil.isDeepStrictEqual(packageEntries, expectedPackageEntries)) {
    throw new Error("Managed plugin composition packages contain unlisted entries.");
  }
  return {
    version: MANAGED_PLUGIN_COMPOSITION_VERSION,
    kind: MANAGED_PLUGIN_COMPOSITION_KIND,
    source: {
      repository,
      ref: value.source.ref,
      commit: value.source.commit,
    },
    packages,
  };
}

export function snapshotManagedPluginComposition(
  sourceRoot: string,
  targetRoot: string,
): ManagedPluginComposition {
  const resolvedSource = NodePath.resolve(sourceRoot);
  const resolvedTarget = NodePath.resolve(targetRoot);
  const parentDir = NodePath.dirname(resolvedTarget);
  NodeFS.mkdirSync(parentDir, { recursive: true });
  const tempRoot = NodeFS.mkdtempSync(NodePath.join(parentDir, ".managed-plugin-snapshot-"));
  const stagedCopy = NodePath.join(tempRoot, "composition");
  try {
    NodeFS.cpSync(resolvedSource, stagedCopy, { recursive: true, errorOnExist: true });
    const composition = readManagedPluginComposition(stagedCopy);
    NodeFS.rmSync(resolvedTarget, { recursive: true, force: true });
    NodeFS.renameSync(stagedCopy, resolvedTarget);
    return composition;
  } finally {
    NodeFS.rmSync(tempRoot, { recursive: true, force: true });
  }
}

export function loadManagedPluginCompositionFromEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly root: string; readonly composition: ManagedPluginComposition } | null {
  const configured = env[PRODUCTION_PLUGIN_SOURCE_ENV]?.trim();
  if (!configured) return null;
  const root = NodePath.resolve(configured);
  return { root, composition: readManagedPluginComposition(root) };
}

export function readManagedPluginBuildConfiguration(
  composition: ManagedPluginComposition,
  env: Readonly<Record<string, string | undefined>>,
): ManagedPluginConfiguration {
  const serialized = env[PRODUCTION_PLUGIN_CONFIGURATION_ENV]?.trim() ?? "";
  if (!serialized) {
    throw new Error(`${PRODUCTION_PLUGIN_CONFIGURATION_ENV} is required.`);
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_PLUGIN_CONFIGURATION_BYTES) {
    throw new Error(
      `${PRODUCTION_PLUGIN_CONFIGURATION_ENV} exceeds the ${MAX_PLUGIN_CONFIGURATION_BYTES}-byte limit.`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(serialized) as unknown;
  } catch {
    throw new Error(`${PRODUCTION_PLUGIN_CONFIGURATION_ENV} must be valid JSON.`);
  }
  assertRecord(value, PRODUCTION_PLUGIN_CONFIGURATION_ENV);
  const expectedIds = composition.packages.map(({ id }) => id);
  const actualIds = Object.keys(value).toSorted(compareText);
  if (!NodeUtil.isDeepStrictEqual(actualIds, expectedIds)) {
    throw new Error(
      `${PRODUCTION_PLUGIN_CONFIGURATION_ENV} keys must exactly match the composed plugin ids.`,
    );
  }
  const normalized: Record<string, Readonly<Record<string, unknown>>> = Object.create(null);
  for (const id of expectedIds) {
    const configuration = value[id];
    assertRecord(configuration, `${PRODUCTION_PLUGIN_CONFIGURATION_ENV}.${id}`);
    normalized[id] = configuration;
  }
  return normalized;
}

function sha256Text(value: string): string {
  return NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function createManagedPluginValidationReceipt(
  composition: ManagedPluginComposition,
  serializedConfiguration: string,
): ManagedPluginValidationReceipt {
  return {
    kind: MANAGED_PLUGIN_VALIDATION_RECEIPT_KIND,
    version: MANAGED_PLUGIN_VALIDATION_RECEIPT_VERSION,
    source: composition.source,
    compositionSha256: sha256Text(JSON.stringify(composition)),
    configurationSha256: sha256Text(serializedConfiguration.trim()),
  };
}

export function verifyManagedPluginValidationReceipt(
  receiptPath: string,
  composition: ManagedPluginComposition,
  serializedConfiguration: string,
): ManagedPluginValidationReceipt {
  const value = JSON.parse(NodeFS.readFileSync(receiptPath, "utf8")) as unknown;
  assertRecord(value, "Managed plugin validation receipt");
  assertOnlyKeys(
    value,
    ["kind", "version", "source", "compositionSha256", "configurationSha256"],
    "Managed plugin validation receipt",
  );
  const expected = createManagedPluginValidationReceipt(composition, serializedConfiguration);
  if (!NodeUtil.isDeepStrictEqual(value, expected)) {
    throw new Error(
      "Managed plugin validation receipt does not match the exact composition and configuration.",
    );
  }
  return expected;
}

async function sha512Base64(path: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha512");
  await new Promise<void>((resolve, reject) => {
    const input = NodeFS.createReadStream(path);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("error", reject);
    input.on("end", resolve);
  });
  return hash.digest("base64");
}

export async function bindManagedPluginCompositionToArtifacts(
  composition: ManagedPluginComposition,
  artifactPaths: ReadonlyArray<string>,
): Promise<ArtifactBoundManagedPluginComposition> {
  if (artifactPaths.length === 0) {
    throw new Error(
      "Managed plugin composition cannot be emitted without a final desktop artifact.",
    );
  }
  const artifacts = await Promise.all(
    artifactPaths.map(async (artifactPath): Promise<ManagedPluginArtifact> => {
      const fileName = NodePath.basename(artifactPath);
      if (!/^TritonAI-Harness-.+\.(?:dmg|exe|AppImage|deb)$/u.test(fileName)) {
        throw new Error(`Managed plugin composition cannot bind unsupported artifact ${fileName}.`);
      }
      const stat = NodeFS.statSync(artifactPath);
      if (!stat.isFile() || stat.size <= 0) {
        throw new Error(`Harness artifact is not a non-empty file: ${fileName}.`);
      }
      return { fileName, size: stat.size, sha512: await sha512Base64(artifactPath) };
    }),
  );
  artifacts.sort((left, right) => compareText(left.fileName, right.fileName));
  if (new Set(artifacts.map(({ fileName }) => fileName)).size !== artifacts.length) {
    throw new Error("Managed plugin composition artifact names must be unique.");
  }
  return { ...composition, artifacts };
}
