// @effect-diagnostics nodeBuiltinImport:off
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";

import { canonicalJson, type JsonValue } from "@t3tools/shared/pluginSdkContract";
import { verifyPluginSdkArtifact } from "@t3tools/shared/pluginSdkArtifact";

import type * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { createRegistryRuntime } from "../IntegrationRegistry.ts";
import {
  decodeIntegrationToolInput,
  describeIntegrationToolInputIssues,
  integrationToolJsonSchema,
} from "../IntegrationTool.ts";
import { loadPluginSdkIntegration, PluginSdkQuarantineError } from "./adapter.ts";

const id = "fixture-reader";
const inputSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: { topic: { type: "string", minLength: 1, maxLength: 32 } },
  required: ["topic"],
  additionalProperties: false,
} as const;
const configurationSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: { prefix: { type: "string", maxLength: 16 } },
  required: ["prefix"],
  additionalProperties: false,
} as const;
const emptyObjectSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;
const manifest = {
  apiVersion: "tritonai.plugin/v1",
  kind: "IntegrationPlugin",
  manifestVersion: 1,
  id,
  name: "Fixture Reader",
  description: "Exercises the generic plugin SDK adapter.",
  version: "1.0.0",
  sdk: { apiMajor: 1, requiredHostContractLevel: 1 },
  entry: "dist/index.mjs",
  provider: id,
  configurationSchema,
  capabilities: [
    {
      id: "fixture.read",
      displayName: "Read fixture",
      description: "Read bounded fixture data.",
      access: "default",
    },
  ],
  tools: [
    {
      name: "fixture.records.list",
      displayName: "List fixture records",
      description: "List bounded fixture records.",
      capabilities: ["fixture.read"],
      effect: "read",
      destructive: false,
      idempotent: true,
      openWorld: false,
      inputSchema,
    },
  ],
  skills: [
    {
      name: "fixture-reader",
      description: "Read deterministic fixture records.",
      capabilities: ["fixture.read"],
    },
  ],
} as const;

const providerSource = `
export function createIntegrationProvider({ secrets, configuration }) {
  return {
    id: "${id}",
    async status({ signal }) {
      signal.throwIfAborted();
      return { state: "connected", accountLabel: configuration.prefix, grantedCapabilities: ["fixture.read"], message: null };
    },
    async invoke(toolName, input, context) {
      context.signal.throwIfAborted();
      if (toolName !== "fixture.records.list") throw new Error("unknown tool");
      return { prefix: configuration.prefix, secret: await secrets.get("token"), topic: input.topic };
    }
  };
}
`;

