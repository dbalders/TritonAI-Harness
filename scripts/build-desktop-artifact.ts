#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Node's typed junction API avoids Windows symlink privileges while keeping the probe isolated.

import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import Plist from "plist";
import {
  createPackageWithOptions,
  extractAll,
  extractFile,
  getRawHeader,
  statFile,
  type DirectoryRecord,
} from "@electron/asar";
import {
  TRITONAI_APP_BASE_NAME,
  TRITONAI_APP_ID_BASE,
  resolveTritonAiDesktopIdentity,
  isTritonAiNightlyVersion,
} from "@t3tools/contracts";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { clerkFrontendApiHostnameFromPublishableKey } from "@t3tools/shared/relayAuth";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import extractWindowsCuaDriverArchive from "@electron-internal/extract-zip";
import rootPackageJson from "../package.json" with { type: "json" };
import webPackageJson from "../apps/web/package.json" with { type: "json" };
import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };
import desktopRuntimePackageJson from "../apps/desktop-runtime/package.json" with { type: "json" };
import gnomeCaptureBundle from "../apps/desktop/gnome-extension/bundle.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };
import {
  ReleasePackageManifestError,
  releasePackageFiles,
  updateReleasePackageVersions,
} from "./update-release-package-versions.ts";
import { applyWebBrandAssets } from "./apply-web-brand-assets.ts";
import {
  BRAND_ASSET_PATHS,
  resolveWebAssetBrandForChannel,
  type WebAssetBrand,
} from "./lib/brand-assets.ts";
import { getDefaultBuildArch } from "./lib/build-target-arch.ts";
import {
  findInlinedExternalPackages,
  selectCliRuntimeExternalDependencies,
} from "./lib/cli-external-packages.ts";
import { loadManagedHarnessConfigForBuild } from "./lib/managed-harness-config.ts";
import {
  PRODUCTION_PLUGIN_CONFIGURATION_ENV,
  PRODUCTION_PLUGIN_SOURCE_ENV,
  managedPluginProofFileName,
  managedPluginProofInputFileName,
  readManagedPluginBuildConfiguration,
  snapshotManagedPluginComposition,
  verifyManagedPluginValidationReceipt,
  type ManagedPluginComposition,
} from "./lib/managed-plugin-composition.ts";
import { loadRepoEnv } from "./lib/public-config.ts";
import { selectDesktopRuntimeExternalDependencies } from "./lib/desktop-external-packages.ts";
import { resolveCatalogDependencies } from "./lib/resolve-catalog.ts";
import { prepareWindowsCuaDriver } from "./lib/windows-cua-driver.ts";
import { resolveTaggedSourceVersion } from "./lib/tagged-source-version.ts";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import type { PlatformError } from "effect/PlatformError";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

// plist is CommonJS; Node cannot load its named exports from an ES module.

const LINUX_ICON_SIZES = [16, 22, 24, 32, 48, 64, 128, 256, 512] as const;
const DESKTOP_APP_ID = TRITONAI_APP_ID_BASE;
const APPLE_TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/u;

const BuildPlatform = Schema.Literals(["mac", "linux", "win"]);
const BuildArch = Schema.Literals(["arm64", "x64", "universal"]);

const SupportedArchitectures = Schema.Struct({
  os: Schema.Array(Schema.String),
  cpu: Schema.Array(Schema.String),
  libc: Schema.optional(Schema.Array(Schema.String)),
});

const WorkspaceConfig = Schema.Struct({
  catalog: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  supportedArchitectures: Schema.optional(SupportedArchitectures),
});
type WorkspaceConfig = typeof WorkspaceConfig.Type;

const StageWorkspaceConfig = Schema.Struct({
  supportedArchitectures: SupportedArchitectures,
  verifyDepsBeforeRun: Schema.optional(Schema.Boolean),
  // pnpm 11 only reads these from pnpm-workspace.yaml (not package.json#pnpm).
  // Without allowBuilds the staged `vp install --prod` fails with
  // ERR_PNPM_IGNORED_BUILDS for packages that have lifecycle scripts.
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  packageExtensions: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        peerDependenciesMeta: Schema.Record(
          Schema.String,
          Schema.Struct({ optional: Schema.Boolean }),
        ),
      }),
    ),
  ),
  nodeLinker: Schema.optional(Schema.Literals(["hoisted"])),
});
type StageWorkspaceConfig = typeof StageWorkspaceConfig.Type;

// TypeScript is a typings-only peer; pnpm auto-installation would ship a compiler.
const STAGE_PACKAGE_EXTENSIONS = {
  "electron-webauthn": { peerDependenciesMeta: { typescript: { optional: true } } },
  "@electron-webauthn/macos": { peerDependenciesMeta: { typescript: { optional: true } } },
} as const;

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodePluginRuntimeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ name: Schema.String, version: Schema.String })),
);
const decodeReleasePackageManifest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodePreparedServerCacheManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      format: Schema.Literals([1]),
      entries: Schema.Array(Schema.Struct({ file: Schema.String, module: Schema.String })),
    }),
  ),
);
const decodeWorkspaceConfig = Schema.decodeEffect(fromYaml(WorkspaceConfig));
const encodeStageWorkspaceConfig = Schema.encodeEffect(fromYaml(StageWorkspaceConfig));

export const readWorkspaceConfig = Effect.fn("readWorkspaceConfig")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const workspaceYaml = yield* fs.readFileString(path.join(repoRoot, "pnpm-workspace.yaml"));
  return yield* decodeWorkspaceConfig(workspaceYaml);
});

interface DesktopBuildIconAssets {
  readonly macIconPng: string;
  readonly linuxIconPng: string;
  readonly windowsIconIco: string;
}

interface PlatformConfig {
  readonly cliFlag: "--mac" | "--linux" | "--win";
  readonly defaultTarget: string;
  readonly archChoices: ReadonlyArray<typeof BuildArch.Type>;
}

export function resolveResourceMonitorRustTargets(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
): ReadonlyArray<string> {
  if (platform === "mac") {
    if (arch === "universal") {
      return ["aarch64-apple-darwin", "x86_64-apple-darwin"];
    }
    return [arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"];
  }
  if (platform === "linux") {
    return [arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu"];
  }
  return [arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"];
}

export function resourceMonitorExecutableName(platform: typeof BuildPlatform.Type): string {
  return platform === "win" ? "t3-resource-monitor.exe" : "t3-resource-monitor";
}

const PLATFORM_CONFIG: Record<typeof BuildPlatform.Type, PlatformConfig> = {
  mac: {
    cliFlag: "--mac",
    defaultTarget: "dmg",
    archChoices: ["arm64", "x64", "universal"],
  },
  linux: {
    cliFlag: "--linux",
    defaultTarget: "AppImage",
    archChoices: ["x64", "arm64"],
  },
  win: {
    cliFlag: "--win",
    defaultTarget: "nsis",
    archChoices: ["x64", "arm64"],
  },
};

interface BuildCliInput {
  readonly platform: Option.Option<typeof BuildPlatform.Type>;
  readonly target: Option.Option<string>;
  readonly arch: Option.Option<typeof BuildArch.Type>;
  readonly buildVersion: Option.Option<string>;
  readonly outputDir: Option.Option<string>;
  readonly skipBuild: Option.Option<boolean>;
  readonly pluginConfigurationPrevalidated: Option.Option<boolean>;
  readonly pluginValidationReceipt: Option.Option<string>;
  readonly keepStage: Option.Option<boolean>;
  readonly stageOnly: Option.Option<boolean>;
  readonly signed: Option.Option<boolean>;
  readonly verbose: Option.Option<boolean>;
  readonly mockUpdates: Option.Option<boolean>;
  readonly mockUpdateServerPort: Option.Option<number>;
  readonly wslRuntime: Option.Option<string>;
}

function detectHostBuildPlatform(hostPlatform: string): typeof BuildPlatform.Type | undefined {
  if (hostPlatform === "darwin") return "mac";
  if (hostPlatform === "linux") return "linux";
  if (hostPlatform === "win32") return "win";
  return undefined;
}

const getDefaultArch = Effect.fn("getDefaultArch")(function* (platform: typeof BuildPlatform.Type) {
  const config = PLATFORM_CONFIG[platform];
  if (!config) {
    return "x64";
  }

  return yield* getDefaultBuildArch(platform, config);
});

export class MacPasskeySigningConfigurationResolutionError extends Schema.TaggedError<MacPasskeySigningConfigurationResolutionError>()(
  "MacPasskeySigningConfigurationResolutionError",
  {
    cause: Schema.Defect(),
  },
) {
  static fromCause(
    cause: unknown,
  ): MacPasskeySigningConfigurationError | MacPasskeySigningConfigurationResolutionError {
    return isMacPasskeySigningConfigurationError(cause)
      ? cause
      : new MacPasskeySigningConfigurationResolutionError({ cause });
  }

  override get message(): string {
    return "Failed to resolve macOS passkey signing configuration.";
  }
}

export class KeyringNativePackageMissingError extends Schema.TaggedError<KeyringNativePackageMissingError>()(
  "KeyringNativePackageMissingError",
  {
    packageName: Schema.String,
    binaryFileName: Schema.String,
    packageEntryPath: Schema.String,
    platform: BuildPlatform,
    arch: BuildArch,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Keyring native package is missing: ${this.packageName}`;
  }
}

export class ClerkPasskeyNativePackageMissingError extends Schema.TaggedError<ClerkPasskeyNativePackageMissingError>()(
  "ClerkPasskeyNativePackageMissingError",
  {
    packageName: Schema.String,
    binaryFileName: Schema.String,
    packageEntryPath: Schema.String,
    platform: BuildPlatform,
    arch: BuildArch,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Clerk passkey native package is missing: ${this.packageName}`;
  }
}

export class PackagedNativeDependencyMissingError extends Schema.TaggedError<PackagedNativeDependencyMissingError>()(
  "PackagedNativeDependencyMissingError",
  {
    packageName: Schema.String,
    binaryFileName: Schema.String,
    binaryPath: Schema.String,
    platform: BuildPlatform,
    arch: BuildArch,
  },
) {
  override get message(): string {
    return `Packaged native dependency is missing: ${this.packageName}/${this.binaryFileName} at ${this.binaryPath}`;
  }
}

export class PackagedDesktopUpdateConfigMissingError extends Schema.TaggedError<PackagedDesktopUpdateConfigMissingError>()(
  "PackagedDesktopUpdateConfigMissingError",
  {
    configPath: Schema.String,
    platform: Schema.Literals(["mac", "win"]),
    arch: BuildArch,
  },
) {
  override get message(): string {
    return `Packaged desktop update config is missing at ${this.configPath}`;
  }
}

export class DesktopUpdatePublishConfigurationMissingError extends Schema.TaggedError<DesktopUpdatePublishConfigurationMissingError>()(
  "DesktopUpdatePublishConfigurationMissingError",
  {
    platform: Schema.Literals(["mac", "win"]),
    updateChannel: Schema.Literals(["latest", "nightly"]),
  },
) {
  override get message(): string {
    return `Desktop ${this.platform} ${this.updateChannel} builds require updater publish configuration. Set T3CODE_DESKTOP_UPDATE_REPOSITORY=owner/repo (or GITHUB_REPOSITORY), or use --mock-updates for a mock update artifact.`;
  }
}

export class DesktopRuntimeManifestMismatchError extends Schema.TaggedError<DesktopRuntimeManifestMismatchError>()(
  "DesktopRuntimeManifestMismatchError",
  {
    section: Schema.Literals(["dependencies", "optionalDependencies"]),
  },
) {
  override get message(): string {
    return `apps/desktop-runtime/package.json ${this.section} do not match the packaged runtime contract.`;
  }
}

export class DesktopRuntimeDeploymentArchitectureMissingError extends Schema.TaggedError<DesktopRuntimeDeploymentArchitectureMissingError>()(
  "DesktopRuntimeDeploymentArchitectureMissingError",
  {
    missing: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `pnpm-workspace.yaml does not enable the native deployment architectures: ${this.missing.join(", ")}.`;
  }
}

export class ForeignNativePackagesStagedError extends Schema.TaggedError<ForeignNativePackagesStagedError>()(
  "ForeignNativePackagesStagedError",
  {
    target: Schema.String,
    packages: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `The ${this.target} stage contains native packages for other platforms: ${this.packages.join(", ")}.`;
  }
}

export class UnsupportedHostBuildPlatformError extends Schema.TaggedError<UnsupportedHostBuildPlatformError>()(
  "UnsupportedHostBuildPlatformError",
  {
    hostPlatform: Schema.String,
  },
) {
  override get message(): string {
    return `Unsupported host platform '${this.hostPlatform}'.`;
  }
}

export class MissingAzureTrustedSigningConfigurationError extends Schema.TaggedError<MissingAzureTrustedSigningConfigurationError>()(
  "MissingAzureTrustedSigningConfigurationError",
  {
    missingVariables: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Signed Windows builds require Azure Trusted Signing configuration: ${this.missingVariables.join(", ")}.`;
  }
}

export class InvalidAzureTrustedSigningEndpointError extends Schema.TaggedError<InvalidAzureTrustedSigningEndpointError>()(
  "InvalidAzureTrustedSigningEndpointError",
  {},
) {
  override get message(): string {
    return "AZURE_TRUSTED_SIGNING_ENDPOINT must be a valid HTTPS URL.";
  }
}

const ManagedPluginCompositionBuildFailure = Schema.Literals([
  "invalid-composition",
  "invalid-configuration",
  "skip-build",
  "unsupported-platform",
]);

export class ManagedPluginCompositionBuildError extends Schema.TaggedError<ManagedPluginCompositionBuildError>()(
  "ManagedPluginCompositionBuildError",
  {
    failure: ManagedPluginCompositionBuildFailure,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to prepare managed plugin build input: ${this.failure}.`;
  }
}

interface ManagedPluginConfigurationValidationResult {
  readonly provider?: {
    readonly close?: () => Promise<void>;
  };
}

type ManagedPluginConfigurationLoader = (
  packageRoot: string,
  plugin: ManagedPluginComposition["packages"][number],
  configuration: Readonly<Record<string, unknown>>,
) => Promise<ManagedPluginConfigurationValidationResult>;

type ManagedPluginPackageRootResolver = (
  plugin: ManagedPluginComposition["packages"][number],
) => string;

const pluginConfigurationValidationSecretStore = {
  get: () => Effect.succeed(Option.none<Uint8Array>()),
  set: () => Effect.void,
  create: () => Effect.void,
  getOrCreateRandom: (_name: string, bytes: number) => Effect.succeed(new Uint8Array(bytes)),
  remove: () => Effect.void,
};

const productionBuiltinsModuleUrl = new URL(
  "../apps/server/src/integrations/productionBuiltins.ts",
  import.meta.url,
).href;

const loadManagedPluginForConfigurationValidation: ManagedPluginConfigurationLoader = async (
  packageRoot,
  plugin,
  configuration,
) => {
  // Keep the build script inside its TypeScript project while still exercising the exact
  // server-owned production factory. A static cross-project import makes `vp run typecheck`
  // pull the server source graph into scripts/tsconfig.json.
  const productionBuiltins = (await import(productionBuiltinsModuleUrl)) as {
    readonly loadProductionPackageForTest: ManagedPluginConfigurationLoaderWithSecrets;
  };
  return productionBuiltins.loadProductionPackageForTest(
    packageRoot,
    plugin,
    pluginConfigurationValidationSecretStore,
    configuration,
  );
};

type ManagedPluginConfigurationLoaderWithSecrets = (
  packageRoot: string,
  plugin: ManagedPluginComposition["packages"][number],
  secrets: typeof pluginConfigurationValidationSecretStore,
  configuration: Readonly<Record<string, unknown>>,
) => Promise<ManagedPluginConfigurationValidationResult>;

export async function validateManagedPluginBuildConfiguration(
  composition: ManagedPluginComposition,
  configuration: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  packageRootForPlugin: ManagedPluginPackageRootResolver,
  loadPackage: ManagedPluginConfigurationLoader = loadManagedPluginForConfigurationValidation,
): Promise<void> {
  const loaded: Array<ManagedPluginConfigurationValidationResult> = [];
  try {
    for (const plugin of composition.packages) {
      loaded.push(
        await loadPackage(packageRootForPlugin(plugin), plugin, configuration[plugin.id]!),
      );
    }
  } finally {
    await Promise.allSettled(
      loaded.toReversed().map(({ provider }) => Promise.resolve().then(() => provider?.close?.())),
    );
  }
}

export class UnsupportedDesktopBuildArchitectureError extends Schema.TaggedError<UnsupportedDesktopBuildArchitectureError>()(
  "UnsupportedDesktopBuildArchitectureError",
  {
    platform: BuildPlatform,
    arch: BuildArch,
    supportedArchitectures: Schema.Array(BuildArch),
  },
) {
  override get message(): string {
    return `Unsupported architecture '${this.arch}' for ${this.platform}.`;
  }
}

const InvalidMockUpdateServerPortReason = Schema.Literals([
  "not-numeric",
  "not-integer",
  "out-of-range",
]);

export class InvalidMockUpdateServerPortError extends Schema.TaggedError<InvalidMockUpdateServerPortError>()(
  "InvalidMockUpdateServerPortError",
  {
    reason: InvalidMockUpdateServerPortReason,
    inputLength: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Invalid mock update server port.";
  }

  static fromConfigValue(configuredPort: string, cause: unknown) {
    return new InvalidMockUpdateServerPortError({
      reason: invalidMockUpdateServerPortReason(configuredPort),
      inputLength: configuredPort.length,
      cause,
    });
  }
}

export class DesktopBuildManifestRestoreError extends Schema.TaggedError<DesktopBuildManifestRestoreError>()(
  "DesktopBuildManifestRestoreError",
  { failures: Schema.Array(ReleasePackageManifestError) },
) {
  override get message(): string {
    return `Failed to restore release manifests: ${this.failures.map((failure) => failure.filePath).join(", ")}`;
  }
}

export class BuildCommandFailedError extends Schema.TaggedError<BuildCommandFailedError>()(
  "BuildCommandFailedError",
  {
    command: Schema.String,
    exitCode: Schema.Int,
    stdoutTail: Schema.optionalKey(Schema.String),
    stderrTail: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    const outputSections = [
      `Command: ${this.command}`,
      formatOutputSection("stdout", this.stdoutTail ?? ""),
      formatOutputSection("stderr", this.stderrTail ?? ""),
    ].filter((section): section is string => section !== undefined);
    const outputSuffix = outputSections.length > 0 ? `\n\n${outputSections.join("\n\n")}` : "";
    return `Command exited with non-zero exit code (${this.exitCode})${outputSuffix}`;
  }
}

export const LINUX_DESKTOP_BUILD_PREREQUISITES = [
  { id: "cargo", description: "Rust compiler and Cargo", packages: ["cargo", "rustc"] },
  { id: "rust-target", description: "Requested Rust standard library", packages: [] },
  { id: "cc", description: "C/C++ build toolchain", packages: ["build-essential"] },
  { id: "make", description: "Make", packages: ["build-essential"] },
  {
    id: "libsecret",
    description: "libsecret development headers and pkg-config",
    packages: ["libsecret-1-dev", "pkg-config"],
  },
  { id: "imagemagick", description: "ImageMagick", packages: ["imagemagick"] },
] as const;

export class LinuxDesktopBuildPrerequisitesMissingError extends Schema.TaggedError<LinuxDesktopBuildPrerequisitesMissingError>()(
  "LinuxDesktopBuildPrerequisitesMissingError",
  {
    missing: Schema.Array(Schema.String),
    rustTarget: Schema.String,
  },
) {
  override get message(): string {
    const missingRequirements = LINUX_DESKTOP_BUILD_PREREQUISITES.filter((requirement) =>
      this.missing.includes(requirement.id),
    );
    const details = missingRequirements
      .map((requirement) =>
        requirement.packages.length > 0
          ? `  - ${requirement.description} (${requirement.packages.join(", ")})`
          : `  - ${requirement.description}`,
      )
      .join("\n");
    const packages = [
      ...new Set(missingRequirements.flatMap((requirement) => requirement.packages)),
    ];
    return [
      "Linux desktop build prerequisites are missing:",
      details,
      "",
      ...(packages.length > 0
        ? ["On Ubuntu/Debian, install them with:", `  sudo apt-get install ${packages.join(" ")}`]
        : []),
      ...(this.missing.includes("rust-target")
        ? ["Add the requested Rust target with:", `  rustup target add ${this.rustTarget}`]
        : []),
      "",
      "For other distributions, see docs/operations/00_development.md#linux-appimage-prerequisites.",
      "Then rerun `vp run dist:desktop:linux`.",
    ].join("\n");
  }
}

const MAC_DESKTOP_BUILD_PREREQUISITES = [
  { id: "rust", description: "Rust/Cargo and the requested Rust target" },
  { id: "clang", description: "Xcode Command Line Tools (clang)" },
  { id: "make", description: "Xcode Command Line Tools (make)" },
  { id: "sips", description: "macOS image tool (sips)" },
  { id: "iconutil", description: "macOS icon tool (iconutil)" },
  { id: "lipo", description: "Xcode universal-binary tool (lipo)" },
] as const;

export class MacDesktopBuildPrerequisitesMissingError extends Schema.TaggedError<MacDesktopBuildPrerequisitesMissingError>()(
  "MacDesktopBuildPrerequisitesMissingError",
  {
    missing: Schema.Array(Schema.String),
    rustTargets: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    const details = MAC_DESKTOP_BUILD_PREREQUISITES.filter((requirement) =>
      this.missing.includes(requirement.id),
    )
      .map((requirement) => `  - ${requirement.description}`)
      .join("\n");
    return [
      "macOS desktop build prerequisites are missing:",
      details,
      "",
      "Install Apple's build tools with:",
      "  xcode-select --install",
      "Install Rust from https://rustup.rs, then add the requested target(s):",
      `  rustup target add ${this.rustTargets.join(" ")}`,
      "",
      "Then rerun the desktop artifact command.",
    ].join("\n");
  }
}

const WINDOWS_DESKTOP_BUILD_PREREQUISITES = [
  { id: "rust", description: "Rust/Cargo and the requested MSVC Rust target" },
  { id: "python", description: "Python 3 for node-gyp" },
  {
    id: "msvc",
    description: "Visual Studio Build Tools with C++, Windows SDK, and Spectre libraries",
  },
  { id: "tar", description: "tar to inspect the bundled WSL runtime archive" },
] as const;

export class WindowsDesktopBuildPrerequisitesMissingError extends Schema.TaggedError<WindowsDesktopBuildPrerequisitesMissingError>()(
  "WindowsDesktopBuildPrerequisitesMissingError",
  {
    missing: Schema.Array(Schema.String),
    rustTarget: Schema.String,
  },
) {
  override get message(): string {
    const details = WINDOWS_DESKTOP_BUILD_PREREQUISITES.filter((requirement) =>
      this.missing.includes(requirement.id),
    )
      .map((requirement) => `  - ${requirement.description}`)
      .join("\n");
    return [
      "Windows desktop build prerequisites are missing:",
      details,
      "",
      "Install Rust from https://rustup.rs and add the requested target:",
      `  rustup target add ${this.rustTarget}`,
      "Install Python 3 and the Visual Studio Build Tools components listed in",
      "docs/operations/00_development.md#windows-installer-prerequisites.",
      "",
      "Then rerun the desktop artifact command.",
    ].join("\n");
  }
}

export class ResourceMonitorBuildOutputMissingError extends Schema.TaggedError<ResourceMonitorBuildOutputMissingError>()(
  "ResourceMonitorBuildOutputMissingError",
  {
    binaryPath: Schema.String,
    rustTarget: Schema.String,
    platform: BuildPlatform,
    arch: BuildArch,
  },
) {
  override get message(): string {
    return `Resource monitor build for ${this.rustTarget} did not produce ${this.binaryPath}.`;
  }
}

export class CuaDriverArtifactError extends Schema.TaggedError<CuaDriverArtifactError>()(
  "CuaDriverArtifactError",
  {
    operation: Schema.Literals(["download", "checksum", "extract", "prepare"]),
    platform: BuildPlatform,
    arch: BuildArch,
    expectedSha256: Schema.String,
    actualSha256: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} pinned Cua Driver ${CUA_DRIVER_VERSION} for ${this.platform}-${this.arch}.`;
  }
}

const desktopIconPlatformNames = {
  mac: "macOS",
  linux: "Linux",
  win: "Windows",
} satisfies Record<typeof BuildPlatform.Type, string>;

export class LinuxBrowserSecretHostError extends Schema.TaggedError<LinuxBrowserSecretHostError>()(
  "LinuxBrowserSecretHostError",
  { hostPlatform: Schema.String },
) {
  override get message(): string {
    return `Linux desktop builds must run on a Linux host: the browser secret helper links against libsecret and cannot be built on '${this.hostPlatform}'.`;
  }
}

export class DesktopIconSourceMissingError extends Schema.TaggedError<DesktopIconSourceMissingError>()(
  "DesktopIconSourceMissingError",
  {
    platform: BuildPlatform,
    sourcePath: Schema.String,
  },
) {
  override get message(): string {
    return `Desktop ${desktopIconPlatformNames[this.platform]} icon source is missing at ${this.sourcePath}`;
  }
}

export class DesktopDmgBackgroundSourceMissingError extends Schema.TaggedError<DesktopDmgBackgroundSourceMissingError>()(
  "DesktopDmgBackgroundSourceMissingError",
  {
    channel: Schema.Literals(["latest", "nightly"]),
    sourcePath: Schema.String,
  },
) {
  override get message(): string {
    return `Desktop ${this.channel} DMG background source is missing at ${this.sourcePath}`;
  }
}

export class BundledClientAssetsMissingError extends Schema.TaggedError<BundledClientAssetsMissingError>()(
  "BundledClientAssetsMissingError",
  {
    indexPath: Schema.String,
    missingFiles: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    const preview = this.missingFiles.slice(0, 6).join(", ");
    const suffix = this.missingFiles.length > 6 ? ` (+${this.missingFiles.length - 6} more)` : "";
    return `Bundled client references missing files in ${this.indexPath}: ${preview}${suffix}. Rebuild web/server artifacts.`;
  }
}

export class UnsupportedDesktopBuildPlatformError extends Schema.TaggedError<UnsupportedDesktopBuildPlatformError>()(
  "UnsupportedDesktopBuildPlatformError",
  {
    platform: Schema.String,
  },
) {
  override get message(): string {
    return `Unsupported platform '${this.platform}'.`;
  }
}

const dependencyResolutionDescriptions = {
  "server-production": "production dependencies",
  "workspace-overrides": "overrides",
  "desktop-runtime": "desktop runtime dependencies",
} as const;
const DependencyResolutionKind = Schema.Literals([
  "server-production",
  "workspace-overrides",
  "desktop-runtime",
]);

export class DesktopBuildDependencyResolutionError extends Schema.TaggedError<DesktopBuildDependencyResolutionError>()(
  "DesktopBuildDependencyResolutionError",
  {
    kind: DependencyResolutionKind,
    manifestPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not resolve ${dependencyResolutionDescriptions[this.kind]} from ${this.manifestPath}.`;
  }
}

export class MissingServerProductionDependenciesError extends Schema.TaggedError<MissingServerProductionDependenciesError>()(
  "MissingServerProductionDependenciesError",
  {
    manifestPath: Schema.String,
  },
) {
  override get message(): string {
    return `Could not resolve production dependencies from ${this.manifestPath}.`;
  }
}

const DesktopBuildInputArtifact = Schema.Literals([
  "desktop-dist",
  "desktop-resources",
  "server-dist",
  "bundled-server-client",
  "managed-config",
]);
type DesktopBuildInputArtifact = typeof DesktopBuildInputArtifact.Type;
const desktopBuildInputArtifactNames = {
  "desktop-dist": "desktopDist",
  "desktop-resources": "desktopResources",
  "server-dist": "serverDist",
  "bundled-server-client": "bundled server client",
  "managed-config": "validated TritonAI managed config",
} satisfies Record<DesktopBuildInputArtifact, string>;

/**
 * YAML is used by server settings and stays inlined in the server bundle.
 * Its absence means the bundle went back to externalizing its
 * dependencies, which the sidecar's selected runtime closure does not cover.
 */
const BUNDLE_SELF_CONTAINED_SENTINEL = "yaml";

const BUNDLE_SELF_CHECK_TIMEOUT = Duration.seconds(120);
const WINDOWS_PRIMARY_NATIVE_PROBE_TIMEOUT = Duration.seconds(30);

const WINDOWS_PRIMARY_FFF_PROBE_SOURCE = `
const { join } = await import("node:path");
const { pathToFileURL } = await import("node:url");
const { FileFinder } = await import(pathToFileURL(process.argv[1]).href);
const probeRoot = process.argv[2];
const result = FileFinder.create({
  basePath: probeRoot,
  frecencyDbPath: join(probeRoot, "frecency.mdb"),
  historyDbPath: join(probeRoot, "history.mdb"),
  disableWatch: true,
  disableMmapCache: true,
  disableContentIndexing: true,
});
if (!result.ok) throw new Error(result.error);
result.value.destroy();
`;

export class ExternalizedBundleError extends Schema.TaggedError<ExternalizedBundleError>()(
  "ExternalizedBundleError",
  { sentinel: Schema.String, inlinedPackageCount: Schema.Number },
) {
  override get message(): string {
    return `The server bundle did not inline "${this.sentinel}" (${this.inlinedPackageCount} packages inlined). The bundle is meant to be self-contained apart from the runtime externals; if its dependencies are external again they will be absent from the sidecar, and the backend will fail with ERR_MODULE_NOT_FOUND. Check the deps.alwaysBundle wiring in apps/server/vite.config.ts.`;
  }
}

export class BundleNotSelfContainedError extends Schema.TaggedError<BundleNotSelfContainedError>()(
  "BundleNotSelfContainedError",
  { exitCode: Schema.Number, output: Schema.String },
) {
  override get message(): string {
    return `The packaged server bundle could not load from the isolated, extracted sidecar (exit ${this.exitCode}). Anything it imports that is neither a Node built-in nor in the selected runtime-external closure is unavailable to both backends. Output:
${this.output}`;
  }
}

export class InlinedNativePackageError extends Schema.TaggedError<InlinedNativePackageError>()(
  "InlinedNativePackageError",
  { packages: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `The server bundle inlined packages that load native binaries: ${this.packages.join(", ")}. A node-gyp-build style loader resolves prebuilds relative to its own file, so inlined into a chunk it finds none and the importer quietly falls back to a slower JS path. Add them to CLI_RUNTIME_EXTERNAL_PREFIXES in scripts/lib/cli-external-packages.ts so they stay external and are staged in the sidecar.`;
  }
}

export class InlinedExternalPackageError extends Schema.TaggedError<InlinedExternalPackageError>()(
  "InlinedExternalPackageError",
  { packages: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `The server bundle inlined packages that must stay external: ${this.packages.join(", ")}. These are native addons or their loaders; inlined, they resolve prebuilds relative to the bundle and silently lose native acceleration. Check the deps.neverBundle wiring in apps/server/vite.config.ts.`;
  }
}

export class MissingDesktopBuildInputError extends Schema.TaggedError<MissingDesktopBuildInputError>()(
  "MissingDesktopBuildInputError",
  {
    artifact: DesktopBuildInputArtifact,
    artifactPath: Schema.String,
    buildCommand: Schema.Literal("vp run build:desktop"),
  },
) {
  override get message(): string {
    return `Missing ${desktopBuildInputArtifactNames[this.artifact]} at ${this.artifactPath}. Run '${this.buildCommand}' first.`;
  }
}

export class ManagedHarnessConfigArtifactError extends Schema.TaggedError<ManagedHarnessConfigArtifactError>()(
  "ManagedHarnessConfigArtifactError",
  {
    reason: Schema.Literals(["source-invalid", "build-mismatch"]),
    sourcePath: Schema.String,
    bundledPath: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "source-invalid"
      ? `The required TritonAI managed config is invalid at ${this.sourcePath}.`
      : `The bundled TritonAI managed config at ${this.bundledPath} does not match the validated release input.`;
  }
}

export class MacProvisioningProfileNotFoundError extends Schema.TaggedError<MacProvisioningProfileNotFoundError>()(
  "MacProvisioningProfileNotFoundError",
  {
    provisioningProfilePath: Schema.String,
  },
) {
  override get message(): string {
    return `macOS provisioning profile not found: ${this.provisioningProfilePath}`;
  }
}

export class DesktopBuildDistDirectoryMissingError extends Schema.TaggedError<DesktopBuildDistDirectoryMissingError>()(
  "DesktopBuildDistDirectoryMissingError",
  {
    distPath: Schema.String,
    platform: BuildPlatform,
    arch: BuildArch,
  },
) {
  override get message(): string {
    return `Build completed but dist directory was not found at ${this.distPath}`;
  }
}

export class DesktopBuildArtifactCopyError extends Schema.TaggedError<DesktopBuildArtifactCopyError>()(
  "DesktopBuildArtifactCopyError",
  { from: Schema.String, to: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to copy build artifact ${this.from} to ${this.to}.`;
  }
}

export class DesktopBuildNoArtifactsProducedError extends Schema.TaggedError<DesktopBuildNoArtifactsProducedError>()(
  "DesktopBuildNoArtifactsProducedError",
  {
    distPath: Schema.String,
    platform: BuildPlatform,
    arch: BuildArch,
  },
) {
  override get message(): string {
    return `Build completed but no files were produced in ${this.distPath}`;
  }
}

export class MacDesktopAppBundleMissingError extends Schema.TaggedError<MacDesktopAppBundleMissingError>()(
  "MacDesktopAppBundleMissingError",
  {
    appPath: Schema.String,
    arch: BuildArch,
  },
) {
  override get message(): string {
    return `macOS packaging completed without the expected app bundle at ${this.appPath}`;
  }
}

export class WslRuntimeArchiveMissingError extends Schema.TaggedError<WslRuntimeArchiveMissingError>()(
  "WslRuntimeArchiveMissingError",
  {
    archivePath: Schema.String,
  },
) {
  override get message(): string {
    return `WSL runtime archive not found at ${this.archivePath}.`;
  }
}

export class WindowsServerSidecarPackError extends Schema.TaggedError<WindowsServerSidecarPackError>()(
  "WindowsServerSidecarPackError",
  {
    asarPath: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to pack the Windows server sidecar at ${this.asarPath}.`;
  }
}

export class WindowsPrimaryNativeProbeError extends Schema.TaggedError<WindowsPrimaryNativeProbeError>()(
  "WindowsPrimaryNativeProbeError",
  {
    executablePath: Schema.String,
    exitCode: Schema.Number,
    output: Schema.String,
  },
) {
  override get message(): string {
    return `The packaged Windows primary could not load fff from server.asar (exit ${this.exitCode}). Output:\n${this.output}`;
  }
}

const WindowsPackagedPayloadValidationReason = Schema.Literals([
  "packaged-app-missing",
  "sidecar-missing",
  "sidecar-invalid",
  "unpacked-native-missing",
  "resource-monitor-missing",
  "wsl-runtime-missing",
  "wsl-runtime-invalid",
  "file-limit-exceeded",
]);

export class WindowsPackagedPayloadValidationError extends Schema.TaggedError<WindowsPackagedPayloadValidationError>()(
  "WindowsPackagedPayloadValidationError",
  {
    reason: WindowsPackagedPayloadValidationReason,
    packagedAppDir: Schema.String,
    missingFiles: Schema.optionalKey(Schema.Array(Schema.String)),
    fileCount: Schema.optionalKey(Schema.Int),
    fileLimit: Schema.optionalKey(Schema.Int),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "file-limit-exceeded") {
      return `Windows packaged payload contains ${String(this.fileCount)} files; expected at most ${String(this.fileLimit)}.`;
    }
    if (this.reason === "unpacked-native-missing") {
      return `Windows server sidecar is missing ${String(this.missingFiles?.length ?? 0)} unpacked native files.`;
    }
    if (this.reason === "resource-monitor-missing") {
      return "Windows packaged payload is missing the resource monitor executable.";
    }
    if (this.reason === "wsl-runtime-missing") {
      return "Windows packaged payload is missing the WSL runtime archive or SHA-256 sidecar.";
    }
    if (this.reason === "wsl-runtime-invalid") {
      return "Windows packaged payload contains an invalid WSL runtime archive.";
    }
    if (this.reason === "sidecar-invalid") {
      return "Windows packaged payload contains an invalid server.asar sidecar.";
    }
    if (this.reason === "sidecar-missing") {
      return "Windows packaged payload is missing resources/server.asar.";
    }
    return `Windows packaged application directory was not found at ${this.packagedAppDir}.`;
  }
}

export class LinuxIconResizeError extends Schema.TaggedError<LinuxIconResizeError>()(
  "LinuxIconResizeError",
  {
    operation: Schema.Literal("resize"),
    iconSize: Schema.Int,
    primaryTool: Schema.Literal("magick"),
    fallbackTool: Schema.Literal("convert"),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} the Linux desktop icon to ${this.iconSize}x${this.iconSize} with \`${this.primaryTool}\` or \`${this.fallbackTool}\`. Install ImageMagick so either tool is available.`;
  }
}

