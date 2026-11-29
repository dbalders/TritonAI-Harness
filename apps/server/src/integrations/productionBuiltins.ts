// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import {
  type PluginPackageRuntimeMetadata,
  resolvePluginHostRuntimeDependencies,
} from "@t3tools/shared/pluginHostRuntime";
import { hasPluginSdkArtifact } from "@t3tools/shared/pluginSdkArtifact";
import effectPackageJson from "effect/package.json" with { type: "json" };

import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { IntegrationPackage, IntegrationProvider } from "./IntegrationRegistry.ts";
import { scopeIntegrationSecretStore } from "./IntegrationSecretStore.ts";
import { validateIntegrationManifest } from "./manifest.ts";
import { validateIntegrationPackageContract } from "./packageContract.ts";
import {
  closeRejectedProvider,
  loadPluginSdkIntegration,
  PluginSdkQuarantineError,
} from "./pluginSdk/adapter.ts";
import { acquireProductionRuntime, type ProductionRuntimeLease } from "./productionRuntime.ts";
import { importPluginModule } from "./importPluginModule.ts";

declare const __TRITONAI_BUILD_PLUGIN_COMPOSITION__: unknown;
declare const __TRITONAI_BUILD_PLUGIN_CONFIGURATION__: unknown;

interface PackageFile {
  readonly path: string;
  readonly contents: Uint8Array;
}

interface CompositionPackage {
  readonly id: string;
  readonly name: string;
  readonly version: string;
}

// The Plugins repository is moving from dbalders to the UCSD organization; builds made on
// either side of the transfer record their own owner.
const ACCEPTED_PLUGIN_REPOSITORIES = [
  "https://github.com/dbalders/TritonAI-Plugins.git",
  "https://github.com/UCSD/TritonAI-Plugins.git",
] as const;

interface ProductionComposition {
  readonly version: 2;
  readonly kind: "tritonai-harness-plugin-composition";
  readonly source: {
    readonly repository: (typeof ACCEPTED_PLUGIN_REPOSITORIES)[number];
    readonly ref: string;
    readonly commit: string;
  };
  readonly packages: ReadonlyArray<CompositionPackage>;
}

interface IntegrationPluginModule {
  readonly createIntegrationProvider?: (input: {
    readonly secrets: ReturnType<typeof scopeIntegrationSecretStore>;
    readonly configuration: unknown;
  }) => IntegrationProvider;
  readonly manifest: unknown;
}

const buildComposition =
  typeof __TRITONAI_BUILD_PLUGIN_COMPOSITION__ === "undefined"
    ? null
    : (__TRITONAI_BUILD_PLUGIN_COMPOSITION__ as ProductionComposition | null);

const buildConfiguration =
  typeof __TRITONAI_BUILD_PLUGIN_CONFIGURATION__ === "undefined"
    ? null
    : (__TRITONAI_BUILD_PLUGIN_CONFIGURATION__ as Readonly<Record<string, unknown>> | null);

async function readPackageFiles(
  packageRoot: string,
  relative = "",
): Promise<ReadonlyArray<PackageFile>> {
  if (!relative) {
    const rootStat = await NodeFSP.lstat(packageRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new Error("Built-in plugin package root is not a real directory.");
    }
  }
  const result: Array<PackageFile> = [];
  const entries = await NodeFSP.readdir(
    NodePath.join(packageRoot, ...relative.split("/").filter(Boolean)),
    { withFileTypes: true },
  );
  for (const entry of entries) {
    const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
    const target = NodePath.join(packageRoot, ...childRelative.split("/"));
    const stat = await NodeFSP.lstat(target);
    if (stat.isSymbolicLink()) {
      throw new Error(`Built-in plugin package contains a symbolic link: ${childRelative}.`);
    }
    if (stat.isDirectory()) {
      result.push(...(await readPackageFiles(packageRoot, childRelative)));
      continue;
    }
    if (!stat.isFile()) {
      throw new Error(`Built-in plugin package contains a special file: ${childRelative}.`);
    }
    const contents = await NodeFSP.readFile(target);
    result.push({ path: childRelative, contents });
  }
  return result.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
}