function sha256(value: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

function bytes(value: string): Uint8Array {
  return Buffer.from(value, "utf8");
}

function artifact(
  entry = providerSource,
  skillBody: string | null = "# Fixture reader\n",
  options: {
    readonly nodeRange?: string;
    readonly configurationSchema?: JsonValue;
    readonly inputSchema?: JsonValue;
    readonly effect?: "read" | "write";
    readonly authorization?: boolean;
    readonly skillFrontmatter?: string;
    readonly extraPayloads?: ReadonlyArray<readonly [string, Uint8Array]>;
    readonly requiredHostContractLevel?: number;
    readonly serviceEnvironments?: JsonValue;
  } = {},
) {
  const sdk = { apiMajor: 1, requiredHostContractLevel: options.requiredHostContractLevel ?? 1 };
  const artifactConfigurationSchema = options.configurationSchema ?? configurationSchema;
  const artifactInputSchema = options.inputSchema ?? inputSchema;
  const artifactManifest = {
    ...manifest,
    sdk,
    ...(options.serviceEnvironments !== undefined
      ? { serviceEnvironments: options.serviceEnvironments }
      : {}),
    configurationSchema: artifactConfigurationSchema,
    capabilities: manifest.capabilities.map((capability) => ({
      ...capability,
      ...(options.authorization ? { access: "authorization" } : {}),
    })),
    tools: manifest.tools.map((tool) => ({
      ...tool,
      inputSchema: artifactInputSchema,
      ...(options.effect ? { effect: options.effect } : {}),
    })),
  };
  const manifestBytes = bytes(`${canonicalJson(artifactManifest as unknown as JsonValue)}\n`);
  const payloads = new Map([
    [".tritonai-plugin/plugin.json", manifestBytes],
    ["plugin.mjs", bytes(entry)],
  ]);
  if (skillBody !== null) {
    payloads.set(
      "skills/fixture-reader/SKILL.md",
      bytes(
        `${options.skillFrontmatter ?? "---\nname: fixture-reader\ndescription: Read deterministic fixture records.\n---"}\n\n${skillBody}`,
      ),
    );
  }
  for (const [path, contents] of options.extraPayloads ?? []) payloads.set(path, contents);
  const files = [...payloads.entries()]
    .map(([path, contents]) => ({ path, sha256: sha256(contents), size: contents.byteLength }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const descriptor = {
    artifactVersion: 1,
    format: "tritonai.plugin-artifact/v1",
    plugin: { id, version: "1.0.0" },
    sdk,
    target: {
      architecture: "any",
      environments: ["electron-main", "server"],
      module: "esm",
      node: options.nodeRange ?? ">=24.13.1 <25",
      nodeBuiltins: [],
      platform: "any",
      runtime: "node",
    },
    entry: "plugin.mjs",
    manifest: ".tritonai-plugin/plugin.json",
    configurationSchema: sha256(canonicalJson(artifactConfigurationSchema)),
    schemas: [
      {
        tool: "fixture.records.list",
        sha256: sha256(canonicalJson(artifactInputSchema)),
      },
    ],
    files,
  };
  return [
    ...payloads.entries().map(([path, contents]) => ({ path, contents })),
    {
      path: "artifact.json",
      contents: bytes(`${canonicalJson(descriptor as unknown as JsonValue)}\n`),
    },
  ];
}

function secretStore(): ServerSecretStore.ServerSecretStore["Service"] {
  return {
    get: () => Effect.succeedSome(new TextEncoder().encode("scoped-secret")),
    set: () => Effect.void,
    create: () => Effect.void,
    getOrCreateRandom: (_name, size) => Effect.succeed(new Uint8Array(size)),
    remove: () => Effect.void,
  };
}

describe("plugin SDK adapter", () => {
  it.each([
    [">=24.13.1 <25", "24.13.1", true],
    [">=24.13.1 <25", "26.8.2", false],
    [">=24.13.1 <25 || >=26.8.2 <27", "26.8.2", true],
    [">=24.13.1 <25 || >=26.8.2 <27", "26.8.1", false],
    [">=24.13.1 <25 || >=26.8.2 <27", "26.8.2-rc.1", false],
    [">=24.13.1", "26.8.2", false],
  ] as const)(
    "enforces the artifact runtime target %s on Node %s",
    (nodeRange, hostNodeVersion, supported) => {
      const verify = () =>
        verifyPluginSdkArtifact(artifact(providerSource, "# Fixture reader\n", { nodeRange }), {
          hostNodeVersion,
        });
      if (supported) expect(verify().descriptor.target.node).toBe(nodeRange);
      else expect(verify).toThrow(/runtime target|requires Node/u);
    },
  );

  // regression: #253 fix(plugins): preserve Unicode validation patterns
  it("preserves Unicode patterns when decoding plugin tool arguments", async () => {
    const loaded = await loadPluginSdkIntegration({
      files: artifact(providerSource, "# Fixture reader\n", {
        inputSchema: {
          ...inputSchema,
          properties: {
            topic: { type: "string", pattern: "^[^\\p{Cc}\\s]+$" },
          },
        },
      }),
      secrets: secretStore(),
      configuration: { prefix: "fixture" },
      expected: { id, version: "1.0.0" },
      hostNodeVersion: "24.13.1",
    });
    try {
      const tool = loaded.provider!.tools[0]!;
      // The n8n project ID that failed host validation despite satisfying the plugin contract.
      for (const topic of ["ElsCzc5cQpan2Ucb", "日本語", "😀"]) {
        await expect(decodeIntegrationToolInput(tool, { topic })).resolves.toEqual({ topic });
      }
      for (const topic of ["", "has space", "tab\t", "control\u0085", "null\u0000"]) {
        await expect(decodeIntegrationToolInput(tool, { topic })).rejects.toThrow();
      }
    } finally {
      await loaded.provider?.close?.();
    }
  });

  // regression: #304 fix(server): show agents why integration tool calls fail
  it("reports failing plugin input paths and expectations without submitted values", async () => {
    const loaded = await loadPluginSdkIntegration({
      files: artifact(providerSource, "# Fixture reader\n", {
        inputSchema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: {
            operations: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  type: { type: "string", enum: ["updateNodeParameters", "setNodeParameter"] },
                  nodeName: { type: "string" },
                  parameters: { type: "object", additionalProperties: {} },
                },
                required: ["type", "nodeName"],
                additionalProperties: false,
              },
            },
          },
          required: ["operations"],
          additionalProperties: false,
        },
      }),
      secrets: secretStore(),
      configuration: { prefix: "fixture" },
      expected: { id, version: "1.0.0" },
      hostNodeVersion: "24.13.1",
    });
    try {
      const tool = loaded.provider!.tools[0]!;
      const failure = await decodeIntegrationToolInput(tool, {
        operations: [
          { type: "updateNode", changes: { parameters: { jsCode: "SECRET_CODE_MARKER" } } },
        ],
      }).then(
        () => expect.unreachable("invalid input must be rejected"),
        (error: unknown) => error,
      );
      const issues = describeIntegrationToolInputIssues(failure);
      expect(issues).toBe(
        "operations[0].nodeName: missing required property; " +
          "operations[0].changes: unexpected property; " +
          'operations[0].type: Expected "updateNodeParameters" | "setNodeParameter"',
      );
      expect(issues).not.toContain("SECRET_CODE_MARKER");

      const corrected = {
        operations: [
          { type: "updateNodeParameters", nodeName: "X", parameters: { jsCode: "code" } },
        ],
      };
      await expect(decodeIntegrationToolInput(tool, corrected)).resolves.toEqual(corrected);
    } finally {
      await loaded.provider?.close?.();
    }
  });

  // regression: #304 fix(server): show agents why integration tool calls fail
  it("names submitted property keys but never their values in plugin input issues", async () => {
    const loaded = await loadPluginSdkIntegration({
      files: artifact(providerSource, "# Fixture reader\n", {
        inputSchema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: {
            labels: {
              type: "object",
              propertyNames: { pattern: "^[a-z]+$" },
              additionalProperties: { type: "number" },
            },
          },
          additionalProperties: false,
        },
      }),
      secrets: secretStore(),
      configuration: { prefix: "fixture" },
      expected: { id, version: "1.0.0" },
      hostNodeVersion: "24.13.1",
    });
    try {
      const failure = await decodeIntegrationToolInput(loaded.provider!.tools[0]!, {
        labels: { SECRET_KEY: "SECRET_VALUE" },
      }).then(
        () => expect.unreachable("invalid input must be rejected"),
        (error: unknown) => error,
      );
      const issues = describeIntegrationToolInputIssues(failure);
      expect(issues).toContain("labels.SECRET_KEY: must be number");
      expect(issues).not.toContain("SECRET_VALUE");
    } finally {
      await loaded.provider?.close?.();
    }
  });

  it.each([
    { ...inputSchema, properties: { topic: { type: "string", minLength: -1 } } },
    { ...inputSchema, $async: true },
  ])("quarantines invalid or asynchronous schemas before importing the plugin", async (schema) => {
    delete (globalThis as { __pluginSdkInvalidSchemaImported?: boolean })
      .__pluginSdkInvalidSchemaImported;
    await expect(
      loadPluginSdkIntegration({
        files: artifact(
          `globalThis.__pluginSdkInvalidSchemaImported = true;\n${providerSource}`,
          "# Fixture reader\n",
          { inputSchema: schema },
        ),
        secrets: secretStore(),
        configuration: { prefix: "fixture" },
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      }),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    expect(
      (globalThis as { __pluginSdkInvalidSchemaImported?: boolean })
        .__pluginSdkInvalidSchemaImported,
    ).toBeUndefined();
  });

  it("validates schemas before import and adapts exact verified bytes", async () => {
    delete (globalThis as { __pluginSdkImported?: boolean }).__pluginSdkImported;
    const trackedEntry = `globalThis.__pluginSdkImported = true;\n${providerSource}`;
    await expect(
      loadPluginSdkIntegration({
        files: artifact(trackedEntry),
        secrets: secretStore(),
        configuration: { prefix: "ok", extra: true },
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      }),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    expect((globalThis as { __pluginSdkImported?: boolean }).__pluginSdkImported).toBeUndefined();

    const loaded = await loadPluginSdkIntegration({
      files: artifact(),
      secrets: secretStore(),
      configuration: { prefix: "fixture" },
      expected: { id, version: "1.0.0" },
      hostNodeVersion: "24.13.1",
    });
    expect(loaded.manifest.apiVersion).toBe("tritonai.harness/v2");
    expect(integrationToolJsonSchema(loaded.provider!.tools[0]!)).toEqual(inputSchema);
    expect(loaded.provider?.tools[0]).toMatchObject({
      name: "fixture.records.list",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
    });
    await expect(
      decodeIntegrationToolInput(loaded.provider!.tools[0]!, { topic: "alpha", extra: true }),
    ).rejects.toThrow();
    await expect(
      decodeIntegrationToolInput(loaded.provider!.tools[0]!, { topic: "alpha" }),
    ).resolves.toEqual({ topic: "alpha" });
    for (const invalid of [{}, [], { topic: "" }]) {
      await expect(
        decodeIntegrationToolInput(loaded.provider!.tools[0]!, invalid),
      ).rejects.toThrow();
    }
    await expect(
      loaded.provider?.invoke(
        "fixture.records.list",
        { topic: "alpha" },
        { signal: new AbortController().signal, writeApproved: false },
      ),
    ).resolves.toEqual({ prefix: "fixture", secret: "scoped-secret", topic: "alpha" });
    expect(Object.keys(loaded.bundledFiles ?? {}).sort()).toEqual([
      ".tritonai-plugin/plugin.json",
      "skills/fixture-reader/SKILL.md",
    ]);
    await loaded.provider?.close?.();
  });

  // regression: #206 fix(release): unblock Windows builds and managed plugin startup
  it("registers strict empty-object SDK tools without widening their input contract", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-sdk-empty-input-"));
    try {
      const loaded = await loadPluginSdkIntegration({
        files: artifact(providerSource, "# Fixture reader\n", { inputSchema: emptyObjectSchema }),
        secrets: secretStore(),
        configuration: { prefix: "fixture" },
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      });
      const registry = await createRegistryRuntime(root, [loaded]);
      try {
        expect(
          (await registry.snapshot()).integrations.map((integration) => integration.id),
        ).toEqual([id]);
        const tool = registry.toolDefinitions()[0]!;
        expect(integrationToolJsonSchema(tool)).toEqual(emptyObjectSchema);
        await expect(decodeIntegrationToolInput(tool, {})).resolves.toEqual({});
        for (const invalid of [[], { extra: true }]) {
          await expect(decodeIntegrationToolInput(tool, invalid)).rejects.toThrow();
        }
      } finally {
        await registry.close();
      }
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: #206 fix(release): unblock Windows builds and managed plugin startup
  it("rejects arrays and extra fields in strict empty-object SDK configuration", async () => {
    const load = (configuration: Readonly<Record<string, unknown>>) =>
      loadPluginSdkIntegration({
        files: artifact(providerSource, "# Fixture reader\n", {
          configurationSchema: emptyObjectSchema,
        }),
        secrets: secretStore(),
        configuration,
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      });
    const loaded = await load({});
    await loaded.provider?.close?.();
    await expect(load({ extra: true })).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    await expect(load([] as unknown as Readonly<Record<string, unknown>>)).rejects.toBeInstanceOf(
      PluginSdkQuarantineError,
    );
  });

  it.each([
    { hook: "async connect() { return {}; },", effect: "read" as const, authorization: false },
    { hook: "", effect: "write" as const, authorization: false },
    { hook: "", effect: "read" as const, authorization: true },
  ])(
    "quarantines incompatible lifecycle before registry admission: %j",
    async ({ hook, effect, authorization }) => {
      const entry = providerSource.replace(
        "async status({ signal })",
        `${hook} async status({ signal })`,
      );
      await expect(
        loadPluginSdkIntegration({
          files: artifact(entry, "# Fixture reader\n", { effect, authorization }),
          secrets: secretStore(),
          configuration: { prefix: "fixture" },
          expected: { id, version: "1.0.0" },
          hostNodeVersion: "24.13.1",
        }),
      ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    },
  );

  it("fails integrity before import and quarantines provider factory failures", async () => {
    const tampered = artifact().map((file) =>
      file.path === "plugin.mjs"
        ? { ...file, contents: bytes(providerSource.replace("export", "fxport")) }
        : file,
    );
    await expect(
      loadPluginSdkIntegration({
        files: tampered,
        secrets: secretStore(),
        configuration: { prefix: "fixture" },
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      }),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);

    await expect(
      loadPluginSdkIntegration({
        files: artifact(
          `export function createIntegrationProvider() { throw new Error("private factory detail"); }\n`,
        ),
        secrets: secretStore(),
        configuration: { prefix: "fixture" },
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      }),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);

    await expect(
      loadPluginSdkIntegration({
        files: artifact(`
export async function createIntegrationProvider() {
  await Promise.resolve();
  throw new Error("late factory failure");
}
`),
        secrets: secretStore(),
        configuration: { prefix: "fixture" },
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      }),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);

    for (const entry of [
      `export function createIntegrationProvider() {
        return Object.defineProperty({ async status() {}, async invoke() {} }, "id", {
          get() { throw new Error("private getter detail"); }
        });
      }\n`,
      `export function createIntegrationProvider() {
        return { id: "${id}", async status() {}, async invoke() {}, close: true };
      }\n`,
    ]) {
      await expect(
        loadPluginSdkIntegration({
          files: artifact(entry),
          secrets: secretStore(),
          configuration: { prefix: "fixture" },
          expected: { id, version: "1.0.0" },
          hostNodeVersion: "24.13.1",
        }),
      ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    }

    const cleanupState = globalThis as { __pluginSdkRejectedProviderClosed?: boolean };
    delete cleanupState.__pluginSdkRejectedProviderClosed;
    try {
      await expect(
        loadPluginSdkIntegration({
          files: artifact(`
export function createIntegrationProvider() {
  return {
    id: "wrong-provider",
    async status() {},
    async invoke() {},
    async close() {
      globalThis.__pluginSdkRejectedProviderClosed = true;
      await new Promise(() => {});
    }
  };
}
`),
          secrets: secretStore(),
          configuration: { prefix: "fixture" },
          expected: { id, version: "1.0.0" },
          hostNodeVersion: "24.13.1",
          admissionTimeoutMs: 10,
        }),
      ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
      expect(cleanupState.__pluginSdkRejectedProviderClosed).toBe(true);
    } finally {
      delete cleanupState.__pluginSdkRejectedProviderClosed;
    }
  });

  it("quarantines composition identity and host compatibility failures", async () => {
    const load = (overrides: {
      readonly expected?: { readonly id: string; readonly version: string };
      readonly hostNodeVersion?: string;
    }) =>
      loadPluginSdkIntegration({
        files: artifact(),
        secrets: secretStore(),
        configuration: { prefix: "fixture" },
        expected: overrides.expected ?? { id, version: "1.0.0" },
        hostNodeVersion: overrides.hostNodeVersion ?? "24.13.1",
      });

    await expect(
      load({ expected: { id: "other-plugin", version: "1.0.0" } }),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    await expect(load({ hostNodeVersion: "25.0.0" })).rejects.toBeInstanceOf(
      PluginSdkQuarantineError,
    );
  });

  it("admits hosted grants only for providers implementing the level 4 lifecycle", async () => {
    const source = providerSource.replace(
      "async status({ signal })",
      `async connect() { throw new Error("local only"); },
       async disconnect() {},
       async prepare() {},
       async completeHostedSignIn(grant, context) {
         if (context.sessionId || context.subject) throw new Error("host identity leaked");
         await context.beginCommit();
         await secrets.set(context.serviceEnvironment, grant);
       },
       async status({ signal })`,
    );
    const stored = new Map<string, string>();
    const load = (level: number, entry = source) =>
      loadPluginSdkIntegration({
        files: artifact(entry, "# Fixture reader\n", { requiredHostContractLevel: level }),
        secrets: {
          ...secretStore(),
          set: (key, bytes) =>
            Effect.sync(() => {
              stored.set(key, new TextDecoder().decode(bytes));
            }),
        },
        configuration: { prefix: "fixture" },
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      });
    await expect(load(3)).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    await expect(load(4, source.replace("async prepare() {},", ""))).rejects.toBeInstanceOf(
      PluginSdkQuarantineError,
    );
    const loaded = await load(4);
    const signal = new AbortController().signal;
    await loaded.provider!.completeHostedSignIn!("fixture-grant", {
      signal,
      serviceEnvironment: "production",
      beginCommit: async () => signal,
    });
    expect(stored.get("integration-fixture-reader--production")).toBe("fixture-grant");
  });

  it("admits declared service environments and forwards the selection to every operation", async () => {
    const environments = [
      { id: "production", displayName: "Prod", description: "records.example" },
      { id: "development", displayName: "Dev", description: "records-dev.example" },
    ];
    const recordingSource = `
export function createIntegrationProvider() {
  return {
    id: "${id}",
    async status(context) {
      return { state: "connected", accountLabel: context.serviceEnvironment ?? "none", grantedCapabilities: ["fixture.read"], message: null };
    },
    async invoke(_toolName, _input, context) {
      return { serviceEnvironment: context.serviceEnvironment ?? null };
    }
  };
}
`;
    const load = (files: ReturnType<typeof artifact>) =>
      loadPluginSdkIntegration({
        files,
        secrets: secretStore(),
        configuration: { prefix: "fixture" },
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      });
    const loaded = await load(
      artifact(recordingSource, "# Fixture reader\n", {
        requiredHostContractLevel: 3,
        serviceEnvironments: environments,
      }),
    );
    expect(loaded.manifest.serviceEnvironments).toEqual(environments);
    const provider = loaded.provider!;
    const signal = new AbortController().signal;
    await expect(provider.status({ signal, serviceEnvironment: "development" })).resolves.toEqual(
      expect.objectContaining({ accountLabel: "development" }),
    );
    await expect(provider.status({ signal })).resolves.toEqual(
      expect.objectContaining({ accountLabel: "none" }),
    );
    await expect(
      provider.invoke(
        "fixture.records.list",
        { topic: "alpha" },
        { signal, serviceEnvironment: "production" },
      ),
    ).resolves.toEqual({ serviceEnvironment: "production" });

    // Older contract levels cannot declare environments, and newer levels than this host fail closed.
    await expect(
      load(
        artifact(recordingSource, "# Fixture reader\n", {
          requiredHostContractLevel: 2,
          serviceEnvironments: environments,
        }),
      ),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    await expect(
      load(artifact(recordingSource, "# Fixture reader\n", { requiredHostContractLevel: 5 })),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    for (const invalid of [
      [environments[0]],
      [environments[0], { ...environments[0] }],
      [environments[0], { ...environments[1], id: "Dev" }],
      [environments[0], { ...environments[1], extra: true }],
      [environments[0], { ...environments[1], displayName: " Dev" }],
      [environments[0], { ...environments[1], description: "" }],
    ]) {
      await expect(
        load(
          artifact(recordingSource, "# Fixture reader\n", {
            requiredHostContractLevel: 3,
            serviceEnvironments: invalid as JsonValue,
          }),
        ),
      ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    }
  });

  it("requires the manifest's exact skill inventory and frontmatter", async () => {
    const load = (files: ReturnType<typeof artifact>) =>
      loadPluginSdkIntegration({
        files,
        secrets: secretStore(),
        configuration: { prefix: "fixture" },
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      });
    await expect(load(artifact(providerSource, null))).rejects.toBeInstanceOf(
      PluginSdkQuarantineError,
    );
    await expect(
      load(
        artifact(providerSource, "# Fixture reader\n", {
          extraPayloads: [["skills/undeclared/SKILL.md", bytes("undeclared\n")]],
        }),
      ),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    await expect(
      load(
        artifact(providerSource, "# Fixture reader\n", {
          skillFrontmatter:
            "---\nname: fixture-reader\ndescription: Drifted fixture description.\n---",
        }),
      ),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
  });

  it("inspects only schema positions and preserves JSON Pointer tokens", async () => {
    const load = (schema: JsonValue) =>
      loadPluginSdkIntegration({
        files: artifact(providerSource, "# Fixture reader\n", { configurationSchema: schema }),
        secrets: secretStore(),
        configuration: { pattern: "fixture" },
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      });
    await expect(
      load({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        $defs: { label: { type: "string" } },
        properties: {
          pattern: { $ref: "#/%24defs/label" },
          metadata: { type: "object", default: { $id: "instance-data", $ref: "not-a-schema" } },
        },
      }),
    ).resolves.toBeDefined();
    await expect(
      load({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        properties: {
          pattern: { $ref: "#/properties/metadata/default" },
          metadata: { type: "object", default: { $dynamicRef: "#" } },
        },
      }),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    await expect(
      load({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        $defs: { item: { type: "object" } },
        properties: { pattern: { $ref: "#/$defs/item/" } },
      }),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
    await expect(
      load({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        properties: { pattern: 1 },
      }),
    ).rejects.toBeInstanceOf(PluginSdkQuarantineError);
  });

  it("validates every provider result at the SDK boundary", async () => {
    const invalidResultsSource = `
export function createIntegrationProvider() {
  return {
    id: "${id}",
    async status() { return { state: "connected", accountLabel: null, grantedCapabilities: ["fixture.read"], message: null, extra: true }; },
    async prepare() { return "prepared"; },
    async connect() { return { kind: "connected", flowId: "", message: "Connected." }; },
    async poll() { return { state: "pending", retryAfterSeconds: 0, message: null }; },
    async disconnect() { return null; },
    async invoke(_toolName, input) {
      if (input.topic === "bigint") return 1n;
      if (input.topic === "getter") return Object.defineProperty({}, "value", { enumerable: true, get() { return 1; } });
      const cyclic = {};
      cyclic.self = cyclic;
      return cyclic;
    },
    async close() { return false; }
  };
}
`;
    const loaded = await loadPluginSdkIntegration({
      files: artifact(invalidResultsSource),
      secrets: secretStore(),
      configuration: { prefix: "fixture" },
      expected: { id, version: "1.0.0" },
      hostNodeVersion: "24.13.1",
    });
    const provider = loaded.provider;
    expect(provider).toBeDefined();
    if (!provider) throw new Error("Expected an admitted provider.");
    const signal = new AbortController().signal;
    const lifecycle = { signal, beginCommit: async () => signal };

    await expect(provider.status({ signal })).rejects.toThrow(/status is invalid/u);
    await expect(provider.prepare!(lifecycle)).rejects.toThrow(/must be undefined/u);
    await expect(provider.connect!([], lifecycle)).rejects.toThrow();
    await expect(provider.poll!("flow-1", lifecycle)).rejects.toThrow();
    await expect(provider.disconnect!(lifecycle)).rejects.toThrow(/must be undefined/u);
    await expect(provider.invoke("fixture.records.list", { topic: "bigint" })).rejects.toThrow(
      /plain JSON values/u,
    );
    await expect(provider.invoke("fixture.records.list", { topic: "getter" })).rejects.toThrow(
      /plain JSON value/u,
    );
    await expect(provider.invoke("fixture.records.list", { topic: "cycle" })).rejects.toThrow(
      /JSON cycle/u,
    );
    await expect(provider.close!()).rejects.toThrow(/must be undefined/u);
  });

  it("marks plugin failures that prove nothing changed as unchanged", async () => {
    const source = `
export function createIntegrationProvider() {
  return {
    id: "${id}",
    async status() { return { state: "connected", accountLabel: null, grantedCapabilities: ["fixture.read"], message: null }; },
    async invoke(_toolName, input) {
      if (input.topic === "alpha") {
        throw { _tag: "PluginFailure", code: "refused", message: "Refused.", retryable: false, details: { committed: false } };
      }
      throw { _tag: "ExternalCommitOutcomeUnknown", code: "external_commit_outcome_unknown", message: "Unclear.", retryable: false, details: { committed: false } };
    }
  };
}
`;
    const loaded = await loadPluginSdkIntegration({
      files: artifact(source),
      secrets: secretStore(),
      configuration: { prefix: "fixture" },
      expected: { id, version: "1.0.0" },
      hostNodeVersion: "24.13.1",
    });
    const provider = loaded.provider;
    if (!provider) throw new Error("Expected an admitted provider.");
    const refused = await provider
      .invoke("fixture.records.list", { topic: "alpha" })
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ _tag: "IntegrationProviderPublicError", unchanged: true });
    const unclear = await provider
      .invoke("fixture.records.list", { topic: "beta" })
      .catch((error: unknown) => error);
    expect(unclear).toMatchObject({ _tag: "IntegrationProviderPublicError", unchanged: false });
  });

  it("bounds a long plugin failure message instead of dropping it", async () => {
    const source = `
export function createIntegrationProvider() {
  return {
    id: "${id}",
    async status() { return { state: "connected", accountLabel: null, grantedCapabilities: ["fixture.read"], message: null }; },
    async invoke() {
      throw { _tag: "ExternalCommitOutcomeUnknown", code: "external_commit_outcome_unknown", message: "The outcome is unknown. " + "x".repeat(2000), retryable: false };
    }
  };
}
`;
    const loaded = await loadPluginSdkIntegration({
      files: artifact(source),
      secrets: secretStore(),
      configuration: { prefix: "fixture" },
      expected: { id, version: "1.0.0" },
      hostNodeVersion: "24.13.1",
    });
    const provider = loaded.provider;
    if (!provider) throw new Error("Expected an admitted provider.");
    const failure = await provider
      .invoke("fixture.records.list", {})
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ _tag: "IntegrationProviderPublicError", unchanged: false });
    const message = (failure as Error).message;
    expect(message.startsWith("The outcome is unknown. xxx")).toBe(true);
    expect(message.length).toBeLessThanOrEqual(1_024);
  });

  it("isolates module state by the complete admitted artifact", async () => {
    const statefulSource = `
let instanceCount = 0;
export function createIntegrationProvider() {
  const accountLabel = String(++instanceCount);
  return {
    id: "${id}",
    async status() { return { state: "connected", accountLabel, grantedCapabilities: ["fixture.read"], message: null }; },
    async invoke() { return null; }
  };
}
`;
    const load = (skillBody: string) =>
      loadPluginSdkIntegration({
        files: artifact(statefulSource, skillBody),
        secrets: secretStore(),
        configuration: { prefix: "fixture" },
        expected: { id, version: "1.0.0" },
        hostNodeVersion: "24.13.1",
      });
    const first = await load("# First reviewed artifact\n");
    const second = await load("# Second reviewed artifact\n");
    const context = { signal: new AbortController().signal };

    await expect(first.provider?.status(context)).resolves.toMatchObject({ accountLabel: "1" });
    await expect(second.provider?.status(context)).resolves.toMatchObject({ accountLabel: "1" });
  });
});