const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const COMMAND_OUTPUT_TAIL_LENGTH = 20_000;

function appendOutputTail(acc: string, chunk: string): string {
  const next = acc + chunk;
  return next.length > COMMAND_OUTPUT_TAIL_LENGTH ? next.slice(-COMMAND_OUTPUT_TAIL_LENGTH) : next;
}

function formatOutputSection(label: string, output: string): string | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  return `${label} tail:\n${trimmed}`;
}

const collectCommandStream = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  output: NodeJS.WriteStream,
  verbose: boolean,
): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFoldEffect(
      () => "",
      (acc, chunk) =>
        Effect.as(
          verbose ? Effect.sync(() => output.write(chunk)) : Effect.void,
          appendOutputTail(acc, chunk),
        ),
    ),
  );

const spawnAndCollectOutput = Effect.fn("spawnAndCollectOutput")(function* (
  command: ChildProcess.Command,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);

  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );

  return { stdout, stderr, exitCode } as const;
});

const resolveGitCommitHash = Effect.fn("resolveGitCommitHash")(function* (repoRoot: string) {
  const result = yield* spawnAndCollectOutput(
    ChildProcess.make("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: repoRoot,
    }),
  ).pipe(
    Effect.orElseSucceed(() => ({
      stdout: "",
      stderr: "",
      exitCode: 1,
    })),
  );

  if (result.exitCode !== 0) {
    return "unknown";
  }
  const hash = result.stdout.trim();
  if (!/^[0-9a-f]{7,40}$/i.test(hash)) {
    return "unknown";
  }
  return hash.toLowerCase();
});

const resolvePythonForNodeGyp = Effect.fn("resolvePythonForNodeGyp")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcess.Platform;
  const env = yield* Config.all({
    configuredPython: Config.String("npm_config_python").pipe(
      Config.orElse(() => Config.String("PYTHON")),
      Config.option,
    ),
    localAppData: Config.String("LOCALAPPDATA").pipe(Config.option),
  });
  const isPython3 = (candidate: string) =>
    spawnAndCollectOutput(
      ChildProcess.make(candidate, [
        "-c",
        "import sys; raise SystemExit(0 if sys.version_info.major == 3 else 1)",
      ]),
    ).pipe(
      Effect.map((result) => result.exitCode === 0),
      Effect.orElseSucceed(() => false),
    );
  const configured = Option.getOrUndefined(env.configuredPython);
  if (configured && (yield* fs.exists(configured)) && (yield* isPython3(configured))) {
    return configured;
  }

  if (hostPlatform === "win32") {
    const localAppData = Option.getOrUndefined(env.localAppData);
    if (localAppData) {
      for (const version of ["Python313", "Python312", "Python311", "Python310"]) {
        const candidate = path.join(localAppData, "Programs", "Python", version, "python.exe");
        if ((yield* fs.exists(candidate)) && (yield* isPython3(candidate))) {
          return candidate;
        }
      }
    }
  }

  const probe = yield* spawnAndCollectOutput(
    ChildProcess.make("python", ["-c", "import sys;print(sys.executable)"]),
  ).pipe(
    Effect.orElseSucceed(() => ({
      stdout: "",
      stderr: "",
      exitCode: 1,
    })),
  );

  if (probe.exitCode !== 0) {
    return undefined;
  }

  const executable = probe.stdout.trim();
  if (!executable || !(yield* fs.exists(executable)) || !(yield* isPython3(executable))) {
    return undefined;
  }

  return executable;
});

interface ResolvedBuildOptions {
  readonly platform: typeof BuildPlatform.Type;
  readonly target: string;
  readonly arch: typeof BuildArch.Type;
  readonly version: string | undefined;
  readonly outputDir: string;
  readonly skipBuild: boolean;
  readonly pluginConfigurationPrevalidated: boolean;
  readonly pluginValidationReceipt: string | undefined;
  readonly keepStage: boolean;
  readonly stageOnly: boolean;
  readonly signed: boolean;
  readonly verbose: boolean;
  readonly mockUpdates: boolean;
  readonly mockUpdateServerPort: number | undefined;
  readonly wslRuntime: string | undefined;
}

interface StagePackageJson {
  readonly name: string;
  readonly version: string;
  readonly buildVersion: string;
  readonly t3codeCommitHash: string;
  readonly t3codeWebAuthn?: MacWebAuthnEntitlements;
  readonly private: true;
  readonly packageManager: string;
  readonly description: string;
  readonly license: string;
  readonly homepage: string;
  readonly author: string;
  readonly main: string;
  readonly build: Record<string, unknown>;
  readonly dependencies: Record<string, unknown>;
  readonly devDependencies: {
    readonly electron: string;
  };
}

export const STAGE_INSTALL_ARGS = ["install", "--prod"] as const;
export const RUNTIME_DEPLOY_ARGS = [
  "exec",
  "pnpm",
  "--config.inject-workspace-packages=true",
  "--filter",
  "@t3tools/desktop-runtime",
  "deploy",
  "--prod",
  "--frozen-lockfile",
] as const;

// The root workspace installs optional natives for every OS and CPU so one checkout can
// build any target. A macOS stage needs only its own; the rest added ~440 MiB of staged Linux,
// Windows, and unused-architecture binaries to sign, compress, notarize, and download.
// Linux keeps the broad deploy because its stage declares both glibc and musl binaries.
export function resolveRuntimeDeployArgs(input: {
  readonly platform: "mac" | "linux";
  readonly arch: typeof BuildArch.Type;
  readonly stageAppDir: string;
}): ReadonlyArray<string> {
  if (input.platform !== "mac") return [...RUNTIME_DEPLOY_ARGS, input.stageAppDir];
  const { os, cpu } = createStageWorkspaceConfig({
    platform: input.platform,
    arch: input.arch,
  }).supportedArchitectures;
  return [
    ...RUNTIME_DEPLOY_ARGS,
    ...os.map((value) => `--os=${value}`),
    ...cpu.map((value) => `--cpu=${value}`),
    input.stageAppDir,
  ];
}

export interface PackagePlatformManifest {
  readonly name: string;
  readonly version?: string | undefined;
  readonly os?: ReadonlyArray<string> | undefined;
  readonly cpu?: ReadonlyArray<string> | undefined;
}

// npm `os`/`cpu` semantics: a package fits when some target value is listed (or
// only negations are listed) and that value is not negated.
function packageFieldAllows(
  field: ReadonlyArray<string> | undefined,
  targets: ReadonlyArray<string>,
) {
  if (!field || field.length === 0) return true;
  const allowed = field.filter((value) => !value.startsWith("!"));
  return targets.some(
    (value) =>
      !field.includes(`!${value}`) &&
      (allowed.length === 0 || allowed.includes(value) || allowed.includes("any")),
  );
}

export function findForeignNativePackages(
  manifests: ReadonlyArray<PackagePlatformManifest>,
  supported: { readonly os: ReadonlyArray<string>; readonly cpu: ReadonlyArray<string> },
): ReadonlyArray<string> {
  return manifests
    .filter(
      (manifest) =>
        !packageFieldAllows(manifest.os, supported.os) ||
        !packageFieldAllows(manifest.cpu, supported.cpu),
    )
    .map((manifest) => (manifest.version ? `${manifest.name}@${manifest.version}` : manifest.name))
    .toSorted();
}

const decodePackageManifestJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

// Read only the platform fields, tolerating unusual shapes in third-party manifests.
function toPackagePlatformManifest(value: unknown, fallbackName: string): PackagePlatformManifest {
  const manifest =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const strings = (field: unknown) =>
    typeof field === "string"
      ? [field]
      : Array.isArray(field)
        ? field.filter((entry): entry is string => typeof entry === "string")
        : undefined;
  return {
    name: typeof manifest.name === "string" ? manifest.name : fallbackName,
    version: typeof manifest.version === "string" ? manifest.version : undefined,
    os: strings(manifest.os),
    cpu: strings(manifest.cpu),
  };
}

/** Reads each installed package manifest in a pnpm isolated `node_modules/.pnpm` store. */
export const readStagedPackageManifests = Effect.fn("readStagedPackageManifests")(function* (
  stageAppDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = path.join(stageAppDir, "node_modules", ".pnpm");
  const manifests: PackagePlatformManifest[] = [];
  for (const entry of yield* fs.readDirectory(store)) {
    // The store also holds files such as lock.yaml beside its package directories.
    if ((yield* fs.stat(path.join(store, entry))).type !== "Directory") continue;
    const modules = path.join(store, entry, "node_modules");
    if (!(yield* fs.exists(modules))) continue;
    for (const name of yield* fs.readDirectory(modules)) {
      const packageDirs = name.startsWith("@")
        ? (yield* fs.readDirectory(path.join(modules, name))).map((child) => `${name}/${child}`)
        : [name];
      for (const packageDir of packageDirs) {
        const packagePath = path.join(modules, packageDir);
        // Symlinks are this entry's dependencies; each real package is read in its own entry.
        if (Option.isSome(yield* fs.readLink(packagePath).pipe(Effect.option))) continue;
        const manifestPath = path.join(packagePath, "package.json");
        if (!(yield* fs.exists(manifestPath))) continue;
        manifests.push(
          toPackagePlatformManifest(
            yield* decodePackageManifestJson(yield* fs.readFileString(manifestPath)),
            packageDir,
          ),
        );
      }
    }
  }
  return manifests;
});

function removeEnvironmentKeys(environment: NodeJS.ProcessEnv, names: ReadonlyArray<string>): void {
  const excluded = new Set(names.map((name) => name.toUpperCase()));
  for (const key of Object.keys(environment)) {
    if (excluded.has(key.toUpperCase())) delete environment[key];
  }
}

export function createDesktopSourceBuildEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  managedPluginInput: {
    readonly sourceRoot: string;
    readonly serializedConfiguration: string;
  } | null,
): NodeJS.ProcessEnv {
  const buildEnvironment: NodeJS.ProcessEnv = { ...baseEnv };
  removeEnvironmentKeys(buildEnvironment, ["ELECTRON_RUN_AS_NODE"]);
  if (managedPluginInput) {
    buildEnvironment[PRODUCTION_PLUGIN_SOURCE_ENV] = managedPluginInput.sourceRoot;
    buildEnvironment[PRODUCTION_PLUGIN_CONFIGURATION_ENV] =
      managedPluginInput.serializedConfiguration;
  } else {
    delete buildEnvironment[PRODUCTION_PLUGIN_SOURCE_ENV];
    delete buildEnvironment[PRODUCTION_PLUGIN_CONFIGURATION_ENV];
  }
  for (const key of Object.keys(buildEnvironment)) {
    if (key.startsWith("AZURE_")) delete buildEnvironment[key];
  }
  return buildEnvironment;
}

export const DESKTOP_MANAGED_PLUGIN_FILE_SET = {
  from: "apps/server/dist/production-integrations",
  to: "apps/server/dist/production-integrations",
  filter: ["**/*"],
} as const;
export const DESKTOP_ELECTRON_LANGUAGES = ["en-US"] as const;
export const DESKTOP_FILE_EXCLUSIONS = [
  // Cursor walks from argv[1] to platform assets; helpers and native addons need real paths outside ASAR.
  "!**/node_modules/@cursor/sdk-*/**/*",
  "!apps/desktop/prod-resources/cursor-sdk",
  "!apps/desktop/prod-resources/cursor-sdk/**/*",
  // TritonAI Harness always passes the user's installed Claude executable to the SDK,
  // so the SDK's optional platform packages (each a ~200MB bundled executable)
  // are dead weight. The trailing dash keeps the SDK's own JS package.
  "!**/node_modules/@anthropic-ai/claude-agent-sdk-*/**/*",
  "!**/*.map",
  "!**/*.d.cts",
  "!apps/desktop/resources/browser-secret",
  "!apps/desktop/resources/browser-secret/**/*",
  "!apps/desktop/prod-resources/browser-secret",
  "!apps/desktop/prod-resources/browser-secret/**/*",
  "!apps/desktop/prod-resources/apple-speech",
  "!apps/desktop/prod-resources/apple-speech/**/*",
  "!apps/desktop/prod-resources/windows-server",
  "!apps/desktop/prod-resources/windows-server/**/*",
  "!apps/desktop/prod-resources/wsl-runtime.tar.gz",
  "!apps/desktop/prod-resources/wsl-runtime.tar.gz.sha256",
  "!apps/desktop/gnome-extension",
  "!apps/desktop/gnome-extension/**/*",
] as const;
// Windows terminal helpers cannot run on macOS and slow signing and notarization.
export const MAC_FILE_EXCLUSIONS = [
  "!**/node_modules/node-pty/prebuilds/win32-*/**/*",
  "!**/node_modules/node-pty/third_party/conpty/**/*",
] as const;
// Legacy Effect v2 production plugins are staged to a temporary directory before import. Their
// Harness-owned Effect peer is linked from app.asar.unpacked because a filesystem symlink cannot
// traverse Electron's virtual asar filesystem. Keep the full dependency tree available beside
// Effect so its own runtime imports resolve from that real filesystem location.
export const MAC_ASAR_UNPACK = ["**/node_modules/**"] as const;
// Linux builds node-pty from source, so every prebuild in the package is for
// another platform (58 MB of it Windows debug symbols).
export const LINUX_FILE_EXCLUSIONS = [
  ...MAC_FILE_EXCLUSIONS,
  "!**/node_modules/node-pty/prebuilds/darwin-*/**/*",
] as const;

// Native packages (node-pty, objc-js) ship prebuilds for both Darwin architectures; only universal
// apps need both. macOS 27 warns that an arm64 app holding x64-only code won't open on macOS 28.
export function resolveMacFileExclusions(arch?: typeof BuildArch.Type) {
  if (arch === undefined || arch === "universal") {
    return [...MAC_FILE_EXCLUSIONS];
  }

  const unusedArch = arch === "arm64" ? "x64" : "arm64";
  return [...MAC_FILE_EXCLUSIONS, `!**/node_modules/**/prebuilds/darwin-${unusedArch}/**/*`];
}
// Large ASAR sidecars avoid NSIS extracting thousands of loose files during installs and updates.
export const WINDOWS_SERVER_ASAR_RESOURCE = "server.asar";
// Native modules and executables need real paths, so place them in ASAR's .unpacked sibling.
export const WINDOWS_NATIVE_ASAR_UNPACK_GLOB =
  "{**/*.node,**/*.dll,**/*.exe,**/*.so,**/*.so.*,**/*.dylib}";
export const WINDOWS_SERVER_ASAR_UNPACK_GLOBS = [
  "**/*.dll",
  "**/*.exe",
  "**/*.so",
  "**/*.so.*",
  "**/*.dylib",
] as const;
// Keep sidecar exclusions aligned with the app; .bin symlinks are unused and unsupported by ASAR extraction.
export const WINDOWS_SERVER_ASAR_IGNORE_GLOBS = [
  "**/node_modules/@cursor/sdk-*",
  "**/node_modules/@cursor/sdk-*/**",
  "**/node_modules/@anthropic-ai/claude-agent-sdk-*",
  "**/node_modules/@anthropic-ai/claude-agent-sdk-*/**",
  "**/node_modules/.bin",
  "**/node_modules/.bin/**",
  "**/*.map",
] as const;

export function resolveWindowsServerAsarIgnoreGlobs(arch: typeof BuildArch.Type) {
  const unusedArch = arch === "arm64" ? "x64" : "arm64";
  const unusedPrebuild = `**/node_modules/node-pty/prebuilds/win32-${unusedArch}`;
  const unusedConpty = `**/node_modules/node-pty/third_party/conpty/*/win10-${unusedArch}`;

  return [
    ...WINDOWS_SERVER_ASAR_IGNORE_GLOBS,
    unusedPrebuild,
    `${unusedPrebuild}/**`,
    unusedConpty,
    `${unusedConpty}/**`,
  ];
}

export const WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = 80;
export const WINDOWS_SERVER_RESOURCE_SOURCE_DIR = "apps/desktop/prod-resources/windows-server";
export const WINDOWS_SERVER_EXTRA_RESOURCES = [
  {
    from: WINDOWS_SERVER_RESOURCE_SOURCE_DIR,
    to: ".",
    filter: [WINDOWS_SERVER_ASAR_RESOURCE, `${WINDOWS_SERVER_ASAR_RESOURCE}.unpacked/**/*`],
  },
] as const;
export const WSL_RUNTIME_ARCHIVE_NAME = "wsl-runtime.tar.gz";
export const WSL_RUNTIME_ARCHIVE_HASH_NAME = `${WSL_RUNTIME_ARCHIVE_NAME}.sha256`;
export const WSL_RUNTIME_ARCHIVE_EXTRA_RESOURCE = {
  from: `apps/desktop/prod-resources/${WSL_RUNTIME_ARCHIVE_NAME}`,
  to: WSL_RUNTIME_ARCHIVE_NAME,
} as const;
export const WSL_RUNTIME_ARCHIVE_HASH_EXTRA_RESOURCE = {
  from: `apps/desktop/prod-resources/${WSL_RUNTIME_ARCHIVE_HASH_NAME}`,
  to: WSL_RUNTIME_ARCHIVE_HASH_NAME,
} as const;

export const bundlesWslRuntime = (input: {
  readonly platform: typeof BuildPlatform.Type;
  readonly runtimeArchivePath: string | undefined;
}): boolean => input.platform === "win" && input.runtimeArchivePath !== undefined;