function packageRuntimeMetadata(
  plugin: CompositionPackage,
  files: ReadonlyArray<PackageFile>,
): PluginPackageRuntimeMetadata {
  const packageJsonFile = files.find(({ path }) => path === "package.json");
  if (!packageJsonFile) {
    throw new Error(`Built-in plugin ${plugin.id} package.json is missing.`);
  }
  const packageJson = JSON.parse(Buffer.from(packageJsonFile.contents).toString("utf8")) as unknown;
  if (!isRecord(packageJson)) {
    throw new Error(`Built-in plugin ${plugin.id} package.json must be an object.`);
  }
  return packageJson;
}

function runtimeDependencies(
  plugin: CompositionPackage,
  files: ReadonlyArray<PackageFile>,
): ReturnType<typeof resolvePluginHostRuntimeDependencies> {
  const packageJson = packageRuntimeMetadata(plugin, files);
  try {
    return resolvePluginHostRuntimeDependencies(packageJson, effectPackageJson.version);
  } catch (error) {
    throw new Error(`Built-in plugin ${plugin.id} host runtime contract is invalid.`, {
      cause: error,
    });
  }
}

function validateProviderlessRuntimeMetadata(
  plugin: CompositionPackage,
  files: ReadonlyArray<PackageFile>,
): void {
  const packageJson = packageRuntimeMetadata(plugin, files);
  const dependencyMetadata = [
    packageJson.dependencies,
    packageJson.peerDependencies,
    packageJson.optionalDependencies,
  ];
  const bundledMetadata = [packageJson.bundledDependencies, packageJson.bundleDependencies];
  if (
    dependencyMetadata.some(
      (value) => value !== undefined && (!isRecord(value) || Object.keys(value).length > 0),
    ) ||
    bundledMetadata.some(
      (value) => value !== undefined && (!Array.isArray(value) || value.length > 0),
    )
  ) {
    throw new Error(
      `Built-in plugin ${plugin.id} cannot declare runtime metadata without a provider.`,
    );
  }
}

async function linkRuntimeDependencies(
  stageParent: string,
  plugin: CompositionPackage,
  files: ReadonlyArray<PackageFile>,
): Promise<() => Promise<void>> {
  const dependencies = runtimeDependencies(plugin, files);
  const leases: Array<ProductionRuntimeLease> = [];
  const release = async () => {
    const results = await Promise.allSettled(leases.map((lease) => lease.release()));
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  };
  if (dependencies.length === 0) return release;
  const nodeModulesRoot = NodePath.join(stageParent, "node_modules");
  await NodeFSP.mkdir(nodeModulesRoot, { recursive: true });
  try {
    for (const dependency of dependencies) {
      const linkPath = NodePath.join(nodeModulesRoot, ...dependency.name.split("/"));
      await NodeFSP.mkdir(NodePath.dirname(linkPath), { recursive: true });
      const lease = await acquireProductionRuntime(
        NodeModule.createRequire(import.meta.url).resolve(`${dependency.name}/package.json`),
        dependency,
      );
      leases.push(lease);
      await NodeFSP.symlink(lease.root, linkPath, "junction");
    }
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

interface LegacyPluginStage {
  readonly root: string;
  readonly close: () => Promise<void>;
}

// Legacy Effect v2 providers live inside Electron's .asar archive and import the host's
// Effect peer via bare specifiers. Stage their files to a temporary directory beside a
// symlinked node_modules tree so Node ESM can import them on macOS, Windows, and WSL.
async function stageLegacyPluginForImport(
  plugin: CompositionPackage,
  files: ReadonlyArray<PackageFile>,
): Promise<LegacyPluginStage> {
  const stageParent = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "tritonai-production-plugin-"),
  );
  const stageRoot = NodePath.join(stageParent, plugin.id);
  let releaseRuntime: (() => Promise<void>) | undefined;
  try {
    await NodeFSP.mkdir(stageRoot, { recursive: true });
    for (const file of files) {
      const target = NodePath.join(stageRoot, ...file.path.split("/"));
      await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
      await NodeFSP.writeFile(target, file.contents);
    }
    releaseRuntime = await linkRuntimeDependencies(stageParent, plugin, files);
    return {
      root: stageRoot,
      close: async () => {
        try {
          await NodeFSP.rm(stageParent, { recursive: true, force: true });
        } finally {
          await releaseRuntime?.();
        }
      },
    };
  } catch (error) {
    try {
      await NodeFSP.rm(stageParent, { recursive: true, force: true });
    } finally {
      await releaseRuntime?.();
    }
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    Boolean(value) &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { readonly then?: unknown }).then === "function"
  );
}

