// @effect-diagnostics nodeBuiltinImport:off
import { describe, expect, it, vi } from "@effect/vitest";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { EFFECT_HOST_PEER_RANGE } from "@t3tools/shared/pluginHostRuntime";
import { canonicalJson, type JsonValue } from "@t3tools/shared/pluginSdkContract";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import effectPackageJson from "effect/package.json" with { type: "json" };

import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { createRegistryRuntime, type IntegrationPackage } from "./IntegrationRegistry.ts";
import {
  loadProductionIntegrationsForTest,
  loadProductionPackageForTest,
  loadProductionPackagesForTest,
  verifyProductionPackageForTest,
  withProductionPackageSnapshotForTest,
} from "./productionBuiltins.ts";
import { validateIntegrationManifest } from "./manifest.ts";
import { PluginSdkQuarantineError } from "./pluginSdk/adapter.ts";

interface TestFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly contents: Uint8Array;
}

// Byte-for-byte from TritonAI-Plugins PR #20 commit 8fca1b7.
const sdkGoldenRoot = NodePath.join(
  import.meta.dirname,
  "pluginSdk",
  "test-fixtures",
  "synthetic-api-key",
);

function sha256(contents: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(contents).digest("hex");
}

function composition(files: ReadonlyArray<TestFile>, id = "future-provider") {
  const hash = NodeCrypto.createHash("sha256");
  for (const file of files) {
    hash.update(file.path, "utf8");
    hash.update("\0");
    hash.update(String(file.size), "utf8");
    hash.update("\0");
    hash.update(file.contents);
    hash.update("\0");
  }
  return {
    id,
    name: `@tritonai/plugin-${id}`,
    version: "1.0.0",
    digest: hash.digest("hex"),
    files: files.map(({ path, sha256, size }) => ({ path, sha256, size })),
  };
}

async function testFiles(root: string): Promise<ReadonlyArray<TestFile>> {
  const files: Array<TestFile> = [];
  async function walk(current: string, relative = ""): Promise<void> {
    for (const entry of await NodeFSP.readdir(current, { withFileTypes: true })) {
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const child = NodePath.join(current, entry.name);
      if (entry.isDirectory()) await walk(child, childRelative);
      else if (entry.isFile()) {
        const contents = await NodeFSP.readFile(child);
        files.push({
          path: childRelative,
          sha256: sha256(contents),
          size: contents.byteLength,
          contents,
        });
      } else throw new Error(`Unexpected test fixture entry: ${childRelative}`);
    }
  }
  await walk(root);
  return files.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
}

async function fixture(
  effectVersion: string | null = "4.0.0-beta.78",
  packageRuntime: Readonly<Record<string, unknown>> = {},
  options: {
    readonly extraFiles?: ReadonlyArray<readonly [path: string, contents: string]>;
    readonly id?: string;
    readonly includeDistribution?: boolean;
    readonly manifest?: Readonly<Record<string, unknown>>;
    readonly moduleSource?: string;
  } = {},
) {
  const id = options.id ?? "future-provider";
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-production-plugin-"));
  const manifest = options.manifest ?? {
    apiVersion: "tritonai.harness/v2",
    kind: "IntegrationPlugin",
    manifestVersion: 2,
    id,
    name: "Future Provider",
    description: "Exercises the generic production provider factory.",
    version: "1.0.0",
    provider: id,
    capabilities: [
      {
        id: "records.read",
        displayName: "Read records",
        description: "Read bounded records.",
        access: "default",
      },
    ],
    tools: [
      {
        name: `${id}.records.list`,
        displayName: "List records",
        description: "List bounded records.",
        capabilities: ["records.read"],
        effect: "read",
      },
    ],
    skills: [],
  };
  const moduleSource =
    options.moduleSource ??
    [
      'import * as Effect from "effect/Effect";',
      'import * as Option from "effect/Option";',
      'import * as Schema from "effect/Schema";',
      'import manifest from "../.tritonai-plugin/plugin.json" with { type: "json" };',
      "export { manifest };",
      "export const value = Effect.succeed(true);",
      "export class FixtureProvider {",
      "  constructor(secrets, configuration) {",
      "    this.id = manifest.provider;",
      "    this.tools = manifest.tools.map((tool) => ({",
      "      name: tool.name,",
      "      description: tool.description,",
      "      input: Schema.Record(Schema.String, Schema.Never),",
      '      readOnly: tool.effect !== "write",',
      "      openWorld: false,",
      "    }));",
      "    this.secrets = secrets;",
      "    this.configuration = configuration;",
      "  }",
      '  async status() { return { state: "not_connected", accountLabel: null, grantedCapabilities: [], message: null }; }',
      "  async invoke() { return null; }",
      "  async credential() {",
      '    const value = await Effect.runPromise(this.secrets.get("oauth"));',
      "    return Option.isSome(value) ? new TextDecoder().decode(value.value) : null;",
      "  }",
      "}",
      "export function createIntegrationProvider({ secrets, configuration }) {",
      "  return new FixtureProvider(secrets, configuration);",
      "}",
    ].join("\n");
  const entries: Array<readonly [path: string, contents: string]> = [
    [".tritonai-plugin/plugin.json", JSON.stringify(manifest)],
    [
      "package.json",
      JSON.stringify({
        name: `@tritonai/plugin-${id}`,
        version: "1.0.0",
        type: "module",
        ...(effectVersion === null ? {} : { dependencies: { effect: effectVersion } }),
        ...packageRuntime,
      }),
    ],
  ];
  if (options.includeDistribution !== false) {
    entries.push(["dist/index.js", moduleSource]);
  }
  entries.push(...(options.extraFiles ?? []));
  const files: Array<TestFile> = [];
  for (const [relative, value] of entries) {
    const contents = Buffer.from(value);
    await NodeFSP.mkdir(NodePath.dirname(NodePath.join(root, relative)), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(root, relative), contents);
    files.push({ path: relative, sha256: sha256(contents), size: contents.byteLength, contents });
  }
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return { root, files, plugin: composition(files, id) };
}