export const WSL_RUNTIME_EXTRA_RESOURCES = [
  WSL_RUNTIME_ARCHIVE_EXTRA_RESOURCE,
  WSL_RUNTIME_ARCHIVE_HASH_EXTRA_RESOURCE,
] as const;
export const DESKTOP_EXTRA_RESOURCES = [
  {
    from: "apps/desktop/prod-resources/cursor-sdk",
    to: "node_modules/@cursor",
  },
  {
    from: "apps/desktop/prod-resources/resource-monitor",
    to: "resource-monitor",
  },
  {
    from: "apps/desktop/prod-resources/cua-driver",
    to: "cua-driver",
  },
] as const;
export const LINUX_CAPTURE_EXTRA_RESOURCES = [
  {
    from: "apps/desktop/prod-resources/hyprland-capture",
    to: "hyprland-capture",
  },
  {
    from: "apps/desktop/prod-resources/kde-capture",
    to: "kde-capture",
  },
  {
    from: "apps/desktop/gnome-extension",
    to: "gnome-extension",
    filter: gnomeCaptureBundle.files,
  },
] as const;
export const LINUX_BROWSER_SECRET_EXTRA_RESOURCES = [
  { from: "apps/desktop/prod-resources/browser-secret", to: "browser-secret" },
] as const;
export const MAC_APPLE_SPEECH_EXTRA_RESOURCES = [
  { from: "apps/desktop/prod-resources/apple-speech", to: "apple-speech" },
] as const;

export { extractWindowsCuaDriverArchive };

export const CUA_DRIVER_VERSION = "0.19.3" as const;

interface CuaDriverReleaseAsset {
  readonly fileName: string;
  readonly sha256: string;
}

const CUA_DRIVER_RELEASE_ASSETS = {
  mac: {
    fileName: `cua-driver-rs-${CUA_DRIVER_VERSION}-darwin-universal-binary.tar.gz`,
    sha256: "733e28a3782ac8d325f8fce8b5d97486c1054af755b40dfd086151b34c79377e",
  },
  "linux-x64": {
    fileName: `cua-driver-rs-${CUA_DRIVER_VERSION}-linux-x86_64-binary.tar.gz`,
    sha256: "3db9d4257d84bacaf7eb104d225f85613ce67edbb20d6eeb83c1384b6d8a5b10",
  },
  "linux-arm64": {
    fileName: `cua-driver-rs-${CUA_DRIVER_VERSION}-linux-arm64-binary.tar.gz`,
    sha256: "68c4bc4455250384b6e0fc6ab99ed2be5de8944de4ecea00fc3f4a88d8f4d460",
  },
  "win-x64": {
    fileName: `cua-driver-rs-${CUA_DRIVER_VERSION}-windows-x86_64-binary.zip`,
    sha256: "51a316b14ec9667c04106d8aff80d696ded427cb64cef48de09095e4709f583d",
  },
  "win-arm64": {
    fileName: `cua-driver-rs-${CUA_DRIVER_VERSION}-windows-arm64-binary.zip`,
    sha256: "a26b27ae3470f36fa4b12805caae88db510e5cd60e30522bda6b492963727701",
  },
} as const satisfies Record<string, CuaDriverReleaseAsset>;

export function resolveCuaDriverReleaseAsset(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
): CuaDriverReleaseAsset & { readonly url: string } {
  const key = platform === "mac" ? "mac" : (`${platform}-${arch}` as const);
  const asset = CUA_DRIVER_RELEASE_ASSETS[key as keyof typeof CUA_DRIVER_RELEASE_ASSETS];
  if (!asset) throw new Error(`Unsupported Cua Driver release target: ${platform}-${arch}`);
  return {
    ...asset,
    url: `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/${asset.fileName}`,
  };
}

export interface MacPasskeySigningConfiguration {
  readonly appId: string;
  readonly teamId: string;
  readonly rpDomains: readonly string[];
  readonly provisioningProfilePath: string;
}

export const InvalidMacPasskeyRpDomainReason = Schema.Literals([
  "empty",
  "scheme-not-allowed",
  "parse-failed",
  "credentials-not-allowed",
  "port-not-allowed",
  "path-not-allowed",
  "query-not-allowed",
  "fragment-not-allowed",
  "hostname-mismatch",
]);
export type InvalidMacPasskeyRpDomainReason = typeof InvalidMacPasskeyRpDomainReason.Type;

export class InvalidMacPasskeyRpDomainError extends Schema.TaggedError<InvalidMacPasskeyRpDomainError>()(
  "InvalidMacPasskeyRpDomainError",
  {
    reason: InvalidMacPasskeyRpDomainReason,
    inputLength: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Invalid passkey RP domain (${this.reason}).`;
  }
}

export class InvalidAppleTeamIdError extends Schema.TaggedError<InvalidAppleTeamIdError>()(
  "InvalidAppleTeamIdError",
  {
    teamId: Schema.String,
  },
) {
  override get message(): string {
    return `T3CODE_APPLE_TEAM_ID '${this.teamId}' must be a 10-character Apple Developer Team ID.`;
  }
}

export class MissingMacPasskeyProvisioningProfileError extends Schema.TaggedError<MissingMacPasskeyProvisioningProfileError>()(
  "MissingMacPasskeyProvisioningProfileError",
  {},
) {
  override get message(): string {
    return "T3CODE_MACOS_PROVISIONING_PROFILE must point to an Associated Domains provisioning profile.";
  }
}

export class MissingMacPasskeyDomainConfigurationError extends Schema.TaggedError<MissingMacPasskeyDomainConfigurationError>()(
  "MissingMacPasskeyDomainConfigurationError",
  {},
) {
  override get message(): string {
    return "T3CODE_CLERK_PUBLISHABLE_KEY or T3CODE_CLERK_PASSKEY_RP_DOMAINS is required for signed macOS passkey builds.";
  }
}

export class InvalidMacPasskeyPublishableKeyError extends Schema.TaggedError<InvalidMacPasskeyPublishableKeyError>()(
  "InvalidMacPasskeyPublishableKeyError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "T3CODE_CLERK_PUBLISHABLE_KEY is invalid.";
  }
}

export class MissingMacPasskeyRpDomainError extends Schema.TaggedError<MissingMacPasskeyRpDomainError>()(
  "MissingMacPasskeyRpDomainError",
  {},
) {
  override get message(): string {
    return "At least one Clerk passkey RP domain is required.";
  }
}

export const MacPasskeySigningConfigurationError = Schema.Union([
  InvalidMacPasskeyRpDomainError,
  InvalidAppleTeamIdError,
  MissingMacPasskeyProvisioningProfileError,
  MissingMacPasskeyDomainConfigurationError,
  InvalidMacPasskeyPublishableKeyError,
  MissingMacPasskeyRpDomainError,
]);
export type MacPasskeySigningConfigurationError = typeof MacPasskeySigningConfigurationError.Type;
export const isMacPasskeySigningConfigurationError = Schema.is(MacPasskeySigningConfigurationError);

function normalizePasskeyRpDomain(value: string): string {
  const normalized = value.trim().toLowerCase();
  const inputLength = value.length;
  if (normalized.length === 0) {
    throw new InvalidMacPasskeyRpDomainError({ reason: "empty", inputLength });
  }
  if (/^[a-z][a-z\d+.-]*:\/\//u.test(normalized)) {
    throw new InvalidMacPasskeyRpDomainError({
      reason: "scheme-not-allowed",
      inputLength,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(`https://${normalized}`);
  } catch (cause) {
    throw new InvalidMacPasskeyRpDomainError({ reason: "parse-failed", inputLength, cause });
  }

  let reason: InvalidMacPasskeyRpDomainReason | undefined;
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    reason = "credentials-not-allowed";
  } else if (parsed.port.length > 0) {
    reason = "port-not-allowed";
  } else if (parsed.pathname !== "/") {
    reason = "path-not-allowed";
  } else if (parsed.search.length > 0) {
    reason = "query-not-allowed";
  } else if (parsed.hash.length > 0) {
    reason = "fragment-not-allowed";
  } else if (parsed.host !== normalized) {
    reason = "hostname-mismatch";
  }
  if (reason) {
    throw new InvalidMacPasskeyRpDomainError({ reason, inputLength });
  }

  return parsed.hostname;
}

export function resolveMacPasskeySigningConfiguration(
  env: Readonly<Record<string, string | undefined>>,
): MacPasskeySigningConfiguration {
  const teamId = env.T3CODE_APPLE_TEAM_ID?.trim().toUpperCase() ?? "";
  if (!APPLE_TEAM_ID_PATTERN.test(teamId)) {
    throw new InvalidAppleTeamIdError({ teamId });
  }

  const provisioningProfilePath = env.T3CODE_MACOS_PROVISIONING_PROFILE?.trim() ?? "";
  if (provisioningProfilePath.length === 0) {
    throw new MissingMacPasskeyProvisioningProfileError();
  }

  const configuredRpDomains = env.T3CODE_CLERK_PASSKEY_RP_DOMAINS?.trim();
  let rpDomains: readonly string[];
  if (configuredRpDomains) {
    rpDomains = configuredRpDomains.split(",").map(normalizePasskeyRpDomain);
  } else {
    const publishableKey = env.T3CODE_CLERK_PUBLISHABLE_KEY?.trim();
    if (!publishableKey) {
      throw new MissingMacPasskeyDomainConfigurationError();
    }
    let hostname: string;
    try {
      hostname = clerkFrontendApiHostnameFromPublishableKey(publishableKey);
    } catch (cause) {
      throw new InvalidMacPasskeyPublishableKeyError({ cause });
    }
    rpDomains = [normalizePasskeyRpDomain(hostname)];
  }

  const uniqueRpDomains = [...new Set(rpDomains)];
  if (uniqueRpDomains.length === 0) {
    throw new MissingMacPasskeyRpDomainError();
  }

  return {
    appId: DESKTOP_APP_ID,
    teamId,
    rpDomains: uniqueRpDomains,
    provisioningProfilePath,
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

const MAC_HARDENED_RUNTIME_ENTITLEMENTS = `    <key>com.apple.security.cs.allow-jit</key>
    <true/>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
    <true/>
    <key>com.apple.security.cs.disable-library-validation</key>
    <true/>
    <key>com.apple.security.device.audio-input</key>
    <true/>
    <key>com.apple.security.device.camera</key>
    <true/>
    <key>com.apple.security.automation.apple-events</key>
    <true/>`;

/**
 * Passkey entitlements for the in-app browser. Each is granted only when the
 * provisioning profile authorizes it: macOS refuses to launch an app that
 * claims a restricted entitlement its embedded profile does not carry.
 */
export interface MacWebAuthnEntitlements {
  readonly touchIdKeychainAccessGroup: string | undefined;
  readonly browserPasskeys: boolean;
}

const BROWSER_PASSKEYS_ENTITLEMENT = "com.apple.developer.web-browser.public-key-credential";

const ProvisioningProfilePlist = Schema.Struct({
  Entitlements: Schema.Struct({
    "keychain-access-groups": Schema.optional(Schema.Array(Schema.String)),
    [BROWSER_PASSKEYS_ENTITLEMENT]: Schema.optional(Schema.Boolean),
  }),
});
const isProvisioningProfilePlist = Schema.is(ProvisioningProfilePlist);

const readProfileEntitlements = (provisioningProfile: string) => {
  const start = provisioningProfile.indexOf("<?xml");
  const end = provisioningProfile.indexOf("</plist>", start);
  if (start === -1 || end === -1) return undefined;
  try {
    const profile: unknown = Plist.parse(provisioningProfile.slice(start, end + "</plist>".length));
    return isProvisioningProfilePlist(profile) ? profile.Entitlements : undefined;
  } catch {
    return undefined;
  }
};

export function resolveMacWebAuthnEntitlements(
  provisioningProfile: string,
  configuration: Pick<MacPasskeySigningConfiguration, "appId" | "teamId">,
): MacWebAuthnEntitlements {
  const entitlements = readProfileEntitlements(provisioningProfile);
  const keychainAccessGroup = `${configuration.teamId}.${configuration.appId}.webauthn`;
  const keychainGroupAuthorized = (entitlements?.["keychain-access-groups"] ?? []).some((group) =>
    group.endsWith("*")
      ? keychainAccessGroup.startsWith(group.slice(0, -1))
      : group === keychainAccessGroup,
  );
  return {
    touchIdKeychainAccessGroup: keychainGroupAuthorized ? keychainAccessGroup : undefined,
    browserPasskeys: entitlements?.[BROWSER_PASSKEYS_ENTITLEMENT] === true,
  };
}

export function renderMacPasskeyEntitlements(
  configuration: MacPasskeySigningConfiguration,
  webAuthn: MacWebAuthnEntitlements = {
    touchIdKeychainAccessGroup: undefined,
    browserPasskeys: false,
  },
): string {
  const associatedDomains = configuration.rpDomains
    .map((domain) => `      <string>webcredentials:${escapeXml(domain)}</string>`)
    .join("\n");
  const keychainAccessGroups = webAuthn.touchIdKeychainAccessGroup
    ? `
    <key>keychain-access-groups</key>
    <array>
      <string>${escapeXml(webAuthn.touchIdKeychainAccessGroup)}</string>
    </array>`
    : "";
  const browserPasskeys = webAuthn.browserPasskeys
    ? `
    <key>${BROWSER_PASSKEYS_ENTITLEMENT}</key>
    <true/>`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>com.apple.application-identifier</key>
    <string>${escapeXml(`${configuration.teamId}.${configuration.appId}`)}</string>
    <key>com.apple.developer.team-identifier</key>
    <string>${escapeXml(configuration.teamId)}</string>
    <key>com.apple.developer.associated-domains</key>
    <array>
${associatedDomains}
    </array>${keychainAccessGroups}${browserPasskeys}
${MAC_HARDENED_RUNTIME_ENTITLEMENTS}
  </dict>
</plist>
`;
}

export function renderMacInheritedEntitlements(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
${MAC_HARDENED_RUNTIME_ENTITLEMENTS}
  </dict>
</plist>
`;
}

export function resolveFffNativeDependencies(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
  version: string,
): Record<string, string> {
  const architectures = arch === "universal" ? (["arm64", "x64"] as const) : [arch];

  if (platform === "mac") {
    return Object.fromEntries(
      architectures.map((architecture) => [`@ff-labs/fff-bin-darwin-${architecture}`, version]),
    );
  }

  if (platform === "win") {
    return Object.fromEntries(
      architectures.map((architecture) => [`@ff-labs/fff-bin-win32-${architecture}`, version]),
    );
  }

  return Object.fromEntries(
    architectures.flatMap((architecture) =>
      ["gnu", "musl"].map((libc) => [`@ff-labs/fff-bin-linux-${architecture}-${libc}`, version]),
    ),
  );
}

export interface FfiRsNativeArtifact {
  readonly packageName: string;
  readonly binaryFileName: string;
}

export function resolveFfiRsNativeArtifacts(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
): readonly FfiRsNativeArtifact[] {
  const architectures = arch === "universal" ? (["arm64", "x64"] as const) : [arch];

  if (platform === "mac") {
    return architectures.map((architecture) => ({
      packageName: `@yuuang/ffi-rs-darwin-${architecture}`,
      binaryFileName: `ffi-rs.darwin-${architecture}.node`,
    }));
  }

  if (platform === "win") {
    return architectures.flatMap((architecture) => [
      {
        packageName: `@yuuang/ffi-rs-win32-${architecture}-msvc`,
        binaryFileName: `ffi-rs.win32-${architecture}-msvc.node`,
      },
      // The Windows distribution also runs the server inside Linux/glibc WSL.
      {
        packageName: `@yuuang/ffi-rs-linux-${architecture}-gnu`,
        binaryFileName: `ffi-rs.linux-${architecture}-gnu.node`,
      },
    ]);
  }

  return architectures.map((architecture) => ({
    packageName: `@yuuang/ffi-rs-linux-${architecture}-gnu`,
    binaryFileName: `ffi-rs.linux-${architecture}-gnu.node`,
  }));
}

export function resolveFfiRsNativeDependencies(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
  version: string,
): Record<string, string> {
  return Object.fromEntries(
    resolveFfiRsNativeArtifacts(platform, arch).map(({ packageName }) => [packageName, version]),
  );
}

export function resolveCuaDriverNativeDependencies(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
  version: string,
): Record<string, string> {
  const architectures = arch === "universal" ? (["arm64", "x64"] as const) : [arch];
  const platformName = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  const suffix = platform === "win" ? "-msvc" : platform === "linux" ? "-gnu" : "";

  return Object.fromEntries(
    architectures.map((architecture) => [
      `@trycua/cua-driver-${platformName}-${architecture}${suffix}`,
      version,
    ]),
  );
}

// cua-driver loads its native library through @ubjs/node, whose workspace patch
// redirects that load to app.asar.unpacked. Stage patches only apply to direct
// dependencies, so declare the patched version directly wherever cua-driver is
// installed from inside app.asar.
export function resolveCuaDriverPatchedLoaderDependencies(
  patchedDependencies: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.keys(patchedDependencies)
      .filter((patchKey) => getPatchedDependencyPackageName(patchKey) === "@ubjs/node")
      .map((patchKey) => ["@ubjs/node", patchKey.slice("@ubjs/node@".length)]),
  );
}

function recordsEqual(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftEntries = Object.entries(left).sort(([a], [b]) => a.localeCompare(b));
  const rightEntries = Object.entries(right).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(leftEntries) === JSON.stringify(rightEntries);
}

export function resolveDesktopRuntimeNativeDependencies(): Record<string, string> {
  const fffVersion = serverPackageJson.dependencies["@ff-labs/fff-node"];
  const ffiRsVersion = serverPackageJson.dependencies["ffi-rs"];
  const cuaDriverVersion = desktopPackageJson.dependencies["@trycua/cua-driver"];
  return {
    ...resolveFffNativeDependencies("mac", "universal", fffVersion),
    ...resolveFffNativeDependencies("win", "universal", fffVersion),
    ...resolveFffNativeDependencies("linux", "universal", fffVersion),
    ...resolveFfiRsNativeDependencies("mac", "universal", ffiRsVersion),
    ...resolveFfiRsNativeDependencies("win", "universal", ffiRsVersion),
    ...resolveCuaDriverNativeDependencies("mac", "universal", cuaDriverVersion),
    ...resolveCuaDriverNativeDependencies("win", "universal", cuaDriverVersion),
    ...resolveCuaDriverNativeDependencies("linux", "universal", cuaDriverVersion),
  };
}

// macOS and Linux run both processes from one app.asar, so the stage installs
// the union of what each bundle leaves external and nothing else.
export function resolveMergedStageDependencies(input: {
  readonly platform: "mac" | "linux";
  readonly serverDependencies: Record<string, string>;
  readonly desktopDependencies: Record<string, string>;
  readonly arch: typeof BuildArch.Type;
  readonly fffNodeVersion: string;
}) {
  return {
    ...selectCliRuntimeExternalDependencies(input.serverDependencies),
    ...input.desktopDependencies,
    ...resolveFffNativeDependencies(input.platform, input.arch, input.fffNodeVersion),
  };
}

export function resolveMacStageDependencies(input: {
  readonly serverDependencies: Record<string, string>;
  readonly desktopDependencies: Record<string, string>;
  readonly arch: typeof BuildArch.Type;
  readonly fffNodeVersion: string;
}) {
  return resolveMergedStageDependencies({ ...input, platform: "mac" });
}

/** Cursor's helper lookup falls through the archive to this real resources tree. */
export const stageCursorSdkPlatformPackages = Effect.fn("stageCursorSdkPlatformPackages")(
  function* (nodeModulesDir: string, destination: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(destination, { recursive: true });
    const sdkDirectory = path.join(nodeModulesDir, "@cursor/sdk");
    if (!(yield* fs.exists(sdkDirectory))) return;
    const cursorDirectory = path.dirname(yield* fs.realPath(sdkDirectory));
    for (const name of yield* fs.readDirectory(cursorDirectory)) {
      if (!name.startsWith("sdk-")) continue;
      const source = yield* fs.realPath(path.join(cursorDirectory, name));
      yield* fs.copy(source, path.join(destination, name));
    }
  },
);

export interface ClerkPasskeyNativeArtifact {
  readonly packageName: string;
  readonly binaryFileName: string;
}

export function resolveClerkPasskeyNativeArtifacts(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
): readonly ClerkPasskeyNativeArtifact[] {
  const architectures = arch === "universal" ? (["arm64", "x64"] as const) : [arch];

  if (platform === "mac") {
    return architectures.map((architecture) => ({
      packageName: `@clerk/electron-passkeys-darwin-${architecture}`,
      binaryFileName: `electron-passkeys.darwin-${architecture}.node`,
    }));
  }

  if (platform === "win") {
    return architectures.map((architecture) => ({
      packageName: `@clerk/electron-passkeys-win32-${architecture}-msvc`,
      binaryFileName: `electron-passkeys.win32-${architecture}-msvc.node`,
    }));
  }

  return [];
}

export function resolveKeyringNativeArtifacts(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
): readonly ClerkPasskeyNativeArtifact[] {
  const architectures = arch === "universal" ? (["arm64", "x64"] as const) : [arch];

  if (platform === "mac") {
    return architectures.map((architecture) => ({
      packageName: `@napi-rs/keyring-darwin-${architecture}`,
      binaryFileName: `keyring.darwin-${architecture}.node`,
    }));
  }

  if (platform === "win") {
    return architectures.map((architecture) => ({
      packageName: `@napi-rs/keyring-win32-${architecture}-msvc`,
      binaryFileName: `keyring.win32-${architecture}-msvc.node`,
    }));
  }

  return architectures.map((architecture) => ({
    packageName: `@napi-rs/keyring-linux-${architecture}-gnu`,
    binaryFileName: `keyring.linux-${architecture}-gnu.node`,
  }));
}

/** electron-builder omits pnpm-nested platform packages; stage keyring's binary beside its loader, which checks there first. */
const stageKeyringNativeBinaries = Effect.fn("stageKeyringNativeBinaries")(function* (
  stageAppDir: string,
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packageEntryPath = yield* fs.realPath(
    path.join(stageAppDir, "node_modules", "@napi-rs", "keyring", "index.js"),
  );
  const packageDir = path.dirname(packageEntryPath);
  const packageRequire = NodeModule.createRequire(packageEntryPath);

  for (const artifact of resolveKeyringNativeArtifacts(platform, arch)) {
    const sourcePath = yield* Effect.try({
      try: () => packageRequire.resolve(`${artifact.packageName}/${artifact.binaryFileName}`),
      catch: (cause) =>
        new KeyringNativePackageMissingError({
          packageName: artifact.packageName,
          binaryFileName: artifact.binaryFileName,
          packageEntryPath,
          platform,
          arch,
          cause,
        }),
    });
    yield* fs.copyFile(sourcePath, path.join(packageDir, artifact.binaryFileName));
  }
});

// Stage pnpm-nested Clerk binaries beside index.js so the loader finds them and electron-builder unpacks them.
const stageClerkPasskeyNativeBinaries = Effect.fn("stageClerkPasskeyNativeBinaries")(function* (
  stageAppDir: string,
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packageEntryPath = yield* fs.realPath(
    path.join(stageAppDir, "node_modules", "@clerk", "electron-passkeys", "index.js"),
  );
  const packageDir = path.dirname(packageEntryPath);
  const packageRequire = NodeModule.createRequire(packageEntryPath);

  for (const artifact of resolveClerkPasskeyNativeArtifacts(platform, arch)) {
    const sourcePath = yield* Effect.try({
      try: () => packageRequire.resolve(artifact.packageName),
      catch: (cause) =>
        new ClerkPasskeyNativePackageMissingError({
          packageName: artifact.packageName,
          binaryFileName: artifact.binaryFileName,
          packageEntryPath,
          platform,
          arch,
          cause,
        }),
    });
    yield* fs.copyFile(sourcePath, path.join(packageDir, artifact.binaryFileName));
  }
});

function resolvePackagedResourcesDirectory(
  stageDistDir: string,
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
  productName: string,
  path: Path.Path,
): string {
  if (platform === "mac") {
    return path.join(
      stageDistDir,
      resolveMacAppBundleDirectoryName(arch),
      `${productName}.app`,
      "Contents",
      "Resources",
    );
  }
  const unpackedDirectory =
    platform === "win"
      ? arch === "x64"
        ? "win-unpacked"
        : `win-${arch}-unpacked`
      : arch === "arm64"
        ? "linux-arm64-unpacked"
        : "linux-unpacked";
  return path.join(stageDistDir, unpackedDirectory, "resources");
}

export const assertPackagedDesktopUpdateConfig = Effect.fn("assertPackagedDesktopUpdateConfig")(
  function* (input: {
    readonly stageDistDir: string;
    readonly platform: typeof BuildPlatform.Type;
    readonly arch: typeof BuildArch.Type;
    readonly productName: string;
    readonly version?: string;
  }) {
    if (
      input.platform === "linux" ||
      (input.version !== undefined && isDesktopPreviewVersion(input.version))
    )
      return;

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configPath = path.join(
      resolvePackagedResourcesDirectory(
        input.stageDistDir,
        input.platform,
        input.arch,
        input.productName,
        path,
      ),
      "app-update.yml",
    );
    if (!(yield* fs.exists(configPath))) {
      return yield* new PackagedDesktopUpdateConfigMissingError({
        configPath,
        platform: input.platform,
        arch: input.arch,
      });
    }
  },
);

export const assertPackagedFfiRsNativeBinaries = Effect.fn("assertPackagedFfiRsNativeBinaries")(
  function* (input: {
    readonly stageDistDir: string;
    readonly platform: typeof BuildPlatform.Type;
    readonly arch: typeof BuildArch.Type;
    readonly productName: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resourcesDir = resolvePackagedResourcesDirectory(
      input.stageDistDir,
      input.platform,
      input.arch,
      input.productName,
      path,
    );

    for (const artifact of resolveFfiRsNativeArtifacts(input.platform, input.arch)) {
      // Only Windows PE addons are unpacked from server.asar. Linux addons stay
      // archived, and WSL executes the separately validated Linux CLI archive.
      if (input.platform === "win" && artifact.packageName.startsWith("@yuuang/ffi-rs-linux-")) {
        continue;
      }
      const binaryPath = path.join(
        resourcesDir,
        input.platform === "win" ? `${WINDOWS_SERVER_ASAR_RESOURCE}.unpacked` : "app.asar.unpacked",
        "node_modules",
        ...artifact.packageName.split("/"),
        artifact.binaryFileName,
      );
      if (!(yield* fs.exists(binaryPath))) {
        return yield* new PackagedNativeDependencyMissingError({
          ...artifact,
          binaryPath,
          platform: input.platform,
          arch: input.arch,
        });
      }
    }
  },
);

export function createStageWorkspaceConfig(input: {
  readonly platform: typeof BuildPlatform.Type;
  readonly arch: typeof BuildArch.Type;
  readonly allowBuilds?: Record<string, boolean>;
  readonly patchedDependencies?: Record<string, string>;
  readonly overrides?: Record<string, string>;
}): StageWorkspaceConfig {
  const { platform, arch, allowBuilds, patchedDependencies, overrides } = input;
  const hostOs = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  const hostCpu = arch === "universal" ? ["arm64", "x64"] : [arch];
  // Linux AppImages require glibc native optional dependencies; tell pnpm explicitly.
  const supportedArchitectures =
    platform === "linux"
      ? {
          os: [hostOs],
          cpu: hostCpu,
          libc: ["glibc"],
        }
      : {
          os: [hostOs],
          cpu: hostCpu,
        };

  return {
    supportedArchitectures,
    // Electron Builder probes the workspace with `pnpm exec pwd`. pnpm 11's
    // default auto-install can purge this already deployed runtime after its
    // packaging manifest is rewritten, then fail against the source catalogs.
    verifyDepsBeforeRun: false,
    ...(allowBuilds && Object.keys(allowBuilds).length > 0 ? { allowBuilds } : {}),
    ...(patchedDependencies && Object.keys(patchedDependencies).length > 0
      ? { patchedDependencies }
      : {}),
    ...(overrides && Object.keys(overrides).length > 0 ? { overrides } : {}),
    packageExtensions: STAGE_PACKAGE_EXTENSIONS,
  };
}

export function findMissingRuntimeDeploymentArchitectures(input: {
  readonly configured: StageWorkspaceConfig["supportedArchitectures"] | undefined;
  readonly hostPlatform: NodeJS.Platform;
  readonly hostArch: NodeJS.Architecture;
  readonly hostLibc?: "glibc" | "musl";
  readonly targetPlatform: typeof BuildPlatform.Type;
  readonly targetArch: typeof BuildArch.Type;
}): ReadonlyArray<string> {
  // Windows installs runtime dependencies in target-specific staging workspaces.
  if (input.targetPlatform === "win") return [];
  const required = createStageWorkspaceConfig({
    platform: input.targetPlatform,
    arch: input.targetArch,
  }).supportedArchitectures;
  const configured = input.configured;
  if (!configured) {
    return [
      ...required.os.map((value) => `os:${value}`),
      ...required.cpu.map((value) => `cpu:${value}`),
      ...(required.libc ?? []).map((value) => `libc:${value}`),
    ];
  }

  const configuredOs = new Set(
    configured.os.map((value) => (value === "current" ? input.hostPlatform : value)),
  );
  const configuredCpu = new Set(
    configured.cpu.map((value) => (value === "current" ? input.hostArch : value)),
  );
  const configuredLibc = new Set(
    (configured.libc ?? []).map((value) =>
      value === "current" && input.hostLibc ? input.hostLibc : value,
    ),
  );

  return [
    ...required.os.filter((value) => !configuredOs.has(value)).map((value) => `os:${value}`),
    ...required.cpu.filter((value) => !configuredCpu.has(value)).map((value) => `cpu:${value}`),
    ...(required.libc ?? [])
      .filter((value) => !configuredLibc.has(value))
      .map((value) => `libc:${value}`),
  ];
}

function resolveHostLibc(hostPlatform: NodeJS.Platform): "glibc" | "musl" | undefined {
  if (hostPlatform !== "linux") return undefined;
  const report = process.report.getReport() as {
    readonly header?: { readonly glibcVersionRuntime?: string };
  };
  return report.header?.glibcVersionRuntime ? "glibc" : "musl";
}

export function createStagePatchedDependencies(
  patchedDependencies: Record<string, string>,
  dependencies: Record<string, unknown>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(patchedDependencies).filter(([patchKey]) =>
      Object.hasOwn(dependencies, getPatchedDependencyPackageName(patchKey)),
    ),
  );
}

function getPatchedDependencyPackageName(patchKey: string): string {
  const versionSeparator = patchKey.lastIndexOf("@");
  return versionSeparator > 0 ? patchKey.slice(0, versionSeparator) : patchKey;
}

const AzureTrustedSigningEnvironmentConfig = Config.all({
  useAzureCli: Config.Boolean("AZURE_TRUSTED_SIGNING_USE_AZURE_CLI").pipe(
    Config.withDefault(false),
  ),
  tenantId: Config.String("AZURE_TENANT_ID").pipe(Config.option),
  clientId: Config.String("AZURE_CLIENT_ID").pipe(Config.option),
  clientAuthenticationValue: Config.String("AZURE_CLIENT_SECRET").pipe(Config.option),
  publisherName: Config.String("AZURE_TRUSTED_SIGNING_PUBLISHER_NAME").pipe(Config.option),
  endpoint: Config.String("AZURE_TRUSTED_SIGNING_ENDPOINT").pipe(Config.option),
  certificateProfileName: Config.String("AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME").pipe(
    Config.option,
  ),
  codeSigningAccountName: Config.String("AZURE_TRUSTED_SIGNING_ACCOUNT_NAME").pipe(Config.option),
  fileDigest: Config.String("AZURE_TRUSTED_SIGNING_FILE_DIGEST").pipe(Config.withDefault("SHA256")),
  timestampDigest: Config.String("AZURE_TRUSTED_SIGNING_TIMESTAMP_DIGEST").pipe(
    Config.withDefault("SHA256"),
  ),
  timestampRfc3161: Config.String("AZURE_TRUSTED_SIGNING_TIMESTAMP_RFC3161").pipe(
    Config.withDefault("http://timestamp.acs.microsoft.com"),
  ),
});

export const resolveAzureTrustedSigningConfiguration = Effect.fn(
  "resolveAzureTrustedSigningConfiguration",
)(function* () {
  const environment = yield* AzureTrustedSigningEnvironmentConfig;
  const required = [
    ["AZURE_TENANT_ID", environment.tenantId],
    ["AZURE_CLIENT_ID", environment.clientId],
    ["AZURE_CLIENT_SECRET", environment.clientAuthenticationValue],
    ["AZURE_TRUSTED_SIGNING_ENDPOINT", environment.endpoint],
    ["AZURE_TRUSTED_SIGNING_ACCOUNT_NAME", environment.codeSigningAccountName],
    ["AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME", environment.certificateProfileName],
    ["AZURE_TRUSTED_SIGNING_PUBLISHER_NAME", environment.publisherName],
  ] as const;
  const missingVariables = required
    .filter(
      ([name, value]) =>
        !(name === "AZURE_CLIENT_SECRET" && environment.useAzureCli) &&
        !Option.getOrUndefined(value)?.trim(),
    )
    .map(([name]) => name);
  if (missingVariables.length > 0) {
    return yield* new MissingAzureTrustedSigningConfigurationError({ missingVariables });
  }

  const endpoint = Option.getOrThrow(environment.endpoint).trim();
  if (!URL.canParse(endpoint) || new URL(endpoint).protocol !== "https:") {
    return yield* new InvalidAzureTrustedSigningEndpointError();
  }

  return {
    publisherName: Option.getOrThrow(environment.publisherName).trim(),
    endpoint,
    certificateProfileName: Option.getOrThrow(environment.certificateProfileName).trim(),
    codeSigningAccountName: Option.getOrThrow(environment.codeSigningAccountName).trim(),
    fileDigest: environment.fileDigest,
    timestampDigest: environment.timestampDigest,
    timestampRfc3161: environment.timestampRfc3161,
  };
});

export class InvalidDesktopStageOnlyOptionsError extends Schema.TaggedError<InvalidDesktopStageOnlyOptionsError>()(
  "InvalidDesktopStageOnlyOptionsError",
  {},
) {
  override get message() {
    return "--stage-only requires --platform mac --arch arm64 --target zip --keep-stage without --signed or --mock-updates. The release finalizer must package and verify the retained stage.";
  }
}

const BuildEnvConfig = Config.all({
  platform: Config.schema(BuildPlatform, "T3CODE_DESKTOP_PLATFORM").pipe(Config.option),
  target: Config.String("T3CODE_DESKTOP_TARGET").pipe(Config.option),
  arch: Config.schema(BuildArch, "T3CODE_DESKTOP_ARCH").pipe(Config.option),
  version: Config.String("T3CODE_DESKTOP_VERSION").pipe(Config.option),
  outputDir: Config.String("T3CODE_DESKTOP_OUTPUT_DIR").pipe(Config.option),
  skipBuild: Config.Boolean("T3CODE_DESKTOP_SKIP_BUILD").pipe(Config.withDefault(false)),
  pluginConfigurationPrevalidated: Config.Boolean(
    "T3CODE_DESKTOP_PLUGIN_CONFIGURATION_PREVALIDATED",
  ).pipe(Config.withDefault(false)),
  pluginValidationReceipt: Config.String("T3CODE_DESKTOP_PLUGIN_VALIDATION_RECEIPT").pipe(
    Config.option,
  ),
  stageOnly: Config.Boolean("T3CODE_DESKTOP_STAGE_ONLY").pipe(Config.withDefault(false)),
  keepStage: Config.Boolean("T3CODE_DESKTOP_KEEP_STAGE").pipe(Config.withDefault(false)),
  signed: Config.Boolean("T3CODE_DESKTOP_SIGNED").pipe(Config.withDefault(false)),
  verbose: Config.Boolean("T3CODE_DESKTOP_VERBOSE").pipe(Config.withDefault(false)),
  mockUpdates: Config.Boolean("T3CODE_DESKTOP_MOCK_UPDATES").pipe(Config.withDefault(false)),
  mockUpdateServerPort: Config.String("T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(Config.option),
  wslRuntime: Config.String("T3CODE_DESKTOP_WSL_RUNTIME").pipe(Config.option),
});

const MockUpdateServerPortSchema = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 1, maximum: 65535 }),
);
const decodeMockUpdateServerPort = Schema.decodeUnknownEffect(MockUpdateServerPortSchema);