function retainStageUntilProviderClose(
  provider: IntegrationProvider,
  stage: LegacyPluginStage,
): IntegrationProvider {
  const originalClose =
    typeof provider.close === "function" ? provider.close.bind(provider) : undefined;
  let closePromise: Promise<void> | undefined;
  const boundMethods = new Map<PropertyKey, (...args: ReadonlyArray<unknown>) => unknown>();

  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      let providerCloseFailed = false;
      let providerCloseError: unknown;
      try {
        await originalClose?.();
      } catch (error) {
        providerCloseFailed = true;
        providerCloseError = error;
      }

      let stageCleanupFailed = false;
      let stageCleanupError: unknown;
      try {
        await stage.close();
      } catch (error) {
        stageCleanupFailed = true;
        stageCleanupError = error;
      }

      if (providerCloseFailed && stageCleanupFailed) {
        throw new AggregateError(
          [providerCloseError, stageCleanupError],
          "Provider close and built-in plugin stage cleanup both failed.",
        );
      }
      if (providerCloseFailed) throw providerCloseError;
      if (stageCleanupFailed) throw stageCleanupError;
    })();
    return closePromise;
  };

  return new Proxy({} as IntegrationProvider, {
    get(_target, property) {
      if (property === "close") return close;
      const value = Reflect.get(provider, property, provider) as unknown;
      if (typeof value !== "function") return value;
      const existing = boundMethods.get(property);
      if (existing) return existing;
      const bound = value.bind(provider) as (...args: ReadonlyArray<unknown>) => unknown;
      boundMethods.set(property, bound);
      return bound;
    },
    has(_target, property) {
      return property === "close" || property in provider;
    },
  });
}