function secretStore(names: string[] = []): ServerSecretStore.ServerSecretStore["Service"] {
  return {
    get: (name) => {
      names.push(name);
      return Effect.succeedSome(new TextEncoder().encode("host-secret"));
    },
    set: () => Effect.void,
    create: () => Effect.void,
    getOrCreateRandom: (_name, bytes) => Effect.succeed(new Uint8Array(bytes)),
    remove: () => Effect.void,
  };
}

function skillsOnlyManifest() {
  return {
    apiVersion: "tritonai.harness/v2",
    kind: "IntegrationPlugin",
    manifestVersion: 2,
    id: "future-provider",
    name: "Future Skills",
    description: "Exercises a providerless package.",
    version: "1.0.0",
    capabilities: [
      {
        id: "records.read",
        displayName: "Read records",
        description: "Read bounded records.",
        access: "default",
      },
    ],
    tools: [],
    skills: [
      {
        name: "future-records",
        description: "Read bounded records.",
        capabilities: ["records.read"],
      },
    ],
  };
}

describe("production built-in package verification", () => {
  it("loads a novel composed provider through the generic factory with scoped inputs", async () => {
    const { root, plugin } = await fixture();
    const secretNames: string[] = [];
    let provider: { readonly close?: () => Promise<void> } | undefined;
    try {
      const loaded = await loadProductionPackageForTest(root, plugin, secretStore(secretNames), {
        endpoint: "https://api.example.test",
      });
      provider = loaded.provider;
      expect(loaded.provider?.id).toBe("future-provider");
      expect(
        (
          loaded.provider as typeof loaded.provider & {
            readonly configuration: unknown;
            readonly credential: () => Promise<string | null>;
          }
        ).configuration,
      ).toEqual({ endpoint: "https://api.example.test" });
      await expect(
        (
          loaded.provider as typeof loaded.provider & {
            readonly credential: () => Promise<string | null>;
          }
        ).credential(),
      ).resolves.toBe("host-secret");
      expect(secretNames).toEqual(["integration-future-provider--oauth"]);
    } finally {
      await provider?.close?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects missing, asynchronous, and mismatched provider factories", async () => {
    const cases = [
      {
        source:
          'import manifest from "../.tritonai-plugin/plugin.json" with { type: "json" }; export { manifest };',
        message: "does not export its provider factory",
      },
      {
        source:
          'import manifest from "../.tritonai-plugin/plugin.json" with { type: "json" }; export { manifest }; export async function createIntegrationProvider() { return { id: manifest.provider }; }',
        message: "provider factory must be synchronous",
      },
      {
        source:
          'import manifest from "../.tritonai-plugin/plugin.json" with { type: "json" }; export { manifest }; export function createIntegrationProvider() { return { id: "wrong-provider" }; }',
        message: "provider does not match its composed manifest",
      },
      {
        source:
          'import packageManifest from "../.tritonai-plugin/plugin.json" with { type: "json" }; export const manifest = { ...packageManifest, id: "other-provider" }; export function createIntegrationProvider() { return { id: "future-provider" }; }',
        message: "exports do not match its composed manifest",
      },
    ] as const;
    for (const entry of cases) {
      const { root, plugin } = await fixture(
        "4.0.0-beta.78",
        {},
        {
          moduleSource: entry.source,
        },
      );
      try {
        await expect(loadProductionPackageForTest(root, plugin, secretStore(), {})).rejects.toThrow(
          entry.message,
        );
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    }
  });

  it("loads a skills-only package without a provider distribution", async () => {
    const { root, plugin } = await fixture(
      null,
      {},
      {
        includeDistribution: false,
        manifest: skillsOnlyManifest(),
      },
    );
    try {
      const loaded = await loadProductionPackageForTest(root, plugin, secretStore(), {});
      expect(loaded.provider).toBeUndefined();
      expect(loaded.manifest.skills.map(({ name }) => name)).toEqual(["future-records"]);
      expect(Object.keys(loaded.bundledFiles ?? {}).toSorted()).toEqual([
        ".tritonai-plugin/plugin.json",
        "package.json",
      ]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects provider distribution files in a skills-only package", async () => {
    const { root, plugin } = await fixture(
      null,
      {},
      {
        manifest: skillsOnlyManifest(),
        moduleSource:
          'export function createIntegrationProvider() { throw new Error("must not execute"); }',
      },
    );
    try {
      await expect(loadProductionPackageForTest(root, plugin, secretStore(), {})).rejects.toThrow(
        "includes provider distribution files without declaring a provider",
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects runtime metadata in a skills-only package", async () => {
    for (const packageRuntime of [
      { dependencies: { effect: "4.0.0-beta.78" } },
      { peerDependencies: { effect: EFFECT_HOST_PEER_RANGE } },
      { bundleDependencies: ["effect"] },
    ]) {
      const { root, plugin } = await fixture(null, packageRuntime, {
        includeDistribution: false,
        manifest: skillsOnlyManifest(),
      });
      try {
        await expect(loadProductionPackageForTest(root, plugin, secretStore(), {})).rejects.toThrow(
          "cannot declare runtime metadata without a provider",
        );
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    }
  });

  it("retains a provider snapshot for deferred imports and removes it exactly once on close", async () => {
    const moduleSource = [
      'import * as Schema from "effect/Schema";',
      'import manifest from "../.tritonai-plugin/plugin.json" with { type: "json" };',
      "export { manifest };",
      "export class FixtureProvider {",
      "  constructor() {",
      "    this.id = manifest.provider;",
      "    this.tools = manifest.tools.map((tool) => ({",
      "      name: tool.name,",
      "      description: tool.description,",
      "      input: Schema.Record(Schema.String, Schema.Never),",
      '      readOnly: tool.effect !== "write",',
      "      openWorld: false,",
      "    }));",
      '    this.snapshotRootUrl = new URL("..", import.meta.url).href;',
      "    this.closeCalls = 0;",
      "  }",
      '  async status() { return { state: "not_connected", accountLabel: null, grantedCapabilities: [], message: null }; }',
      "  async invoke() { return null; }",
      '  async deferredValue() { return (await import("./deferred.js")).value; }',
      "  async close() { this.closeCalls += 1; }",
      "}",
      "export function createIntegrationProvider() { return new FixtureProvider(); }",
    ].join("\n");
    const { root, plugin } = await fixture(
      "4.0.0-beta.78",
      {},
      {
        extraFiles: [["dist/deferred.js", 'export const value = "loaded-after-return";']],
        moduleSource,
      },
    );
    let provider:
      | {
          readonly close: () => Promise<void>;
          readonly closeCalls: number;
          readonly deferredValue: () => Promise<string>;
          readonly snapshotRootUrl: string;
        }
      | undefined;
    try {
      const loaded = await loadProductionPackageForTest(root, plugin, secretStore(), {});
      provider = loaded.provider as typeof provider;
      expect(provider).toBeDefined();
      const snapshotRoot = NodeURL.fileURLToPath(provider!.snapshotRootUrl);
      const snapshotParent = NodePath.dirname(snapshotRoot);
      await expect(NodeFSP.access(snapshotParent)).resolves.toBeUndefined();
      await expect(provider!.deferredValue()).resolves.toBe("loaded-after-return");

      await provider!.close();
      await expect(NodeFSP.access(snapshotParent)).rejects.toMatchObject({ code: "ENOENT" });
      await provider!.close();
      expect(provider!.closeCalls).toBe(1);
    } finally {
      await provider?.close().catch(() => undefined);
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("isolates failing built-in plugins, bounds rejected cleanup, logs without leaking secrets, and lets healthy siblings start in the registry", async () => {
    const healthyModuleSource = [
      'import * as Schema from "effect/Schema";',
      'import manifest from "../.tritonai-plugin/plugin.json" with { type: "json" };',
      "export { manifest };",
      "export class FixtureProvider {",
      "  constructor() {",
      "    this.id = manifest.provider;",
      "    this.tools = manifest.tools.map((tool) => ({",
      "      name: tool.name,",
      "      description: tool.description,",
      "      input: Schema.Record(Schema.String, Schema.Never),",
      '      readOnly: tool.effect !== "write",',
      "      openWorld: false,",
      "    }));",
      '    this.snapshotRootUrl = new URL("..", import.meta.url).href;',
      "    this.closeCalls = 0;",
      "  }",
      '  async status() { return { state: "not_connected", accountLabel: null, grantedCapabilities: [], message: null }; }',
      "  async invoke() { return null; }",
      '  async deferredValue() { return (await import("./deferred.js")).value; }',
      "  async close() { this.closeCalls += 1; }",
      "}",
      "export function createIntegrationProvider() { return new FixtureProvider(); }",
    ].join("\n");
    const markerDir = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-failed-plugin-marker-"),
    );
    const markerFile = NodePath.join(markerDir, "marker.json");
    const throwingModuleSource = [
      'import * as NodeFS from "node:fs";',
      'import * as NodePath from "node:path";',
      'import * as NodeURL from "node:url";',
      'import manifest from "../.tritonai-plugin/plugin.json" with { type: "json" };',
      "export { manifest };",
      "export function createIntegrationProvider() {",
      '  const snapshotParent = NodePath.dirname(NodeURL.fileURLToPath(new URL("..", import.meta.url)));',
      `  NodeFS.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ snapshotParent }));`,
      '  const error = new Error("provider init failed with secret=sk-super-secret-value");',
      '  error.name = "tok_secret_name_123";',
      '  error.code = "tok_secret_code_456";',
      "  throw error;",
      "}",
    ].join("\n");
    const mismatchMarkerFile = `${markerFile}.mismatch`;
    const hangingCloseModuleSource = [
      'import * as NodeFS from "node:fs";',
      'import * as NodePath from "node:path";',
      'import * as NodeURL from "node:url";',
      'import manifest from "../.tritonai-plugin/plugin.json" with { type: "json" };',
      "export { manifest };",
      "export function createIntegrationProvider() {",
      '  const snapshotParent = NodePath.dirname(NodeURL.fileURLToPath(new URL("..", import.meta.url)));',
      "  return {",
      '    id: "wrong-provider",',
      "    close() {",
      `      NodeFS.writeFileSync(${JSON.stringify(mismatchMarkerFile)}, JSON.stringify({ closedStarted: true, snapshotParent }));`,
      "      return new Promise(() => undefined);",
      "    },",
      "  };",
      "}",
    ].join("\n");
    const missingToolsModuleSource = [
      'import manifest from "../.tritonai-plugin/plugin.json" with { type: "json" };',
      "export { manifest };",
      "export function createIntegrationProvider() {",
      "  return {",
      "    id: manifest.provider,",
      "    tools: [],",
      '    async status() { return { state: "not_connected", accountLabel: null, grantedCapabilities: [], message: null }; },',
      "    async invoke() { return null; },",
      "  };",
      "}",
    ].join("\n");

    const first = await fixture(
      "4.0.0-beta.78",
      {},
      {
        id: "healthy-first",
        extraFiles: [["dist/deferred.js", 'export const value = "still-alive-first";']],
        moduleSource: healthyModuleSource,
      },
    );
    const throwing = await fixture(
      "4.0.0-beta.78",
      {},
      {
        id: "broken-throwing",
        moduleSource: throwingModuleSource,
      },
    );
    const hangingClose = await fixture(
      "4.0.0-beta.78",
      {},
      {
        id: "broken-hanging-close",
        moduleSource: hangingCloseModuleSource,
      },
    );
    const missingTools = await fixture(
      "4.0.0-beta.78",
      {},
      {
        id: "broken-missing-tools",
        moduleSource: missingToolsModuleSource,
      },
    );
    const last = await fixture(
      "4.0.0-beta.78",
      {},
      {
        id: "healthy-last",
        extraFiles: [["dist/deferred.js", 'export const value = "still-alive-last";']],
        moduleSource: healthyModuleSource,
      },
    );
    const registryRoot = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-isolated-registry-"),
    );
    const stderrChunks: Array<string> = [];
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    let loaded: ReadonlyArray<IntegrationPackage> = [];
    let registry: Awaited<ReturnType<typeof createRegistryRuntime>> | undefined;
    try {
      const hostileError = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error("hostile proxy getter");
          },
        },
      );
      loaded = await loadProductionPackagesForTest([
        {
          id: first.plugin.id,
          load: () => loadProductionPackageForTest(first.root, first.plugin, secretStore(), {}),
        },
        {
          id: throwing.plugin.id,
          load: () =>
            loadProductionPackageForTest(throwing.root, throwing.plugin, secretStore(), {}),
        },
        {
          id: "broken-hostile-error",
          load: () => Promise.reject(hostileError),
        },
        {
          id: hangingClose.plugin.id,
          load: () =>
            loadProductionPackageForTest(
              hangingClose.root,
              hangingClose.plugin,
              secretStore(),
              {},
              undefined,
              25,
            ),
        },
        {
          id: missingTools.plugin.id,
          load: () =>
            loadProductionPackageForTest(missingTools.root, missingTools.plugin, secretStore(), {}),
        },
        {
          id: last.plugin.id,
          load: () => loadProductionPackageForTest(last.root, last.plugin, secretStore(), {}),
        },
      ]);

      expect(loaded.map(({ manifest }) => manifest.id)).toEqual(["healthy-first", "healthy-last"]);
      const firstProvider = loaded[0]?.provider as unknown as {
        readonly closeCalls: number;
        readonly deferredValue: () => Promise<string>;
      };
      const lastProvider = loaded[1]?.provider as unknown as {
        readonly closeCalls: number;
        readonly deferredValue: () => Promise<string>;
      };
      expect(firstProvider.closeCalls).toBe(0);
      expect(lastProvider.closeCalls).toBe(0);
      await expect(firstProvider.deferredValue()).resolves.toBe("still-alive-first");
      await expect(lastProvider.deferredValue()).resolves.toBe("still-alive-last");

      registry = await createRegistryRuntime(registryRoot, loaded);
      const listed = await registry.list();
      expect(listed.integrations.map(({ id }) => id)).toEqual(["healthy-first", "healthy-last"]);

      const throwingInfo = JSON.parse(await NodeFSP.readFile(markerFile, "utf8")) as {
        readonly snapshotParent: string;
      };
      await expect(NodeFSP.access(throwingInfo.snapshotParent)).rejects.toMatchObject({
        code: "ENOENT",
      });

      const mismatchInfo = JSON.parse(await NodeFSP.readFile(mismatchMarkerFile, "utf8")) as {
        readonly closedStarted: boolean;
        readonly snapshotParent: string;
      };
      expect(mismatchInfo.closedStarted).toBe(true);
      await expect(NodeFSP.access(mismatchInfo.snapshotParent)).rejects.toMatchObject({
        code: "ENOENT",
      });

      const stderrOutput = stderrChunks.join("");
      expect(stderrOutput).toContain(
        "Managed built-in plugin broken-throwing failed to load and was disabled (load_failed).",
      );
      expect(stderrOutput).toContain(
        "Managed built-in plugin broken-hostile-error failed to load and was disabled (unknown_failure).",
      );
      expect(stderrOutput).toContain(
        "Managed built-in plugin broken-hanging-close failed to load and was disabled (load_failed).",
      );
      expect(stderrOutput).toContain(
        "Managed built-in plugin broken-missing-tools failed to load and was disabled (load_failed).",
      );
      expect(stderrOutput).not.toContain("sk-super-secret-value");
      expect(stderrOutput).not.toContain("tok_secret_name_123");
      expect(stderrOutput).not.toContain("tok_secret_code_456");
      expect(stderrOutput).not.toContain("Managed plugin composition verification failed");
    } finally {
      await registry?.close();
      await Promise.allSettled(loaded.map(({ provider }) => provider?.close?.()));
      await NodeFSP.rm(registryRoot, { recursive: true, force: true });
      await NodeFSP.rm(first.root, { recursive: true, force: true });
      await NodeFSP.rm(throwing.root, { recursive: true, force: true });
      await NodeFSP.rm(hangingClose.root, { recursive: true, force: true });
      await NodeFSP.rm(missingTools.root, { recursive: true, force: true });
      await NodeFSP.rm(last.root, { recursive: true, force: true });
      await NodeFSP.rm(markerDir, { recursive: true, force: true });
    }
  });

  // regression: #224 fix(windows): restore managed plugins in packaged builds
  it("reports only admitted providers and tolerates an unwritable boot receipt", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-boot-report-"));
    const retained = { manifest: validateIntegrationManifest(skillsOnlyManifest()) };
    const reportPath = NodePath.join(root, "boot.json");
    const stderrChunks: Array<string> = [];
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    try {
      await expect(
        loadProductionPackagesForTest(
          [
            {
              id: "quarantined-sdk",
              load: () => Promise.reject(new PluginSdkQuarantineError()),
            },
            { id: retained.manifest.id, load: () => Promise.resolve(retained) },
            {
              id: "broken-legacy",
              load: () => Promise.reject(new Error("startup failed with bearer-token-123")),
            },
          ],
          reportPath,
        ),
      ).resolves.toEqual([retained]);
      expect(JSON.parse(await NodeFSP.readFile(reportPath, "utf8"))).toEqual({
        version: 1,
        pid: process.pid,
        pluginIds: [retained.manifest.id],
      });
      await expect(
        loadProductionPackagesForTest(
          [{ id: retained.manifest.id, load: () => Promise.resolve(retained) }],
          root,
        ),
      ).resolves.toEqual([retained]);
      const stderrOutput = stderrChunks.join("");
      expect(stderrOutput).toContain("quarantined-sdk");
      expect(stderrOutput).toContain("broken-legacy");
      expect(stderrOutput).not.toContain("bearer-token-123");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed on invalid composition provenance or top-level configuration, but isolates single-package corruption", async () => {
    const packagesRoot = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-composition-root-"),
    );
    const healthy = await fixture(
      null,
      {},
      {
        id: "healthy-skills",
        includeDistribution: false,
        manifest: { ...skillsOnlyManifest(), id: "healthy-skills" },
      },
    );
    const broken = await fixture(
      null,
      {},
      {
        id: "broken-skills",
        includeDistribution: false,
        manifest: { ...skillsOnlyManifest(), id: "broken-skills" },
      },
    );
    const stderrChunks: Array<string> = [];
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    try {
      await NodeFSP.cp(healthy.root, NodePath.join(packagesRoot, healthy.plugin.id), {
        recursive: true,
      });
      await NodeFSP.cp(broken.root, NodePath.join(packagesRoot, broken.plugin.id), {
        recursive: true,
      });
      await NodeFSP.writeFile(
        NodePath.join(packagesRoot, broken.plugin.id, "package.json"),
        '{"tampered":true}',
      );
      const validComposition = {
        version: 1 as const,
        kind: "tritonai-harness-plugin-composition" as const,
        source: {
          repository: "https://github.com/dbalders/TritonAI-Plugins.git" as const,
          ref: "refs/heads/main",
          commit: "0".repeat(40),
        },
        packages: [broken.plugin, healthy.plugin],
      };

      const badProvenance = await loadProductionIntegrationsForTest(
        {
          ...validComposition,
          source: {
            ...validComposition.source,
            repository: "https://github.com/untrusted/TritonAI-Plugins.git",
          },
        } as unknown as Parameters<typeof loadProductionIntegrationsForTest>[0],
        { "broken-skills": {}, "healthy-skills": {} },
        packagesRoot,
        secretStore(),
      );
      expect(badProvenance).toEqual([]);
      expect(stderrChunks.join("")).toContain("Managed plugin composition verification failed");

      stderrChunks.length = 0;
      const badConfig = await loadProductionIntegrationsForTest(
        validComposition,
        { "healthy-skills": {} },
        packagesRoot,
        secretStore(),
      );
      expect(badConfig).toEqual([]);
      expect(stderrChunks.join("")).toContain("Managed plugin composition verification failed");

      stderrChunks.length = 0;
      const isolated = await loadProductionIntegrationsForTest(
        validComposition,
        { "broken-skills": {}, "healthy-skills": {} },
        packagesRoot,
        secretStore(),
      );
      expect(isolated.map(({ manifest }) => manifest.id)).toEqual(["healthy-skills"]);
      expect(stderrChunks.join("")).toContain("broken-skills");
      expect(stderrChunks.join("")).not.toContain("Managed plugin composition verification failed");
    } finally {
      await NodeFSP.rm(packagesRoot, { recursive: true, force: true });
      await NodeFSP.rm(healthy.root, { recursive: true, force: true });
      await NodeFSP.rm(broken.root, { recursive: true, force: true });
    }
  });

  it("keeps an admitted sealed plugin when later SDK descriptor and configuration admission fail", async () => {
    const validFiles = await testFiles(sdkGoldenRoot);
    const artifactDescriptor = validFiles.find(({ path }) => path === "artifact.json");
    expect(artifactDescriptor?.sha256).toBe(
      "40944f4fda76fcd05dbb3ced7e035ba7a74dab9221906597df2971f44d38c86a",
    );
    const validPlugin = composition(validFiles, "synthetic-api-key");
    const invalidRoot = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-invalid-sdk-plugin-"),
    );
    const configurationRoot = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-invalid-sdk-configuration-"),
    );
    let admitted: IntegrationPackage | undefined;
    try {
      await NodeFSP.cp(sdkGoldenRoot, invalidRoot, { recursive: true });
      const descriptorPath = NodePath.join(invalidRoot, "artifact.json");
      const descriptor = JSON.parse(await NodeFSP.readFile(descriptorPath, "utf8")) as Record<
        string,
        unknown
      >;
      descriptor.format = "tritonai.plugin-artifact/unsupported";
      await NodeFSP.writeFile(descriptorPath, `${canonicalJson(descriptor as JsonValue)}\n`);
      const invalidFiles = await testFiles(invalidRoot);
      const invalidPlugin = composition(invalidFiles, "synthetic-api-key");
      await NodeFSP.cp(sdkGoldenRoot, configurationRoot, { recursive: true });
      const configurationManifestPath = NodePath.join(
        configurationRoot,
        ".tritonai-plugin",
        "plugin.json",
      );
      const configurationManifest = JSON.parse(
        await NodeFSP.readFile(configurationManifestPath, "utf8"),
      ) as Record<string, unknown>;
      const requiredConfiguration = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { requiredValue: { type: "string" } },
        required: ["requiredValue"],
        additionalProperties: false,
      };
      configurationManifest.configurationSchema = requiredConfiguration;
      const configurationManifestBytes = Buffer.from(
        `${canonicalJson(configurationManifest as JsonValue)}\n`,
      );
      await NodeFSP.writeFile(configurationManifestPath, configurationManifestBytes);
      const configurationDescriptorPath = NodePath.join(configurationRoot, "artifact.json");
      const configurationDescriptor = JSON.parse(
        await NodeFSP.readFile(configurationDescriptorPath, "utf8"),
      ) as {
        configurationSchema: string;
        files: Array<{ path: string; sha256: string; size: number }>;
      };
      configurationDescriptor.configurationSchema = sha256(
        Buffer.from(canonicalJson(requiredConfiguration as JsonValue)),
      );
      const manifestFile = configurationDescriptor.files.find(
        ({ path }) => path === ".tritonai-plugin/plugin.json",
      );
      if (!manifestFile) throw new Error("Golden SDK artifact manifest record is missing.");
      manifestFile.sha256 = sha256(configurationManifestBytes);
      manifestFile.size = configurationManifestBytes.byteLength;
      await NodeFSP.writeFile(
        configurationDescriptorPath,
        `${canonicalJson(configurationDescriptor as unknown as JsonValue)}\n`,
      );
      const configurationFiles = await testFiles(configurationRoot);
      const configurationPlugin = composition(configurationFiles, "synthetic-api-key");
      const descriptorFailure = () =>
        loadProductionPackageForTest(invalidRoot, invalidPlugin, secretStore(), {}, "24.13.1");
      const configurationFailure = () =>
        loadProductionPackageForTest(
          configurationRoot,
          configurationPlugin,
          secretStore(),
          {},
          "24.13.1",
        );
      await expect(descriptorFailure()).rejects.toBeInstanceOf(PluginSdkQuarantineError);
      await expect(configurationFailure()).rejects.toBeInstanceOf(PluginSdkQuarantineError);

      using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const loaded = await loadProductionPackagesForTest([
        {
          id: validPlugin.id,
          load: async () => {
            admitted = await loadProductionPackageForTest(
              sdkGoldenRoot,
              validPlugin,
              secretStore(),
              {},
              "24.13.1",
            );
            return admitted;
          },
        },
        { id: invalidPlugin.id, load: descriptorFailure },
        { id: configurationPlugin.id, load: configurationFailure },
      ]);
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.provider?.id).toBe("synthetic-api-key");
    } finally {
      await admitted?.provider?.close?.().catch(() => undefined);
      await NodeFSP.rm(invalidRoot, { recursive: true, force: true });
      await NodeFSP.rm(configurationRoot, { recursive: true, force: true });
    }
  });

  it("loads and installs from a private snapshot of the verified bytes", async () => {
    const { root, plugin } = await fixture();
    let snapshotParent = "";
    try {
      await withProductionPackageSnapshotForTest(root, plugin, async (snapshotRoot) => {
        snapshotParent = NodePath.dirname(snapshotRoot);
        await NodeFSP.writeFile(NodePath.join(root, "dist", "index.js"), "tampered");
        expect(
          await NodeFSP.readFile(NodePath.join(snapshotRoot, "dist", "index.js"), "utf8"),
        ).toContain('from "effect/Effect"');
        await expect(
          import(NodeURL.pathToFileURL(NodePath.join(snapshotRoot, "dist", "index.js")).href),
        ).resolves.toHaveProperty("value");
        expect(
          (
            await NodeFSP.lstat(NodePath.join(snapshotParent, "node_modules", "effect"))
          ).isSymbolicLink(),
        ).toBe(true);
      });
      await expect(NodeFSP.access(snapshotParent)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
      if (snapshotParent) await NodeFSP.rm(snapshotParent, { recursive: true, force: true });
    }
  });

  it("runs the released beta.78 provider with a host-created beta.102 secret-store Effect", async () => {
    const { root, plugin } = await fixture("4.0.0-beta.78");
    try {
      await withProductionPackageSnapshotForTest(root, plugin, async (snapshotRoot) => {
        const loaded = (await import(
          NodeURL.pathToFileURL(NodePath.join(snapshotRoot, "dist", "index.js")).href
        )) as {
          readonly FixtureProvider: new (secrets: {
            readonly get: (name: string) => Effect.Effect<Option.Option<Uint8Array>>;
          }) => { readonly credential: () => Promise<string | null> };
        };
        const provider = new loaded.FixtureProvider({
          get: () => Effect.succeedSome(new TextEncoder().encode("host-secret")),
        });
        await expect(provider.credential()).resolves.toBe("host-secret");
      });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects runtime declarations outside the narrow Effect 4 beta contract", async () => {
    for (const packageRuntime of [
      { dependencies: { effect: "4.0.0-beta.79" } },
      { dependencies: { effect: effectPackageJson.version } },
      { dependencies: { effect: "4.0.0-beta.78", unexpected: "1.0.0" } },
      { peerDependencies: { effect: ">=4.0.0-beta.1 <5.0.0" } },
    ]) {
      const { root, plugin } = await fixture(null, packageRuntime);
      try {
        await expect(
          withProductionPackageSnapshotForTest(root, plugin, async () => undefined),
        ).rejects.toThrow("host runtime contract is invalid");
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    }
  });

  it("rejects package content omitted from the signed inventory", async () => {
    const { root, plugin } = await fixture();
    try {
      await NodeFSP.writeFile(NodePath.join(root, "dist", "unlisted.js"), "unexpected");
      await expect(verifyProductionPackageForTest(root, plugin)).rejects.toThrow(
        "file inventory does not match",
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects symlinks and invalid inventory paths", async () => {
    const { root, files, plugin } = await fixture();
    try {
      await NodeFSP.rm(NodePath.join(root, "dist", "index.js"));
      await NodeFSP.symlink(
        NodePath.join(root, "package.json"),
        NodePath.join(root, "dist", "index.js"),
      );
      await expect(verifyProductionPackageForTest(root, plugin)).rejects.toThrow("symbolic link");

      const unsafe = composition(files).files.map((file, index) =>
        index === 0 ? { ...file, path: "../plugin.json" } : file,
      );
      await expect(
        verifyProductionPackageForTest(root, { ...plugin, files: unsafe }),
      ).rejects.toThrow("file inventory is invalid");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a valid-looking but incorrect package digest", async () => {
    const { root, plugin } = await fixture();
    try {
      await expect(
        verifyProductionPackageForTest(root, { ...plugin, digest: "0".repeat(64) }),
      ).rejects.toThrow("package digest verification failed");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