function invalidMockUpdateServerPortReason(
  configuredPort: string,
): typeof InvalidMockUpdateServerPortReason.Type {
  const parsed = Number(configuredPort);
  if (!Number.isFinite(parsed)) return "not-numeric";
  if (!Number.isInteger(parsed)) return "not-integer";
  if (parsed < 1 || parsed > 65535) return "out-of-range";
  // Decoding already failed; valid integers here used unsupported representations.
  return "not-numeric";
}

const resolveBooleanFlag = (flag: Option.Option<boolean>, envValue: boolean) =>
  Option.getOrElse(flag, () => envValue);
const mergeOptions = <A>(a: Option.Option<A>, b: Option.Option<A>, defaultValue: A) =>
  Option.getOrElse(a, () => Option.getOrElse(b, () => defaultValue));

export const resolveMockUpdateServerPort = Effect.fn("resolveMockUpdateServerPort")(function* (
  mockUpdateServerPort: string | undefined,
) {
  const port = mockUpdateServerPort?.trim();
  if (!port) {
    return undefined;
  }

  return yield* decodeMockUpdateServerPort(port);
});

export const resolveBuildOptions = Effect.fn("resolveBuildOptions")(function* (
  input: BuildCliInput,
) {
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const env = yield* BuildEnvConfig;
  const hostPlatform = yield* HostProcess.Platform;

  const platform = mergeOptions(
    input.platform,
    env.platform,
    detectHostBuildPlatform(hostPlatform),
  );

  if (!platform) {
    return yield* new UnsupportedHostBuildPlatformError({ hostPlatform });
  }

  const target = mergeOptions(input.target, env.target, PLATFORM_CONFIG[platform].defaultTarget);
  const defaultArch = yield* getDefaultArch(platform);
  const arch = mergeOptions(input.arch, env.arch, defaultArch);
  const supportedArchitectures = PLATFORM_CONFIG[platform].archChoices;
  if (!supportedArchitectures.includes(arch)) {
    return yield* new UnsupportedDesktopBuildArchitectureError({
      platform,
      arch,
      supportedArchitectures: [...supportedArchitectures],
    });
  }
  const version = mergeOptions(input.buildVersion, env.version, undefined);
  const releaseDir = resolveBooleanFlag(input.mockUpdates, env.mockUpdates)
    ? "release-mock"
    : "release";
  const outputDir = path.resolve(
    repoRoot,
    mergeOptions(input.outputDir, env.outputDir, releaseDir),
  );

  const skipBuild = resolveBooleanFlag(input.skipBuild, env.skipBuild);
  const pluginConfigurationPrevalidated = resolveBooleanFlag(
    input.pluginConfigurationPrevalidated,
    env.pluginConfigurationPrevalidated,
  );
  const pluginValidationReceipt =
    Option.getOrUndefined(input.pluginValidationReceipt) ??
    Option.getOrUndefined(env.pluginValidationReceipt);
  const keepStage = resolveBooleanFlag(input.keepStage, env.keepStage);
  const stageOnly = resolveBooleanFlag(input.stageOnly, env.stageOnly);
  const signed = resolveBooleanFlag(input.signed, env.signed);
  const verbose = resolveBooleanFlag(input.verbose, env.verbose);

  const mockUpdates = resolveBooleanFlag(input.mockUpdates, env.mockUpdates);
  if (
    stageOnly &&
    (platform !== "mac" ||
      arch !== "arm64" ||
      target !== "zip" ||
      !keepStage ||
      signed ||
      mockUpdates)
  ) {
    return yield* new InvalidDesktopStageOnlyOptionsError({});
  }
  const configuredMockUpdateServerPort = Option.getOrUndefined(env.mockUpdateServerPort);
  const mockUpdateServerPort =
    Option.getOrUndefined(input.mockUpdateServerPort) ??
    (configuredMockUpdateServerPort === undefined
      ? undefined
      : yield* resolveMockUpdateServerPort(configuredMockUpdateServerPort).pipe(
          Effect.mapError((cause) =>
            InvalidMockUpdateServerPortError.fromConfigValue(configuredMockUpdateServerPort, cause),
          ),
        ));

  const wslRuntime =
    Option.getOrUndefined(input.wslRuntime) ?? Option.getOrUndefined(env.wslRuntime);

  return {
    platform,
    target,
    arch,
    version,
    outputDir,
    skipBuild,
    pluginConfigurationPrevalidated,
    pluginValidationReceipt,
    keepStage,
    stageOnly,
    signed,
    verbose,
    mockUpdates,
    mockUpdateServerPort,
    wslRuntime,
  } satisfies ResolvedBuildOptions;
});

const runCommand = Effect.fn("runCommand")(function* (
  command: ChildProcess.Command,
  options: {
    readonly label: string;
    readonly verbose: boolean;
  },
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* commandSpawner.spawn(command);
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectCommandStream(child.stdout, process.stdout, options.verbose),
      collectCommandStream(child.stderr, process.stderr, options.verbose),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );

  if (exitCode !== 0) {
    return yield* new BuildCommandFailedError({
      command: options.label,
      exitCode,
      ...(stdout.trim() ? { stdoutTail: stdout } : {}),
      ...(stderr.trim() ? { stderrTail: stderr } : {}),
    });
  }
});

export class DesktopBuildAlreadyRunningError extends Schema.TaggedError<DesktopBuildAlreadyRunningError>()(
  "DesktopBuildAlreadyRunningError",
  { lockPath: Schema.String },
) {
  override get message(): string {
    return `Another desktop build owns '${this.lockPath}'. Wait for it to finish. If a build was killed, confirm no desktop build is running, inspect and restore any changed release manifests, then remove this lock.`;
  }
}

const withDesktopBuildLock = Effect.fn("withDesktopBuildLock")(function* <A, E, R>(
  repoRoot: string,
  build: Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockPath = path.join(repoRoot, ".desktop-build.lock");
  return yield* Effect.acquireUseRelease(
    fs
      .makeDirectory(lockPath)
      .pipe(
        Effect.mapError((error) =>
          error.reason._tag === "AlreadyExists"
            ? new DesktopBuildAlreadyRunningError({ lockPath })
            : error,
        ),
      ),
    // Stop packaging children and finish stage cleanup before another build can enter.
    () => build.pipe(Effect.scoped),
    (_, exit) =>
      fs
        .remove(lockPath, { recursive: true })
        .pipe(
          Effect.catch((error) =>
            Exit.isFailure(exit) ? Effect.logError(error) : Effect.fail(error),
          ),
        ),
  );
});

// The artifact entry point holds the checkout lock through staging/packaging,
// so it calls this implementation without reacquiring its own lock.
const buildDesktopBundlesUnlocked = Effect.fn("buildDesktopBundlesUnlocked")(function* (
  repoRoot: string,
  appVersion: string,
  verbose: boolean,
  buildEnvironment?: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawnCommand = yield* resolveSpawnCommand("vp", ["run", "build:desktop"]);
  yield* Effect.acquireUseRelease(
    Effect.forEach(releasePackageFiles, (relativePath) =>
      Effect.gen(function* () {
        const filePath = path.join(repoRoot, relativePath);
        const contents = yield* fs.readFileString(filePath);
        const needsRestore = yield* decodeReleasePackageManifest(contents).pipe(
          Effect.map((manifest) => manifest.version !== appVersion),
          // Let alignment report invalid manifests after any preceding writes.
          Effect.orElseSucceed(() => false),
        );
        return { filePath, contents, needsRestore };
      }),
    ),
    () =>
      Effect.gen(function* () {
        yield* updateReleasePackageVersions(appVersion, { rootDir: repoRoot });
        // The compiler must stop reading the aligned manifests before restoration.
        yield* runCommand(
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            cwd: repoRoot,
            shell: spawnCommand.shell,
            env: { ...buildEnvironment, APP_VERSION: appVersion },
            extendEnv: buildEnvironment === undefined,
          }),
          { label: "vp run build:desktop", verbose },
        ).pipe(Effect.scoped);
      }),
    (originals, exit) =>
      Effect.gen(function* () {
        const [, failures] = yield* Effect.partition(
          originals.filter(({ needsRestore }) => needsRestore),
          ({ filePath, contents }) =>
            fs
              .writeFileString(filePath, contents)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ReleasePackageManifestError({ operation: "write", filePath, cause }),
                ),
              ),
        );
        if (failures.length === 0) return;
        const error = new DesktopBuildManifestRestoreError({ failures });
        if (Exit.isFailure(exit)) {
          // Cleanup must not hide the original build or alignment failure.
          yield* Effect.logError(error);
        } else {
          return yield* error;
        }
      }),
  );
});

export const buildDesktopBundles = Effect.fn("buildDesktopBundles")(
  (repoRoot: string, appVersion: string, verbose: boolean) =>
    withDesktopBuildLock(repoRoot, buildDesktopBundlesUnlocked(repoRoot, appVersion, verbose)),
);

const desktopBuildProbeSucceeds = Effect.fn("desktopBuildProbeSucceeds")(function* (
  command: ChildProcess.Command,
  label: string,
) {
  return yield* runCommand(command, { label, verbose: false }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

const rustTargetIsInstalled = Effect.fn("rustTargetIsInstalled")(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const result = yield* spawnAndCollectOutput(
    ChildProcess.make("rustc", ["--print", "target-libdir", "--target", target]),
  ).pipe(Effect.orElseSucceed(() => null));
  if (result === null || result.exitCode !== 0) return false;

  const targetLibDir = result.stdout.trim();
  if (targetLibDir === "") return false;
  const entries = yield* fs.readDirectory(targetLibDir).pipe(Effect.orElseSucceed(() => []));
  return entries.some((entry) => entry.startsWith("libstd-") && entry.endsWith(".rlib"));
});

export const preflightLinuxDesktopBuild = Effect.fn("preflightLinuxDesktopBuild")(function* (
  arch: typeof BuildArch.Type = "x64",
) {
  const reuseResourceMonitor = yield* Config.Boolean("T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR").pipe(
    Config.withDefault(false),
  );
  const reuseCaptureHelpers = yield* Config.Boolean(
    "T3CODE_DESKTOP_REUSE_LINUX_CAPTURE_HELPERS",
  ).pipe(Config.withDefault(false));
  const needsRust = !reuseResourceMonitor || !reuseCaptureHelpers;
  const rustTarget = resolveResourceMonitorRustTargets("linux", arch)[0]!;

  const checks = yield* Effect.all(
    {
      cargo: needsRust
        ? desktopBuildProbeSucceeds(ChildProcess.make("cargo", ["--version"]), "cargo")
        : Effect.succeed(true),
      "rust-target": needsRust ? rustTargetIsInstalled(rustTarget) : Effect.succeed(true),
      cc: desktopBuildProbeSucceeds(ChildProcess.make("cc", ["--version"]), "cc"),
      make: desktopBuildProbeSucceeds(ChildProcess.make("make", ["--version"]), "make"),
      libsecret: desktopBuildProbeSucceeds(
        ChildProcess.make("pkg-config", ["--exists", "libsecret-1"]),
        "libsecret",
      ),
      imagemagick: Effect.all([
        desktopBuildProbeSucceeds(ChildProcess.make("magick", ["-version"]), "magick"),
        desktopBuildProbeSucceeds(ChildProcess.make("convert", ["-version"]), "convert"),
      ]).pipe(Effect.map(([magick, convert]) => magick || convert)),
    },
    { concurrency: "unbounded" },
  );
  const missing = LINUX_DESKTOP_BUILD_PREREQUISITES.filter(
    (requirement) => !checks[requirement.id],
  ).map((requirement) => requirement.id);

  if (missing.length > 0) {
    return yield* new LinuxDesktopBuildPrerequisitesMissingError({ missing, rustTarget });
  }
});

export const preflightMacDesktopBuild = Effect.fn("preflightMacDesktopBuild")(function* (
  arch: typeof BuildArch.Type,
) {
  const rustTargets = resolveResourceMonitorRustTargets("mac", arch);
  const reuseResourceMonitor = yield* Config.Boolean("T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR").pipe(
    Config.withDefault(false),
  );
  const checks = yield* Effect.all(
    {
      rust: reuseResourceMonitor
        ? Effect.succeed(true)
        : Effect.all([
            desktopBuildProbeSucceeds(ChildProcess.make("cargo", ["--version"]), "cargo"),
            Effect.forEach(rustTargets, rustTargetIsInstalled).pipe(
              Effect.map((results) => results.every(Boolean)),
            ),
          ]).pipe(Effect.map(([cargo, targets]) => cargo && targets)),
      clang: desktopBuildProbeSucceeds(ChildProcess.make("clang", ["--version"]), "clang"),
      make: desktopBuildProbeSucceeds(ChildProcess.make("make", ["--version"]), "make"),
      sips: desktopBuildProbeSucceeds(ChildProcess.make("sips", ["--help"]), "sips"),
      iconutil: desktopBuildProbeSucceeds(
        ChildProcess.make("xcrun", ["--find", "iconutil"]),
        "iconutil",
      ),
      lipo:
        arch === "universal"
          ? desktopBuildProbeSucceeds(ChildProcess.make("lipo", ["-version"]), "lipo")
          : Effect.succeed(true),
    },
    { concurrency: "unbounded" },
  );
  const missing = MAC_DESKTOP_BUILD_PREREQUISITES.filter(
    (requirement) => !checks[requirement.id],
  ).map((requirement) => requirement.id);
  if (missing.length > 0) {
    return yield* new MacDesktopBuildPrerequisitesMissingError({ missing, rustTargets });
  }
});

function windowsVswherePrerequisiteScript(arch: typeof BuildArch.Type): string {
  const toolComponents =
    arch === "arm64"
      ? ["Microsoft.VisualStudio.Component.VC.Tools.ARM64"]
      : ["Microsoft.VisualStudio.Component.VC.Tools.x86.x64"];
  const spectreArch = arch === "arm64" ? "arm64" : "x64";
  return [
    "$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\\Installer\\vswhere.exe'",
    "if (!(Test-Path $vswhere)) { exit 1 }",
    `$install = & $vswhere -latest -products * -requires ${toolComponents.join(" ")} -property installationPath`,
    "if (!$install) { exit 1 }",
    "$kitsRoot = Get-ItemPropertyValue 'HKLM:\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots' -Name KitsRoot10 -ErrorAction SilentlyContinue",
    "if (!$kitsRoot -or !(Test-Path (Join-Path $kitsRoot 'Lib'))) { exit 1 }",
    "$msvcToolset = Get-ChildItem (Join-Path $install 'VC\\Tools\\MSVC') -Directory | Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1",
    "if (!$msvcToolset) { exit 1 }",
    `if (!(Test-Path (Join-Path $msvcToolset.FullName 'lib\\spectre\\${spectreArch}'))) { exit 1 }`,
  ].join("; ");
}

export const preflightWindowsDesktopBuild = Effect.fn("preflightWindowsDesktopBuild")(
  function* (input: { readonly arch: typeof BuildArch.Type; readonly bundlesWslRuntime: boolean }) {
    const rustTarget = resolveResourceMonitorRustTargets("win", input.arch)[0]!;
    const reuseResourceMonitor = yield* Config.Boolean(
      "T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR",
    ).pipe(Config.withDefault(false));
    const python = yield* resolvePythonForNodeGyp();
    const checks = yield* Effect.all(
      {
        rust: reuseResourceMonitor
          ? Effect.succeed(true)
          : Effect.all([
              desktopBuildProbeSucceeds(ChildProcess.make("cargo", ["--version"]), "cargo"),
              rustTargetIsInstalled(rustTarget),
            ]).pipe(Effect.map(([cargo, target]) => cargo && target)),
        python: Effect.succeed(python !== undefined),
        msvc: reuseResourceMonitor
          ? Effect.succeed(true)
          : desktopBuildProbeSucceeds(
              ChildProcess.make("powershell.exe", [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                windowsVswherePrerequisiteScript(input.arch),
              ]),
              "Visual Studio Build Tools",
            ),
        tar: input.bundlesWslRuntime
          ? desktopBuildProbeSucceeds(ChildProcess.make("tar.exe", ["--version"]), "tar")
          : Effect.succeed(true),
      },
      { concurrency: "unbounded" },
    );
    const missing = WINDOWS_DESKTOP_BUILD_PREREQUISITES.filter(
      (requirement) => !checks[requirement.id],
    ).map((requirement) => requirement.id);
    if (missing.length > 0) {
      return yield* new WindowsDesktopBuildPrerequisitesMissingError({ missing, rustTarget });
    }
  },
);

function trimTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 1 && (value[end - 1] === "/" || value[end - 1] === "\\")) end -= 1;
  return value.slice(0, end);
}

/** Stop UNC ancestor walks at the share; a bare server is not a directory root. */
function uncShareRootLength(value: string): number {
  const isUnc = value.startsWith("\\\\") || value.startsWith("//");
  if (!isUnc) return 0;
  const separator = /[\\/]/;
  const serverEnd = value.slice(2).search(separator);
  if (serverEnd < 0) return value.length;
  const shareStart = 2 + serverEnd + 1;
  const shareEnd = value.slice(shareStart).search(separator);
  return shareEnd < 0 ? value.length : shareStart + shareEnd;
}

export function ancestorNodeModulesPaths(
  startDir: string,
  separator: string,
): ReadonlyArray<string> {
  // Splitting/rebuilding can lose UNC or drive roots; preserve their prefixes with lastIndexOf.
  const paths: string[] = [];
  let current = trimTrailingSeparators(startDir);
  const uncRootLength = uncShareRootLength(current);
  for (;;) {
    const cut = Math.max(current.lastIndexOf("/"), current.lastIndexOf("\\"));
    if (cut < 0 || (uncRootLength > 0 && cut < uncRootLength)) break;
    const parent = cut === 0 ? current.slice(0, 1) : current.slice(0, cut);
    if (parent === current) break;
    paths.push(
      parent.endsWith(separator) ? `${parent}node_modules` : `${parent}${separator}node_modules`,
    );
    if (cut === 0) break;
    current = parent;
  }
  return paths;
}

const NativeMarkerManifest = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const decodeNativeMarkerManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(NativeMarkerManifest),
);

const findStorePackageDirectory = Effect.fn("findStorePackageDirectory")(function* (
  repoRoot: string,
  packageName: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const storeDir = path.join(repoRoot, "node_modules/.pnpm");
  const exists = (candidate: string) =>
    fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
  if (!(yield* exists(storeDir))) return null;

  const flattened = `${packageName.replace("/", "+")}@`;
  const entries = yield* fs
    .readDirectory(storeDir)
    .pipe(Effect.orElseSucceed(() => [] as string[]));
  for (const entry of entries) {
    if (!entry.startsWith(flattened)) continue;
    const candidate = path.join(storeDir, entry, "node_modules", packageName);
    if (yield* exists(candidate)) return candidate;
  }
  return null;
});