function validateBuildConfiguration(
  composition: ProductionComposition,
  value: unknown,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  if (!isRecord(value)) {
    throw new Error("Built-in plugin configuration must be an object.");
  }
  const expectedIds = composition.packages.map(({ id }) => id);
  const actualIds = Object.keys(value).toSorted();
  if (!NodeUtil.isDeepStrictEqual(actualIds, expectedIds)) {
    throw new Error("Built-in plugin configuration must exactly match the composed packages.");
  }
  for (const id of expectedIds) {
    if (!isRecord(value[id])) {
      throw new Error(`Built-in plugin configuration for ${id} must be an object.`);
    }
  }
  return value as Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

const DEFAULT_REJECTED_PROVIDER_CLOSE_TIMEOUT_MS = 5_000;

async function loadProductionPackage(
  composedPackageRoot: string,
  plugin: CompositionPackage,
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  configuration: Readonly<Record<string, unknown>>,
  sdkHostNodeVersion?: string | null,
  rejectedProviderCloseTimeoutMs = DEFAULT_REJECTED_PROVIDER_CLOSE_TIMEOUT_MS,
): Promise<IntegrationPackage> {
  const files = await readPackageFiles(composedPackageRoot);
  if (hasPluginSdkArtifact(files)) {
    const sdkPackage = await loadPluginSdkIntegration({
      files,
      secrets,
      configuration,
      expected: plugin,
      ...(sdkHostNodeVersion === undefined ? {} : { hostNodeVersion: sdkHostNodeVersion }),
    });
    try {
      validateIntegrationPackageContract(sdkPackage);
      return sdkPackage;
    } catch (error) {
      await closeRejectedProvider(sdkPackage.provider, rejectedProviderCloseTimeoutMs);
      throw error;
    }
  }
  const packageManifestFile = files.find(({ path }) => path === ".tritonai-plugin/plugin.json");
  if (!packageManifestFile) {
    throw new Error(`Built-in plugin ${plugin.id} manifest is missing.`);
  }
  const packageManifest = validateIntegrationManifest(
    JSON.parse(Buffer.from(packageManifestFile.contents).toString("utf8")),
  );
  if (packageManifest.id !== plugin.id || packageManifest.version !== plugin.version) {
    throw new Error(`Built-in plugin ${plugin.id} manifest does not match its composition.`);
  }
  const bundledFiles = Object.fromEntries(
    files.map((file) => [file.path, Uint8Array.from(file.contents)]),
  );
  for (const skill of packageManifest.skills) {
    if (!Object.hasOwn(bundledFiles, `skills/${skill.name}/SKILL.md`)) {
      throw new Error(`Built-in plugin ${plugin.id} is missing declared skill ${skill.name}.`);
    }
  }

  if (!packageManifest.provider) {
    if (files.some(({ path }) => path.startsWith("dist/"))) {
      throw new Error(
        `Built-in plugin ${plugin.id} includes provider distribution files without declaring a provider.`,
      );
    }
    validateProviderlessRuntimeMetadata(plugin, files);
    const providerlessPackage: IntegrationPackage = { manifest: packageManifest, bundledFiles };
    validateIntegrationPackageContract(providerlessPackage);
    return providerlessPackage;
  }

  const stage = await stageLegacyPluginForImport(plugin, files);
  let created: unknown = undefined;
  try {
    const moduleUrl = NodeURL.pathToFileURL(NodePath.join(stage.root, "dist", "index.js")).href;
    const loaded = (await importPluginModule(moduleUrl)) as IntegrationPluginModule;
    const exportedManifest = validateIntegrationManifest(loaded.manifest);
    if (!NodeUtil.isDeepStrictEqual(exportedManifest, packageManifest)) {
      throw new Error(`Built-in plugin ${plugin.id} exports do not match its composed manifest.`);
    }
    if (typeof loaded.createIntegrationProvider !== "function") {
      throw new Error(`Built-in plugin ${plugin.id} does not export its provider factory.`);
    }
    created = loaded.createIntegrationProvider({
      secrets: scopeIntegrationSecretStore(secrets, packageManifest.id),
      configuration,
    });
    if (isPromiseLike(created)) {
      const pending = created;
      created = undefined;
      // The factory contract is synchronous, but an async function has already started by the time
      // its thenable result is observable. Consume a late rejection and close any late provider.
      void Promise.resolve(pending)
        .then((resolved) => closeRejectedProvider(resolved, rejectedProviderCloseTimeoutMs))
        .catch(() => undefined);
      throw new Error(`Built-in plugin ${plugin.id} provider factory must be synchronous.`);
    }
    if (!isRecord(created) || created.id !== packageManifest.provider) {
      throw new Error(
        `Built-in plugin ${plugin.id} provider does not match its composed manifest.`,
      );
    }
    const provider = retainStageUntilProviderClose(
      created as unknown as IntegrationProvider,
      stage,
    );
    const integrationPackage: IntegrationPackage = {
      manifest: packageManifest,
      bundledFiles,
      provider,
    };
    validateIntegrationPackageContract(integrationPackage);
    return integrationPackage;
  } catch (error) {
    await closeRejectedProvider(created, rejectedProviderCloseTimeoutMs);
    await stage.close().catch(() => undefined);
    throw error;
  }
}

export async function loadProductionPackageForTest(
  composedPackageRoot: string,
  plugin: CompositionPackage,
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  configuration: Readonly<Record<string, unknown>>,
  sdkHostNodeVersion?: string | null,
  rejectedProviderCloseTimeoutMs?: number,
): Promise<IntegrationPackage> {
  return loadProductionPackage(
    composedPackageRoot,
    plugin,
    secrets,
    configuration,
    sdkHostNodeVersion,
    rejectedProviderCloseTimeoutMs,
  );
}

interface ProductionPackageLoader {
  readonly id: string;
  readonly load: () => Promise<IntegrationPackage>;
}

function describePluginLoadFailure(error: unknown): string {
  try {
    if (error instanceof PluginSdkQuarantineError) return "sdk_quarantined";
    if (error instanceof SyntaxError) return "syntax_error";
    if (error instanceof TypeError) return "type_error";
    if (error instanceof Error) return "load_failed";
  } catch {
    // A hostile error object or proxy must never escape diagnostic formatting.
  }
  return "unknown_failure";
}

function writePluginLoadFailureDiagnostic(pluginId: string, error: unknown): void {
  try {
    const safeId = pluginId.replace(/[\r\n\u0000-\u001f\u007f]/gu, "?") || "unknown";
    process.stderr.write(
      `Managed built-in plugin ${safeId} failed to load and was disabled (${describePluginLoadFailure(error)}).\n`,
    );
  } catch {
    // Diagnostic output must never abort sibling plugin loading.
  }
}

async function loadProductionPackages(
  loaders: ReadonlyArray<ProductionPackageLoader>,
  bootReportPath?: string,
): Promise<ReadonlyArray<IntegrationPackage>> {
  const loaded: Array<IntegrationPackage> = [];
  for (const { id, load } of loaders) {
    try {
      loaded.push(await load());
    } catch (error) {
      writePluginLoadFailureDiagnostic(id, error);
    }
  }
  if (bootReportPath) {
    // The desktop only persists child stderr on failure. The packaged-boot verifier
    // requests a private receipt instead; reporting must never disable healthy providers.
    await NodeFSP.writeFile(
      bootReportPath,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        pluginIds: loaded.map(({ manifest }) => manifest.id),
      }),
      { mode: 0o600 },
    ).catch(() => undefined);
  }
  return loaded;
}

export async function loadProductionPackagesForTest(
  loaders: ReadonlyArray<ProductionPackageLoader>,
  bootReportPath?: string,
): Promise<ReadonlyArray<IntegrationPackage>> {
  return loadProductionPackages(loaders, bootReportPath);
}

async function loadProductionIntegrationsFromBuild(
  composition: ProductionComposition | null,
  configurationInput: unknown,
  packagesRoot: string,
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  bootReportPath?: string,
): Promise<ReadonlyArray<IntegrationPackage>> {
  if (!composition) return [];
  try {
    if (
      composition.version !== 2 ||
      composition.kind !== "tritonai-harness-plugin-composition" ||
      !(ACCEPTED_PLUGIN_REPOSITORIES as ReadonlyArray<string>).includes(
        composition.source.repository,
      )
    ) {
      throw new Error("Built-in plugin composition has an unsupported contract or provenance.");
    }
    const configuration = validateBuildConfiguration(composition, configurationInput);
    return await loadProductionPackages(
      composition.packages.map((plugin) => {
        const composedPackageRoot = NodePath.join(packagesRoot, plugin.id);
        return {
          id: plugin.id,
          load: () =>
            loadProductionPackage(composedPackageRoot, plugin, secrets, configuration[plugin.id]!),
        };
      }),
      bootReportPath,
    );
  } catch {
    // Build-time validation should make this unreachable. If the top-level composition contract,
    // provenance, or configuration is invalid, keep the core product available and disable all
    // managed integrations instead of loading from an untrusted composition.
    process.stderr.write(
      "Managed plugin composition verification failed; integrations are disabled.\n",
    );
    return [];
  }
}

export async function loadProductionIntegrationsForTest(
  composition: ProductionComposition | null,
  configurationInput: unknown,
  packagesRoot: string,
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  bootReportPath?: string,
): Promise<ReadonlyArray<IntegrationPackage>> {
  return loadProductionIntegrationsFromBuild(
    composition,
    configurationInput,
    packagesRoot,
    secrets,
    bootReportPath,
  );
}

export async function loadProductionIntegrations(
  secrets: ServerSecretStore.ServerSecretStore["Service"],
): Promise<ReadonlyArray<IntegrationPackage>> {
  return loadProductionIntegrationsFromBuild(
    buildComposition,
    buildConfiguration,
    NodePath.join(import.meta.dirname, "production-integrations", "packages"),
    secrets,
    process.env.TRITONAI_PLUGIN_BOOT_REPORT_PATH,
  );
}