const hasNativeLoaderMarkers = Effect.fn("hasNativeLoaderMarkers")(function* (packageDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (candidate: string) =>
    fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));

  if (yield* exists(path.join(packageDir, "binding.gyp"))) return true;
  if (yield* exists(path.join(packageDir, "prebuilds"))) return true;

  const manifestPath = path.join(packageDir, "package.json");
  if (!(yield* exists(manifestPath))) return false;
  const source = yield* fs.readFileString(manifestPath).pipe(Effect.orElseSucceed(() => ""));
  if (source === "") return false;
  const manifest = decodeNativeMarkerManifest(source);
  if (Option.isNone(manifest)) return false;
  return Object.keys({
    ...manifest.value.dependencies,
    ...manifest.value.optionalDependencies,
  }).some((dependency) => dependency.startsWith("node-gyp-build"));
});

export const copyDirectoryPreservingSymlinks = Effect.fn("copyDirectoryPreservingSymlinks")(
  function* (source: string, destination: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    // fs.cp rewrites links into the source tree. Recreate local junctions so probes remain isolated without symlink privileges.
    yield* fs.copy(source, destination);

    const restoreRelativeSymlinks = Effect.fn("build-desktop-artifact.restoreRelativeSymlinks")(
      function* (
        sourceDirectory: string,
        destinationDirectory: string,
      ): Effect.fn.Return<void, PlatformError | BundleNotSelfContainedError> {
        for (const entry of yield* fs.readDirectory(sourceDirectory)) {
          const sourceEntry = path.join(sourceDirectory, entry);
          const destinationEntry = path.join(destinationDirectory, entry);
          const linkTarget = yield* fs.readLink(sourceEntry).pipe(Effect.option);
          if (Option.isSome(linkTarget)) {
            const absoluteSourceTarget = path.isAbsolute(linkTarget.value)
              ? linkTarget.value
              : path.resolve(path.dirname(sourceEntry), linkTarget.value);
            const sourceRelativeTarget = path.relative(source, absoluteSourceTarget);
            if (
              sourceRelativeTarget === ".." ||
              sourceRelativeTarget.startsWith(`..${path.sep}`) ||
              path.isAbsolute(sourceRelativeTarget)
            ) {
              return yield* new BundleNotSelfContainedError({
                exitCode: -1,
                output: `Refusing to copy symlink ${sourceEntry}: its target ${absoluteSourceTarget} escapes the packaged tree.`,
              });
            }
            const target = path.join(destination, sourceRelativeTarget);
            yield* fs.remove(destinationEntry, { recursive: true, force: true });
            yield* Effect.tryPromise({
              try: () => NodeFSP.symlink(target, destinationEntry, "junction"),
              catch: (cause) =>
                new BundleNotSelfContainedError({
                  exitCode: -1,
                  output: `Could not isolate ${sourceEntry}: ${String(cause)}`,
                }),
            });
          } else {
            const info = yield* fs.stat(sourceEntry);
            if (info.type === "Directory") {
              yield* restoreRelativeSymlinks(sourceEntry, destinationEntry);
            }
          }
        }
      },
    );

    yield* restoreRelativeSymlinks(source, destination);
  },
);

export const verifyPackagedBundleIsSelfContained = Effect.fn("verifyPackagedBundleIsSelfContained")(
  function* (input: {
    readonly asarPath: string;
    /**
     * Set for the Windows sidecar, whose natives load only on a matching
     * win32/linux host. Omit to always run the probe (macOS payload checks).
     */
    readonly targetArch?: typeof BuildArch.Type;
    readonly verbose: boolean;
  }) {
    const hostPlatform = yield* HostProcess.Platform;
    const hostArchitecture = yield* HostProcess.Architecture;
    // A PR preview's bundle is untrusted and this job may hold signing secrets, so never run it.
    if (yield* Config.Boolean("T3CODE_DESKTOP_UNTRUSTED_BUNDLE").pipe(Config.withDefault(false))) {
      yield* Effect.log(
        "[desktop-artifact] Skipped the bundle self-check for an untrusted bundle.",
      );
      return "skipped" as const;
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const probeRoot = yield* fs.makeTempDirectoryScoped({
      prefix: "t3code-bundle-selfcheck-",
    });
    const extractedApp = path.join(probeRoot, "extracted");
    const probeApp = path.join(probeRoot, "app");
    yield* Effect.try({
      try: () => extractAll(input.asarPath, extractedApp),
      catch: (cause) =>
        new BundleNotSelfContainedError({
          exitCode: -1,
          output: `Could not extract ${input.asarPath} for the bundle self-containment check: ${String(cause)}`,
        }),
    });
    yield* copyDirectoryPreservingSymlinks(extractedApp, probeApp);

    // The Windows sidecar includes Windows and WSL natives only. Keep archive
    // extraction and link validation above, but execute its module graph only
    // on a host that can load one of those native dependency sets.
    if (
      input.targetArch !== undefined &&
      ((hostPlatform !== "win32" && hostPlatform !== "linux") ||
        hostArchitecture !== input.targetArch)
    ) {
      yield* Effect.log(
        `[desktop-artifact] Skipped server sidecar runtime check on ${hostPlatform}/${hostArchitecture}; requires win32/${input.targetArch} or linux/${input.targetArch}.`,
      );
      return "skipped" as const;
    }

    // Guard the guard: if anything above the probe provides a node_modules, a
    // missing dependency would resolve there and the check would pass while the
    // packaged tree is broken.
    for (const candidate of ancestorNodeModulesPaths(probeApp, path.sep)) {
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        return yield* new BundleNotSelfContainedError({
          exitCode: -1,
          output: `Refusing to report success: ${candidate} is visible from the probe directory, so bare imports could resolve outside the packaged tree. Remove or rename it, or point TMPDIR somewhere without one.`,
        });
      }
    }

    const entryPoint = path.join(probeApp, "apps/server/dist/bin.mjs");
    if (!(yield* fs.exists(entryPoint).pipe(Effect.orElseSucceed(() => false)))) {
      return yield* new BundleNotSelfContainedError({
        exitCode: -1,
        output: `Expected the server entry at ${entryPoint}.`,
      });
    }

    // --version probes eager dependencies without server state. Lazy native externals need
    // the WSL preflight, shared runtime-external closure, and emitted-bundle checks.
    const probeEnv: NodeJS.ProcessEnv = { ...process.env };
    removeEnvironmentKeys(probeEnv, ["NODE_OPTIONS", "ELECTRON_RUN_AS_NODE", "NODE_PATH"]);
    probeEnv.NODE_PATH = "";
    yield* runCommand(
      ChildProcess.make(
        process.execPath,
        // Clearing NODE_PATH leaves CommonJS global fallbacks; disable them so host packages cannot satisfy missing dependencies.
        ["--no-global-search-paths", entryPoint, "--version"],
        {
          cwd: probeApp,
          stdout: "pipe",
          stderr: "pipe",
          // NODE_PATH would let a createRequire call inside the bundle resolve
          // a missing external from outside the packaged tree, which is the
          // whole thing this is trying to rule out.
          env: probeEnv,
        },
      ),
      {
        label: "server sidecar self-containment check (node bin.mjs --version)",
        verbose: input.verbose,
      },
    ).pipe(
      Effect.timeout(BUNDLE_SELF_CHECK_TIMEOUT),
      Effect.catchTags({
        TimeoutError: () =>
          Effect.fail(
            new BundleNotSelfContainedError({
              exitCode: -1,
              output: `The packaged bundle did not print its version within ${Duration.toSeconds(BUNDLE_SELF_CHECK_TIMEOUT)}s; it is hanging rather than failing to resolve.`,
            }),
          ),
        BuildCommandFailedError: (error) =>
          Effect.fail(
            new BundleNotSelfContainedError({
              exitCode: error.exitCode,
              output: `${error.stderrTail ?? ""}${error.stdoutTail ?? ""}`.trim(),
            }),
          ),
      }),
    );
    return "passed" as const;
  },
);

export const stageLinuxCaptureHelper = Effect.fn("stageLinuxCaptureHelper")(function* (input: {
  readonly backend: "kde" | "hyprland";
  readonly repoRoot: string;
  readonly stageResourcesDir: string;
  readonly arch: typeof BuildArch.Type;
  readonly verbose: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [rustTarget] = resolveResourceMonitorRustTargets("linux", input.arch);
  // CI skips Rust on helper-cache hits; allow reuse without rebuilding.
  const reuseHelpers = yield* Config.Boolean("T3CODE_DESKTOP_REUSE_LINUX_CAPTURE_HELPERS").pipe(
    Config.withDefault(false),
  );
  const binaryPath = path.join(
    input.repoRoot,
    `native/${input.backend}-snap-shot/target`,
    rustTarget!,
    `release/t3-${input.backend}-snap-shot`,
  );
  if (!reuseHelpers) {
    const spawnCommand = yield* resolveSpawnCommand("cargo", [
      "build",
      "--locked",
      "--release",
      "--manifest-path",
      path.join(input.repoRoot, `native/${input.backend}-snap-shot/Cargo.toml`),
      "--target",
      rustTarget!,
    ]);
    yield* runCommand(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: input.repoRoot,
        shell: spawnCommand.shell,
      }),
      {
        label: `cargo build ${input.backend} capture helper (${rustTarget})`,
        verbose: input.verbose,
      },
    );
  } else if (!(yield* fs.exists(binaryPath))) {
    return yield* new ResourceMonitorBuildOutputMissingError({
      binaryPath,
      rustTarget: rustTarget!,
      platform: "linux",
      arch: input.arch,
    });
  }
  const destination = path.join(input.stageResourcesDir, `${input.backend}-capture`);
  yield* fs.makeDirectory(destination, { recursive: true });
  const executable = path.join(destination, `t3-${input.backend}-snap-shot`);
  yield* fs.copyFile(binaryPath, executable);
  yield* fs.chmod(executable, 0o755);
  if (input.backend === "hyprland") {
    // The official protocol XML includes the BSD notices required with binary distribution.
    yield* fs.copy(
      path.join(input.repoRoot, "native/hyprland-snap-shot/protocols"),
      path.join(destination, "protocols"),
    );
  }
});

export const stageResourceMonitor = Effect.fn("stageResourceMonitor")(function* (input: {
  readonly repoRoot: string;
  readonly stageResourcesDir: string;
  readonly platform: typeof BuildPlatform.Type;
  readonly arch: typeof BuildArch.Type;
  readonly verbose: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = path.join(input.repoRoot, "native/resource-monitor/Cargo.toml");
  const executableName = resourceMonitorExecutableName(input.platform);
  const rustTargets = resolveResourceMonitorRustTargets(input.platform, input.arch);
  const reuseResourceMonitor = yield* Config.Boolean("T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR").pipe(
    Config.withDefault(false),
  );
  const builtBinaries: string[] = [];

  for (const rustTarget of rustTargets) {
    if (!reuseResourceMonitor) {
      const spawnCommand = yield* resolveSpawnCommand("cargo", [
        "build",
        "--locked",
        "--release",
        "--manifest-path",
        manifestPath,
        "--target",
        rustTarget,
      ]);
      yield* runCommand(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: input.repoRoot,
          shell: spawnCommand.shell,
        }),
        {
          label: `cargo build resource monitor (${rustTarget})`,
          verbose: input.verbose,
        },
      );
    }

    const binaryPath = path.join(
      input.repoRoot,
      "native/resource-monitor/target",
      rustTarget,
      "release",
      executableName,
    );
    if (!(yield* fs.exists(binaryPath))) {
      return yield* new ResourceMonitorBuildOutputMissingError({
        binaryPath,
        rustTarget,
        platform: input.platform,
        arch: input.arch,
      });
    }
    if (reuseResourceMonitor) {
      yield* Effect.log(`[desktop-artifact] Reusing cached resource monitor (${rustTarget}).`);
    }
    builtBinaries.push(binaryPath);
  }

  const destinationDirectory = path.join(input.stageResourcesDir, "resource-monitor");
  const destinationPath = path.join(destinationDirectory, executableName);
  yield* fs.remove(destinationDirectory, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* fs.makeDirectory(destinationDirectory, { recursive: true });

  if (builtBinaries.length === 1) {
    yield* fs.copyFile(builtBinaries[0]!, destinationPath);
  } else {
    yield* runCommand(
      ChildProcess.make("lipo", ["-create", ...builtBinaries, "-output", destinationPath]),
      {
        label: "lipo resource monitor universal binary",
        verbose: input.verbose,
      },
    );
  }

  if (input.platform !== "win") {
    yield* fs.chmod(destinationPath, 0o755);
  }
});

const stageCuaDriver = Effect.fn("stageCuaDriver")(function* (input: {
  readonly stageResourcesDir: string;
  readonly platform: typeof BuildPlatform.Type;
  readonly arch: typeof BuildArch.Type;
  readonly verbose: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const asset = resolveCuaDriverReleaseAsset(input.platform, input.arch);
  const temporaryDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "tritonai-cua-driver-" });
  const archivePath = path.join(temporaryDirectory, asset.fileName);

  const httpClient = yield* HttpClient.HttpClient;
  const response = yield* httpClient.get(asset.url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.mapError(
      (cause) =>
        new CuaDriverArtifactError({
          operation: "download",
          platform: input.platform,
          arch: input.arch,
          expectedSha256: asset.sha256,
          cause,
        }),
    ),
  );
  const archiveBytes = new Uint8Array(
    yield* response.arrayBuffer.pipe(
      Effect.mapError(
        (cause) =>
          new CuaDriverArtifactError({
            operation: "download",
            platform: input.platform,
            arch: input.arch,
            expectedSha256: asset.sha256,
            cause,
          }),
      ),
    ),
  );
  const actualSha256 = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
  if (actualSha256 !== asset.sha256) {
    return yield* new CuaDriverArtifactError({
      operation: "checksum",
      platform: input.platform,
      arch: input.arch,
      expectedSha256: asset.sha256,
      actualSha256,
    });
  }
  yield* fs.writeFile(archivePath, archiveBytes);

  const extractedDirectory = path.join(temporaryDirectory, "extracted");
  yield* fs.makeDirectory(extractedDirectory, { recursive: true });
  if (input.platform === "win") {
    yield* Effect.tryPromise({
      try: () => extractWindowsCuaDriverArchive(archivePath, { dir: extractedDirectory }),
      catch: (cause) =>
        new CuaDriverArtifactError({
          operation: "extract",
          platform: input.platform,
          arch: input.arch,
          expectedSha256: asset.sha256,
          actualSha256,
          cause,
        }),
    });
  } else {
    yield* runCommand(ChildProcess.make("tar", ["-xf", archivePath, "-C", extractedDirectory]), {
      label: `extract Cua Driver ${CUA_DRIVER_VERSION}`,
      verbose: input.verbose,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new CuaDriverArtifactError({
            operation: "extract",
            platform: input.platform,
            arch: input.arch,
            expectedSha256: asset.sha256,
            actualSha256,
            cause,
          }),
      ),
    );
  }

  const executableName = input.platform === "win" ? "cua-driver.exe" : "cua-driver";
  const extractedPath = path.join(extractedDirectory, executableName);
  if (!(yield* fs.exists(extractedPath))) {
    return yield* new CuaDriverArtifactError({
      operation: "extract",
      platform: input.platform,
      arch: input.arch,
      expectedSha256: asset.sha256,
      actualSha256,
    });
  }

  const destinationDirectory = path.join(input.stageResourcesDir, "cua-driver");
  const destinationPath = path.join(destinationDirectory, executableName);
  yield* fs.remove(destinationDirectory, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* fs.makeDirectory(destinationDirectory, { recursive: true });
  if (input.platform === "win") {
    const bytes = yield* fs.readFile(extractedPath);
    const prepared = yield* Effect.try({
      try: () => prepareWindowsCuaDriver(bytes, input.arch === "arm64" ? "arm64" : "x64"),
      catch: (cause) =>
        new CuaDriverArtifactError({
          operation: "prepare",
          platform: input.platform,
          arch: input.arch,
          expectedSha256: asset.sha256,
          actualSha256,
          cause,
        }),
    });
    yield* fs.writeFile(destinationPath, prepared);
  } else {
    yield* fs.copyFile(extractedPath, destinationPath);
  }
  yield* fs.copyFile(
    path.join(yield* RepoRoot, "third_party/cua-driver/LICENSE.md"),
    path.join(destinationDirectory, "LICENSE.md"),
  );
  if (input.platform !== "win") yield* fs.chmod(destinationPath, 0o755);
});

export const stageBrowserSecret = Effect.fn("stageBrowserSecret")(function* (input: {
  readonly repoRoot: string;
  readonly stageResourcesDir: string;
  readonly platform: typeof BuildPlatform.Type;
  readonly arch: typeof BuildArch.Type;
  readonly verbose: boolean;
}) {
  if (input.platform !== "linux") return;
  // The helper links host libsecret and only builds on Linux; reject cross-host packaging that would silently omit it.
  const hostPlatform = yield* HostProcess.Platform;
  if (hostPlatform !== "linux") {
    return yield* new LinuxBrowserSecretHostError({ hostPlatform });
  }
  const path = yield* Path.Path;
  yield* runCommand(
    ChildProcess.make(
      "node",
      [
        path.join(input.repoRoot, "apps/desktop/scripts/build-browser-secret.mjs"),
        "--arch",
        input.arch === "arm64" ? "arm64" : "x64",
        "--output",
        path.join(input.stageResourcesDir, "browser-secret", "t3-browser-secret"),
      ],
      { cwd: input.repoRoot },
    ),
    { label: "build Linux browser secret helper", verbose: input.verbose },
  );
});

export const stageAppleSpeech = Effect.fn("stageAppleSpeech")(function* (input: {
  readonly repoRoot: string;
  readonly stageResourcesDir: string;
  readonly platform: typeof BuildPlatform.Type;
  readonly arch: typeof BuildArch.Type;
  readonly verbose: boolean;
}) {
  if (input.platform !== "mac") return;
  const path = yield* Path.Path;
  yield* runCommand(
    ChildProcess.make(
      "node",
      [
        path.join(input.repoRoot, "apps/desktop/scripts/build-apple-speech.mjs"),
        "--arch",
        input.arch,
        "--output",
        path.join(input.stageResourcesDir, "apple-speech", "t3-apple-speech"),
      ],
      { cwd: input.repoRoot },
    ),
    { label: "build macOS Apple Speech helper", verbose: input.verbose },
  );
});

const generateMacIconSet = Effect.fn("build-desktop-artifact.generateMacIconSet")(function* (
  sourcePng: string,
  targetIcns: string,
  tmpRoot: string,
  path: Path.Path,
  verbose: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const iconsetDir = path.join(tmpRoot, "icon.iconset");
  yield* fs.makeDirectory(iconsetDir, { recursive: true });

  const iconSizes = [16, 32, 128, 256, 512] as const;
  for (const size of iconSizes) {
    yield* runCommand(
      ChildProcess.make(
        {},
      )`sips -z ${size} ${size} ${sourcePng} --out ${path.join(iconsetDir, `icon_${size}x${size}.png`)}`,
      { label: `sips icon ${size}x${size}`, verbose },
    );

    const retinaSize = size * 2;
    yield* runCommand(
      ChildProcess.make(
        {},
      )`sips -z ${retinaSize} ${retinaSize} ${sourcePng} --out ${path.join(iconsetDir, `icon_${size}x${size}@2x.png`)}`,
      { label: `sips icon ${size}x${size}@2x`, verbose },
    );
  }

  yield* runCommand(ChildProcess.make({})`iconutil -c icns ${iconsetDir} -o ${targetIcns}`, {
    label: "iconutil icns",
    verbose,
  });
});

const stageMacIcons = Effect.fn("build-desktop-artifact.stageMacIcons")(function* (
  stageResourcesDir: string,
  sourcePng: string,
  verbose: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(sourcePng))) {
    return yield* new DesktopIconSourceMissingError({
      platform: "mac",
      sourcePath: sourcePng,
    });
  }

  const tmpRoot = yield* fs.makeTempDirectoryScoped({
    prefix: "t3code-icon-build-",
  });

  const iconPngPath = path.join(stageResourcesDir, "icon.png");
  const iconIcnsPath = path.join(stageResourcesDir, "icon.icns");

  yield* runCommand(ChildProcess.make({})`sips -z 512 512 ${sourcePng} --out ${iconPngPath}`, {
    label: "sips mac icon",
    verbose,
  });

  yield* generateMacIconSet(sourcePng, iconIcnsPath, tmpRoot, path, verbose);
});

export const stageDesktopDmgBackground = Effect.fn("stageDesktopDmgBackground")(function* (
  stageResourcesDir: string,
  channel: "latest" | "nightly",
  verbose: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourcePath = path.join(stageResourcesDir, "dmg", `dmg-background-${channel}.svg`);
  if (!(yield* fs.exists(sourcePath))) {
    return yield* new DesktopDmgBackgroundSourceMissingError({ channel, sourcePath });
  }

  for (const output of [
    { suffix: "", width: 640, height: 432 },
    { suffix: "@2x", width: 1280, height: 864 },
  ] as const) {
    const targetPath = path.join(
      stageResourcesDir,
      "dmg",
      `dmg-background-${channel}${output.suffix}.png`,
    );
    yield* runCommand(
      ChildProcess.make(
        {},
      )`sips -s format png -z ${output.height} ${output.width} ${sourcePath} --out ${targetPath}`,
      {
        label: `sips ${channel} DMG background${output.suffix || "@1x"}`,
        verbose,
      },
    );
  }
});

const stageLinuxIcons = Effect.fn("build-desktop-artifact.stageLinuxIcons")(function* (
  stageResourcesDir: string,
  sourcePng: string,
  verbose: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(sourcePng))) {
    return yield* new DesktopIconSourceMissingError({
      platform: "linux",
      sourcePath: sourcePng,
    });
  }

  const iconPath = path.join(stageResourcesDir, "icon.png");
  yield* fs.copyFile(sourcePng, iconPath);

  const iconsDir = path.join(stageResourcesDir, "icons");
  yield* fs.makeDirectory(iconsDir, { recursive: true });
  for (const iconSize of LINUX_ICON_SIZES) {
    yield* stageLinuxIconSize(
      sourcePng,
      path.join(iconsDir, `${iconSize}x${iconSize}.png`),
      iconSize,
      verbose,
    );
  }
});

export function stageLinuxIconSize(
  sourcePng: string,
  targetPng: string,
  iconSize: number,
  verbose: boolean,
) {
  const resize = (command: string) =>
    runCommand(
      ChildProcess.make(command, [sourcePng, "-resize", `${iconSize}x${iconSize}`, targetPng]),
      { label: `${command} linux icon ${iconSize}x${iconSize}`, verbose },
    );

  return resize("magick").pipe(
    Effect.catch((primaryCause) =>
      resize("convert").pipe(
        Effect.mapError(
          (fallbackCause) =>
            new LinuxIconResizeError({
              operation: "resize",
              iconSize,
              primaryTool: "magick",
              fallbackTool: "convert",
              cause: new AggregateError(
                [primaryCause, fallbackCause],
                "Both Linux icon resize tool attempts failed.",
                { cause: primaryCause },
              ),
            }),
        ),
      ),
    ),
  );
}

const stageWindowsIcons = Effect.fn("build-desktop-artifact.stageWindowsIcons")(function* (
  stageResourcesDir: string,
  sourceIco: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(sourceIco))) {
    return yield* new DesktopIconSourceMissingError({
      platform: "win",
      sourcePath: sourceIco,
    });
  }

  const iconPath = path.join(stageResourcesDir, "icon.ico");
  yield* fs.copyFile(sourceIco, iconPath);
});

const validateBundledClientAssets = Effect.fn("build-desktop-artifact.validateBundledClientAssets")(
  function* (clientDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const indexPath = path.join(clientDir, "index.html");
    const indexHtml = yield* fs.readFileString(indexPath);
    const refs = [...indexHtml.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)]
      .map((match) => match[1])
      .filter((value): value is string => value !== undefined);
    const missing: string[] = [];

    for (const ref of refs) {
      const normalizedRef = ref.split("#")[0]?.split("?")[0] ?? "";
      if (!normalizedRef) continue;
      if (normalizedRef.startsWith("http://") || normalizedRef.startsWith("https://")) continue;
      if (normalizedRef.startsWith("data:") || normalizedRef.startsWith("mailto:")) continue;

      const ext = path.extname(normalizedRef);
      if (!ext) continue;

      const relativePath = normalizedRef.replace(/^\/+/, "");
      const assetPath = path.join(clientDir, relativePath);
      if (!(yield* fs.exists(assetPath))) {
        missing.push(normalizedRef);
      }
    }

    if (missing.length > 0) {
      return yield* new BundledClientAssetsMissingError({
        indexPath,
        missingFiles: missing,
      });
    }
  },
);

export function resolveDesktopRuntimeDependencies(
  dependencies: Record<string, string> | undefined,
  catalog: Record<string, string>,
): Record<string, string> {
  if (!dependencies || Object.keys(dependencies).length === 0) {
    return {};
  }

  return resolveCatalogDependencies(
    selectDesktopRuntimeExternalDependencies(dependencies),
    catalog,
    "apps/desktop",
  );
}

export const resolveGitHubPublishConfig = Effect.fn("resolveGitHubPublishConfig")(function* (
  updateChannel: "latest" | "nightly",
) {
  const env = yield* Config.all({
    updateRepository: Config.String("T3CODE_DESKTOP_UPDATE_REPOSITORY").pipe(Config.option),
    githubRepository: Config.String("GITHUB_REPOSITORY").pipe(Config.option),
  });
  const rawRepo = (
    Option.getOrUndefined(env.updateRepository)?.trim() ||
    Option.getOrUndefined(env.githubRepository)?.trim() ||
    ""
  ).trim();
  if (!rawRepo) return undefined;

  const [owner, repo, ...rest] = rawRepo.split("/");
  if (!owner || !repo || rest.length > 0) return undefined;

  return {
    provider: "github",
    owner,
    repo,
    releaseType: updateChannel === "nightly" ? "prerelease" : "release",
    ...(updateChannel === "nightly" ? { channel: "nightly" as const } : {}),
  };
});

export const assertDesktopUpdatePublishConfiguration = Effect.fn(
  "assertDesktopUpdatePublishConfiguration",
)(function* (input: {
  readonly platform: typeof BuildPlatform.Type;
  readonly updateChannel: "latest" | "nightly";
  readonly mockUpdates: boolean;
  readonly version?: string;
}) {
  if (
    input.platform === "linux" ||
    input.mockUpdates ||
    (input.version !== undefined && isDesktopPreviewVersion(input.version))
  )
    return;
  if (yield* resolveGitHubPublishConfig(input.updateChannel)) return;

  return yield* new DesktopUpdatePublishConfigurationMissingError({
    platform: input.platform,
    updateChannel: input.updateChannel,
  });
});

export function resolveDesktopUpdateChannel(version: string): "latest" | "nightly" {
  return isTritonAiNightlyVersion(version) ? "nightly" : "latest";
}

export class NightlySourceVersionMismatchError extends Schema.TaggedError<NightlySourceVersionMismatchError>()(
  "NightlySourceVersionMismatchError",
  { artifactVersion: Schema.String, packageVersions: Schema.Record(Schema.String, Schema.String) },
) {
  override get message() {
    return `Nightly artifact ${this.artifactVersion} requires matching desktop, server, and web package versions. Run scripts/resolve-nightly-release.ts --prepare in the isolated build checkout before compilation.`;
  }
}

export const assertNightlySourceVersions = Effect.fn("assertNightlySourceVersions")(function* (
  artifactVersion: string,
  packageVersions: Readonly<Record<string, string>>,
) {
  const versions = [artifactVersion, ...Object.values(packageVersions)];
  if (
    versions.some((version) => resolveDesktopUpdateChannel(version) === "nightly") &&
    !versions.every((version) => version === artifactVersion)
  ) {
    return yield* new NightlySourceVersionMismatchError({ artifactVersion, packageVersions });
  }
});

// PR and maintainer preview builds are manual downloads without publish configuration.
// Omit updater manifests, blockmaps, and app-update.yml so stable/nightly clients cannot
// consume them, and report that no update feed is configured.
export function isDesktopPreviewVersion(version: string): boolean {
  return /-pr\./.test(version) || /-preview\.\d{8}\.\d+$/.test(version);
}

export function resolveDesktopWebAssetBrand(version: string): WebAssetBrand {
  return resolveWebAssetBrandForChannel(resolveDesktopUpdateChannel(version));
}

export function resolveDesktopBuildIconAssets(version: string): DesktopBuildIconAssets {
  if (resolveDesktopUpdateChannel(version) === "nightly") {
    return {
      macIconPng: BRAND_ASSET_PATHS.nightlyMacIconPng,
      linuxIconPng: BRAND_ASSET_PATHS.nightlyLinuxIconPng,
      windowsIconIco: BRAND_ASSET_PATHS.nightlyWindowsIconIco,
    };
  }

  return {
    macIconPng: BRAND_ASSET_PATHS.productionMacIconPng,
    linuxIconPng: BRAND_ASSET_PATHS.productionLinuxIconPng,
    windowsIconIco: BRAND_ASSET_PATHS.productionWindowsIconIco,
  };
}

export function resolveMockUpdateServerUrl(mockUpdateServerPort: number | undefined): string {
  return `http://localhost:${mockUpdateServerPort ?? 3000}`;
}

// electron-builder reads user-agent syntax (pnpm/version), not packageManager syntax (pnpm@version).
export function resolvePackageManagerUserAgent(packageManager: string): string {
  const trimmed = packageManager.trim();
  const versionSeparator = trimmed.lastIndexOf("@");
  if (versionSeparator <= 0 || versionSeparator === trimmed.length - 1) {
    return trimmed;
  }

  return `${trimmed.slice(0, versionSeparator)}/${trimmed.slice(versionSeparator + 1)}`;
}

export function resolveDesktopProductName(version: string): string {
  return resolveDesktopUpdateChannel(version) === "nightly"
    ? `${TRITONAI_APP_BASE_NAME} (Nightly)`
    : TRITONAI_APP_BASE_NAME;
}

export function resolveMacAppBundleDirectoryName(arch: typeof BuildArch.Type): string {
  if (arch === "arm64") return "mac-arm64";
  if (arch === "universal") return "mac-universal";
  return "mac";
}

export function resolveMacDmgArtifactName(version: string, arch: typeof BuildArch.Type): string {
  return `TritonAI-Harness-${version}-${arch}.dmg`;
}

export const createBuildConfig = Effect.fn("createBuildConfig")(function* (
  platform: typeof BuildPlatform.Type,
  target: string,
  version: string,
  signed: boolean,
  mockUpdates: boolean,
  mockUpdateServerPort: number | undefined,
  macEntitlements:
    | {
        readonly entitlementsPath: string;
        readonly entitlementsInheritPath: string;
        readonly provisioningProfilePath?: string;
      }
    | undefined,
  wslRuntimeBundled = false,
  arch?: typeof BuildArch.Type,
) {
  const buildConfig: Record<string, unknown> = {
    afterPack: (yield* Path.Path).join(yield* RepoRoot, "scripts/prepare-server-compile-cache.cjs"),
    // Squirrel.Mac validates updates against the installed app's signing identity.
    // Keep the original bundle ID so existing Nightly installs can update.
    appId: platform === "mac" ? DESKTOP_APP_ID : resolveTritonAiDesktopIdentity(version).appId,
    productName: resolveDesktopProductName(version),
    extraMetadata: { name: resolveTritonAiDesktopIdentity(version).packageName },
    artifactName: "TritonAI-Harness-${version}-${arch}.${ext}",
    electronLanguages: [...DESKTOP_ELECTRON_LANGUAGES],
    // runAsNode stays on: the app starts its server, helpers and the `t3` shim by running this
    // binary as Node, and that mode still accepts inspector flags.
    electronFuses: {
      enableNodeCliInspectArguments: false,
      // Nothing signs an unsigned macOS build after the flip, which voids its ad hoc signature.
      resetAdHocDarwinSignature: platform === "mac" && !signed,
    },
    files: [
      ...DESKTOP_FILE_EXCLUSIONS,
      ...(platform === "mac"
        ? resolveMacFileExclusions(arch)
        : platform === "linux"
          ? LINUX_FILE_EXCLUSIONS
          : []),
      ...(platform === "win" ? [] : [DESKTOP_MANAGED_PLUGIN_FILE_SET]),
    ],
    directories: {
      buildResources: "apps/desktop/resources",
    },
    // macOS plugin snapshots link to the unpacked dependency tree. Windows keeps the
    // server in its own archive and disables smart unpack to limit loose installer files.
    ...(platform === "win"
      ? { asar: { smartUnpack: false }, asarUnpack: [WINDOWS_NATIVE_ASAR_UNPACK_GLOB] }
      : {
          asarUnpack:
            platform === "mac"
              ? [...MAC_ASAR_UNPACK]
              : ["**/node_modules/@transcribe-cpp/**/*.{dylib,so,so.*}"],
        }),
    extraResources: [
      ...DESKTOP_EXTRA_RESOURCES,
      ...(platform === "linux" ? LINUX_CAPTURE_EXTRA_RESOURCES : []),
      ...(platform === "linux" ? LINUX_BROWSER_SECRET_EXTRA_RESOURCES : []),
      ...(platform === "mac" ? MAC_APPLE_SPEECH_EXTRA_RESOURCES : []),
      ...(platform === "win" ? WINDOWS_SERVER_EXTRA_RESOURCES : []),
      ...(platform === "win" && wslRuntimeBundled ? WSL_RUNTIME_EXTRA_RESOURCES : []),
    ],
  };
  const updateChannel = resolveDesktopUpdateChannel(version);
  // Missing publish config infers a GitHub feed from tokens; staging has no repository, so manifest generation would crash.
  buildConfig.publish = null;
  if (!isDesktopPreviewVersion(version)) {
    const publishConfig = yield* resolveGitHubPublishConfig(updateChannel);
    if (publishConfig) {
      buildConfig.publish = [publishConfig];
    } else if (mockUpdates) {
      buildConfig.publish = [
        {
          provider: "generic",
          url: resolveMockUpdateServerUrl(mockUpdateServerPort),
        },
      ];
    }
  }

  if (platform === "mac") {
    const path = yield* Path.Path;
    const repoRoot = yield* RepoRoot;
    buildConfig.mac = {
      // TritonAI creates DMGs from the assembled app with Apple's hdiutil below. Keep
      // electron-builder responsible for app assembly/signing and the update ZIP.
      target: target === "dmg" ? ["zip"] : [target],
      icon: "icon.icns",
      category: "public.app-category.developer-tools",
      extendInfo: {
        // macOS 26 offers Messages/Mail codes in every text field unless opted out.
        NSAutoFillRequiresTextContentTypeForOneTimeCodeOnMac: true,
        NSLocalNetworkUsageDescription:
          "TritonAI Harness connects to devices on your local network for remote environments and commands run by terminals and coding agents.",
        NSCalendarsUsageDescription:
          "Commands you run in TritonAI Harness may need access to your calendars.",
        NSCalendarsFullAccessUsageDescription:
          "Commands you run in TritonAI Harness may need to read and write your calendar events.",
        NSCalendarsWriteOnlyAccessUsageDescription:
          "Commands you run in TritonAI Harness may need to add events to your calendars.",
        NSMicrophoneUsageDescription:
          "TritonAI Harness uses the microphone for voice dictation and commands run by terminals and coding agents.",
        NSScreenCaptureUsageDescription:
          "TritonAI Harness captures the active window when you use the window capture shortcut.",
        NSCameraUsageDescription:
          "TritonAI Harness lets commands run by terminals and coding agents use the camera.",
        NSAppleEventsUsageDescription:
          "TritonAI Harness lets commands run by terminals and coding agents control other apps.",
        NSSpeechRecognitionUsageDescription:
          "TritonAI Harness transcribes your dictation on this Mac when you choose Apple Speech.",
        // macOS lists an app under Default web browser only when it opens web
        // pages as documents as well as http and https links (see protocols).
        CFBundleDocumentTypes: [
          {
            CFBundleTypeName: "Web page",
            CFBundleTypeRole: "Viewer",
            LSHandlerRank: "Alternate",
            LSItemContentTypes: ["public.html", "public.xhtml"],
          },
        ],
      },
      protocols: [
        {
          name: TRITONAI_APP_BASE_NAME,
          schemes:
            updateChannel === "nightly" ? ["tritonai-harness-nightly"] : ["t3code", "t3code-dev"],
        },
        {
          name: "Web site URL",
          schemes: ["http", "https"],
          role: "Viewer",
        },
      ],
      ...(signed ? { sign: path.join(repoRoot, "scripts/sign-macos.ts") } : {}),
      ...(macEntitlements
        ? {
            entitlements: macEntitlements.entitlementsPath,
            entitlementsInherit: macEntitlements.entitlementsInheritPath,
            ...(macEntitlements.provisioningProfilePath
              ? { provisioningProfile: macEntitlements.provisioningProfilePath }
              : {}),
          }
        : {}),
    };
  }

  if (platform === "mac" && target === "dmg") {
    buildConfig.dmg = {
      // Finder caches DMG backgrounds by volume name; give each installer its own.
      title: `${resolveDesktopProductName(version)} ${version} Installer`,
      background: `dmg/dmg-background-${updateChannel}.png`,
      window: {
        width: 640,
        // DMG bounds include Finder's 32px title bar; keep that artwork strip clear.
        height: 432,
      },
      contents: [
        { x: 166, y: 214, type: "file" },
        { x: 474, y: 214, type: "link", path: "/Applications" },
      ],
      iconSize: 120,
      iconTextSize: 12,
    };
  }

  if (platform === "linux") {
    // Pin the static AppImage runtime so hosts with only FUSE 3 do not need libfuse2.
    buildConfig.toolsets = { appimage: "1.0.3" };
    const path = yield* Path.Path;
    const repoRoot = yield* RepoRoot;
    buildConfig.afterPack = path.join(repoRoot, "scripts/linux-after-pack.ts");
    buildConfig.linux = {
      target: target === "AppImage" ? [target, "deb"] : [target],
      executableName: resolveTritonAiDesktopIdentity(version).packageName,
      icon: "icons",
      category: "Development",
      synopsis: "Desktop GUI for coding agents",
      maintainer: "T3 Tools <hello@t3.codes>",
      protocols: [
        {
          name: TRITONAI_APP_BASE_NAME,
          schemes:
            updateChannel === "nightly" ? ["tritonai-harness-nightly"] : ["t3code", "t3code-dev"],
        },
      ],
      desktop: {
        entry: {
          // Match Electron's WM_CLASS from setDesktopName so docks use this launcher.
          StartupWMClass: resolveTritonAiDesktopIdentity(version).packageName,
        },
      },
    };
    // electron-updater replaces an installed AppImage in place only when its name has no x.y.z version.
    if (buildConfig.publish) {
      buildConfig.appImage = {
        artifactName:
          updateChannel === "nightly"
            ? "TritonAI-Harness-Nightly-${arch}.${ext}"
            : "TritonAI-Harness-${arch}.${ext}",
      };
    }
    buildConfig.deb = {
      // FPM runs outside the staged app directory, so source paths must be absolute.
      fpm: [
        `${path.join(repoRoot, "apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml")}=/usr/share/metainfo/com.t3tools.t3code.metainfo.xml`,
        `${path.join(repoRoot, "LICENSE")}=/usr/share/doc/t3code/copyright`,
      ],
      // Debian 13 and Ubuntu 24.04 use 64-bit-time names; retain old-name fallbacks.
      depends: [
        "libasound2t64 | libasound2",
        "libatspi2.0-0t64 | libatspi2.0-0",
        "libgbm1",
        "libgtk-3-0t64 | libgtk-3-0",
        "libnotify4",
        "libnss3",
        "libsecret-1-0",
        "libuuid1",
        "libxss1",
        "libxtst6",
        "xdg-utils",
      ],
    };
  }

  if (platform === "win") {
    buildConfig.npmRebuild = false;
    // Keep blockmap-based differential downloads enabled while changing the
    // installed file topology. The optimization is in the payload shape, not
    // in trading update bandwidth for install speed.
    buildConfig.nsis = {
      differentialPackage: true,
      include: "apps/desktop/resources/installer.nsh",
    };
    const winConfig: Record<string, unknown> = {
      target: [target],
      icon: "icon.ico",
      // Smart App Control validates unpacked native libraries independently; sign them too.
      signExts: [".node", ".dll"],
      // Resource editing sets product icons even when code signing is disabled.
      signAndEditExecutable: true,
    };
    if (signed && (yield* HostProcess.Platform) === "win32") {
      buildConfig.forceCodeSigning = true;
      winConfig.azureSignOptions = yield* resolveAzureTrustedSigningConfiguration();
    } else if (signed) {
      const path = yield* Path.Path;
      const publisherName = yield* Config.String("AZURE_TRUSTED_SIGNING_PUBLISHER_NAME");
      winConfig.signtoolOptions = {
        sign: yield* path.fromFileUrl(new URL("./lib/windows-jsign.ts", import.meta.url)),
        signingHashAlgorithms: ["sha256"],
        publisherName: [publisherName],
      };
    }
    buildConfig.win = winConfig;
  }

  return buildConfig;
});

export const buildMacDmg = Effect.fn("buildMacDmg")(function* (input: {
  readonly stageDistDir: string;
  readonly version: string;
  readonly arch: typeof BuildArch.Type;
  readonly verbose: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const appPath = path.join(
    input.stageDistDir,
    resolveMacAppBundleDirectoryName(input.arch),
    `${resolveDesktopProductName(input.version)}.app`,
  );
  if (!(yield* fs.exists(appPath))) {
    return yield* new MacDesktopAppBundleMissingError({ appPath, arch: input.arch });
  }

  const dmgRoot = yield* fs.makeTempDirectoryScoped({
    prefix: "tritonai-harness-dmg-root-",
  });
  const stagedAppPath = path.join(dmgRoot, `${resolveDesktopProductName(input.version)}.app`);
  yield* runCommand(
    ChildProcess.make("/usr/bin/ditto", ["--noextattr", "--noqtn", appPath, stagedAppPath]),
    { label: "Stage macOS app for DMG", verbose: input.verbose },
  );
  yield* fs.symlink("/Applications", path.join(dmgRoot, "Applications"));

  const dmgPath = path.join(
    input.stageDistDir,
    resolveMacDmgArtifactName(input.version, input.arch),
  );
  yield* fs.remove(dmgPath, { force: true });
  yield* runCommand(
    ChildProcess.make("/usr/bin/hdiutil", [
      "create",
      "-volname",
      `${resolveDesktopProductName(input.version)} ${input.version}`,
      "-srcfolder",
      dmgRoot,
      "-ov",
      "-format",
      "UDZO",
      dmgPath,
    ]),
    { label: "Create macOS DMG with hdiutil", verbose: input.verbose },
  );
  return dmgPath;
});

const assertPlatformBuildResources = Effect.fn("assertPlatformBuildResources")(function* (
  platform: typeof BuildPlatform.Type,
  stageResourcesDir: string,
  iconAssets: DesktopBuildIconAssets,
  verbose: boolean,
) {
  if (platform === "mac") {
    yield* stageMacIcons(stageResourcesDir, iconAssets.macIconPng, verbose);
    return;
  }

  if (platform === "linux") {
    yield* stageLinuxIcons(stageResourcesDir, iconAssets.linuxIconPng, verbose);
    return;
  }

  if (platform === "win") {
    yield* stageWindowsIcons(stageResourcesDir, iconAssets.windowsIconIco);
  }
});

// The digest verifies extraction and names the cache; hash the exact archive bytes that ship.
export const stageWslRuntimeArchive = Effect.fn("stageWslRuntimeArchive")(function* (input: {
  readonly sourceArchivePath: string;
  readonly archivePath: string;
  readonly hashPath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourceExists = yield* fs
    .exists(input.sourceArchivePath)
    .pipe(Effect.orElseSucceed(() => false));
  if (!sourceExists) {
    return yield* new WslRuntimeArchiveMissingError({ archivePath: input.sourceArchivePath });
  }
  yield* fs.makeDirectory(path.dirname(input.archivePath), { recursive: true });
  yield* fs.copyFile(input.sourceArchivePath, input.archivePath);
  const hash = NodeCrypto.createHash("sha256");
  yield* fs
    .stream(input.archivePath)
    .pipe(Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))));
  const digest = hash.digest("hex");
  yield* fs.writeFileString(input.hashPath, `${digest}\n`);
  yield* Effect.log(
    `[desktop-artifact] Staged WSL runtime archive at ${input.archivePath} (${digest}).`,
  );
});

// Match cliArchiveStem without its circular import. WSL uses the Windows host's architecture.
export const wslRuntimeArchiveStem = (version: string, arch: typeof BuildArch.Type): string =>
  `t3-${version}-linux-${arch}`;

export const parseWslRuntimeArchiveMembers = (listing: string): ReadonlyArray<string> =>
  listing
    .split(/\r?\n/)
    .map((member) => member.replace(/^\.\//, "").replace(/\/$/, ""))
    .filter((member) => member.length > 0);

export const packWindowsServerAsar = Effect.fn("packWindowsServerAsar")(function* (input: {
  readonly sourceDir: string;
  readonly asarPath: string;
  readonly arch: typeof BuildArch.Type;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Unpack/sign only Windows PE addons; packages also carry foreign prebuilds that Authenticode cannot sign.
  const unpackGlobs: string[] = [...WINDOWS_SERVER_ASAR_UNPACK_GLOBS];
  for (const entry of yield* fs.readDirectory(input.sourceDir, { recursive: true })) {
    if (!entry.endsWith(".node")) continue;
    const addonPath = path.join(input.sourceDir, entry);
    if ((yield* fs.stat(addonPath)).type !== "File") continue;
    const bytes = yield* fs.readFile(addonPath);
    if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) continue;
    const posixPath = entry.split(path.sep).join("/");
    // Backslash escapes are path separators to minimatch on Windows.
    if (/[\\*?[\]{}(),]/.test(posixPath)) {
      return yield* new WindowsServerSidecarPackError({
        asarPath: input.asarPath,
        cause: new Error(`native addon path contains glob syntax: ${posixPath}`),
      });
    }
    unpackGlobs.push(`**/${posixPath}`);
  }
  yield* Effect.tryPromise({
    try: () =>
      createPackageWithOptions(input.sourceDir, input.asarPath, {
        dot: true,
        unpack: `{${unpackGlobs.join(",")}}`,
        // glob 13 (@electron/asar 4) resolves ignores against cwd; anchor them at the source.
        globOptions: {
          cwd: input.sourceDir,
          ignore: resolveWindowsServerAsarIgnoreGlobs(input.arch),
        },
      }),
    catch: (cause) => new WindowsServerSidecarPackError({ asarPath: input.asarPath, cause }),
  });
  const unpackedDirPath = `${input.asarPath}.unpacked`;
  if (!(yield* fs.exists(unpackedDirPath))) {
    return yield* new WindowsServerSidecarPackError({
      asarPath: input.asarPath,
      cause: new Error(`expected native binaries at ${unpackedDirPath}, but none were unpacked`),
    });
  }
});

export const stageWindowsServerSidecar = Effect.fn("stageWindowsServerSidecar")(function* (input: {
  readonly stageRoot: string;
  readonly repoRoot: string;
  readonly serverDistDir: string;
  readonly arch: typeof BuildArch.Type;
  readonly appVersion: string;
  readonly runtimeExternalDependencies: Record<string, string>;
  readonly pluginRuntimeDependencies?: Record<string, string>;
  readonly fffNodeVersion: string;
  readonly allowBuilds: Record<string, boolean>;
  readonly patchedDependencies: Record<string, string>;
  readonly overrides: Record<string, string>;
  readonly asarPath: string;
  readonly verbose: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const serverStageDir = path.join(input.stageRoot, "server");
  yield* fs.makeDirectory(path.join(serverStageDir, "apps/server"), { recursive: true });
  yield* fs.copy(input.serverDistDir, path.join(serverStageDir, "apps/server/dist"));

  const sidecarDependencies = {
    ...input.runtimeExternalDependencies,
    ...input.pluginRuntimeDependencies,
    // The sidecar serves two processes: the Windows primary loads win32
    // natives, and the WSL backend loads the matching Linux natives (fff via
    // ffi-rs) from the extracted copy of this same tree.
    ...resolveFffNativeDependencies("win", input.arch, input.fffNodeVersion),
    ...resolveFffNativeDependencies("linux", input.arch, input.fffNodeVersion),
    ...resolveFfiRsNativeDependencies("win", input.arch, serverPackageJson.dependencies["ffi-rs"]),
    ...resolveFfiRsNativeDependencies(
      "linux",
      input.arch,
      serverPackageJson.dependencies["ffi-rs"],
    ),
  };
  const sidecarPatchedDependencies = createStagePatchedDependencies(
    input.patchedDependencies,
    sidecarDependencies,
  );
  const sidecarPackageJson = {
    name: "t3code-server",
    version: input.appVersion,
    private: true,
    packageManager: rootPackageJson.packageManager,
    dependencies: sidecarDependencies,
  };
  const sidecarPackageJsonString = yield* encodeJsonString(sidecarPackageJson);
  yield* fs.writeFileString(
    path.join(serverStageDir, "package.json"),
    `${sidecarPackageJsonString}\n`,
  );
  const sidecarWorkspaceConfig = {
    ...createStageWorkspaceConfig({
      platform: "win",
      arch: input.arch,
      allowBuilds: input.allowBuilds,
      patchedDependencies: sidecarPatchedDependencies,
      overrides: input.overrides,
    }),
    // server.asar cannot carry pnpm symlinks or junctions; install physical hoisted dependencies.
    nodeLinker: "hoisted" as const,
  };
  const sidecarWorkspaceConfigString = yield* encodeStageWorkspaceConfig(sidecarWorkspaceConfig);
  yield* fs.writeFileString(
    path.join(serverStageDir, "pnpm-workspace.yaml"),
    sidecarWorkspaceConfigString,
  );
  if (Object.keys(sidecarPatchedDependencies).length > 0) {
    yield* fs.copy(path.join(input.repoRoot, "patches"), path.join(serverStageDir, "patches"));
  }

  yield* Effect.log("[desktop-artifact] Installing server sidecar runtime externals...");
  const installCommand = yield* resolveSpawnCommand("vp", [...STAGE_INSTALL_ARGS]);
  yield* runCommand(
    ChildProcess.make(installCommand.command, installCommand.args, {
      cwd: serverStageDir,
      shell: installCommand.shell,
    }),
    { label: "vp install --prod (server sidecar)", verbose: input.verbose },
  );

  yield* Effect.log("[desktop-artifact] Packing server.asar...");
  yield* fs.makeDirectory(path.dirname(input.asarPath), { recursive: true });
  yield* packWindowsServerAsar({
    sourceDir: serverStageDir,
    asarPath: input.asarPath,
    arch: input.arch,
  });
  const packedStat = yield* fs.stat(input.asarPath);
  yield* Effect.log(
    `[desktop-artifact] Packed server.asar (${String(packedStat.size)} bytes) + unpacked natives.`,
  );
});

function collectUnpackedAsarFiles(
  directory: DirectoryRecord,
  parentPath = "",
  output: string[] = [],
): readonly string[] {
  for (const [name, entry] of Object.entries(directory.files)) {
    const entryPath = parentPath.length === 0 ? name : `${parentPath}/${name}`;
    if ("files" in entry) {
      collectUnpackedAsarFiles(entry, entryPath, output);
    } else if (entry.unpacked) {
      output.push(entryPath);
    }
  }
  return output;
}

const countPayloadFiles = Effect.fn("desktopArtifact.countPayloadFiles")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pendingDirectories = [root];
  let count = 0;

  while (pendingDirectories.length > 0) {
    const directory = pendingDirectories.pop();
    if (directory === undefined) break;
    const entries = yield* fs.readDirectory(directory);
    for (const entry of entries) {
      const entryPath = path.join(directory, entry);
      const stat = yield* fs.stat(entryPath);
      if (stat.type === "Directory") {
        pendingDirectories.push(entryPath);
      } else if (stat.type === "File") {
        count += 1;
      }
    }
  }

  return count;
});

const countManifestBackedServerCacheFiles = Effect.fn(
  "desktopArtifact.countManifestBackedServerCacheFiles",
)(function* (resourcesDir: string, asarPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cacheDir = path.join(resourcesDir, "server-compile-cache");
  const serialized = yield* fs.readFileString(path.join(cacheDir, "manifest.json"));
  const manifest = yield* decodePreparedServerCacheManifest(serialized);
  if (manifest.entries.length === 0) return 0;
  const files = new Set<string>();
  const modules = new Set<string>();
  for (const entry of manifest.entries) {
    if (
      !/^[a-f0-9]{8}$/.test(entry.file) ||
      !/^server\.asar\/apps\/server\/dist\/[^/\\]+\.mjs$/.test(entry.module) ||
      files.has(entry.file) ||
      modules.has(entry.module)
    )
      return 0;
    const module = yield* Effect.try({
      try: () =>
        statFile(asarPath, path.join(...entry.module.slice("server.asar/".length).split("/"))),
      catch: (cause) =>
        new WindowsPackagedPayloadValidationError({
          reason: "sidecar-invalid",
          packagedAppDir: path.dirname(resourcesDir),
          cause,
        }),
    });
    if (!("size" in module) || (yield* fs.stat(path.join(cacheDir, entry.file))).type !== "File")
      return 0;
    files.add(entry.file);
    modules.add(entry.module);
  }
  // Only the manifest and its unique, existing server-module cache files get
  // an allowance. Unexpected cache files still count against the original budget.
  return files.size + 1;
});

export const verifyWindowsPrimaryFffNativeLoad = Effect.fn(
  "desktopArtifact.verifyWindowsPrimaryFffNativeLoad",
)(function* (input: {
  readonly packagedAppDir: string;
  readonly asarPath: string;
  readonly appExecutableName: string;
  readonly targetArch: typeof BuildArch.Type;
  readonly verbose: boolean;
}) {
  const hostPlatform = yield* HostProcess.Platform;
  const hostArchitecture = yield* HostProcess.Architecture;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const executablePath = path.join(input.packagedAppDir, input.appExecutableName);
  const executableStat = yield* fs.stat(executablePath).pipe(Effect.orElseSucceed(() => null));
  if (executableStat?.type !== "File") {
    return yield* new WindowsPrimaryNativeProbeError({
      executablePath,
      exitCode: -1,
      output: "The unpacked application does not contain its expected primary executable.",
    });
  }
  if (hostPlatform !== "win32" || hostArchitecture !== input.targetArch) {
    yield* Effect.log(
      `[desktop-artifact] Skipped Windows primary runtime check on ${hostPlatform}/${hostArchitecture}; requires Windows/${input.targetArch}.`,
    );
    return "skipped" as const;
  }

  const probeRoot = yield* fs.makeTempDirectoryScoped({
    prefix: "t3code-windows-primary-native-probe-",
  });
  const fffEntryPath = path.join(input.asarPath, "node_modules/@ff-labs/fff-node/dist/index.js");
  const probeEnv = { ...process.env };
  removeEnvironmentKeys(probeEnv, [
    "ELECTRON_NO_ASAR",
    "ELECTRON_RUN_AS_NODE",
    "NODE_OPTIONS",
    "NODE_PATH",
  ]);

  yield* runCommand(
    ChildProcess.make(
      executablePath,
      [
        "--no-global-search-paths",
        "--input-type=module",
        "--eval",
        WINDOWS_PRIMARY_FFF_PROBE_SOURCE,
        fffEntryPath,
        probeRoot,
      ],
      {
        cwd: input.packagedAppDir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...probeEnv,
          ELECTRON_RUN_AS_NODE: "1",
          NODE_PATH: "",
        },
      },
    ),
    {
      label: "Windows primary fff native-load probe",
      verbose: input.verbose,
    },
  ).pipe(
    Effect.timeout(WINDOWS_PRIMARY_NATIVE_PROBE_TIMEOUT),
    Effect.catchTags({
      TimeoutError: () =>
        Effect.fail(
          new WindowsPrimaryNativeProbeError({
            executablePath,
            exitCode: -1,
            output: `The native-load probe did not finish within ${Duration.toSeconds(WINDOWS_PRIMARY_NATIVE_PROBE_TIMEOUT)}s.`,
          }),
        ),
      BuildCommandFailedError: (error) =>
        Effect.fail(
          new WindowsPrimaryNativeProbeError({
            executablePath,
            exitCode: error.exitCode,
            output: `${error.stderrTail ?? ""}${error.stdoutTail ?? ""}`.trim(),
          }),
        ),
    }),
  );
  return "passed" as const;
});

/**
 * The fff probe needs a host of the target's platform and architecture; the
 * bundle self-check needs a Windows host. A cross build defers both to
 * scripts/verify-windows-desktop-artifact.ts.
 */
export const verifyWindowsPackagedRuntime = Effect.fn(
  "desktopArtifact.verifyWindowsPackagedRuntime",
)(function* (input: {
  readonly packagedAppDir: string;
  readonly appExecutableName: string;
  readonly targetArch: typeof BuildArch.Type;
  readonly verbose: boolean;
}) {
  const path = yield* Path.Path;
  const asarPath = path.join(input.packagedAppDir, "resources", WINDOWS_SERVER_ASAR_RESOURCE);
  yield* verifyWindowsPrimaryFffNativeLoad({ ...input, asarPath });
  const hostPlatform = yield* HostProcess.Platform;
  if (hostPlatform !== "win32") {
    yield* Effect.log(
      `[desktop-artifact] Skipped the bundle self-check on a ${hostPlatform} host.`,
    );
    return;
  }
  yield* verifyPackagedBundleIsSelfContained({
    asarPath,
    targetArch: input.targetArch,
    verbose: input.verbose,
  });
});

export const validateWindowsPackagedPayload = Effect.fn(
  "desktopArtifact.validateWindowsPackagedPayload",
)(function* (input: {
  readonly stageDistDir: string;
  readonly appExecutableName: string;
  readonly targetArch: typeof BuildArch.Type;
  readonly appVersion: string;
  readonly expectWslRuntime?: boolean;
  readonly managedPluginRuntimeVersion?: string;
  readonly fileLimit?: number;
  readonly verbose?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseFileLimit = input.fileLimit ?? WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT;
  const isFile = (filePath: string) =>
    fs.stat(filePath).pipe(
      Effect.map((stat) => stat.type === "File"),
      Effect.orElseSucceed(() => false),
    );
  const stageEntries = yield* fs.readDirectory(input.stageDistDir);
  let packagedAppDir: string | undefined;

  for (const entry of stageEntries) {
    if (!entry.endsWith("-unpacked")) continue;
    const candidate = path.join(input.stageDistDir, entry);
    const stat = yield* fs.stat(candidate).pipe(Effect.orElseSucceed(() => null));
    if (stat?.type === "Directory") {
      packagedAppDir = candidate;
      break;
    }
  }

  if (packagedAppDir === undefined) {
    return yield* new WindowsPackagedPayloadValidationError({
      reason: "packaged-app-missing",
      packagedAppDir: path.join(input.stageDistDir, "win-unpacked"),
    });
  }

  const resourcesDir = path.join(packagedAppDir, "resources");
  const asarPath = path.join(resourcesDir, WINDOWS_SERVER_ASAR_RESOURCE);
  if (!(yield* fs.exists(asarPath).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* new WindowsPackagedPayloadValidationError({
      reason: "sidecar-missing",
      packagedAppDir,
      missingFiles: [WINDOWS_SERVER_ASAR_RESOURCE],
    });
  }

  const unpackedFiles = yield* Effect.try({
    try: () => {
      // @electron/asar requires host separators even for archive entry names.
      statFile(asarPath, path.join("apps", "server", "dist", "bin.mjs"));
      if (input.managedPluginRuntimeVersion !== undefined) {
        const runtime = decodePluginRuntimeManifest(
          extractFile(asarPath, path.join("node_modules", "effect", "package.json")).toString(
            "utf8",
          ),
        );
        if (runtime.name !== "effect" || runtime.version !== input.managedPluginRuntimeVersion) {
          throw new Error("Windows managed plugin host runtime does not match the build.");
        }
        statFile(asarPath, path.join("node_modules", "effect", "dist", "index.js"));
      }
      return [...collectUnpackedAsarFiles(getRawHeader(asarPath).header)].sort();
    },
    catch: (cause) =>
      new WindowsPackagedPayloadValidationError({
        reason: "sidecar-invalid",
        packagedAppDir,
        cause,
      }),
  });
  if (unpackedFiles.length === 0) {
    return yield* new WindowsPackagedPayloadValidationError({
      reason: "sidecar-invalid",
      packagedAppDir,
      cause: new Error("server.asar does not declare any unpacked native files"),
    });
  }

  const missingFiles: string[] = [];
  for (const unpackedFile of unpackedFiles) {
    const unpackedPath = path.join(
      resourcesDir,
      `${WINDOWS_SERVER_ASAR_RESOURCE}.unpacked`,
      ...unpackedFile.split("/"),
    );
    if (!(yield* isFile(unpackedPath))) {
      missingFiles.push(`${WINDOWS_SERVER_ASAR_RESOURCE}.unpacked/${unpackedFile}`);
    }
  }
  if (missingFiles.length > 0) {
    return yield* new WindowsPackagedPayloadValidationError({
      reason: "unpacked-native-missing",
      packagedAppDir,
      missingFiles,
    });
  }

  const resourceMonitorPath = path.join(
    resourcesDir,
    "resource-monitor",
    resourceMonitorExecutableName("win"),
  );
  if (!(yield* isFile(resourceMonitorPath))) {
    return yield* new WindowsPackagedPayloadValidationError({
      reason: "resource-monitor-missing",
      packagedAppDir,
      missingFiles: ["resource-monitor/t3-resource-monitor.exe"],
    });
  }

  const wslArchivePath = path.join(resourcesDir, WSL_RUNTIME_ARCHIVE_NAME);
  const wslArchiveHashPath = path.join(resourcesDir, WSL_RUNTIME_ARCHIVE_HASH_NAME);
  const [hasWslArchive, hasWslArchiveHash] = yield* Effect.all([
    isFile(wslArchivePath),
    isFile(wslArchiveHashPath),
  ]);
  if (input.expectWslRuntime === true && (!hasWslArchive || !hasWslArchiveHash)) {
    return yield* new WindowsPackagedPayloadValidationError({
      reason: "wsl-runtime-missing",
      packagedAppDir,
      missingFiles: [
        ...(hasWslArchive ? [] : [WSL_RUNTIME_ARCHIVE_NAME]),
        ...(hasWslArchiveHash ? [] : [WSL_RUNTIME_ARCHIVE_HASH_NAME]),
      ],
    });
  }
  if (hasWslArchive !== hasWslArchiveHash) {
    return yield* new WindowsPackagedPayloadValidationError({
      reason: "wsl-runtime-missing",
      packagedAppDir,
      missingFiles: [hasWslArchive ? WSL_RUNTIME_ARCHIVE_HASH_NAME : WSL_RUNTIME_ARCHIVE_NAME],
    });
  }
  if (hasWslArchive && hasWslArchiveHash) {
    const invalidWslRuntime = (cause: unknown) =>
      new WindowsPackagedPayloadValidationError({
        reason: "wsl-runtime-invalid",
        packagedAppDir,
        cause,
      });
    const recordedHash = yield* fs
      .readFileString(wslArchiveHashPath)
      .pipe(Effect.mapError(invalidWslRuntime));
    const expectedHash = recordedHash.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedHash)) {
      return yield* invalidWslRuntime(new Error("invalid WSL runtime SHA-256 sidecar"));
    }
    const archiveHash = NodeCrypto.createHash("sha256");
    yield* fs.stream(wslArchivePath).pipe(
      Stream.runForEach((chunk) => Effect.sync(() => archiveHash.update(chunk))),
      Effect.mapError(invalidWslRuntime),
    );
    const actualHash = archiveHash.digest("hex");
    if (actualHash !== expectedHash) {
      return yield* invalidWslRuntime(
        new Error(`WSL runtime SHA-256 mismatch: expected ${expectedHash}, got ${actualHash}`),
      );
    }

    const listing = yield* spawnAndCollectOutput(
      ChildProcess.make("tar", ["-tzf", WSL_RUNTIME_ARCHIVE_NAME], {
        cwd: resourcesDir,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }),
    ).pipe(Effect.mapError(invalidWslRuntime));
    if (listing.exitCode !== 0) {
      return yield* invalidWslRuntime(
        new Error(`tar could not list WSL runtime archive: ${listing.stderr.trim()}`),
      );
    }
    const members = parseWslRuntimeArchiveMembers(listing.stdout);
    // The WSL installer finds t3 under the archive's single stem-named directory.
    const stem = wslRuntimeArchiveStem(input.appVersion, input.targetArch);
    const topLevel = new Set(members.map((member) => member.split("/")[0]));
    if (topLevel.size !== 1 || !topLevel.has(stem)) {
      return yield* invalidWslRuntime(
        new Error(
          `WSL runtime archive must contain a single top-level directory ${stem}, found ${[...topLevel].join(", ") || "nothing"}`,
        ),
      );
    }
    const requiredMembers = [`${stem}/t3`, `${stem}/client`, `${stem}/node_modules`];
    const missingMembers = requiredMembers.filter((member) => !members.includes(member));
    const ptyCandidates = [
      `${stem}/node_modules/node-pty/build/Release/pty.node`,
      `${stem}/node_modules/node-pty/prebuilds/linux-${input.targetArch}/pty.node`,
    ];
    if (!ptyCandidates.some((member) => members.includes(member))) {
      missingMembers.push(...ptyCandidates);
    }
    if (missingMembers.length > 0) {
      return yield* new WindowsPackagedPayloadValidationError({
        reason: "wsl-runtime-invalid",
        packagedAppDir,
        missingFiles: missingMembers,
        cause: new Error("WSL runtime archive is not a Linux CLI release archive"),
      });
    }
    const bundleEntry = members.find((member) => member.endsWith("/bin.mjs"));
    if (bundleEntry !== undefined) {
      return yield* invalidWslRuntime(
        new Error(`WSL runtime archive contains a server bundle entry ${bundleEntry}`),
      );
    }
  }

  const fileCount = yield* countPayloadFiles(packagedAppDir);
  const preparedCacheFileCount = yield* countManifestBackedServerCacheFiles(
    resourcesDir,
    asarPath,
  ).pipe(Effect.orElseSucceed(() => 0));
  const fileLimit = baseFileLimit + preparedCacheFileCount;
  if (fileCount > fileLimit) {
    return yield* new WindowsPackagedPayloadValidationError({
      reason: "file-limit-exceeded",
      packagedAppDir,
      fileCount,
      fileLimit,
    });
  }

  const windowsPrimaryNativeLoad = yield* verifyWindowsPrimaryFffNativeLoad({
    packagedAppDir,
    asarPath,
    appExecutableName: input.appExecutableName,
    targetArch: input.targetArch,
    verbose: input.verbose ?? false,
  });

  const sidecarSelfContainment = yield* verifyPackagedBundleIsSelfContained({
    asarPath,
    targetArch: input.targetArch,
    verbose: input.verbose ?? false,
  });

  yield* Effect.log(
    `[desktop-artifact] Validated Windows payload structure (${String(fileCount)} files including ${String(preparedCacheFileCount)} manifest-backed cache files, ${String(unpackedFiles.length)} sidecar natives); runtime checks: Windows primary ${windowsPrimaryNativeLoad}, server sidecar ${sidecarSelfContainment}.`,
  );
  return {
    packagedAppDir,
    fileCount,
    unpackedFiles,
    runtimeChecks: { windowsPrimaryNativeLoad, sidecarSelfContainment },
  } as const;
});

export class MacPackagedAppMissingError extends Schema.TaggedError<MacPackagedAppMissingError>()(
  "MacPackagedAppMissingError",
  { stageDistDir: Schema.String },
) {
  override get message(): string {
    return `Expected electron-builder to leave a packaged .app with Contents/Resources/app.asar under ${this.stageDistDir}/mac*.`;
  }
}

export const validateMacPackagedPayload = Effect.fn("desktopArtifact.validateMacPackagedPayload")(
  function* (input: { readonly stageDistDir: string; readonly verbose?: boolean }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const asarPaths: string[] = [];
    for (const entry of yield* fs.readDirectory(input.stageDistDir)) {
      if (!entry.startsWith("mac")) continue;
      const outputDir = path.join(input.stageDistDir, entry);
      const apps = yield* fs.readDirectory(outputDir).pipe(Effect.orElseSucceed(() => []));
      for (const app of apps) {
        if (app.endsWith(".app")) {
          asarPaths.push(path.join(outputDir, app, "Contents/Resources/app.asar"));
        }
      }
    }
    if (asarPaths.length === 0) {
      return yield* new MacPackagedAppMissingError({ stageDistDir: input.stageDistDir });
    }
    for (const asarPath of asarPaths) {
      yield* verifyPackagedBundleIsSelfContained({ asarPath, verbose: input.verbose ?? false });
    }
    yield* Effect.log(
      `[desktop-artifact] Validated macOS payload (${String(asarPaths.length)} app bundle(s)).`,
    );
  },
);

export class LinuxPackagedAppMissingError extends Schema.TaggedError<LinuxPackagedAppMissingError>()(
  "LinuxPackagedAppMissingError",
  { stageDistDir: Schema.String },
) {
  override get message(): string {
    return `Expected electron-builder to leave resources/app.asar under ${this.stageDistDir}/linux*-unpacked.`;
  }
}

export const validateLinuxPackagedPayload = Effect.fn(
  "desktopArtifact.validateLinuxPackagedPayload",
)(function* (input: { readonly stageDistDir: string; readonly verbose?: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const asarPaths = (yield* fs.readDirectory(input.stageDistDir))
    .filter((entry) => entry.startsWith("linux") && entry.endsWith("-unpacked"))
    .map((entry) => path.join(input.stageDistDir, entry, "resources/app.asar"));
  if (asarPaths.length === 0) {
    return yield* new LinuxPackagedAppMissingError({ stageDistDir: input.stageDistDir });
  }
  for (const asarPath of asarPaths) {
    yield* verifyPackagedBundleIsSelfContained({ asarPath, verbose: input.verbose ?? false });
  }
  yield* Effect.log(
    `[desktop-artifact] Validated Linux payload (${String(asarPaths.length)} app bundle(s)).`,
  );
});

const buildDesktopArtifactUnlocked = Effect.fn("buildDesktopArtifactUnlocked")(function* (
  options: ResolvedBuildOptions,
) {
  const repoRoot = yield* RepoRoot;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;

  const platformConfig = PLATFORM_CONFIG[options.platform];
  if (!platformConfig) {
    return yield* new UnsupportedDesktopBuildPlatformError({
      platform: options.platform,
    });
  }

  const appVersion =
    options.version ?? resolveTaggedSourceVersion(repoRoot, serverPackageJson.version);
  yield* assertNightlySourceVersions(appVersion, {
    desktop: desktopPackageJson.version,
    server: serverPackageJson.version,
    web: webPackageJson.version,
  });
  yield* assertDesktopUpdatePublishConfiguration({
    platform: options.platform,
    updateChannel: resolveDesktopUpdateChannel(appVersion),
    mockUpdates: options.mockUpdates,
    version: appVersion,
  });

  const managedHarnessConfig = yield* Effect.try({
    try: () => loadManagedHarnessConfigForBuild(repoRoot),
    catch: (cause) =>
      new ManagedHarnessConfigArtifactError({
        reason: "source-invalid",
        sourcePath: "config/tritonai-managed-config.json",
        bundledPath: "apps/server/dist/tritonai-managed-config.json",
        cause,
      }),
  });
  if (hostPlatform === "linux" && options.platform === "linux") {
    yield* preflightLinuxDesktopBuild(options.arch);
  }
  if (hostPlatform === "darwin" && options.platform === "mac") {
    yield* preflightMacDesktopBuild(options.arch);
  }
  if (hostPlatform === "win32" && options.platform === "win") {
    yield* preflightWindowsDesktopBuild({
      arch: options.arch,
      bundlesWslRuntime: bundlesWslRuntime({
        platform: options.platform,
        runtimeArchivePath: options.wslRuntime,
      }),
    });
  }
  const workspaceConfig = yield* readWorkspaceConfig();
  const workspaceCatalog = workspaceConfig.catalog ?? {};
  const workspaceOverrides = workspaceConfig.overrides ?? {};
  const workspacePatchedDependencies = workspaceConfig.patchedDependencies ?? {};
  const workspaceAllowBuilds = workspaceConfig.allowBuilds ?? {};

  const hostLibc = resolveHostLibc(hostPlatform);
  const missingRuntimeDeploymentArchitectures = findMissingRuntimeDeploymentArchitectures({
    configured: workspaceConfig.supportedArchitectures,
    hostPlatform,
    hostArch,
    ...(hostLibc ? { hostLibc } : {}),
    targetPlatform: options.platform,
    targetArch: options.arch,
  });
  if (missingRuntimeDeploymentArchitectures.length > 0) {
    return yield* new DesktopRuntimeDeploymentArchitectureMissingError({
      missing: [...missingRuntimeDeploymentArchitectures],
    });
  }

  const windowsSigning =
    options.platform === "win" && options.signed
      ? yield* resolveAzureTrustedSigningConfiguration()
      : undefined;

  const electronVersion = desktopPackageJson.dependencies.electron;

  const serverDependencies = serverPackageJson.dependencies;
  if (!serverDependencies || Object.keys(serverDependencies).length === 0) {
    return yield* new MissingServerProductionDependenciesError({
      manifestPath: "apps/server/package.json",
    });
  }

  const resolvedOverrides = yield* Effect.try({
    try: () => resolveCatalogDependencies(workspaceOverrides, workspaceCatalog, "apps/desktop"),
    catch: (cause) =>
      new DesktopBuildDependencyResolutionError({
        kind: "workspace-overrides",
        manifestPath: "pnpm-workspace.yaml",
        cause,
      }),
  });

  const resolvedServerDependencies = yield* Effect.try({
    try: () => resolveCatalogDependencies(serverDependencies, workspaceCatalog, "apps/server"),
    catch: (cause) =>
      new DesktopBuildDependencyResolutionError({
        kind: "server-production",
        manifestPath: "apps/server/package.json",
        cause,
      }),
  });
  const resolvedServerRuntimeExternalDependencies = selectCliRuntimeExternalDependencies(
    resolvedServerDependencies,
  );
  const resolvedDesktopRuntimeDependencies = yield* Effect.try({
    try: () => resolveDesktopRuntimeDependencies(desktopPackageJson.dependencies, workspaceCatalog),
    catch: (cause) =>
      new DesktopBuildDependencyResolutionError({
        kind: "desktop-runtime",
        manifestPath: "apps/desktop/package.json",
        cause,
      }),
  });
  const declaredDesktopRuntimeDependencies = yield* Effect.try({
    try: () =>
      resolveCatalogDependencies(
        desktopRuntimePackageJson.dependencies,
        workspaceCatalog,
        "apps/desktop-runtime",
      ),
    catch: (cause) =>
      new DesktopBuildDependencyResolutionError({
        kind: "desktop-runtime",
        manifestPath: "apps/desktop-runtime/package.json",
        cause,
      }),
  });
  if (
    !recordsEqual(declaredDesktopRuntimeDependencies, {
      ...resolvedServerDependencies,
      ...resolvedDesktopRuntimeDependencies,
    })
  ) {
    return yield* new DesktopRuntimeManifestMismatchError({ section: "dependencies" });
  }
  if (
    !recordsEqual(
      desktopRuntimePackageJson.optionalDependencies,
      resolveDesktopRuntimeNativeDependencies(),
    )
  ) {
    return yield* new DesktopRuntimeManifestMismatchError({ section: "optionalDependencies" });
  }

  const iconAssets = resolveDesktopBuildIconAssets(appVersion);
  const commitHash = yield* resolveGitCommitHash(repoRoot);
  const mkdir = options.keepStage ? fs.makeTempDirectory : fs.makeTempDirectoryScoped;
  const stageRoot = yield* mkdir({
    prefix: `t3code-desktop-${options.platform}-stage-`,
  });

  const repoEnv = loadRepoEnv({ repoRoot });
  const configuredPluginSource = repoEnv[PRODUCTION_PLUGIN_SOURCE_ENV]?.trim();
  if (configuredPluginSource && options.skipBuild) {
    return yield* new ManagedPluginCompositionBuildError({
      failure: "skip-build",
      cause: "Managed production plugins cannot be composed with --skip-build.",
    });
  }
  if (configuredPluginSource && options.platform !== "mac" && options.platform !== "win") {
    return yield* new ManagedPluginCompositionBuildError({
      failure: "unsupported-platform",
      cause: `Managed production plugins are unsupported for ${options.platform}.`,
    });
  }
  const pluginSnapshotRoot = path.join(stageRoot, "plugin-composition-input");
  const pluginBuildInput: {
    readonly composition: ManagedPluginComposition;
    readonly configuration: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  } | null = configuredPluginSource
    ? yield* Effect.try({
        try: () => {
          const composition = snapshotManagedPluginComposition(
            path.resolve(repoRoot, configuredPluginSource),
            pluginSnapshotRoot,
          );
          const configuration = readManagedPluginBuildConfiguration(composition, repoEnv);
          return { composition, configuration };
        },
        catch: (cause) =>
          new ManagedPluginCompositionBuildError({ failure: "invalid-composition", cause }),
      })
    : null;
  if (pluginBuildInput && !options.pluginConfigurationPrevalidated) {
    yield* Effect.tryPromise({
      try: () =>
        validateManagedPluginBuildConfiguration(
          pluginBuildInput.composition,
          pluginBuildInput.configuration,
          (plugin) => path.join(pluginSnapshotRoot, "packages", plugin.id),
        ),
      catch: (cause) =>
        new ManagedPluginCompositionBuildError({ failure: "invalid-configuration", cause }),
    });
  } else if (pluginBuildInput) {
    const receiptPath = options.pluginValidationReceipt?.trim();
    const serializedConfiguration = repoEnv[PRODUCTION_PLUGIN_CONFIGURATION_ENV]?.trim() ?? "";
    yield* Effect.try({
      try: () => {
        if (!receiptPath) {
          throw new Error("Prevalidated managed plugins require an exact validation receipt path.");
        }
        verifyManagedPluginValidationReceipt(
          path.resolve(repoRoot, receiptPath),
          pluginBuildInput.composition,
          serializedConfiguration,
        );
      },
      catch: (cause) =>
        new ManagedPluginCompositionBuildError({ failure: "invalid-configuration", cause }),
    });
  }
  const pluginComposition = pluginBuildInput?.composition ?? null;

  const stageAppDir = path.join(stageRoot, "app");
  const stageResourcesDir = path.join(stageAppDir, "apps/desktop/resources");
  const distDirs = {
    desktopDist: path.join(repoRoot, "apps/desktop/dist-electron"),
    desktopResources: path.join(repoRoot, "apps/desktop/resources"),
    serverDist: path.join(repoRoot, "apps/server/dist"),
  };
  const bundledClientEntry = path.join(distDirs.serverDist, "client/index.html");
  const bundledManagedConfig = path.join(distDirs.serverDist, "tritonai-managed-config.json");

  if (!options.skipBuild) {
    yield* Effect.log("[desktop-artifact] Building desktop/server/web artifacts...");
    const buildEnvironment = createDesktopSourceBuildEnvironment(
      process.env,
      pluginBuildInput
        ? {
            sourceRoot: pluginSnapshotRoot,
            serializedConfiguration: repoEnv[PRODUCTION_PLUGIN_CONFIGURATION_ENV]?.trim() ?? "",
          }
        : null,
    );
    yield* buildDesktopBundlesUnlocked(repoRoot, appVersion, options.verbose, buildEnvironment);
  }

  const requiredBuildInputs = [
    { artifact: "desktop-dist", artifactPath: distDirs.desktopDist },
    { artifact: "desktop-resources", artifactPath: distDirs.desktopResources },
    { artifact: "server-dist", artifactPath: distDirs.serverDist },
    { artifact: "managed-config", artifactPath: bundledManagedConfig },
  ] as const;
  for (const input of requiredBuildInputs) {
    if (!(yield* fs.exists(input.artifactPath))) {
      return yield* new MissingDesktopBuildInputError({
        ...input,
        buildCommand: "vp run build:desktop",
      });
    }
  }

  // Inlined native loaders resolve relative to the bundle and can silently fall back to slower JS; reject them.
  {
    const chunkNames = (yield* fs.readDirectory(distDirs.serverDist)).filter((entry) =>
      entry.endsWith(".mjs"),
    );
    let totalRegions = 0;
    const inlined = new Set<string>();
    const inlinedPackages = new Set<string>();
    for (const chunkName of chunkNames) {
      const source = yield* fs.readFileString(path.join(distDirs.serverDist, chunkName));
      const scan = findInlinedExternalPackages(source);
      totalRegions += scan.regionCount;
      for (const name of scan.inlined) inlined.add(name);
      for (const name of scan.inlinedPackages) inlinedPackages.add(name);
    }
    if (inlined.size > 0) {
      return yield* new InlinedExternalPackageError({
        packages: [...inlined].sort(),
      });
    }
    // Zero regions means the marker scan failed, not that the bundle is clean.
    if (totalRegions === 0) {
      return yield* new InlinedExternalPackageError({
        packages: ["<no module regions found; the bundle scan needs updating>"],
      });
    }
    const nativeInlined: string[] = [];
    for (const name of [...inlinedPackages].sort()) {
      const packageDir = yield* findStorePackageDirectory(repoRoot, name);
      if (packageDir === null) continue;
      if (yield* hasNativeLoaderMarkers(packageDir)) nativeInlined.push(name);
    }
    if (nativeInlined.length > 0) {
      return yield* new InlinedNativePackageError({ packages: nativeInlined });
    }

    if (!inlinedPackages.has(BUNDLE_SELF_CONTAINED_SENTINEL)) {
      return yield* new ExternalizedBundleError({
        sentinel: BUNDLE_SELF_CONTAINED_SENTINEL,
        inlinedPackageCount: inlinedPackages.size,
      });
    }
  }

  const bundledManagedConfigSource = yield* fs.readFileString(bundledManagedConfig);
  if (bundledManagedConfigSource !== managedHarnessConfig.source) {
    return yield* new ManagedHarnessConfigArtifactError({
      reason: "build-mismatch",
      sourcePath: managedHarnessConfig.sourcePath,
      bundledPath: bundledManagedConfig,
    });
  }

  if (!(yield* fs.exists(bundledClientEntry))) {
    return yield* new MissingDesktopBuildInputError({
      artifact: "bundled-server-client",
      artifactPath: bundledClientEntry,
      buildCommand: "vp run build:desktop",
    });
  }

  const webAssetBrand = resolveDesktopWebAssetBrand(appVersion);
  yield* applyWebBrandAssets(webAssetBrand, "apps/server/dist/client");
  yield* Effect.log(`[desktop-artifact] Applied ${webAssetBrand} web client branding.`);
  yield* validateBundledClientAssets(path.dirname(bundledClientEntry));

  const productionIntegrationsRoot = path.join(distDirs.serverDist, "production-integrations");
  yield* fs.remove(productionIntegrationsRoot, { recursive: true, force: true });
  if (pluginComposition) {
    const productionPackagesRoot = path.join(productionIntegrationsRoot, "packages");
    yield* fs.makeDirectory(productionPackagesRoot, { recursive: true });
    for (const plugin of pluginComposition.packages) {
      yield* fs.copy(
        path.join(pluginSnapshotRoot, "packages", plugin.id),
        path.join(productionPackagesRoot, plugin.id),
      );
    }
  }

  // The Windows build now separates its server runtime into server.asar, so keep its
  // purpose-built installs below. macOS and Linux retain the frozen desktop-runtime deploy.
  if (options.platform !== "win") {
    yield* Effect.log(
      "[desktop-artifact] Deploying production dependencies from the frozen workspace lockfile...",
    );
    const deployCommand = yield* resolveSpawnCommand(
      "vp",
      resolveRuntimeDeployArgs({ platform: options.platform, arch: options.arch, stageAppDir }),
    );
    yield* runCommand(
      ChildProcess.make(deployCommand.command, deployCommand.args, {
        cwd: repoRoot,
        shell: deployCommand.shell,
      }),
      { label: "Deploy frozen desktop runtime", verbose: options.verbose },
    );
    if (options.platform === "mac") {
      const foreignPackages = findForeignNativePackages(
        yield* readStagedPackageManifests(stageAppDir),
        createStageWorkspaceConfig({ platform: options.platform, arch: options.arch })
          .supportedArchitectures,
      );
      if (foreignPackages.length > 0) {
        return yield* new ForeignNativePackagesStagedError({
          target: `mac-${options.arch}`,
          packages: [...foreignPackages],
        });
      }
    }
  }

  yield* fs.makeDirectory(path.join(stageAppDir, "apps/desktop"), { recursive: true });
  if (options.platform !== "win") {
    yield* fs.makeDirectory(path.join(stageAppDir, "apps/server"), { recursive: true });
  }

  yield* Effect.log("[desktop-artifact] Staging release app...");
  yield* fs.copy(distDirs.desktopDist, path.join(stageAppDir, "apps/desktop/dist-electron"));
  yield* fs.copy(distDirs.desktopResources, stageResourcesDir);
  if (options.platform === "linux") {
    const extensionDir = path.join(stageAppDir, "apps/desktop/gnome-extension");
    yield* fs.makeDirectory(extensionDir, { recursive: true });
    for (const file of gnomeCaptureBundle.files) {
      yield* fs.copyFile(
        path.join(repoRoot, "apps/desktop/gnome-extension", file),
        path.join(extensionDir, file),
      );
    }
  }
  if (options.platform === "mac" && options.target === "dmg") {
    yield* stageDesktopDmgBackground(
      stageResourcesDir,
      resolveDesktopUpdateChannel(appVersion),
      options.verbose,
    );
  }
  if (options.platform !== "win") {
    yield* fs.copy(distDirs.serverDist, path.join(stageAppDir, "apps/server/dist"));
  }
  yield* stageCuaDriver({
    stageResourcesDir,
    platform: options.platform,
    arch: options.arch,
    verbose: options.verbose,
  });
  yield* stageResourceMonitor({
    repoRoot,
    stageResourcesDir,
    platform: options.platform,
    arch: options.arch,
    verbose: options.verbose,
  });
  if (options.platform === "linux") {
    for (const backend of ["kde", "hyprland"] as const)
      yield* stageLinuxCaptureHelper({
        backend,
        repoRoot,
        stageResourcesDir,
        arch: options.arch,
        verbose: options.verbose,
      });
  }
  yield* stageBrowserSecret({
    repoRoot,
    stageResourcesDir,
    platform: options.platform,
    arch: options.arch,
    verbose: options.verbose,
  });
  yield* stageAppleSpeech({
    repoRoot,
    stageResourcesDir,
    platform: options.platform,
    arch: options.arch,
    verbose: options.verbose,
  });

  yield* assertPlatformBuildResources(
    options.platform,
    stageResourcesDir,
    {
      macIconPng: path.join(repoRoot, iconAssets.macIconPng),
      linuxIconPng: path.join(repoRoot, iconAssets.linuxIconPng),
      windowsIconIco: path.join(repoRoot, iconAssets.windowsIconIco),
    },
    options.verbose,
  );

  // electron-builder is filtering out stageResourcesDir directory in the AppImage for production
  const stageProdResourcesDir = path.join(stageAppDir, "apps/desktop/prod-resources");
  yield* fs.copy(stageResourcesDir, stageProdResourcesDir);

  const configuredMacPasskeySigning =
    options.platform === "mac" && options.signed
      ? yield* Effect.try({
          try: () => resolveMacPasskeySigningConfiguration(loadRepoEnv({ repoRoot })),
          catch: MacPasskeySigningConfigurationResolutionError.fromCause,
        })
      : undefined;
  const macPasskeySigning = configuredMacPasskeySigning
    ? {
        ...configuredMacPasskeySigning,
        provisioningProfilePath: path.resolve(
          repoRoot,
          configuredMacPasskeySigning.provisioningProfilePath,
        ),
      }
    : undefined;
  // The controlled release path keeps an unsigned stage, then reruns Electron
  // Builder with a Developer ID identity. Keep the base app/helper entitlements
  // in every macOS stage so that later signing pass cannot silently fall back to
  // Electron's defaults and lose microphone access.
  const macEntitlementsPath =
    options.platform === "mac" ? path.join(stageAppDir, "entitlements.mac.plist") : undefined;
  const macEntitlementsInheritPath =
    options.platform === "mac"
      ? path.join(stageAppDir, "entitlements.mac.inherit.plist")
      : undefined;
  let macWebAuthn: MacWebAuthnEntitlements | undefined;
  if (macEntitlementsPath && macEntitlementsInheritPath) {
    if (macPasskeySigning && !(yield* fs.exists(macPasskeySigning.provisioningProfilePath))) {
      return yield* new MacProvisioningProfileNotFoundError({
        provisioningProfilePath: macPasskeySigning.provisioningProfilePath,
      });
    }
    if (macPasskeySigning) {
      macWebAuthn = resolveMacWebAuthnEntitlements(
        yield* fs.readFileString(macPasskeySigning.provisioningProfilePath),
        macPasskeySigning,
      );
    }
    yield* fs.writeFileString(
      macEntitlementsPath,
      macPasskeySigning
        ? renderMacPasskeyEntitlements(macPasskeySigning, macWebAuthn)
        : renderMacInheritedEntitlements(),
    );
    yield* fs.writeFileString(macEntitlementsInheritPath, renderMacInheritedEntitlements());
  }

  const stageDependencies =
    options.platform === "win"
      ? {
          ...resolvedDesktopRuntimeDependencies,
          ...resolveCuaDriverNativeDependencies(
            "win",
            options.arch,
            desktopPackageJson.dependencies["@trycua/cua-driver"],
          ),
          ...resolveCuaDriverPatchedLoaderDependencies(workspacePatchedDependencies),
        }
      : {
          ...resolveMergedStageDependencies({
            platform: options.platform,
            serverDependencies: resolvedServerDependencies,
            desktopDependencies: resolvedDesktopRuntimeDependencies,
            arch: options.arch,
            fffNodeVersion: serverPackageJson.dependencies["@ff-labs/fff-node"],
          }),
          ...resolveFfiRsNativeDependencies(
            options.platform,
            options.arch,
            serverPackageJson.dependencies["ffi-rs"],
          ),
          ...resolveCuaDriverNativeDependencies(
            options.platform,
            options.arch,
            desktopPackageJson.dependencies["@trycua/cua-driver"],
          ),
        };
  const stagePatchedDependencies = createStagePatchedDependencies(
    workspacePatchedDependencies,
    stageDependencies,
  );
  const windowsServerAsarPath =
    options.platform === "win"
      ? path.join(stageAppDir, WINDOWS_SERVER_RESOURCE_SOURCE_DIR, WINDOWS_SERVER_ASAR_RESOURCE)
      : undefined;
  const stagePackageJson: StagePackageJson = {
    name: resolveTritonAiDesktopIdentity(appVersion).packageName,
    version: appVersion,
    buildVersion: appVersion,
    t3codeCommitHash: commitHash,
    // Read by apps/desktop/src/preview/Passkeys.ts; must match the signed entitlements.
    ...(macWebAuthn ? { t3codeWebAuthn: macWebAuthn } : {}),
    private: true,
    packageManager: rootPackageJson.packageManager,
    description: "TritonAI Harness desktop build",
    license: "MIT",
    // Required by the .deb control file.
    homepage: "https://github.com/dbalders/TritonAI-Harness",
    author: "UC San Diego",
    main: "apps/desktop/dist-electron/boot.cjs",
    build: yield* createBuildConfig(
      options.platform,
      options.target,
      appVersion,
      options.signed,
      options.mockUpdates,
      options.mockUpdateServerPort,
      macEntitlementsPath && macEntitlementsInheritPath
        ? {
            entitlementsPath: macEntitlementsPath,
            entitlementsInheritPath: macEntitlementsInheritPath,
            ...(macPasskeySigning
              ? { provisioningProfilePath: macPasskeySigning.provisioningProfilePath }
              : {}),
          }
        : undefined,
      bundlesWslRuntime({ platform: options.platform, runtimeArchivePath: options.wslRuntime }),
      options.arch,
    ),
    dependencies: stageDependencies,
    devDependencies: {
      electron: electronVersion,
    },
  };

  const stagePackageJsonString = yield* encodeJsonString(stagePackageJson);
  yield* fs.writeFileString(path.join(stageAppDir, "package.json"), `${stagePackageJsonString}\n`);
  const stageWorkspaceConfig = createStageWorkspaceConfig({
    platform: options.platform,
    arch: options.arch,
    allowBuilds: workspaceAllowBuilds,
    patchedDependencies: stagePatchedDependencies,
    overrides: resolvedOverrides,
  });
  const stageWorkspaceConfigString = yield* encodeStageWorkspaceConfig(stageWorkspaceConfig);
  yield* fs.writeFileString(
    path.join(stageAppDir, "pnpm-workspace.yaml"),
    stageWorkspaceConfigString,
  );

  if (Object.keys(stagePatchedDependencies).length > 0) {
    yield* fs.copy(path.join(repoRoot, "patches"), path.join(stageAppDir, "patches"));
  }

  if (options.platform === "win") {
    yield* Effect.log("[desktop-artifact] Installing staged desktop dependencies...");
    const installCommand = yield* resolveSpawnCommand("vp", [...STAGE_INSTALL_ARGS]);
    yield* runCommand(
      ChildProcess.make(installCommand.command, installCommand.args, {
        cwd: stageAppDir,
        shell: installCommand.shell,
      }),
      { label: "vp install --prod (desktop app)", verbose: options.verbose },
    );
  }
  yield* stageClerkPasskeyNativeBinaries(stageAppDir, options.platform, options.arch);
  yield* stageKeyringNativeBinaries(stageAppDir, options.platform, options.arch);

  if (options.platform === "win" && windowsServerAsarPath) {
    yield* stageWindowsServerSidecar({
      stageRoot,
      repoRoot,
      serverDistDir: distDirs.serverDist,
      arch: options.arch,
      appVersion,
      runtimeExternalDependencies: resolvedServerRuntimeExternalDependencies,
      // Providers are imported after build and need the host peer on disk even though
      // the CLI itself inlines Effect. Keep it archived with its dependency closure.
      pluginRuntimeDependencies: pluginComposition
        ? { effect: resolvedServerDependencies.effect! }
        : {},
      fffNodeVersion: serverPackageJson.dependencies["@ff-labs/fff-node"],
      allowBuilds: workspaceAllowBuilds,
      patchedDependencies: workspacePatchedDependencies,
      overrides: resolvedOverrides,
      asarPath: windowsServerAsarPath,
      verbose: options.verbose,
    });
  }
  yield* stageCursorSdkPlatformPackages(
    path.join(
      options.platform === "win" ? path.join(stageRoot, "server") : stageAppDir,
      "node_modules",
    ),
    path.join(stageProdResourcesDir, "cursor-sdk"),
  );
  if (
    options.wslRuntime !== undefined &&
    bundlesWslRuntime({ platform: options.platform, runtimeArchivePath: options.wslRuntime })
  ) {
    yield* stageWslRuntimeArchive({
      sourceArchivePath: options.wslRuntime,
      archivePath: path.join(stageAppDir, WSL_RUNTIME_ARCHIVE_EXTRA_RESOURCE.from),
      hashPath: path.join(stageAppDir, WSL_RUNTIME_ARCHIVE_HASH_EXTRA_RESOURCE.from),
    });
  }

  if (options.stageOnly) {
    // Source staging is complete. Only the release finalizer may turn this into
    // distributable artifacts; no unsigned packaging pass is needed first.
    yield* fs.makeDirectory(options.outputDir, { recursive: true });
    const inputPath = path.join(
      options.outputDir,
      managedPluginProofInputFileName("mac", options.arch),
    );
    yield* fs.remove(
      path.join(options.outputDir, managedPluginProofFileName("mac", options.arch)),
      { force: true },
    );
    yield* fs.remove(inputPath, { force: true });
    if (pluginComposition) {
      const compositionJson = yield* encodeJsonString(pluginComposition);
      yield* fs.writeFileString(inputPath, `${compositionJson}\n`);
    }
    yield* Effect.log(
      `[desktop-artifact] Source stage ready for release finalization: ${stageAppDir}`,
    );
    return;
  }

  // electron-builder treats several set-but-empty variables (e.g. CSC_LINK="")
  // as enabled, so copy the host env and scrub empty values instead of relying
  // on `extendEnv` merging.
  const buildEnv: NodeJS.ProcessEnv = {
    ...process.env,
  };
  removeEnvironmentKeys(buildEnv, ["ELECTRON_RUN_AS_NODE"]);
  buildEnv.npm_config_user_agent = resolvePackageManagerUserAgent(rootPackageJson.packageManager);
  for (const [key, value] of Object.entries(buildEnv)) {
    if (value === "") {
      delete buildEnv[key];
    }
  }
  if (options.platform === "linux") {
    // fpm uses system xz through tar; threading cuts compression time on many-core runners.
    buildEnv.XZ_DEFAULTS = "-T0";
  }
  if (options.platform === "win") {
    // Windows signs only through Azure Trusted Signing. Off Windows,
    // electron-builder's signtool manager would read CSC_LINK (the macOS
    // certificate) as a Windows certificate.
    delete buildEnv.CSC_LINK;
    delete buildEnv.CSC_KEY_PASSWORD;
  }
  if (!options.signed) {
    buildEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    delete buildEnv.CSC_LINK;
    delete buildEnv.CSC_KEY_PASSWORD;
    delete buildEnv.APPLE_API_KEY;
    delete buildEnv.APPLE_API_KEY_ID;
    delete buildEnv.APPLE_API_ISSUER;
  }

  if (hostPlatform === "win32") {
    const python = yield* resolvePythonForNodeGyp();
    if (python) {
      buildEnv.PYTHON = python;
      buildEnv.npm_config_python = python;
    }
    buildEnv.npm_config_msvs_version = buildEnv.npm_config_msvs_version ?? "2022";
    buildEnv.GYP_MSVS_VERSION = buildEnv.GYP_MSVS_VERSION ?? "2022";
  }
  if (options.verbose) {
    const debugNamespaces = [
      "electron-builder",
      "electron-builder:*",
      ...(options.platform === "mac" ? ["electron-osx-sign*", "electron-notarize*"] : []),
    ];
    buildEnv.DEBUG = [buildEnv.DEBUG, ...debugNamespaces].filter(Boolean).join(",");
  }

  yield* Effect.log(
    `[desktop-artifact] Building ${options.platform}/${options.target} (arch=${options.arch}, version=${appVersion})...`,
  );
  const builderArgs = [
    "exec",
    "--filter",
    "@t3tools/desktop",
    "--",
    "electron-builder",
    "--projectDir",
    stageAppDir,
    platformConfig.cliFlag,
    `--${options.arch}`,
    "--publish",
    "never",
  ];
  const builderCommand = yield* resolveSpawnCommand("vp", builderArgs, { env: buildEnv });
  yield* runCommand(
    ChildProcess.make(builderCommand.command, builderCommand.args, {
      cwd: repoRoot,
      env: buildEnv,
      shell: builderCommand.shell,
    }),
    {
      label: `vp exec --filter @t3tools/desktop -- electron-builder --projectDir ${stageAppDir} ${platformConfig.cliFlag} --${options.arch} --publish never`,
      verbose: options.verbose,
    },
  );

  const stageDistDir = path.join(stageAppDir, "dist");
  if (!(yield* fs.exists(stageDistDir))) {
    return yield* new DesktopBuildDistDirectoryMissingError({
      distPath: stageDistDir,
      platform: options.platform,
      arch: options.arch,
    });
  }

  if (options.platform === "win") {
    yield* validateWindowsPackagedPayload({
      stageDistDir,
      appExecutableName: `${resolveDesktopProductName(appVersion)}.exe`,
      targetArch: options.arch,
      ...(pluginComposition
        ? { managedPluginRuntimeVersion: resolvedServerDependencies.effect! }
        : {}),
      appVersion,
      expectWslRuntime: bundlesWslRuntime({
        platform: options.platform,
        runtimeArchivePath: options.wslRuntime,
      }),
      verbose: options.verbose,
    });
  }

  yield* assertPackagedDesktopUpdateConfig({
    version: appVersion,
    stageDistDir,
    platform: options.platform,
    arch: options.arch,
    productName: resolveDesktopProductName(appVersion),
  });

  yield* assertPackagedFfiRsNativeBinaries({
    stageDistDir,
    platform: options.platform,
    arch: options.arch,
    productName: resolveDesktopProductName(appVersion),
  });

  // The probe runs on the host Node, so a cross-arch build skips it.
  if (
    options.platform === "linux" &&
    hostPlatform === "linux" &&
    options.arch === (yield* HostProcess.Architecture)
  ) {
    yield* validateLinuxPackagedPayload({ stageDistDir, verbose: options.verbose });
  }
  // x64 builds on arm64 runners; the arm64 check covers the shared JS bundle.
  if (options.platform === "mac" && options.arch === "arm64" && hostPlatform === "darwin") {
    yield* validateMacPackagedPayload({ stageDistDir, verbose: options.verbose });
  }

  if (options.platform === "mac" && options.target === "dmg") {
    yield* buildMacDmg({
      stageDistDir,
      version: appVersion,
      arch: options.arch,
      verbose: options.verbose,
    });
  }

  const proofPlatform =
    options.platform === "mac" || options.platform === "win" ? options.platform : null;
  const compositionOutputPath = proofPlatform
    ? path.join(options.outputDir, managedPluginProofFileName(proofPlatform, options.arch))
    : null;
  const compositionInputPath = proofPlatform
    ? path.join(options.outputDir, managedPluginProofInputFileName(proofPlatform, options.arch))
    : null;
  if (compositionOutputPath) yield* fs.remove(compositionOutputPath, { force: true });
  if (compositionInputPath) yield* fs.remove(compositionInputPath, { force: true });

  const copiedArtifacts = yield* copyDesktopBuildArtifacts(
    stageDistDir,
    options.outputDir,
    options.target === "dir",
  );

  if (copiedArtifacts.length === 0) {
    return yield* new DesktopBuildNoArtifactsProducedError({
      distPath: stageDistDir,
      platform: options.platform,
      arch: options.arch,
    });
  }

  if (windowsSigning) {
    const executableArtifacts = copiedArtifacts.filter(
      (artifactPath) => path.extname(artifactPath).toLowerCase() === ".exe",
    );
    const unpackedResourcesDirectory = resolvePackagedResourcesDirectory(
      stageDistDir,
      options.platform,
      options.arch,
      resolveDesktopProductName(appVersion),
      path,
    );
    executableArtifacts.push(
      path.join(
        path.dirname(unpackedResourcesDirectory),
        `${resolveDesktopProductName(appVersion)}.exe`,
      ),
    );
    const executablePathsJson = yield* encodeJsonString(executableArtifacts);
    const encodedExecutablePaths = Buffer.from(executablePathsJson, "utf8").toString("base64");
    const verificationScript = path.join(repoRoot, "scripts/verify-windows-authenticode.ps1");
    // Signing already requires PowerShell 7. Keep verification on the same host:
    // Windows PowerShell 5.1 can inherit incompatible PS7 modules through Node.
    const powershell = yield* resolveSpawnCommand("pwsh.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      verificationScript,
      "-ExpectedPublisherName",
      windowsSigning.publisherName,
      "-EncodedPaths",
      encodedExecutablePaths,
    ]);
    yield* runCommand(
      ChildProcess.make(powershell.command, powershell.args, {
        cwd: repoRoot,
        shell: powershell.shell,
      }),
      { label: "Verify Windows Authenticode signatures", verbose: options.verbose },
    );
  }

  if (pluginComposition) {
    if (!compositionInputPath) {
      throw new Error("Managed plugin composition has no supported platform proof target.");
    }
    const compositionJson = yield* encodeJsonString(pluginComposition);
    yield* fs.writeFileString(compositionInputPath, `${compositionJson}\n`);
  }

  yield* Effect.log("[desktop-artifact] Done. Artifacts:").pipe(
    Effect.annotateLogs({ artifacts: copiedArtifacts }),
  );
});

const buildDesktopArtifact = Effect.fn("buildDesktopArtifact")(function* (
  options: ResolvedBuildOptions,
) {
  const repoRoot = yield* RepoRoot;
  return yield* withDesktopBuildLock(repoRoot, buildDesktopArtifactUnlocked(options));
});

export const copyDesktopBuildArtifacts = Effect.fn("copyDesktopBuildArtifacts")(function* (
  stageDistDir: string,
  outputDir: string,
  includeDirectories = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stageEntries = yield* fs.readDirectory(stageDistDir);
  yield* fs.makeDirectory(outputDir, { recursive: true });

  const copiedArtifacts: string[] = [];
  for (const entry of stageEntries) {
    const from = path.join(stageDistDir, entry);
    const stat = yield* fs.stat(from).pipe(Effect.orElseSucceed(() => null));
    if (!stat || (stat.type !== "File" && !(includeDirectories && stat.type === "Directory")))
      continue;

    const to = path.join(outputDir, entry);
    // Replace whatever a reused output dir already holds at this path. fs.cp refuses to
    // overwrite a directory with a file or a file with a directory, and only merges into
    // an existing directory, so a stale entry of either type must go first.
    yield* fs.remove(to, { recursive: true, force: true });
    yield* Effect.tryPromise({
      try: () =>
        NodeFSP.cp(from, to, {
          recursive: true,
          force: true,
          verbatimSymlinks: true,
        }),
      catch: (cause) => new DesktopBuildArtifactCopyError({ from, to, cause }),
    });
    copiedArtifacts.push(to);
  }

  return copiedArtifacts;
});

const buildDesktopArtifactCli = Command.make("build-desktop-artifact", {
  platform: Flag.Literals("platform", BuildPlatform.literals).pipe(
    Flag.withDescription("Build platform (env: T3CODE_DESKTOP_PLATFORM)."),
    Flag.optional,
  ),
  target: Flag.String("target").pipe(
    Flag.withDescription(
      "Artifact target, for example dmg/AppImage/nsis (env: T3CODE_DESKTOP_TARGET).",
    ),
    Flag.optional,
  ),
  arch: Flag.Literals("arch", BuildArch.literals).pipe(
    Flag.withDescription("Build arch, for example arm64/x64/universal (env: T3CODE_DESKTOP_ARCH)."),
    Flag.optional,
  ),
  buildVersion: Flag.String("build-version").pipe(
    Flag.withDescription(
      "Compiled bundle and desktop package version (env: T3CODE_DESKTOP_VERSION).",
    ),
    Flag.optional,
  ),
  outputDir: Flag.String("output-dir").pipe(
    Flag.withDescription("Output directory for artifacts (env: T3CODE_DESKTOP_OUTPUT_DIR)."),
    Flag.optional,
  ),
  skipBuild: Flag.Boolean("skip-build").pipe(
    Flag.withDescription(
      "Skip `vp run build:desktop` and use existing dist artifacts (env: T3CODE_DESKTOP_SKIP_BUILD).",
    ),
    Flag.optional,
  ),
  pluginConfigurationPrevalidated: Flag.Boolean("plugin-configuration-prevalidated").pipe(
    Flag.withDescription(
      "Skip provider execution after an isolated release-validation job has approved the exact pinned composition.",
    ),
    Flag.optional,
  ),
  pluginValidationReceipt: Flag.String("plugin-validation-receipt").pipe(
    Flag.withDescription(
      "Receipt binding an isolated validation job to the exact composition and configuration.",
    ),
    Flag.optional,
  ),
  stageOnly: Flag.Boolean("stage-only").pipe(
    Flag.withDescription(
      "Prepare a retained Mac ZIP source stage for a separate signing finalizer; emits no artifacts (env: T3CODE_DESKTOP_STAGE_ONLY).",
    ),
    Flag.optional,
  ),
  keepStage: Flag.Boolean("keep-stage").pipe(
    Flag.withDescription("Keep temporary staging files (env: T3CODE_DESKTOP_KEEP_STAGE)."),
    Flag.optional,
  ),
  signed: Flag.Boolean("signed").pipe(
    Flag.withDescription(
      "Enable signing/notarization discovery; Windows uses Azure Trusted Signing (env: T3CODE_DESKTOP_SIGNED).",
    ),
    Flag.optional,
  ),
  verbose: Flag.Boolean("verbose").pipe(
    Flag.withDescription("Stream subprocess stdout (env: T3CODE_DESKTOP_VERBOSE)."),
    Flag.optional,
  ),
  mockUpdates: Flag.Boolean("mock-updates").pipe(
    Flag.withDescription("Enable mock updates (env: T3CODE_DESKTOP_MOCK_UPDATES)."),
    Flag.optional,
  ),
  mockUpdateServerPort: Flag.Int("mock-update-server-port").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
    Flag.withDescription("Mock update server port (env: T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT)."),
    Flag.optional,
  ),
  wslRuntime: Flag.String("wsl-runtime").pipe(
    Flag.withDescription(
      "Path to the Linux CLI release archive (t3-<version>-linux-x64.tar.gz) to embed as the WSL runtime of a Windows build (env: T3CODE_DESKTOP_WSL_RUNTIME).",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Build a desktop artifact for TritonAI Harness."),
  Command.withHandler((input) => Effect.flatMap(resolveBuildOptions(input), buildDesktopArtifact)),
);

const cliRuntimeLayer = Layer.mergeAll(
  Logger.layer([Logger.consolePretty()]),
  NodeServices.layer,
  FetchHttpClient.layer,
);

if (import.meta.main) {
  Command.run(buildDesktopArtifactCli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(cliRuntimeLayer),
    NodeRuntime.runMain,
  );
}
