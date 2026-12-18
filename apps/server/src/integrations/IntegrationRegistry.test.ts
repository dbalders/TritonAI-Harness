// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off cryptoRandomUUID:off
import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ThreadId } from "@t3tools/contracts";

import { HostedPluginAuth } from "./HostedPluginAuth.ts";
import { invokeAdmittedDynamicTool } from "../provider/CodexDynamicTools.ts";

import { type IntegrationManifest, validateIntegrationManifest } from "./manifest.ts";
import {
  INTEGRATION_TOOL_RESULT_OMITTED,
  IntegrationProviderPublicError,
  MAX_INTEGRATION_TOOL_RESULT_BYTES,
  normalizeIntegrationToolResult,
  RegistryRuntime,
  type IntegrationProvider,
  type IntegrationProviderStatus,
} from "./IntegrationRegistry.ts";
import {
  CodexIntegrationSkillMaterializer,
  type IntegrationSkillMaterializer,
} from "./IntegrationSkillMaterializer.ts";
import { EmptyIntegrationToolInput } from "./IntegrationTool.ts";
import { describeIntegrationToolFailure } from "./IntegrationToolFailure.ts";

const connectedManifest: IntegrationManifest = {
  apiVersion: "tritonai.harness/v2",
  kind: "IntegrationPlugin",
  manifestVersion: 2,
  id: "test-cloud-records",
  name: "Test Cloud Records",
  description: "Connected test package.",
  version: "1.0.0",
  provider: "test-connected-provider",
  capabilities: [
    { id: "records.read", displayName: "Records", description: "Read records.", access: "default" },
    { id: "events.read", displayName: "Events", description: "Read events.", access: "default" },
  ],
  tools: [
    {
      name: "test.records.list",
      displayName: "List records",
      description: "List records.",
      capabilities: ["records.read"],
      effect: "read",
    },
    {
      name: "test.events.list",
      displayName: "List events",
      description: "List events.",
      capabilities: ["events.read"],
      effect: "read",
    },
  ],
  skills: [{ name: "test-records", description: "Records skill.", capabilities: ["records.read"] }],
};

const fixtureManifest: IntegrationManifest = {
  apiVersion: "tritonai.harness/v2",
  kind: "IntegrationPlugin",
  manifestVersion: 2,
  id: "test-fixture",
  name: "Test Fixture",
  description: "Independent test package.",
  version: "1.0.0",
  provider: "test-fixture-provider",
  capabilities: [
    { id: "fixture.read", displayName: "Fixture", description: "Read fixture.", access: "default" },
  ],
  tools: [
    {
      name: "test.fixture.read",
      displayName: "Read fixture",
      description: "Read fixture.",
      capabilities: ["fixture.read"],
      effect: "read",
    },
  ],
  skills: [
    { name: "fixture-reader", description: "Fixture skill.", capabilities: ["fixture.read"] },
  ],
};

interface ProviderState {
  status: IntegrationProviderStatus;
  credential: string | null;
  disconnectFails: boolean;
}

function provider(id: string, state: ProviderState): IntegrationProvider {
  const names =
    id === "test-connected-provider"
      ? ["test.records.list", "test.events.list"]
      : ["test.fixture.read"];
  return {
    id,
    tools: names.map((name) => ({
      name,
      description: `Test definition for ${name}.`,
      input: EmptyIntegrationToolInput,
      readOnly: true,
      openWorld: false,
    })),
    status: async () => state.status,
    connect: async () => ({
      kind: "device_code",
      flowId: "flow-1",
      verificationUri: "https://fixture.invalid/device",
      verificationUriComplete: null,
      userCode: "ABCD-EFGH",
      message: "Sign in.",
      expiresAt: "2100-01-01T00:00:00.000Z",
      intervalSeconds: 1,
    }),
    poll: async () => {
      state.credential = "present";
      state.status = {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read"],
        message: null,
      };
      return { state: "connected", retryAfterSeconds: null, message: "Connected." };
    },
    disconnect: async () => {
      if (state.disconnectFails) throw new Error("secure store unavailable");
      state.credential = null;
      state.status = {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      };
    },
    invoke: async (toolName) => ({ toolName, records: [] }),
  };
}

function packaged(manifest: IntegrationManifest, implementation: IntegrationProvider) {
  return {
    manifest,
    provider: implementation,
    bundledFiles: {
      ".tritonai-plugin/plugin.json": `${JSON.stringify(manifest)}\n`,
      ...Object.fromEntries(
        manifest.skills.map(({ name }) => [
          `skills/${name}/SKILL.md`,
          `---\nname: ${name}\ndescription: Test integration skill.\n---\n`,
        ]),
      ),
    },
  };
}

function packagedWithSkillContent(
  manifest: IntegrationManifest,
  implementation: IntegrationProvider,
  skill: string,
  content: string,
) {
  const integration = packaged(manifest, implementation);
  return {
    ...integration,
    bundledFiles: {
      ...integration.bundledFiles,
      [`skills/${skill}/SKILL.md`]: content,
    },
  };
}

async function packagedFromRoot(packageRoot: string, implementation: IntegrationProvider) {
  const raw = await NodeFSP.readFile(
    NodePath.join(packageRoot, ".tritonai-plugin", "plugin.json"),
    "utf8",
  );
  return {
    manifest: validateIntegrationManifest(JSON.parse(raw)),
    provider: implementation,
    sourceRoot: packageRoot,
  };
}

describe("integration tool result normalization", () => {
  it("omits oversized remote MCP results before parsing their compatibility copies", () => {
    const structuredContent = { body: "x".repeat(2_000_000) };
    const result = {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    };
    using parse = vi.spyOn(JSON, "parse");
    expect(normalizeIntegrationToolResult(result)).toBe(INTEGRATION_TOOL_RESULT_OMITTED);
    expect(parse).not.toHaveBeenCalled();
  });

  it("removes duplicate remote MCP text while preserving structured data and envelope fields", () => {
    const structuredContent = { workflow: { id: "wf-1", name: "Import", active: false } };
    const result = {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
      resultType: "complete",
      _meta: { requestId: "request-1" },
    };

    expect(normalizeIntegrationToolResult(result)).toEqual({
      structuredContent,
      resultType: "complete",
      _meta: { requestId: "request-1" },
    });
    expect(result.content).toHaveLength(1);
  });

  it("preserves errors, write notes and media in their original order", () => {
    const structuredContent = { error: "update_failed", workflowId: "wf-1" };
    const image = { type: "image", data: "AA==", mimeType: "image/png" };
    const note = { type: "text", text: "The update may have completed. Read the workflow first." };
    const resource = {
      type: "resource_link",
      uri: "https://fixture.invalid/wf-1",
      name: "Workflow",
    };
    expect(
      normalizeIntegrationToolResult({
        isError: true,
        content: [image, { type: "text", text: JSON.stringify(structuredContent) }, note, resource],
        structuredContent,
      }),
    ).toEqual({ isError: true, content: [image, note, resource], structuredContent });
  });

  it("keeps distinct text, metadata-bearing blocks and non-MCP results", () => {
    const structuredContent = { id: "wf-1", label: "two  spaces" };
    for (const text of [
      "https://fixture.invalid/wf-1",
      "not JSON",
      '{"id":"wf-2"}',
      '{"id":"wf-1","label":"two spaces"}',
    ]) {
      const result = { structuredContent, content: [{ type: "text", text }] };
      expect(normalizeIntegrationToolResult(result)).toEqual(result);
    }
    for (const result of [
      { content: [{ type: "text", text: "hello" }] },
      { content: "hello", structuredContent },
      { content: [{ type: "text", text: "null" }], structuredContent: null },
      { content: [{ type: "text", text: "[1,2]" }], structuredContent: [1, 2] },
      {
        content: [
          {
            type: "text",
            text: JSON.stringify(structuredContent),
            annotations: { audience: ["user"] },
          },
        ],
        structuredContent,
      },
      {
        nested: {
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          structuredContent,
        },
      },
    ])
      expect(normalizeIntegrationToolResult(result)).toEqual(result);
  });

  it("keeps numeric precision, duplicate keys and alternative JSON spellings", () => {
    for (const [text, structuredContent] of [
      ['{"id":9007199254740993}', { id: 9007199254740992 }],
      ['{"value":0.10000000000000001}', { value: 0.1 }],
      ['{"value":1e400}', { value: null }],
      ['{"value":-0}', { value: 0 }],
      ['{"id":"old","id":"new"}', { id: "new" }],
      ['{"b":2,"a":1}', { a: 1, b: 2 }],
      ['{"value":"\\u0061"}', { value: "a" }],
      ['{"value":"https:\\/\\/fixture.invalid"}', { value: "https://fixture.invalid" }],
      ['{"value":1 2}', { value: 12 }],
    ] as const) {
      const result = { content: [{ type: "text", text }], structuredContent };
      expect(normalizeIntegrationToolResult(result)).toEqual(result);
    }
  });

  it("applies the encoded-byte limit after removing redundant remote MCP text", () => {
    const structuredContent = { id: "wf-1", body: "x".repeat(280_000) };
    const result = {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    };
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeGreaterThan(
      MAX_INTEGRATION_TOOL_RESULT_BYTES,
    );
    const normalized = normalizeIntegrationToolResult(result);
    expect(normalized.resultOmitted).toBeUndefined();
    expect(Object.keys(normalized)).toEqual(["structuredContent"]);
    expect(JSON.stringify(normalized.structuredContent) === JSON.stringify(structuredContent)).toBe(
      true,
    );

    const tooLarge = { body: "x".repeat(MAX_INTEGRATION_TOOL_RESULT_BYTES) };
    expect(
      normalizeIntegrationToolResult({
        content: [{ type: "text", text: JSON.stringify(tooLarge) }],
        structuredContent: tooLarge,
      }),
    ).toBe(INTEGRATION_TOOL_RESULT_OMITTED);
    expect(
      normalizeIntegrationToolResult({
        content: [{ type: "text", text: "{}" }],
        structuredContent: {},
        binary: Buffer.from([1]),
      }),
    ).toBe(INTEGRATION_TOOL_RESULT_OMITTED);
  });

  // regression: fc95a4c143 fix(server): bound model-facing integration results
  it("preserves structured results and normalizes other JSON values into objects", () => {
    expect(normalizeIntegrationToolResult("ready")).toEqual({ result: "ready" });
    expect(normalizeIntegrationToolResult([1, 2])).toEqual({ result: [1, 2] });
    expect(normalizeIntegrationToolResult(undefined)).toEqual({ result: null });
    expect(normalizeIntegrationToolResult({ value: 1, omitted: undefined })).toEqual({ value: 1 });

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => normalizeIntegrationToolResult(1n)).toThrow(/JSON-serializable/u);
    expect(() => normalizeIntegrationToolResult(cyclic)).toThrow(/JSON-serializable/u);
  });

  // regression: fc95a4c143 fix(server): bound model-facing integration results
  it("accepts the exact encoded-byte ceiling and replaces the next byte without truncation", () => {
    const envelopeBytes = Buffer.byteLength(JSON.stringify({ result: "" }), "utf8");
    const atLimit = "x".repeat(MAX_INTEGRATION_TOOL_RESULT_BYTES - envelopeBytes);
    const normalized = normalizeIntegrationToolResult(atLimit);

    expect(Buffer.byteLength(JSON.stringify(normalized), "utf8")).toBe(
      MAX_INTEGRATION_TOOL_RESULT_BYTES,
    );
    expect(normalized).toEqual({ result: atLimit });
    expect(normalizeIntegrationToolResult(`${atLimit}x`)).toBe(INTEGRATION_TOOL_RESULT_OMITTED);
  });

  // regression: fc95a4c143 fix(server): bound model-facing integration results
  it("measures UTF-8 bytes and preserves the bounded multibyte compatibility shape", () => {
    const body = "界".repeat(50_000);
    const compatible = { body, source: { body } };
    const compatibleBytes = Buffer.byteLength(JSON.stringify(compatible), "utf8");
    expect(compatibleBytes).toBeGreaterThan(256 * 1024);
    expect(compatibleBytes).toBeLessThan(MAX_INTEGRATION_TOOL_RESULT_BYTES);
    expect(normalizeIntegrationToolResult(compatible)).toEqual(compatible);

    const multibyte = "界".repeat(Math.ceil(MAX_INTEGRATION_TOOL_RESULT_BYTES / 3));
    expect(multibyte.length).toBeLessThan(MAX_INTEGRATION_TOOL_RESULT_BYTES);
    expect(normalizeIntegrationToolResult(multibyte)).toBe(INTEGRATION_TOOL_RESULT_OMITTED);
  });

  // regression: 405c5332dc fix(server): preserve completed integration writes
  it("fails closed when JSON escaping expands a bounded text shape beyond the ceiling", () => {
    const body = "\0".repeat(50_000);
    const escaped = { body, source: { body } };
    expect(Buffer.byteLength(JSON.stringify(escaped), "utf8")).toBeGreaterThan(
      MAX_INTEGRATION_TOOL_RESULT_BYTES,
    );
    expect(normalizeIntegrationToolResult(escaped)).toBe(INTEGRATION_TOOL_RESULT_OMITTED);
  });

  // regression: a71f671bf0 fix(server): omit binary integration results
  it("omits direct and nested binary values before they can expand into JSON", () => {
    const arrayBuffer = new ArrayBuffer(4);
    const binaryValues = [
      Buffer.from([1, 2, 3]),
      arrayBuffer,
      new Uint8Array(arrayBuffer),
      new DataView(arrayBuffer),
    ];

    for (const binary of binaryValues) {
      expect(normalizeIntegrationToolResult(binary)).toBe(INTEGRATION_TOOL_RESULT_OMITTED);
      expect(normalizeIntegrationToolResult({ nested: { binary } })).toBe(
        INTEGRATION_TOOL_RESULT_OMITTED,
      );
    }
  });

  // regression: fc95a4c143 fix(server): bound model-facing integration results
  it("returns the measured plain snapshot instead of serializing provider objects twice", () => {
    let serializations = 0;
    const providerResult = {
      toJSON: () => {
        serializations += 1;
        return serializations === 1 ? { status: "ready" } : { secret: "must-not-reappear" };
      },
    };

    const normalized = normalizeIntegrationToolResult(providerResult);
    expect(normalized).toEqual({ status: "ready" });
    expect(JSON.stringify(normalized)).toBe('{"status":"ready"}');
    expect(serializations).toBe(1);
  });
});

function interruptedResponse(status: number) {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error("Broker response interrupted."));
      },
    }),
    { status },
  );
}

describe("IntegrationRegistry lifecycle", () => {
  it("distinguishes revoked and transient hosted access without leaking broker messages", async () => {
    const grant = "g".repeat(43);
    const signal = new AbortController().signal;
    for (const [status, code] of [
      [409, "interaction_required"],
      [410, "invalid_grant"],
      [403, "unavailable"],
      [503, "unavailable"],
    ] as const) {
      const broker = new HostedPluginAuth("https://broker.example", async () =>
        interruptedResponse(status),
      );
      await expect(
        broker.credentials("test", undefined, () => signal).refresh(grant),
      ).rejects.toMatchObject({
        code,
        message: "Hosted access could not be refreshed.",
      });
    }
    const request = vi.fn(async () => new Response());
    for (const origin of [
      "http://broker.example",
      "https://broker.example/path",
      "https://bad@broker.example",
    ]) {
      const broker = new HostedPluginAuth(origin, request);
      await expect(
        broker.credentials("test", undefined, () => signal).refresh(grant),
      ).rejects.toThrow("Hosted access");
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps reviewed native flows available while rejecting remote loopback fallback", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "native-auth-"));
    const caller = { sessionId: "session", subject: "owner", environmentId: "server" };
    const context = { caller, signal: new AbortController().signal };
    const { id } = fixtureManifest;
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const local = provider(connectedManifest.provider!, state);
    const localConnect = vi.spyOn(local, "connect");
    const native = provider(fixtureManifest.provider!, state);
    const request = vi.fn(async () => new Response(null, { status: 403 }));
    const broker = new HostedPluginAuth("https://broker.example", request, Date.now, [id]);
    const registry = new RegistryRuntime(
      root,
      [packaged(fixtureManifest, native), packaged(connectedManifest, local)],
      undefined,
      undefined,
      { hostedPluginAuth: broker },
    );
    try {
      await registry.install(connectedManifest.id);
      await registry.install(id);
      await expect(
        registry.connect(connectedManifest.id, undefined, context),
      ).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect(localConnect).not.toHaveBeenCalled();
      expect((await registry.connect(id, undefined, context)).kind).toBe("device_code");
      const nativeFlow = await registry.connect(id, undefined, context);
      if (nativeFlow.kind !== "device_code") throw new Error("Expected a device code.");
      native.connect = async () => ({ ...nativeFlow, flowId: "hosted.native" });
      const offline = new RegistryRuntime(NodePath.join(root, "native"), [
        packaged(fixtureManifest, native),
      ]);
      try {
        await offline.install(id);
        const flow = await offline.connect(id);
        expect((await offline.poll(id, flow.flowId)).state).toBe("connected");
        const browserFlow = {
          kind: "authorization_url",
          flowId: "hosted.native",
          authorizationUrl: "https://provider.example/authorize",
          expiresAt: nativeFlow.expiresAt,
          intervalSeconds: 1,
          message: "Sign in.",
        } as const;
        native.connect = async () => browserFlow;
        expect(await offline.connect(id)).toEqual(browserFlow);
        native.connect = async () => ({ ...browserFlow, hosted: true });
        await expect(offline.connect(id)).rejects.toMatchObject({ code: "operation_failed" });
        native.connect = async () => ({ ...nativeFlow, flowId: "hosted.native" });
      } finally {
        await offline.close();
      }
      await expect(registry.connect(id, undefined, context)).rejects.toMatchObject({
        code: "operation_failed",
      });
      native.connect = async () => ({
        kind: "api_key",
        flowId: "api",
        message: "Connect with an API key.",
        label: "Key",
        placeholder: null,
      });
      expect((await registry.connect(id, undefined, context)).kind).toBe("api_key");
      native.connect = async () => ({
        kind: "authorization_url",
        authorizationUrl: "https://provider.example/authorize",
        expiresAt: "2100-01-01T00:00:00Z",
        intervalSeconds: 1,
        flowId: "local",
        message: "Sign in.",
      });
      await expect(registry.connect(id, undefined, context)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect(
        (await registry.connect(id, undefined, { signal: context.signal, localDesktop: true }))
          .kind,
      ).toBe("authorization_url");
      expect(request).not.toHaveBeenCalled();
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("claims hosted grants once for the initiating session, plugin and environment", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "plugin-auth-"));
    const caller = { sessionId: "session-a", subject: "owner-a", environmentId: "server-a" };
    const context = { caller, signal: new AbortController().signal };
    const { id } = fixtureManifest;
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const implementation = provider(fixtureManifest.provider!, state);
    const grant = "g".repeat(43);
    const commits: string[] = [];
    implementation.prepare = async (lifecycle) => {
      const access = await lifecycle.hostedCredentials?.refresh(grant);
      expect(access?.scopes).toContain("read");
    };
    implementation.completeHostedSignIn = async (value, lifecycle) => {
      expect(await lifecycle.hostedCredentials?.refresh(value)).toEqual({
        accessToken: "fixture-access",
        scopes: ["read"],
        expiresInSeconds: 300,
      });
      await lifecycle.beginCommit();
      commits.push(value);
      state.status = {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      };
    };
    const requests: Array<{ url: string; body: Record<string, string>; init?: RequestInit }> = [];
    let now = 1_800_000_000_000;
    let mode:
      | "pending"
      | 429
      | 503
      | "interrupted"
      | "malformed"
      | "approved"
      | "bad-state"
      | "redirect"
      | "slow"
      | "expires" = "pending";
    const slowPoll = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const broker = new HostedPluginAuth(
      "https://broker.example",
      async (url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, string>;
        requests.push({ url: String(url), body, ...(init ? { init } : {}) });
        const { requestId, state } = body;
        if (String(url).endsWith("/start")) {
          return Response.json({
            requestId,
            state,
            expiresInSeconds: 60,
            intervalSeconds: 2,
            ...(mode === "redirect" ? { authorizationUrl: "https://other.example/" } : {}),
          });
        }
        if (url.endsWith("/refresh")) {
          expect(body).toEqual({ grant, pluginId: id, serviceEnvironment: "production" });
          return Response.json({
            grant,
            accessToken: "fixture-access",
            scopes: ["read"],
            expiresInSeconds: 300,
          });
        }
        if (url.endsWith("/revoke")) return new Response(null, { status: 204 });
        if (String(url).endsWith("/cancel")) return new Response(null, { status: 204 });
        if (typeof mode === "number") return interruptedResponse(mode);
        if (mode === "interrupted") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"pending":'));
              },
              pull(controller) {
                controller.error(new TypeError("Socket closed"));
              },
            }),
            { status: 202 },
          );
        }
        if (mode === "malformed") return new Response("{", { status: 202 });
        if (mode === "expires") now += 61_000;
        if (mode === "pending" || mode === "expires")
          return Response.json({ requestId, state, pending: true }, { status: 202 });
        if (mode === "slow") {
          slowPoll.resolve();
          await release.promise;
        }
        return Response.json({
          requestId,
          state: mode === "bad-state" ? "x".repeat(43) : state,
          grant,
        });
      },
      () => now,
    );
    const registry = new RegistryRuntime(
      root,
      [
        packaged(
          {
            ...fixtureManifest,
            serviceEnvironments: [
              { id: "production", displayName: "Prod", description: "Production records." },
              { id: "development", displayName: "Dev", description: "Development records." },
            ],
          },
          implementation,
        ),
      ],
      undefined,
      undefined,
      { hostedPluginAuth: broker },
    );
    const start = () => registry.connect(id, undefined, context);
    try {
      await registry.install(id);
      await expect(registry.connect(id)).rejects.toMatchObject({ code: "invalid_input" });
      expect(
        (await registry.connect(id, undefined, { localDesktop: true, signal: context.signal }))
          .kind,
      ).toBe("device_code");
      expect(requests).toHaveLength(0);
      const flow = await start();
      if (flow.kind !== "authorization_url") throw new Error("Expected a hosted URL.");
      expect(flow.hosted).toBe(true);
      const url = new URL(flow.authorizationUrl);
      const first = requests[0]!;
      expect(first).toMatchObject({
        url: "https://broker.example/v1/plugin-auth/start",
        init: {
          redirect: "error",
          credentials: "omit",
        },
        body: {
          pluginId: id,
          serviceEnvironment: "production",
          environmentId: caller.environmentId,
          capabilities: ["fixture.read"],
          codeChallengeMethod: "S256",
          requestId: url.searchParams.get("requestId"),
        },
      });
      expect(url.origin + url.pathname).toBe("https://broker.example/v1/plugin-auth/verify");
      const digest = (proof: string) =>
        NodeCrypto.createHash("sha256").update(proof).digest("base64url");
      expect(digest(url.hash.slice(1))).toBe(first.body.browserChallenge);
      expect(JSON.stringify(first.body)).not.toContain(caller.sessionId);
      expect(JSON.stringify(flow)).not.toContain(first.body.state);
      for (const other of [
        { sessionId: "other" },
        { subject: "other" },
        { environmentId: "other" },
      ]) {
        await expect(
          registry.connect(id, undefined, {
            ...context,
            caller: { ...caller, ...other },
          }),
        ).rejects.toMatchObject({ code: "operation_failed" });
        await expect(
          registry.poll(id, flow.flowId, {
            ...context,
            caller: { ...caller, ...other },
            cancel: true,
          }),
        ).rejects.toMatchObject({ code: "invalid_input" });
      }
      await expect(registry.poll("other", flow.flowId, context)).rejects.toMatchObject({
        code: "invalid_input",
      });
      expect((await registry.poll(id, flow.flowId, context)).state).toBe("pending");
      expect(requests).toHaveLength(1);
      now += 2_000;
      expect((await registry.poll(id, flow.flowId, context)).state).toBe("pending");
      const verifier = requests[1]!.body.codeVerifier!;
      expect(digest(verifier)).toBe(first.body.codeChallenge);
      expect(verifier).not.toBe(url.hash.slice(1));
      mode = "interrupted";
      now += 2_000;
      expect(await registry.poll(id, flow.flowId, context)).toMatchObject({
        state: "pending",
        retryAfterSeconds: 5,
      });
      for (const status of [429, 503] as const) {
        mode = status;
        now += 5_000;
        expect(await registry.poll(id, flow.flowId, context)).toMatchObject({
          state: "pending",
          retryAfterSeconds: 5,
        });
      }
      mode = "approved";
      now += 2_000;
      expect((await registry.poll(id, flow.flowId, context)).state).toBe("pending");
      expect(requests).toHaveLength(5);
      now += 3_000;
      const redemption = registry.poll(id, flow.flowId, context);
      const duplicate = expect(registry.poll(id, flow.flowId, context)).rejects.toMatchObject({
        code: "invalid_input",
      });
      const result = await redemption;
      await duplicate;
      expect(result.state).toBe("connected");
      expect(result.integration.tools[0]?.available).toBe(true);
      await registry.invokeTool("test.fixture.read", {});
      expect(requests.filter(({ url }) => url.endsWith("/refresh"))).toHaveLength(2);
      for (const secret of [verifier, grant])
        expect(JSON.stringify({ flow, result })).not.toContain(secret);
      await expect(registry.poll(id, flow.flowId, context)).rejects.toMatchObject({
        code: "invalid_input",
      });
      // A timed-out provider can still finish the write after the RPC has returned.
      const late = await start();
      now += 2_000;
      const admitted = Promise.withResolvers<void>();
      const settle = Promise.withResolvers<void>();
      const sampled = Promise.withResolvers<boolean>();
      const save = implementation.completeHostedSignIn;
      implementation.completeHostedSignIn = async (_value, lifecycle) => {
        await lifecycle.beginCommit();
        admitted.resolve();
        await settle.promise;
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const failed = expect(registry.poll(id, late.flowId, context)).rejects.toMatchObject({
          code: "operation_failed",
        });
        await admitted.promise;
        await vi.runAllTimersAsync();
        await failed;
        using _status = vi.spyOn(implementation, "status").mockImplementationOnce(async () => {
          sampled.resolve(registry.isSkillAvailableSync("fixture-reader"));
          return state.status;
        });
        settle.resolve();
        expect(await sampled.promise).toBe(false);
      } finally {
        settle.resolve();
        vi.useRealTimers();
      }
      await registry.list();
      expect(registry.isSkillAvailableSync("fixture-reader")).toBe(true);

      const replacement = await start();
      await expect(
        registry.disconnect(id, {
          signal: context.signal,
          expectedServiceEnvironment: "development",
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });
      expect(broker.owns(id, replacement.flowId, caller)).toBe(true);
      implementation.completeHostedSignIn = async (_value, lifecycle) => {
        await lifecycle.beginCommit();
        state.status = { ...state.status, grantedCapabilities: [] };
      };
      const publishedSkills: string[] = [];
      const unsubscribe = registry.subscribeAvailabilityChanges((change) => {
        publishedSkills.push(...change.skills);
      });
      now += 2_000;
      expect((await registry.poll(id, replacement.flowId, context)).state).toBe("connected");
      unsubscribe();
      expect(publishedSkills).not.toContain("fixture-reader");
      expect(registry.isSkillAvailableSync("fixture-reader")).toBe(false);

      const disconnectCaller = new AbortController();
      const disconnect = implementation.disconnect!;
      implementation.disconnect = async (lifecycle) => {
        if (!lifecycle) throw new Error("Expected a lifecycle.");
        await lifecycle.beginCommit();
        disconnectCaller.abort();
        await lifecycle.hostedCredentials?.refresh(grant);
        await lifecycle.hostedCredentials?.revoke(grant);
        await disconnect(lifecycle);
      };
      const abandoned = await start();
      await registry.disconnect(id, {
        signal: disconnectCaller.signal,
        expectedServiceEnvironment: "production",
      });
      expect(broker.owns(id, abandoned.flowId, caller)).toBe(false);
      expect(requests.slice(-2).map(({ init }) => init?.signal?.aborted)).toEqual([false, false]);
      implementation.completeHostedSignIn = async (_value, lifecycle) => {
        await lifecycle.beginCommit();
        throw new IntegrationProviderPublicError(grant);
      };
      const uncertain = await start();
      now += 2_000;
      await expect(registry.poll(id, uncertain.flowId, context)).rejects.toMatchObject({
        code: "operation_failed",
        message: expect.stringContaining("could not confirm"),
      });
      expect(requests.at(-1)?.url).toBe("https://broker.example/v1/plugin-auth/poll");
      implementation.completeHostedSignIn = save;
      mode = "redirect";
      await expect(start()).rejects.toMatchObject({ code: "operation_failed" });
      mode = "malformed";
      const malformed = await start();
      now += 2_000;
      expect((await registry.poll(id, malformed.flowId, context)).state).toBe("failed");
      mode = "bad-state";
      const mismatch = await start();
      now += 2_000;
      expect((await registry.poll(id, mismatch.flowId, context)).state).toBe("failed");
      mode = "approved";
      const stale = await start();
      now += 61_000;
      expect((await registry.poll(id, stale.flowId, context)).state).toBe("expired");
      mode = "expires";
      const expiring = await start();
      now += 2_000;
      expect((await registry.poll(id, expiring.flowId, context)).state).toBe("expired");
      const switched = await start();
      await expect(
        registry.connect(id, undefined, { localDesktop: true, signal: context.signal }),
      ).rejects.toMatchObject({ code: "operation_failed" });
      await registry.setEnabled(id, true);
      await registry.setCapabilityEnabled(id, "fixture.read", true);
      await registry.setServiceEnvironment(id, "production");
      expect(broker.owns(id, switched.flowId, caller)).toBe(true);
      {
        using _staging = vi.spyOn(crypto, "randomUUID").mockImplementationOnce(() => {
          throw new Error("Cannot stage the state file.");
        });
        await expect(registry.setServiceEnvironment(id, "development")).rejects.toMatchObject({
          message: expect.stringContaining("Environment change was rolled back"),
        });
        expect(broker.owns(id, switched.flowId, caller)).toBe(true);
      }
      await registry.setServiceEnvironment(id, "development");
      await registry.setServiceEnvironment(id, "production");
      await expect(registry.poll(id, switched.flowId, context)).rejects.toMatchObject({
        code: "invalid_input",
      });
      mode = "slow";
      const cancelled = await start();
      now += 2_000;
      const poll = registry.poll(id, cancelled.flowId, context);
      await slowPoll.promise;
      const cancel = registry.poll(id, cancelled.flowId, { ...context, cancel: true });
      release.resolve();
      expect((await poll).state).toBe("expired");
      await cancel;
      expect(requests.slice(-2).map(({ url }) => new URL(url).pathname)).toEqual([
        "/v1/plugin-auth/cancel",
        "/v1/plugin-auth/revoke",
      ]);
      mode = "approved";
      const removed = await start();
      now += 2_000;
      const sessionActive = vi.fn(async () => false);
      expect((await registry.poll(id, removed.flowId, { ...context, sessionActive })).state).toBe(
        "expired",
      );
      expect(sessionActive).toHaveBeenCalledOnce();
      expect(requests.at(-1)?.url).toBe("https://broker.example/v1/plugin-auth/revoke");
      const revoking = await start();
      now += 2_000;
      implementation.completeHostedSignIn = async (value, lifecycle) => {
        registry.invalidateSignIns(caller.sessionId);
        await lifecycle.beginCommit();
        commits.push(value);
      };
      expect((await registry.poll(id, revoking.flowId, context)).state).toBe("expired");
      expect(requests.at(-1)?.url).toBe("https://broker.example/v1/plugin-auth/revoke");
      const invalidated = await start();
      registry.invalidateSignIns(caller.sessionId);
      await expect(registry.poll(id, invalidated.flowId, context)).rejects.toMatchObject({
        code: "invalid_input",
      });
      expect(commits).toEqual([grant]);
      expect(registry.isToolAvailableSync("test.fixture.read")).toBe(false);
    } finally {
      release.resolve();
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it.effect(
    "delivers one copy of remote MCP data through the registry and native Codex response",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-result-context-")),
        );
        const structuredContent = {
          records: [{ id: "record-1", name: 'Quoted "name"\nnext line' }],
          nextCursor: "page-2",
        };
        const raw = {
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          structuredContent,
          resultType: "complete",
        };
        const state: ProviderState = {
          status: {
            state: "connected",
            accountLabel: "Fixture",
            grantedCapabilities: ["fixture.read"],
            message: null,
          },
          credential: "present",
          disconnectFails: false,
        };
        const implementation = provider("test-fixture-provider", state);
        implementation.invoke = async () => raw;
        const registry = new RegistryRuntime(root, [packaged(fixtureManifest, implementation)]);
        yield* Effect.gen(function* () {
          yield* Effect.promise(() => registry.install(fixtureManifest.id));
          const response = yield* invokeAdmittedDynamicTool({
            options: {
              threadId: ThreadId.make("thread-result-context"),
              invokeDynamicTool: ({ arguments: args, signal }) =>
                registry.invokeTool("test.fixture.read", args, { signal }),
            },
            invocation: { name: "test_fixture_read", arguments: {} },
          });
          expect(response.success).toBe(true);
          expect(response.contentItems).toEqual([
            {
              type: "inputText",
              text: JSON.stringify({ structuredContent, resultType: "complete" }),
            },
          ]);
          expect(raw.content).toHaveLength(1);
        }).pipe(
          Effect.ensuring(
            Effect.promise(async () => {
              await registry.close();
              await NodeFSP.rm(root, { recursive: true, force: true });
            }),
          ),
        );
      }),
  );

  it("publishes only stable effective availability changes across the full lifecycle", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-availability-generation-"),
    );
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const implementation = provider("test-fixture-provider", state);
    implementation.poll = async () => ({
      state: "pending",
      retryAfterSeconds: 1,
      message: "Still waiting.",
    });
    const registry = new RegistryRuntime(root, [packaged(fixtureManifest, implementation)]);
    const changes: Array<{
      generation: number;
      skills: ReadonlyArray<string>;
      tools: ReadonlyArray<string>;
    }> = [];
    const unsubscribe = registry.subscribeAvailabilityChanges((change) => changes.push(change));
    registry.subscribeAvailabilityChanges(() => {
      throw new Error("broken observer");
    });
    try {
      await registry.install(fixtureManifest.id);
      expect(changes).toEqual([]);

      await registry.poll(fixtureManifest.id, "flow-1");
      await registry.poll(fixtureManifest.id, "flow-1");
      expect(changes).toEqual([]);

      state.status = {
        state: "connected",
        accountLabel: "Fixture User",
        grantedCapabilities: ["fixture.read"],
        message: null,
      };
      await registry.list();
      expect(changes.at(-1)).toMatchObject({
        generation: 1,
        skills: ["fixture-reader"],
        tools: ["test.fixture.read"],
      });

      await registry.list();
      expect(changes).toHaveLength(1);
      await registry.setSkillEnabled(fixtureManifest.id, "fixture-reader", false);
      expect(changes.at(-1)).toMatchObject({
        generation: 2,
        skills: [],
        tools: [],
      });
      await registry.setEnabled(fixtureManifest.id, false);
      expect(changes.at(-1)).toMatchObject({ generation: 2, skills: [], tools: [] });
      await registry.setEnabled(fixtureManifest.id, true);
      expect(changes.at(-1)).toMatchObject({
        generation: 2,
        skills: [],
        tools: [],
      });
      await registry.disconnect(fixtureManifest.id);
      expect(changes.at(-1)).toMatchObject({ generation: 2, skills: [], tools: [] });
      expect(registry.availabilityGeneration).toBe(2);
    } finally {
      unsubscribe();
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("uses capability defaults as the only skill/tool authorization source", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-capability-access-"),
    );
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "capability-access-fixture",
      provider: "capability-access-provider",
      capabilities: [
        {
          id: "records.read",
          displayName: "Read records",
          description: "Read records.",
          access: "default",
        },
        {
          id: "records.write",
          displayName: "Change records",
          description: "Change records.",
          access: "opt-in",
        },
        {
          id: "chat.read",
          displayName: "Read chat",
          description: "Read sensitive chats.",
          access: "opt-in",
        },
      ],
      tools: [
        {
          name: "fixture.records.shared",
          displayName: "Use records",
          description: "Shared read surface.",
          capabilities: ["records.read", "records.write"],
          effect: "read",
        },
        {
          name: "fixture.records.write",
          displayName: "Change records",
          description: "Write surface.",
          capabilities: ["records.write"],
          effect: "write",
        },
      ],
      skills: [
        {
          name: "fixture-records",
          description: "Shared records workflow.",
          capabilities: ["records.read", "records.write"],
        },
        {
          name: "fixture-chat",
          description: "Sensitive chat workflow.",
          capabilities: ["chat.read"],
        },
      ],
    };
    let grantedCapabilities = ["records.read", "records.write", "chat.read"];
    let sharedInvocationSignal: AbortSignal | undefined;
    let markSharedInvocationStarted: () => void = () => undefined;
    const nextSharedInvocationStarted = () =>
      new Promise<void>((resolve) => {
        markSharedInvocationStarted = resolve;
      });
    let releaseSharedInvocation!: () => void;
    let holdWriteInvocation = false;
    let writeInvocationSignal: AbortSignal | undefined;
    let markWriteInvocationStarted!: () => void;
    const writeInvocationStarted = new Promise<void>((resolve) => {
      markWriteInvocationStarted = resolve;
    });
    const implementation: IntegrationProvider = {
      id: "capability-access-provider",
      tools: [
        {
          name: "fixture.records.shared",
          description: "Shared read surface.",
          input: EmptyIntegrationToolInput,
          readOnly: true,
          openWorld: false,
        },
        {
          name: "fixture.records.write",
          description: "Write surface.",
          input: EmptyIntegrationToolInput,
          readOnly: false,
          openWorld: false,
        },
      ],
      status: async () => ({
        state: "connected",
        accountLabel: "Fixture user",
        // Previously granted additive scopes must not activate Harness access.
        grantedCapabilities,
        message: null,
      }),
      connect: async () => ({
        kind: "connected",
        flowId: "fixture-flow",
        message: "Connected.",
      }),
      disconnect: async () => undefined,
      invoke: async (toolName, _input, context) => {
        if (!context) throw new Error("expected invocation context");
        if (toolName === "fixture.records.write" && holdWriteInvocation) {
          writeInvocationSignal = context.signal;
          markWriteInvocationStarted();
          return new Promise((_resolve, reject) => {
            context.signal.addEventListener("abort", () => reject(new Error("write aborted")), {
              once: true,
            });
          });
        }
        if (toolName === "fixture.records.write") await context.beginCommit?.();
        if (toolName !== "fixture.records.shared") return { toolName };
        sharedInvocationSignal = context.signal;
        markSharedInvocationStarted();
        return new Promise((resolve, reject) => {
          releaseSharedInvocation = () => resolve({ toolName });
          context.signal.addEventListener("abort", () => reject(new Error("shared aborted")), {
            once: true,
          });
        });
      },
    };
    const registry = new RegistryRuntime(root, [packaged(manifest, implementation)]);
    try {
      const installed = await registry.install(manifest.id);
      const initial = installed.integrations[0]!;
      expect(initial.capabilities).toMatchObject([
        { id: "records.read", access: "default", enabled: true, available: true },
        { id: "records.write", access: "opt-in", enabled: false, available: false },
        { id: "chat.read", access: "opt-in", enabled: false, available: false },
      ]);
      expect(initial.tools.map(({ available }) => available)).toEqual([true, false]);
      expect(initial.skills.map(({ enabled, available }) => ({ enabled, available }))).toEqual([
        { enabled: true, available: true },
        { enabled: false, available: false },
      ]);
      const missingSkill = registry.setSkillEnabled(manifest.id, "missing-skill", false);
      expect(missingSkill).toBeInstanceOf(Promise);
      await expect(missingSkill).rejects.toMatchObject({ code: "not_found" });
      const multiCapabilitySkill = registry.setSkillEnabled(manifest.id, "fixture-records", false);
      expect(multiCapabilitySkill).toBeInstanceOf(Promise);
      await expect(multiCapabilitySkill).rejects.toMatchObject({ code: "operation_failed" });
      await expect(
        registry.invokeTool(
          "fixture.records.write",
          {},
          {
            signal: new AbortController().signal,
            writeApproved: true,
          },
        ),
      ).rejects.toMatchObject({ code: "capability_required" });

      await registry.setCapabilityEnabled(manifest.id, "records.write", true);
      expect(registry.isToolAvailableSync("fixture.records.write")).toBe(true);
      expect(registry.toolRequiresApprovalSync("fixture.records.write")).toBe(true);
      await expect(registry.invokeTool("fixture.records.write", {})).rejects.toMatchObject({
        code: "operation_failed",
      });
      await expect(
        registry.invokeTool(
          "fixture.records.write",
          {},
          {
            signal: new AbortController().signal,
            writeApproved: true,
          },
        ),
      ).resolves.toMatchObject({ toolName: "fixture.records.write" });

      await registry.setCapabilityEnabled(manifest.id, "chat.read", true);
      const chatReservation = registry.reserveSkillsSync(["fixture-chat"]);
      expect(chatReservation).not.toBeNull();
      const disableChat = registry.setCapabilityEnabled(manifest.id, "chat.read", false);
      const disableIntegration = registry.setEnabled(manifest.id, false);
      const overlappingRevocations = await registry.snapshot();
      expect(
        overlappingRevocations.integrations[0]?.capabilities.every(({ available }) => !available),
      ).toBe(true);
      expect(
        overlappingRevocations.integrations[0]?.tools.every(({ available }) => !available),
      ).toBe(true);
      expect(
        overlappingRevocations.integrations[0]?.skills.every(({ available }) => !available),
      ).toBe(true);
      chatReservation?.release();
      await Promise.all([disableChat, disableIntegration]);
      await registry.setEnabled(manifest.id, true);

      await registry.setCapabilityEnabled(manifest.id, "chat.read", true);
      await registry.setEnabled(manifest.id, false);
      const disableChatWhileDisabled = registry.setCapabilityEnabled(
        manifest.id,
        "chat.read",
        false,
      );
      const disabledCapabilityRevocation = await registry.snapshot();
      expect(
        disabledCapabilityRevocation.integrations[0]?.tools.every(({ available }) => !available),
      ).toBe(true);
      expect(
        disabledCapabilityRevocation.integrations[0]?.skills.every(({ available }) => !available),
      ).toBe(true);
      await disableChatWhileDisabled;
      await registry.setEnabled(manifest.id, true);

      let sharedInvocationStarted = nextSharedInvocationStarted();
      const sharedInvocation = registry.invokeTool("fixture.records.shared", {});
      await sharedInvocationStarted;
      await expect(
        registry.setCapabilityEnabled(manifest.id, "missing.capability", false),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(sharedInvocationSignal?.aborted).toBe(false);
      await registry.setCapabilityEnabled(manifest.id, "records.write", false);
      expect(sharedInvocationSignal?.aborted).toBe(false);
      expect(registry.isToolAvailableSync("fixture.records.shared")).toBe(true);
      expect(registry.isToolAvailableSync("fixture.records.write")).toBe(false);
      await registry.setCapabilityEnabled(manifest.id, "records.write", true);
      releaseSharedInvocation();
      await expect(sharedInvocation).resolves.toMatchObject({
        toolName: "fixture.records.shared",
      });

      grantedCapabilities = ["records.read", "chat.read"];
      await registry.list();
      sharedInvocationStarted = nextSharedInvocationStarted();
      const lastEffectiveInvocation = registry.invokeTool("fixture.records.shared", {});
      await sharedInvocationStarted;
      const disableRead = registry.setCapabilityEnabled(manifest.id, "records.read", false);
      await expect(lastEffectiveInvocation).rejects.toThrow(/revoked/u);
      expect(sharedInvocationSignal?.aborted).toBe(true);
      await disableRead;
      expect(registry.isToolAvailableSync("fixture.records.shared")).toBe(false);

      grantedCapabilities = ["records.read", "records.write", "chat.read"];
      await registry.list();
      holdWriteInvocation = true;
      const writeInvocation = registry.invokeTool(
        "fixture.records.write",
        {},
        {
          signal: new AbortController().signal,
          writeApproved: true,
        },
      );
      await writeInvocationStarted;
      const disableWrite = registry.setCapabilityEnabled(manifest.id, "records.write", false);
      await expect(writeInvocation).rejects.toThrow(/revoked/u);
      expect(writeInvocationSignal?.aborted).toBe(true);
      await disableWrite;
      expect(registry.isToolAvailableSync("fixture.records.shared")).toBe(false);
      expect(registry.isSkillAvailableSync("fixture-records")).toBe(false);
      await expect(
        registry.invokeTool(
          "fixture.records.write",
          {},
          {
            signal: new AbortController().signal,
            writeApproved: true,
          },
        ),
      ).rejects.toMatchObject({ code: "capability_required" });
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("derives provider-authorized capability availability without exposing a toggle", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-provider-authorized-access-"),
    );
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "provider-authorized-fixture",
      capabilities: fixtureManifest.capabilities.map((capability) => ({
        ...capability,
        access: "authorization",
      })),
    };
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture user",
        grantedCapabilities: [],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let requestedCapabilities: ReadonlyArray<string> = [];
    const implementation: IntegrationProvider = {
      ...provider(manifest.provider!, state),
      connect: async (capabilities) => {
        requestedCapabilities = capabilities;
        state.status = {
          state: "connected",
          accountLabel: "Fixture user",
          grantedCapabilities: ["fixture.read"],
          message: null,
        };
        return { kind: "connected", flowId: "reauthorize", message: "Connected." };
      },
    };
    let registry: RegistryRuntime | null = new RegistryRuntime(root, [
      packaged(manifest, implementation),
    ]);

    try {
      const installed = await registry.install(manifest.id);
      expect(installed.integrations[0]?.capabilities).toMatchObject([
        { access: "authorization", enabled: true, granted: false, available: false },
      ]);
      await expect(
        registry.setCapabilityEnabled(manifest.id, "fixture.read", false),
      ).rejects.toMatchObject({ code: "invalid_input" });
      expect((await registry.snapshot()).integrations[0]?.capabilities[0]?.enabled).toBe(true);

      state.status = {
        ...state.status,
        grantedCapabilities: ["fixture.read"],
      };
      const authorized = await registry.list();
      expect(authorized.integrations[0]?.capabilities[0]).toMatchObject({
        enabled: true,
        granted: true,
        available: true,
      });
      expect(registry.isToolAvailableSync("test.fixture.read")).toBe(true);

      await registry.close();
      registry = null;
      await NodeFSP.writeFile(
        NodePath.join(root, "state.json"),
        `${JSON.stringify({
          version: 1,
          installed: {
            [manifest.id]: {
              version: manifest.version,
              enabled: true,
              disabledSkills: ["fixture-reader"],
            },
          },
          removing: {},
        })}\n`,
      );
      registry = new RegistryRuntime(root, [packaged(manifest, implementation)]);
      const preservedDenial = await registry.list();
      expect(preservedDenial.integrations[0]?.capabilities[0]).toMatchObject({
        enabled: false,
        granted: true,
        available: false,
      });
      expect(registry.isToolAvailableSync("test.fixture.read")).toBe(false);

      await registry.disconnect(manifest.id);
      await expect(registry.connect(manifest.id)).resolves.toMatchObject({ kind: "connected" });
      expect(requestedCapabilities).toEqual(["fixture.read"]);
      const reauthorized = await registry.list();
      expect(reauthorized.integrations[0]?.capabilities[0]).toMatchObject({
        enabled: true,
        granted: true,
        available: true,
      });
      expect(registry.isToolAvailableSync("test.fixture.read")).toBe(true);
    } finally {
      await registry?.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("routes every provider operation to the selected service environment", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-service-environments-"),
    );
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "environment-fixture",
      name: "Environment Fixture",
      provider: "environment-fixture-provider",
      capabilities: [
        {
          id: "fixture.read",
          displayName: "Read",
          description: "Read fixture records.",
          access: "authorization",
        },
        {
          id: "fixture.write",
          displayName: "Write",
          description: "Write fixture records.",
          access: "authorization",
        },
      ],
      tools: [
        {
          name: "test.fixture.read",
          displayName: "Read fixture",
          description: "Read fixture.",
          capabilities: ["fixture.read"],
          effect: "read",
        },
        {
          name: "test.fixture.write",
          displayName: "Write fixture",
          description: "Write fixture.",
          capabilities: ["fixture.write"],
          effect: "write",
        },
      ],
      skills: [],
      serviceEnvironments: [
        { id: "production", displayName: "Prod", description: "records.example" },
        { id: "development", displayName: "Dev", description: "records-dev.example" },
      ],
    };
    // Each environment holds its own grant, as a plugin's separate sign-ins would.
    const grants = new Map<string, ReadonlyArray<string>>([
      ["production", ["fixture.read", "fixture.write"]],
    ]);
    const calls: Array<readonly [string, string | undefined]> = [];
    let skipWriteAdmission = false;
    const environmentOf = (context?: { readonly serviceEnvironment?: string }) => {
      const environment = context?.serviceEnvironment;
      if (environment !== "production" && environment !== "development") {
        throw new Error(`Unexpected service environment ${String(environment)}.`);
      }
      return environment;
    };
    const implementation: IntegrationProvider = {
      id: manifest.provider!,
      tools: [
        {
          name: "test.fixture.read",
          description: "Read fixture.",
          input: EmptyIntegrationToolInput,
          readOnly: true,
          openWorld: false,
        },
        {
          name: "test.fixture.write",
          description: "Write fixture.",
          input: EmptyIntegrationToolInput,
          readOnly: false,
          openWorld: false,
        },
      ],
      status: async (context) => {
        const environment = environmentOf(context);
        calls.push(["status", environment]);
        const granted = grants.get(environment);
        return granted
          ? {
              state: "connected",
              accountLabel: `${environment}.example`,
              grantedCapabilities: granted,
              message: null,
            }
          : { state: "not_connected", accountLabel: null, grantedCapabilities: [], message: null };
      },
      connect: async (_capabilities, context) => {
        const environment = environmentOf(context);
        calls.push(["connect", environment]);
        grants.set(environment, ["fixture.read"]);
        return { kind: "connected", flowId: `${environment}-flow`, message: "Connected." };
      },
      disconnect: async (context) => {
        const environment = environmentOf(context);
        calls.push(["disconnect", environment]);
        grants.delete(environment);
      },
      invoke: async (toolName, _input, context) => {
        const environment = environmentOf(context);
        calls.push([toolName, environment]);
        if (toolName === "test.fixture.write" && !skipWriteAdmission) {
          await context?.beginCommit?.();
        }
        return { environment };
      },
    };
    const otherState: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read", "events.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const packages = () => [
      packaged(manifest, implementation),
      packaged(connectedManifest, provider("test-connected-provider", otherState)),
    ];
    const read = (target: RegistryRuntime) =>
      target.invokeTool("test.fixture.read", {}, { signal: new AbortController().signal });
    const summary = async (target: RegistryRuntime) =>
      (await target.list()).integrations.find(({ id }) => id === manifest.id)!;
    let registry: RegistryRuntime | null = new RegistryRuntime(root, packages());

    try {
      await registry.install(manifest.id);
      await registry.install(connectedManifest.id);
      expect(await summary(registry)).toMatchObject({
        connectionState: "connected",
        accountLabel: "production.example",
        serviceEnvironments: [
          { id: "production", displayName: "Prod", selected: true },
          { id: "development", displayName: "Dev", selected: false },
        ],
      });
      expect(
        (await registry.list()).integrations.find(({ id }) => id === connectedManifest.id)
          ?.serviceEnvironments,
      ).toBeUndefined();
      await expect(read(registry)).resolves.toMatchObject({ environment: "production" });
      expect(registry.isToolAvailableSync("test.fixture.write")).toBe(true);

      // Switching to an environment without a sign-in leaves the other one intact.
      const switched = await registry.setServiceEnvironment(manifest.id, "development");
      expect(switched.integrations.find(({ id }) => id === manifest.id)).toMatchObject({
        connectionState: "not_connected",
        accountLabel: null,
        serviceEnvironments: [{ selected: false }, { selected: true }],
      });
      expect(registry.isToolAvailableSync("test.fixture.read")).toBe(false);
      await expect(read(registry)).rejects.toMatchObject({ code: "not_connected" });
      expect(grants.has("production")).toBe(true);

      // Dev's own sign-in grants Read only; Write follows that grant while Dev is selected.
      await expect(registry.connect(manifest.id)).resolves.toMatchObject({
        flowId: "development-flow",
      });
      await expect(read(registry)).resolves.toMatchObject({ environment: "development" });
      expect(registry.isToolAvailableSync("test.fixture.write")).toBe(false);

      // Back on Prod, its earlier sign-in and its Write grant are both still there, including in
      // the list the switch itself returns to Settings.
      const switchedBack = await registry.setServiceEnvironment(manifest.id, "production");
      expect(switchedBack.integrations.find(({ id }) => id === manifest.id)).toMatchObject({
        connectionState: "connected",
        capabilities: [
          { id: "fixture.read", available: true },
          { id: "fixture.write", available: true },
        ],
      });
      expect(await summary(registry)).toMatchObject({
        connectionState: "connected",
        accountLabel: "production.example",
        capabilities: [
          { id: "fixture.read", enabled: true, available: true },
          { id: "fixture.write", enabled: true, available: true },
        ],
      });
      expect(registry.isToolAvailableSync("test.fixture.write")).toBe(true);
      await expect(
        registry.invokeTool(
          "test.fixture.write",
          {},
          { signal: new AbortController().signal, writeApproved: true },
        ),
      ).resolves.toMatchObject({ environment: "production" });

      // The selection survives a restart.
      await registry.setServiceEnvironment(manifest.id, "development");
      await registry.close();
      registry = new RegistryRuntime(root, packages());
      expect(await summary(registry)).toMatchObject({
        connectionState: "connected",
        accountLabel: "development.example",
        serviceEnvironments: [{ selected: false }, { selected: true }],
      });
      expect(
        JSON.parse(await NodeFSP.readFile(NodePath.join(root, "state.json"), "utf8")).installed[
          manifest.id
        ],
      ).toMatchObject({ serviceEnvironment: "development" });

      // A caller that still shows or approved Prod is refused instead of acting on Dev.
      const prodSignal = (expectedServiceEnvironment: string) => ({
        signal: new AbortController().signal,
        expectedServiceEnvironment,
      });
      await expect(
        registry.invokeTool("test.fixture.read", {}, prodSignal("production")),
      ).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("Dev") });
      await expect(
        registry.disconnect(manifest.id, prodSignal("production")),
      ).rejects.toMatchObject({ code: "invalid_input" });
      await expect(
        registry.connect(manifest.id, undefined, prodSignal("production")),
      ).rejects.toMatchObject({ code: "invalid_input" });
      expect(grants.has("development")).toBe(true);
      await expect(
        registry.invokeTool("test.fixture.read", {}, prodSignal("development")),
      ).resolves.toMatchObject({ environment: "development" });

      // Disconnecting Dev signs out of Dev only.
      await registry.disconnect(manifest.id, prodSignal("development"));
      expect(grants.has("development")).toBe(false);
      expect(grants.has("production")).toBe(true);

      await expect(registry.setServiceEnvironment(manifest.id, "staging")).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(
        registry.setServiceEnvironment(connectedManifest.id, "production"),
      ).rejects.toMatchObject({ code: "invalid_input" });

      // A write a provider just allowed holds the environment until it can reach MCP.
      registry.notePluginWriteAllowed("test.fixture.read");
      registry.notePluginWriteAllowed("test.records.list");
      await expect(
        registry.setServiceEnvironment(manifest.id, "production"),
      ).resolves.toBeDefined();
      registry.notePluginWriteAllowed("test.fixture.write");
      await expect(
        registry.setServiceEnvironment(manifest.id, "development"),
      ).rejects.toMatchObject({
        code: "operation_failed",
        message: expect.stringContaining("just approved"),
      });
      expect((await summary(registry)).serviceEnvironments?.[0]?.selected).toBe(true);
      registry.notePluginWriteAllowed("test.fixture.write", 0);
      // While a switch is saving and publishing, a provider may not allow a write at all.
      const switching = registry.setServiceEnvironment(manifest.id, "development");
      expect(registry.notePluginWriteAllowed("test.fixture.write")).toBe(false);
      await switching;
      expect((await summary(registry)).serviceEnvironments?.[1]?.selected).toBe(true);
      // Back-to-back switches queue; the mark stays until the last one settles.
      const first = registry.setServiceEnvironment(manifest.id, "production");
      const second = registry.setServiceEnvironment(manifest.id, "development");
      await first;
      expect(registry.notePluginWriteAllowed("test.fixture.write")).toBe(false);
      await second;
      // The refused write did not start a hold, so switching back is not blocked by it.
      await expect(
        registry.setServiceEnvironment(manifest.id, "production"),
      ).resolves.toBeDefined();
      expect(registry.notePluginWriteAllowed("test.fixture.write")).toBe(true);
      registry.notePluginWriteAllowed("test.fixture.write", 0);
      await expect(
        registry.setServiceEnvironment(manifest.id, "development"),
      ).resolves.toBeDefined();
      await registry.setServiceEnvironment(manifest.id, "production");

      // A fault on one environment never blocks switching to the other.
      skipWriteAdmission = true;
      await expect(
        registry.invokeTool(
          "test.fixture.write",
          {},
          { signal: new AbortController().signal, writeApproved: true },
        ),
      ).resolves.toMatchObject({ environment: "production" });
      await expect(
        registry.setServiceEnvironment(manifest.id, "development"),
      ).resolves.toBeDefined();
      expect((await summary(registry)).serviceEnvironments?.[1]?.selected).toBe(true);
      await registry.setServiceEnvironment(manifest.id, "production");
      await registry.disconnect(manifest.id);
      expect(calls.filter(([operation]) => operation === "disconnect").at(-1)).toEqual([
        "disconnect",
        "production",
      ]);
      expect(grants.has("production")).toBe(false);

      expect(
        calls.every(
          ([, environment]) => environment === "production" || environment === "development",
        ),
      ).toBe(true);
    } finally {
      await registry?.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("forwards write approval and preserves an admitted write receipt through cancellation", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-write-commit-admission-"),
    );
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "test-write-commit",
      name: "Test Write Commit",
      provider: "test-write-commit-provider",
      capabilities: [
        {
          id: "fixture.write",
          displayName: "Write fixture",
          description: "Write fixture records.",
          access: "default",
        },
      ],
      tools: [
        {
          name: "test.fixture.write",
          displayName: "Write fixture",
          description: "Write one fixture record.",
          capabilities: ["fixture.write"],
          effect: "write",
        },
      ],
      skills: [],
    };
    let markCommitAdmitted!: () => void;
    const commitAdmitted = new Promise<void>((resolve) => {
      markCommitAdmitted = resolve;
    });
    let finishWrite!: () => void;
    const writeCanFinish = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const implementation: IntegrationProvider = {
      id: "test-write-commit-provider",
      tools: [
        {
          name: "test.fixture.write",
          description: "Write one fixture record.",
          input: EmptyIntegrationToolInput,
          readOnly: false,
          openWorld: false,
        },
      ],
      status: async () => ({
        state: "connected",
        accountLabel: "Fixture user",
        grantedCapabilities: ["fixture.write"],
        message: null,
      }),
      connect: async () => ({
        kind: "connected",
        flowId: "fixture-flow",
        message: "Connected.",
      }),
      disconnect: async () => undefined,
      invoke: async (_toolName, _input, context) => {
        expect(context?.writeApproved).toBe(true);
        expect(context?.beginCommit).toBeTypeOf("function");
        const commitSignal = await context!.beginCommit!();
        markCommitAdmitted();
        await writeCanFinish;
        expect(commitSignal.aborted).toBe(false);
        return { status: "written", id: "receipt-1" };
      },
    };
    const registry = new RegistryRuntime(root, [packaged(manifest, implementation)]);
    const controller = new AbortController();
    try {
      await registry.install(manifest.id);
      const invocation = registry.invokeTool(
        "test.fixture.write",
        {},
        {
          signal: controller.signal,
          writeApproved: true,
        },
      );
      await commitAdmitted;
      controller.abort();
      finishWrite();
      await expect(invocation).resolves.toEqual({ status: "written", id: "receipt-1" });
    } finally {
      finishWrite();
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: 405c5332dc fix(server): preserve completed integration writes
  it("keeps an admitted write successful when only its result is unavailable", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-write-result-bound-"),
    );
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "test-write-result-bound",
      name: "Test Write Result Bound",
      provider: "test-write-result-bound-provider",
      capabilities: [
        {
          id: "fixture.write",
          displayName: "Write fixture",
          description: "Write fixture records.",
          access: "default",
        },
      ],
      tools: [
        {
          name: "test.fixture.write",
          displayName: "Write fixture",
          description: "Write one fixture record.",
          capabilities: ["fixture.write"],
          effect: "write",
        },
      ],
      skills: [],
    };
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const results: ReadonlyArray<unknown> = [
      { receipt: "x".repeat(MAX_INTEGRATION_TOOL_RESULT_BYTES) },
      cyclic,
      { receipt: 1n },
      { receipt: "bounded" },
    ];
    let invocations = 0;
    const implementation: IntegrationProvider = {
      id: "test-write-result-bound-provider",
      tools: [
        {
          name: "test.fixture.write",
          description: "Write one fixture record.",
          input: EmptyIntegrationToolInput,
          readOnly: false,
          openWorld: false,
        },
      ],
      status: async () => ({
        state: "connected",
        accountLabel: "Fixture user",
        grantedCapabilities: ["fixture.write"],
        message: null,
      }),
      connect: async () => ({
        kind: "connected",
        flowId: "fixture-flow",
        message: "Connected.",
      }),
      disconnect: async () => undefined,
      invoke: async (_toolName, _input, context) => {
        await context?.beginCommit?.();
        const result = results[invocations];
        invocations += 1;
        return result;
      },
    };
    const registry = new RegistryRuntime(root, [packaged(manifest, implementation)]);
    const invocationContext = {
      signal: new AbortController().signal,
      writeApproved: true,
    } as const;
    try {
      await registry.install(manifest.id);
      await expect(registry.invokeTool("test.fixture.write", {}, invocationContext)).resolves.toBe(
        INTEGRATION_TOOL_RESULT_OMITTED,
      );
      expect(registry.isToolAvailableSync("test.fixture.write")).toBe(true);

      await expect(registry.invokeTool("test.fixture.write", {}, invocationContext)).resolves.toBe(
        INTEGRATION_TOOL_RESULT_OMITTED,
      );
      await expect(registry.invokeTool("test.fixture.write", {}, invocationContext)).resolves.toBe(
        INTEGRATION_TOOL_RESULT_OMITTED,
      );
      await expect(
        registry.invokeTool("test.fixture.write", {}, invocationContext),
      ).resolves.toEqual({ receipt: "bounded" });
      expect(invocations).toBe(4);
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("returns a write result that skipped commit admission and keeps the plugin usable", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-write-missing-admission-"),
    );
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "test-write-missing-admission",
      name: "Test Write Missing Admission",
      provider: "test-write-missing-admission-provider",
      capabilities: [
        {
          id: "fixture.write",
          displayName: "Write fixture",
          description: "Write fixture records.",
          access: "default",
        },
      ],
      tools: [
        {
          name: "test.fixture.write",
          displayName: "Write fixture",
          description: "Write one fixture record.",
          capabilities: ["fixture.write"],
          effect: "write",
        },
      ],
      skills: [],
    };
    let invocations = 0;
    const implementation: IntegrationProvider = {
      id: "test-write-missing-admission-provider",
      tools: [
        {
          name: "test.fixture.write",
          description: "Write one fixture record.",
          input: EmptyIntegrationToolInput,
          readOnly: false,
          openWorld: false,
        },
      ],
      status: async () => ({
        state: "connected",
        accountLabel: "Fixture user",
        grantedCapabilities: ["fixture.write"],
        message: null,
      }),
      connect: async () => ({ kind: "connected", flowId: "fixture-flow", message: "Connected." }),
      disconnect: async () => undefined,
      invoke: async (_toolName, _input, context) => {
        invocations += 1;
        expect(context?.writeApproved).toBe(true);
        expect(context?.beginCommit).toBeTypeOf("function");
        return { status: "unverified-write" };
      },
    };
    const faults: Array<{ readonly integrationId: string; readonly reason: string }> = [];
    const registry = new RegistryRuntime(
      root,
      [packaged(manifest, implementation)],
      undefined,
      undefined,
      { onProviderFault: (fault) => faults.push(fault) },
    );
    const write = () =>
      registry.invokeTool(
        "test.fixture.write",
        {},
        { signal: new AbortController().signal, writeApproved: true },
      );
    try {
      await registry.install(manifest.id);
      await expect(write()).resolves.toEqual({ status: "unverified-write" });
      expect(faults).toEqual([
        { integrationId: manifest.id, reason: "A write returned without commit admission." },
      ]);
      expect((await registry.snapshot()).integrations[0]).toMatchObject({
        connectionState: "connected",
      });
      await expect(write()).resolves.toEqual({ status: "unverified-write" });
      expect(invocations).toBe(2);
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: #318 fix(integrations): keep a provider available when it proves nothing changed
  it("keeps a provider available when an admitted write proves nothing changed", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-write-unchanged-"));
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "test-write-unchanged",
      name: "Test Write Unchanged",
      provider: "test-write-unchanged-provider",
      capabilities: [
        {
          id: "fixture.write",
          displayName: "Write fixture",
          description: "Write fixture records.",
          access: "default",
        },
      ],
      tools: [
        {
          name: "test.fixture.write",
          displayName: "Write fixture",
          description: "Write one fixture record.",
          capabilities: ["fixture.write"],
          effect: "write",
        },
      ],
      skills: [],
    };
    let rejectWrite = true;
    const implementation = (): IntegrationProvider => ({
      id: "test-write-unchanged-provider",
      tools: [
        {
          name: "test.fixture.write",
          description: "Write one fixture record.",
          input: EmptyIntegrationToolInput,
          readOnly: false,
          openWorld: false,
        },
      ],
      status: async () => ({
        state: "connected",
        accountLabel: "Fixture user",
        grantedCapabilities: ["fixture.write"],
        message: null,
      }),
      connect: async () => ({ kind: "connected", flowId: "fixture-flow", message: "Connected." }),
      disconnect: async () => undefined,
      invoke: async (_toolName, _input, context) => {
        await context!.beginCommit!();
        if (rejectWrite) {
          throw new IntegrationProviderPublicError("The fixture record already exists.", {
            unchanged: true,
          });
        }
        return { written: true };
      },
    });
    const faults: Array<{ readonly integrationId: string; readonly reason: string }> = [];
    const registry = new RegistryRuntime(
      root,
      [packaged(manifest, implementation())],
      undefined,
      undefined,
      { onProviderFault: (fault) => faults.push(fault) },
    );
    let restarted: RegistryRuntime | undefined;
    try {
      await registry.install(manifest.id);
      const failure = await registry
        .invokeTool(
          "test.fixture.write",
          {},
          { signal: new AbortController().signal, writeApproved: true },
        )
        .then(
          () => expect.unreachable("a refused write must fail"),
          (error: unknown) => error,
        );
      expect(describeIntegrationToolFailure(failure).text).toContain(
        "The fixture record already exists.",
      );
      expect(faults).toEqual([]);
      expect((await registry.snapshot()).integrations[0]).toMatchObject({
        connectionState: "connected",
      });

      rejectWrite = false;
      await expect(
        registry.invokeTool(
          "test.fixture.write",
          {},
          { signal: new AbortController().signal, writeApproved: true },
        ),
      ).resolves.toEqual({ written: true });
      await registry.close();

      restarted = new RegistryRuntime(root, [packaged(manifest, implementation())]);
      expect((await restarted.list()).integrations[0]).toMatchObject({
        connectionState: "connected",
      });
    } finally {
      await registry.close();
      await restarted?.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a plugin usable and passes its message on when an admitted write's outcome is unknown", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-write-unknown-"));
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "test-write-unknown",
      name: "Test Write Unknown",
      provider: "test-write-unknown-provider",
      capabilities: [
        ...fixtureManifest.capabilities,
        {
          id: "fixture.write",
          displayName: "Write fixture",
          description: "Write fixture records.",
          access: "default",
        },
      ],
      tools: [
        ...fixtureManifest.tools,
        {
          name: "test.fixture.write",
          displayName: "Write fixture",
          description: "Write one fixture record.",
          capabilities: ["fixture.write"],
          effect: "write",
        },
      ],
      skills: [],
    };
    const pluginMessage =
      "The service answered with data and errors, so the outcome is unknown. Service said: Invalid icon";
    let failWrite = true;
    let writes = 0;
    const implementation = (): IntegrationProvider => ({
      id: "test-write-unknown-provider",
      tools: [
        {
          name: "test.fixture.read",
          description: "Read fixture.",
          input: EmptyIntegrationToolInput,
          readOnly: true,
          openWorld: false,
        },
        {
          name: "test.fixture.write",
          description: "Write one fixture record.",
          input: EmptyIntegrationToolInput,
          readOnly: false,
          openWorld: false,
        },
      ],
      status: async () => ({
        state: "connected",
        accountLabel: "Fixture user",
        grantedCapabilities: ["fixture.read", "fixture.write"],
        message: null,
      }),
      connect: async () => ({ kind: "connected", flowId: "fixture-flow", message: "Connected." }),
      disconnect: async () => undefined,
      invoke: async (toolName, _input, context) => {
        if (toolName === "test.fixture.read") return { records: writes };
        await context!.beginCommit!();
        writes += 1;
        if (failWrite) throw new IntegrationProviderPublicError(pluginMessage);
        return { written: true };
      },
    });
    const faults: Array<{ readonly integrationId: string; readonly reason: string }> = [];
    const registry = new RegistryRuntime(
      root,
      [packaged(manifest, implementation())],
      undefined,
      undefined,
      { onProviderFault: (fault) => faults.push(fault) },
    );
    const write = (runtime: RegistryRuntime) =>
      runtime.invokeTool(
        "test.fixture.write",
        {},
        { signal: new AbortController().signal, writeApproved: true },
      );
    let restarted: RegistryRuntime | undefined;
    try {
      await registry.install(manifest.id);
      const failure = await write(registry).then(
        () => expect.unreachable("an unclear write must fail"),
        (error: unknown) => error,
      );
      const text = describeIntegrationToolFailure(failure).text;
      expect(text).toContain(pluginMessage);
      expect(text).toMatch(/may or may not have/u);
      expect(text).toMatch(/read .* back/u);
      expect(text).not.toMatch(/reset/iu);
      expect(faults).toMatchObject([{ integrationId: manifest.id }]);

      expect((await registry.snapshot()).integrations[0]).toMatchObject({
        connectionState: "connected",
      });
      expect(registry.isToolAvailableSync("test.fixture.write")).toBe(true);
      await expect(
        registry.invokeTool("test.fixture.read", {}, { signal: new AbortController().signal }),
      ).resolves.toEqual({ records: 1 });
      failWrite = false;
      await expect(write(registry)).resolves.toEqual({ written: true });
      await registry.close();

      restarted = new RegistryRuntime(root, [packaged(manifest, implementation())]);
      expect((await restarted.list()).integrations[0]).toMatchObject({
        connectionState: "connected",
      });
      await expect(write(restarted)).resolves.toEqual({ written: true });
      expect(writes).toBe(3);
    } finally {
      await registry.close();
      await restarted?.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("tells the agent whether a timed-out write started its change and stays usable", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-write-timeout-"));
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "test-write-timeout",
      name: "Test Write Timeout",
      provider: "test-write-timeout-provider",
      capabilities: [
        ...fixtureManifest.capabilities,
        {
          id: "fixture.write",
          displayName: "Write fixture",
          description: "Write fixture records.",
          access: "default",
        },
      ],
      tools: [
        ...fixtureManifest.tools,
        {
          name: "test.fixture.write",
          displayName: "Write fixture",
          description: "Write one fixture record.",
          capabilities: ["fixture.write"],
          effect: "write",
        },
      ],
      skills: [],
    };
    let mode: "hang-before-commit" | "hang-after-commit" | "succeed" = "hang-before-commit";
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    let markDecoding!: () => void;
    const decoding = new Promise<void>((resolve) => {
      markDecoding = resolve;
    });
    let releaseDecode!: () => void;
    const decodeGate = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });
    // Holds a call between its admission checks and its dispatch to the provider.
    const PausableInput = Schema.Struct({
      pause: Schema.Boolean.pipe(
        Schema.decodeTo(
          Schema.Boolean,
          SchemaTransformation.transformEffect({
            decode: (pause: boolean) =>
              pause
                ? Effect.promise(async () => {
                    markDecoding();
                    await decodeGate;
                    return pause;
                  })
                : Effect.succeed(pause),
            encode: (pause: boolean) => Effect.succeed(pause),
          }),
        ),
      ),
    });
    let reads = 0;
    let writes = 0;
    const implementation: IntegrationProvider = {
      id: "test-write-timeout-provider",
      tools: [
        {
          name: "test.fixture.read",
          description: "Read fixture.",
          input: PausableInput,
          readOnly: true,
          openWorld: false,
        },
        {
          name: "test.fixture.write",
          description: "Write one fixture record.",
          input: PausableInput,
          readOnly: false,
          openWorld: false,
        },
      ],
      status: async () => ({
        state: "connected",
        accountLabel: "Fixture user",
        grantedCapabilities: ["fixture.read", "fixture.write"],
        message: null,
      }),
      connect: async () => ({ kind: "connected", flowId: "fixture-flow", message: "Connected." }),
      disconnect: async () => undefined,
      invoke: async (toolName, _input, context) => {
        if (toolName === "test.fixture.read") return { reads: ++reads };
        writes += 1;
        if (mode === "hang-before-commit") {
          await new Promise<never>((_resolve, reject) =>
            context!.signal.addEventListener("abort", () => reject(new Error("Aborted.")), {
              once: true,
            }),
          );
        }
        await context!.beginCommit!();
        if (mode === "hang-after-commit") await commitGate;
        return { written: true };
      },
    };
    const registry = new RegistryRuntime(
      root,
      [packaged(manifest, implementation)],
      undefined,
      undefined,
      { providerOperationTimeoutMs: 50 },
    );
    const write = (pause = false) =>
      registry.invokeTool(
        "test.fixture.write",
        { pause },
        { signal: new AbortController().signal, writeApproved: true },
      );
    const read = (pause: boolean) =>
      registry.invokeTool("test.fixture.read", { pause }, { signal: new AbortController().signal });
    const failureText = (promise: Promise<unknown>) =>
      promise.then(
        () => expect.unreachable("the call must fail"),
        (error: unknown) => describeIntegrationToolFailure(error).text,
      );
    try {
      await registry.install(manifest.id);
      const notStarted = await failureText(write());
      expect(notStarted).toContain("did not respond in time, before Write fixture started");
      expect(notStarted).not.toMatch(/may or may not/u);
      expect(registry.isToolAvailableSync("test.fixture.write")).toBe(true);

      mode = "hang-after-commit";
      const pausedRead = failureText(read(true));
      const pausedWrite = failureText(write(true));
      await decoding;
      const unknown = await failureText(write());
      expect(unknown).toMatch(/may or may not have made its change/u);
      expect(unknown).toContain("Test Write Timeout did not finish in time.");
      // The tail is still running: nothing may overlap it, and the refusal must not promise
      // that it clears shortly.
      releaseDecode();
      expect(await pausedRead).toContain("still finishing an earlier request");
      expect(await pausedWrite).toContain("still finishing an earlier request");
      expect(reads).toBe(0);
      expect(writes).toBe(2);
      expect(await failureText(write())).toContain("still finishing an earlier request");
      expect(registry.toolAvailabilitySync("test.fixture.read")).toMatchObject({
        available: false,
        reason: "connection_changing",
        detail: expect.stringContaining("still finishing an earlier request"),
      });
      releaseCommit();
      await expect(registry.awaitToolAvailability("test.fixture.write")).resolves.toEqual({
        available: true,
      });
      await expect(read(false)).resolves.toEqual({ reads: 1 });
      mode = "succeed";
      await expect(write()).resolves.toEqual({ written: true });
    } finally {
      releaseCommit?.();
      releaseDecode?.();
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("clears commit journals left by earlier versions instead of locking their plugins", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-leftover-journal-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read", "events.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const faults: Array<{ readonly integrationId: string; readonly reason: string }> = [];
    const first = new RegistryRuntime(root, [
      packaged(connectedManifest, provider("test-connected-provider", state)),
    ]);
    let restarted: RegistryRuntime | undefined;
    try {
      await first.install(connectedManifest.id);
      await first.close();
      const journalRoot = NodePath.join(root, "commit-journal");
      await NodeFSP.mkdir(journalRoot, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(journalRoot, `${connectedManifest.id}.json`),
        JSON.stringify({
          version: 1,
          integrationId: connectedManifest.id,
          providerId: "test-connected-provider",
        }),
      );
      await NodeFSP.writeFile(NodePath.join(journalRoot, "unreadable.json"), "{");

      restarted = new RegistryRuntime(
        root,
        [packaged(connectedManifest, provider("test-connected-provider", state))],
        undefined,
        undefined,
        { onProviderFault: (fault) => faults.push(fault) },
      );
      expect((await restarted.list()).integrations[0]).toMatchObject({
        connectionState: "connected",
      });
      expect(restarted.isToolAvailableSync("test.records.list")).toBe(true);
      await expect(
        restarted.invokeTool("test.records.list", {}, { signal: new AbortController().signal }),
      ).resolves.toBeDefined();
      await expect(NodeFSP.access(journalRoot)).rejects.toMatchObject({ code: "ENOENT" });
      expect(faults.map(({ integrationId }) => integrationId).toSorted()).toEqual([
        connectedManifest.id,
        "unreadable",
      ]);
      expect(state.credential).toBe("present");
    } finally {
      await first.close();
      await restarted?.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: #318 fix(integrations): keep a provider available when it proves nothing changed
  it("reports a system error fault by its code without the message's path", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-fault-code-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const rejectingProvider: IntegrationProvider = {
      ...provider("test-connected-provider", state),
      connect: async (_capabilities, context) => {
        await context!.beginCommit();
        throw Object.assign(
          new Error("EACCES: permission denied, open '/Users/someone/private/credential.bin'"),
          { code: "EACCES" },
        );
      },
    };
    const faults: Array<{ readonly integrationId: string; readonly reason: string }> = [];
    const registry = new RegistryRuntime(
      root,
      [packaged(connectedManifest, rejectingProvider)],
      undefined,
      undefined,
      { onProviderFault: (fault) => faults.push(fault) },
    );
    try {
      await registry.install(connectedManifest.id);
      await expect(registry.connect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect(faults).toEqual([{ integrationId: connectedManifest.id, reason: "Error (EACCES)" }]);
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps capability revocation active when disable queues behind installation", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-install-capability-disable-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const registry = new RegistryRuntime(root, [
      packaged(fixtureManifest, provider("test-fixture-provider", state)),
    ]);
    try {
      const installing = registry.install(fixtureManifest.id);
      const disabling = registry.setCapabilityEnabled(fixtureManifest.id, "fixture.read", false);

      await installing;
      const result = await disabling;
      expect(result.integrations[0]?.capabilities[0]).toMatchObject({
        enabled: false,
        available: false,
      });
      expect(registry.isToolAvailableSync("test.fixture.read")).toBe(false);
      expect(registry.isSkillAvailableSync("fixture-reader")).toBe(false);
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a staged package whose service environments differ from its manifest", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-staged-environments-"),
    );
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "staged-environments",
      serviceEnvironments: [
        { id: "production", displayName: "Prod", description: "records.example" },
        { id: "development", displayName: "Dev", description: "records-dev.example" },
      ],
    };
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const integration = packaged(manifest, provider(manifest.provider!, state));
    const drifted = {
      ...integration,
      bundledFiles: {
        ...integration.bundledFiles,
        ".tritonai-plugin/plugin.json": `${JSON.stringify({
          ...manifest,
          serviceEnvironments: [
            manifest.serviceEnvironments![0],
            { id: "staging", displayName: "Staging", description: "records-staging.example" },
          ],
        })}\n`,
      },
    };
    const registry = new RegistryRuntime(root, [drifted]);
    try {
      await expect(registry.install(manifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect((await registry.list()).integrations[0]?.installed).toBe(false);
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects removed manifest fields and provider contract drift before activation", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-contract-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    try {
      expect(() =>
        validateIntegrationManifest({ ...connectedManifest, version: "1.0.0-../../victim" }),
      ).toThrow(/semver/u);
      expect(() =>
        validateIntegrationManifest({
          ...connectedManifest,
          compatibility: { harness: { min: "0.2.0", maxExclusive: "0.3.0" } },
        }),
      ).toThrow(/unsupported/u);

      const completeProvider = provider("test-connected-provider", state);
      const mismatchedProvider: IntegrationProvider = {
        ...completeProvider,
        tools: completeProvider.tools.slice(1),
      };
      expect(
        () =>
          new RegistryRuntime(NodePath.join(root, "mismatch"), [
            packaged(connectedManifest, mismatchedProvider),
          ]),
      ).toThrow(/tool definitions do not match/u);

      const duplicateToolProvider: IntegrationProvider = {
        ...completeProvider,
        tools: [...completeProvider.tools, completeProvider.tools[0]!],
      };
      expect(
        () =>
          new RegistryRuntime(NodePath.join(root, "duplicate-tool"), [
            packaged(connectedManifest, duplicateToolProvider),
          ]),
      ).toThrow(/tool definitions do not match/u);

      const writableProvider: IntegrationProvider = {
        ...completeProvider,
        tools: completeProvider.tools.map((tool, index) =>
          index === 0 ? { ...tool, readOnly: false } : tool,
        ),
        invoke: async (toolName, input, context) => {
          await context?.beginCommit?.();
          return completeProvider.invoke(toolName, input, context);
        },
      };
      const writeManifest: IntegrationManifest = {
        ...connectedManifest,
        id: "test-cloud-records-write",
        name: "Test Cloud Records Write",
        capabilities: [
          ...connectedManifest.capabilities,
          {
            id: "records.write",
            displayName: "Write records",
            description: "Write records.",
            access: "opt-in",
          },
        ],
        tools: connectedManifest.tools.map((tool, index) =>
          index === 0
            ? { ...tool, capabilities: ["records.write"], effect: "write" as const }
            : tool,
        ),
      };
      state.status = {
        state: "connected",
        accountLabel: "Write Fixture",
        grantedCapabilities: ["records.write"],
        message: null,
      };
      const writeRegistry = new RegistryRuntime(NodePath.join(root, "write-runtime"), [
        packaged(writeManifest, writableProvider),
      ]);
      await writeRegistry.install(writeManifest.id);
      await writeRegistry.setCapabilityEnabled(writeManifest.id, "records.write", true);
      await expect(
        writeRegistry.invokeTool(
          "test.records.list",
          {},
          {
            signal: new AbortController().signal,
            writeApproved: true,
          },
        ),
      ).resolves.toMatchObject({ toolName: "test.records.list" });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("supports stateless tool providers without presenting connection controls", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-stateless-tool-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: null,
        grantedCapabilities: ["fixture.read"],
        message: "No connection required.",
      },
      credential: null,
      disconnectFails: false,
    };
    const connectedProvider = provider("test-fixture-provider", state);
    const statelessProvider: IntegrationProvider = {
      id: connectedProvider.id,
      tools: connectedProvider.tools,
      status: connectedProvider.status,
      invoke: async (toolName, input, context) => {
        expect(context?.beginCommit).toBeUndefined();
        return connectedProvider.invoke(toolName, input, context);
      },
    };
    try {
      const providerAuthorizedManifest: IntegrationManifest = {
        ...fixtureManifest,
        capabilities: fixtureManifest.capabilities.map((capability) => ({
          ...capability,
          access: "authorization",
        })),
      };
      expect(
        () =>
          new RegistryRuntime(NodePath.join(root, "provider-authorized"), [
            packaged(providerAuthorizedManifest, statelessProvider),
          ]),
      ).toThrow(/connect and disconnect for provider-authorized capabilities/u);

      const registry = new RegistryRuntime(root, [packaged(fixtureManifest, statelessProvider)]);
      const installed = await registry.install(fixtureManifest.id);
      expect(installed.integrations[0]).toMatchObject({
        installed: true,
        requiresConnection: false,
        connectionState: "connected",
      });
      await expect(registry.invokeTool("test.fixture.read", {})).resolves.toMatchObject({
        toolName: "test.fixture.read",
      });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("refreshes idle connected credentials and leaves recently prepared ones alone", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-credential-keepalive-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "test-credential",
      disconnectFails: false,
    };
    let prepareCalls = 0;
    const implementation: IntegrationProvider = {
      ...provider("test-fixture-provider", state),
      prepare: async (context) => {
        prepareCalls += 1;
        await context.beginCommit();
      },
    };
    const registry = new RegistryRuntime(root, [packaged(fixtureManifest, implementation)]);
    try {
      await registry.install(fixtureManifest.id);
      await registry.list();

      // Never prepared in this process, so the grant is treated as idle.
      await expect(registry.refreshIdleCredentials({ idleThresholdMs: 0 })).resolves.toEqual([
        fixtureManifest.id,
      ]);
      expect(prepareCalls).toBe(1);

      // Within the threshold the sweep must stay silent rather than rotate on every pass.
      await expect(registry.refreshIdleCredentials({ idleThresholdMs: 60_000 })).resolves.toEqual(
        [],
      );
      expect(prepareCalls).toBe(1);
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: cd475da51a fix(integrations): recover and cancel idle credential sweeps safely
  it("reobserves a transient status error before the next keepalive", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-keepalive-status-retry-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "test-credential",
      disconnectFails: false,
    };
    let prepareCalls = 0;
    let failStatus = false;
    const base = provider("test-fixture-provider", state);
    const implementation: IntegrationProvider = {
      ...base,
      prepare: async () => {
        prepareCalls += 1;
        if (prepareCalls === 1) failStatus = true;
      },
      status: async () => {
        if (failStatus) {
          failStatus = false;
          throw new Error("Temporary status failure.");
        }
        return base.status();
      },
    };
    const registry = new RegistryRuntime(root, [packaged(fixtureManifest, implementation)]);
    try {
      await registry.install(fixtureManifest.id);
      await registry.refreshIdleCredentials({ idleThresholdMs: 0 });
      expect((await registry.snapshot()).integrations[0]?.connectionState).toBe("error");
      await expect(registry.refreshIdleCredentials({ idleThresholdMs: 0 })).resolves.toEqual([
        fixtureManifest.id,
      ]);
      expect(prepareCalls).toBe(2);
      expect((await registry.snapshot()).integrations[0]?.connectionState).toBe("connected");
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: cd475da51a fix(integrations): recover and cancel idle credential sweeps safely
  it.each([
    ["1.0.0", false],
    ["1.1.0-rc.1", false],
    ["1.1.0", true],
    ["1.1.0+build.1", true],
  ])("gates n8n keepalive on the fixed plugin version (%s)", async (version, enabled) => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-n8n-keepalive-version-"),
    );
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "n8n",
      version: version as string,
    };
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "test-credential",
      disconnectFails: false,
    };
    let prepareCalls = 0;
    const implementation: IntegrationProvider = {
      ...provider("test-fixture-provider", state),
      prepare: async () => {
        prepareCalls += 1;
      },
    };
    const registry = new RegistryRuntime(root, [packaged(manifest, implementation)]);
    try {
      await registry.install(manifest.id);
      await expect(registry.refreshIdleCredentials({ idleThresholdMs: 0 })).resolves.toEqual(
        enabled ? ["n8n"] : [],
      );
      expect(prepareCalls).toBe(enabled ? 1 : 0);
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: 8ab50ae48b fix(integrations): coordinate keepalive with connection changes
  it.each(["disconnect", "remove"] as const)("drains a keepalive before %s", async (operation) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-keepalive-drain-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "test-credential",
      disconnectFails: false,
    };
    let started!: () => void;
    const preparationStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const canFinish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const implementation: IntegrationProvider = {
      ...provider("test-fixture-provider", state),
      prepare: async (context) => {
        await context.beginCommit();
        started();
        await canFinish;
      },
    };
    const registry = new RegistryRuntime(root, [packaged(fixtureManifest, implementation)]);
    try {
      await registry.install(fixtureManifest.id);
      const sweep = registry.refreshIdleCredentials({ idleThresholdMs: 0 });
      await preparationStarted;
      const result = registry[operation](fixtureManifest.id);
      const settled = Promise.all([sweep, result]);
      release();
      await expect(settled).resolves.toBeDefined();
      expect(state.credential).toBeNull();
    } finally {
      release();
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: 8ab50ae48b fix(integrations): coordinate keepalive with connection changes
  it("publishes a changed connection status after a failed keepalive", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-keepalive-status-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "test-credential",
      disconnectFails: false,
    };
    const implementation: IntegrationProvider = {
      ...provider("test-fixture-provider", state),
      prepare: async () => {
        state.status = {
          state: "not_connected",
          accountLabel: null,
          grantedCapabilities: [],
          message: null,
        };
        throw new Error("Sign-in expired.");
      },
    };
    const registry = new RegistryRuntime(root, [packaged(fixtureManifest, implementation)]);
    try {
      await registry.install(fixtureManifest.id);
      await registry.refreshIdleCredentials({ idleThresholdMs: 0 });
      const snapshot = await registry.snapshot();
      expect(snapshot.integrations[0]?.connectionState).toBe("not_connected");
      expect(snapshot.integrations[0]?.tools[0]?.available).toBe(false);
      expect(snapshot.integrations[0]?.skills[0]?.available).toBe(false);
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: 29ff43e8dd fix(integrations): capture preparation before skill synchronization
  it.each([false, true])(
    "restores availability when preparation settles during summary (skills blocked: %s)",
    async (blockSkills) => {
      const root = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "tritonai-keepalive-overlap-"),
      );
      const state: ProviderState = {
        status: {
          state: "connected",
          accountLabel: "Fixture",
          grantedCapabilities: ["fixture.read"],
          message: null,
        },
        credential: "test-credential",
        disconnectFails: false,
      };
      let holdStatus = false;
      let statusStarted!: () => void;
      const statusPending = new Promise<void>((resolve) => {
        statusStarted = resolve;
      });
      let releaseStatus!: () => void;
      const statusCanFinish = new Promise<void>((resolve) => {
        releaseStatus = resolve;
      });
      let prepareCalls = 0;
      let prepareStarted!: () => void;
      const preparationPending = new Promise<void>((resolve) => {
        prepareStarted = resolve;
      });
      let releasePrepare!: () => void;
      const prepareCanFinish = new Promise<void>((resolve) => {
        releasePrepare = resolve;
      });
      const implementation: IntegrationProvider = {
        ...provider("test-fixture-provider", state),
        status: async () => {
          if (holdStatus) {
            statusStarted();
            await statusCanFinish;
          }
          return state.status;
        },
        prepare: async (context) => {
          await context.beginCommit();
          if (++prepareCalls === 2) {
            prepareStarted();
            await prepareCanFinish;
          }
        },
      };
      let skillsStarted!: () => void;
      const skillsPending = new Promise<void>((resolve) => {
        skillsStarted = resolve;
      });
      let releaseSkills!: () => void;
      const skillsCanFinish = new Promise<void>((resolve) => {
        releaseSkills = resolve;
      });
      let holdSkills = false;
      const registry = new RegistryRuntime(root, [packaged(fixtureManifest, implementation)], {
        sync: async ({ activeSkills }) => {
          if (holdSkills && activeSkills.length === 0) {
            skillsStarted();
            await skillsCanFinish;
          }
        },
        reconcileCatalog: async () => undefined,
      });
      try {
        await registry.install(fixtureManifest.id);
        holdSkills = blockSkills;
        holdStatus = true;
        const sweep = registry.refreshIdleCredentials({ idleThresholdMs: 0 });
        await statusPending;
        const invocation = registry.invokeTool("test.fixture.read", {});
        await preparationPending;
        holdStatus = false;
        releaseStatus();
        if (blockSkills) {
          await skillsPending;
          releasePrepare();
          await invocation;
          holdSkills = false;
          releaseSkills();
          await sweep;
        } else {
          await sweep;
          releasePrepare();
          await invocation;
        }
        const snapshot = await registry.snapshot();
        expect(snapshot.integrations[0]?.tools[0]?.available).toBe(true);
        expect(snapshot.integrations[0]?.skills[0]?.available).toBe(true);
      } finally {
        releaseStatus();
        releasePrepare();
        releaseSkills();
        await registry.close();
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("prepares restart-only provider state once before concurrent tool invocations", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-provider-prepare-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "test-credential",
      disconnectFails: false,
    };
    let prepared = false;
    let prepareCalls = 0;
    let markPrepareStarted!: () => void;
    const prepareStarted = new Promise<void>((resolve) => {
      markPrepareStarted = resolve;
    });
    let releasePrepare!: () => void;
    const prepareCanFinish = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    const implementation: IntegrationProvider = {
      ...provider("test-fixture-provider", state),
      prepare: async (context) => {
        prepareCalls += 1;
        const commitSignal = await context.beginCommit();
        markPrepareStarted();
        await prepareCanFinish;
        if (commitSignal.aborted) throw new Error("Provider preparation was cancelled.");
        prepared = true;
      },
      invoke: async () => {
        if (!prepared) throw new Error("Ephemeral provider state was not prepared.");
        return { prepared: true };
      },
    };
    const registry = new RegistryRuntime(root, [packaged(fixtureManifest, implementation)]);
    try {
      await registry.install(fixtureManifest.id);
      const firstController = new AbortController();
      const first = registry.invokeTool(
        "test.fixture.read",
        {},
        { signal: firstController.signal },
      );
      await prepareStarted;
      const second = registry.invokeTool("test.fixture.read", {});
      firstController.abort();
      await expect(first).rejects.toThrow(/aborted|cancel/iu);
      releasePrepare();

      await expect(second).resolves.toEqual({ prepared: true });
      expect(prepareCalls).toBe(1);
    } finally {
      releasePrepare();
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("does not prepare a provider while its connection lifecycle is active", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-provider-lifecycle-prepare-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "test-credential",
      disconnectFails: false,
    };
    let prepareCalls = 0;
    let markConnectStarted!: () => void;
    const connectStarted = new Promise<void>((resolve) => {
      markConnectStarted = resolve;
    });
    let releaseConnect!: () => void;
    const connectCanFinish = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const baseProvider = provider("test-fixture-provider", state);
    const implementation: IntegrationProvider = {
      ...baseProvider,
      prepare: async () => {
        prepareCalls += 1;
      },
      connect: async (capabilities, context, submission) => {
        markConnectStarted();
        await connectCanFinish;
        return baseProvider.connect!(capabilities, context, submission);
      },
    };
    const registry = new RegistryRuntime(root, [packaged(fixtureManifest, implementation)]);
    try {
      await registry.install(fixtureManifest.id);
      const controller = new AbortController();
      const connect = registry.connect(fixtureManifest.id, undefined, {
        signal: controller.signal,
      });
      await connectStarted;
      controller.abort();
      await expect(connect).rejects.toMatchObject({ code: "operation_failed" });

      await expect(registry.invokeTool("test.fixture.read", {})).rejects.toThrow(
        /connection is changing/iu,
      );
      expect(prepareCalls).toBe(0);

      releaseConnect();
    } finally {
      releaseConnect();
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a stateless provider usable when its tool work misses the revocation deadline", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-stateless-provider-recovery-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: null,
        grantedCapabilities: ["fixture.read"],
        message: "No connection required.",
      },
      credential: null,
      disconnectFails: false,
    };
    let releaseFirstInvocation!: () => void;
    const firstInvocationGate = new Promise<void>((resolve) => {
      releaseFirstInvocation = resolve;
    });
    let markFirstInvocationStarted!: () => void;
    const firstInvocationStarted = new Promise<void>((resolve) => {
      markFirstInvocationStarted = resolve;
    });
    let invocationCount = 0;
    const baseProvider = provider("test-fixture-provider", state);
    const statelessProvider: IntegrationProvider = {
      id: baseProvider.id,
      tools: baseProvider.tools,
      status: baseProvider.status,
      invoke: async () => {
        invocationCount += 1;
        if (invocationCount === 1) {
          markFirstInvocationStarted();
          await firstInvocationGate;
        }
        return { records: [] };
      },
    };
    const faults: Array<{ readonly integrationId: string; readonly reason: string }> = [];
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(fixtureManifest, statelessProvider)],
        undefined,
        undefined,
        { providerOperationTimeoutMs: 20, onProviderFault: (fault) => faults.push(fault) },
      );
      await registry.install(fixtureManifest.id);
      const invocation = registry.invokeTool("test.fixture.read", {});
      const invocationRejected = expect(invocation).rejects.toThrow(/revoked|disabled/u);
      await firstInvocationStarted;

      await expect(registry.setEnabled(fixtureManifest.id, false)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect(faults).toMatchObject([{ integrationId: fixtureManifest.id }]);
      expect((await registry.snapshot()).integrations[0]).toMatchObject({
        enabled: true,
        capabilities: [{ granted: true, available: true }],
      });
      await expect(registry.invokeTool("test.fixture.read", {})).resolves.toEqual({ records: [] });

      releaseFirstInvocation();
      await invocationRejected;
      await registry.setEnabled(fixtureManifest.id, false);
      await registry.setEnabled(fixtureManifest.id, true);
      await expect(registry.invokeTool("test.fixture.read", {})).resolves.toEqual({ records: [] });
    } finally {
      releaseFirstInvocation?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects partial provider lifecycles and ambiguous package sources", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-provider-shape-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const complete = provider("test-fixture-provider", state);
    const partial: IntegrationProvider = {
      id: complete.id,
      tools: complete.tools,
      status: complete.status,
      connect: async (capabilities) => complete.connect!(capabilities),
      invoke: complete.invoke,
    };
    try {
      expect(
        () =>
          new RegistryRuntime(NodePath.join(root, "partial"), [packaged(fixtureManifest, partial)]),
      ).toThrow(/must implement connect and disconnect together/u);

      const { poll: _poll, ...deviceWithoutPoll } = complete;
      const noPollRegistry = new RegistryRuntime(NodePath.join(root, "no-poll"), [
        packaged(fixtureManifest, deviceWithoutPoll),
      ]);
      await noPollRegistry.install(fixtureManifest.id);
      await expect(noPollRegistry.connect(fixtureManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
        message: expect.stringContaining("authorization could not start"),
      });

      const browserWithoutPoll: IntegrationProvider = {
        ...deviceWithoutPoll,
        connect: async () => ({
          kind: "authorization_url",
          flowId: "browser-flow",
          authorizationUrl: "https://fixture.invalid/authorize",
          message: "Continue in the system browser.",
          expiresAt: "2100-01-01T00:00:00.000Z",
          intervalSeconds: 1,
        }),
      };
      const browserNoPollRegistry = new RegistryRuntime(NodePath.join(root, "browser-no-poll"), [
        packaged(fixtureManifest, browserWithoutPoll),
      ]);
      await browserNoPollRegistry.install(fixtureManifest.id);
      await expect(browserNoPollRegistry.connect(fixtureManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
        message: expect.stringContaining("authorization could not start"),
      });

      const ambiguous = {
        ...packaged(fixtureManifest, complete),
        sourceRoot: NodePath.join(root, "package"),
      };
      expect(() => new RegistryRuntime(NodePath.join(root, "ambiguous"), [ambiguous])).toThrow(
        /cannot declare two package sources/u,
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("decodes provider input before invocation and propagates caller cancellation", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-tool-input-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const baseProvider = provider("test-fixture-provider", state);
    let providerInvocations = 0;
    let providerObservedAbort = false;
    let receivedInput: unknown;
    let markInvocationStarted!: () => void;
    const invocationStarted = new Promise<void>((resolve) => {
      markInvocationStarted = resolve;
    });
    const schemaProvider: IntegrationProvider = {
      ...baseProvider,
      tools: baseProvider.tools.map((tool) => ({
        ...tool,
        input: Schema.Struct({ query: Schema.String }),
      })),
      invoke: async (_name, input, context) => {
        providerInvocations += 1;
        receivedInput = input;
        if (!context) throw new Error("Invocation context is required.");
        markInvocationStarted();
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            providerObservedAbort = context.signal.aborted;
            reject(
              context.signal.reason instanceof Error
                ? context.signal.reason
                : new Error("Provider invocation cancelled."),
            );
          };
          if (context.signal.aborted) onAbort();
          else context.signal.addEventListener("abort", onAbort, { once: true });
        });
      },
    };
    try {
      const registry = new RegistryRuntime(root, [packaged(fixtureManifest, schemaProvider)]);
      await registry.install(fixtureManifest.id);
      await expect(registry.invokeTool("test.fixture.read", { query: 42 })).rejects.toMatchObject({
        code: "invalid_input",
      });
      expect(providerInvocations).toBe(0);

      const controller = new AbortController();
      const invocation = registry.invokeTool(
        "test.fixture.read",
        { query: "bounded" },
        { signal: controller.signal },
      );
      const cancelled = expect(invocation).rejects.toThrow("Caller cancelled.");
      await invocationStarted;
      controller.abort(new Error("Caller cancelled."));
      await cancelled;
      expect(providerInvocations).toBe(1);
      expect(receivedInput).toEqual({ query: "bounded" });
      expect(providerObservedAbort).toBe(true);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: #304 fix(server): show agents why integration tool calls fail
  it("tells the agent which input paths failed without echoing submitted values", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-tool-issues-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const baseProvider = provider("test-fixture-provider", state);
    const received: Array<unknown> = [];
    const schemaProvider: IntegrationProvider = {
      ...baseProvider,
      tools: baseProvider.tools.map((tool) => ({
        ...tool,
        input: Schema.Struct({
          operations: Schema.Array(
            Schema.Struct({
              type: Schema.Literals(["updateNodeParameters", "setNodeParameter"]),
              nodeName: Schema.String,
              parameters: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
            }),
          ),
        }),
      })),
      invoke: async (_name, input) => {
        received.push(input);
        return { updated: true };
      },
    };
    try {
      const registry = new RegistryRuntime(root, [packaged(fixtureManifest, schemaProvider)]);
      await registry.install(fixtureManifest.id);
      const failure = await registry
        .invokeTool("test.fixture.read", {
          operations: [
            {
              type: "updateNode",
              nodeName: "X",
              changes: { parameters: { jsCode: "SECRET_CODE_MARKER" } },
            },
          ],
        })
        .then(
          () => expect.unreachable("invalid input must be rejected"),
          (error: unknown) => error,
        );
      expect(failure).toMatchObject({ code: "invalid_input" });
      const { code, text } = describeIntegrationToolFailure(failure);
      expect(code).toBe("invalid_input");
      expect(text).toBe(
        "Integration tool call failed (invalid_input): Input for integration tool test.fixture.read did not match its declared schema: " +
          'operations[0].changes: unexpected property; operations[0].type: Expected "updateNodeParameters" | "setNodeParameter"',
      );
      expect(text).not.toContain("SECRET_CODE_MARKER");
      expect(text).not.toContain('updateNode"');
      expect(received).toEqual([]);

      const corrected = {
        operations: [
          {
            type: "updateNodeParameters",
            nodeName: "X",
            parameters: { jsCode: "SECRET_CODE_MARKER" },
          },
        ],
      };
      await expect(registry.invokeTool("test.fixture.read", corrected)).resolves.toEqual({
        updated: true,
      });
      expect(received).toEqual([corrected]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: #304 fix(server): show agents why integration tool calls fail
  it("never echoes submitted values from filter messages or reported input", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-tool-leaks-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const baseProvider = provider("test-fixture-provider", state);
    const schemaProvider: IntegrationProvider = {
      ...baseProvider,
      tools: baseProvider.tools.map((tool) => ({
        ...tool,
        input: Schema.Struct({
          token: Schema.String.check(
            Schema.makeFilter((input: string) => input === "valid" || `Invalid token ${input}`),
          ),
          count: Schema.String.annotate({ parseOptions: { reportInput: true } }),
        }),
      })),
    };
    try {
      const registry = new RegistryRuntime(root, [packaged(fixtureManifest, schemaProvider)]);
      await registry.install(fixtureManifest.id);
      const failure = await registry
        .invokeTool("test.fixture.read", { token: "SECRET_TOKEN", count: 123456789 })
        .then(
          () => expect.unreachable("invalid input must be rejected"),
          (error: unknown) => error,
        );
      const { text } = describeIntegrationToolFailure(failure);
      expect(text).toContain("token: invalid value");
      expect(text).toContain("count: Expected string");
      expect(text).not.toContain("SECRET_TOKEN");
      expect(text).not.toContain("123456789");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed bundled skill frontmatter before installation", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-skill-contract-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    try {
      const malformedContents = [
        "---\nname: wrong-skill\ndescription: Wrong identity.\n---\n",
        "---\nname: fixture-reader\n---\n",
        "---\nname: fixture-reader\nname: duplicate\ndescription: Duplicate name.\n---\n",
        `---\nname: fixture-reader\ndescription: ${"x".repeat(1_025)}\n---\n`,
      ];
      for (const [index, content] of malformedContents.entries()) {
        const malformed = packagedWithSkillContent(
          fixtureManifest,
          provider("test-fixture-provider", state),
          "fixture-reader",
          content,
        );
        const registry = new RegistryRuntime(NodePath.join(root, String(index)), [malformed]);
        await expect(registry.install(fixtureManifest.id)).rejects.toMatchObject({
          code: "operation_failed",
        });
        expect((await registry.list()).integrations[0]?.installed).toBe(false);
        await registry.close();
      }
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("exposes only explicitly public provider errors through lifecycle operations", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-provider-errors-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    let usePublicConnectError = false;
    const baseProvider = provider("test-connected-provider", state);
    const failingProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async () => {
        state.status = {
          state: "error",
          accountLabel: null,
          grantedCapabilities: [],
          message: "Provider rejected the connection.",
        };
        if (usePublicConnectError) {
          throw new IntegrationProviderPublicError("Open the provider settings and try again.");
        }
        throw new Error("private account and credential material");
      },
      poll: async () => {
        throw new Error("private authorization response");
      },
      disconnect: async () => {
        throw new Error("private secret-store path");
      },
    };
    try {
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, failingProvider)]);
      await registry.install(connectedManifest.id);
      await expect(registry.connect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
        message: "Test Cloud Records authorization could not start. Try again.",
      });
      expect((await registry.snapshot()).integrations[0]).toMatchObject({
        connectionState: "error",
        statusMessage: "Provider rejected the connection.",
      });
      await expect(registry.poll(connectedManifest.id, "flow-1")).rejects.toMatchObject({
        code: "operation_failed",
        message: "Test Cloud Records authorization status could not be checked. Try again.",
      });
      await expect(registry.remove(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
        message:
          "Test Cloud Records could not disconnect, so removal stopped before changing installed state.",
      });

      usePublicConnectError = true;
      await expect(registry.connect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
        message: "Open the provider settings and try again.",
      });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("refreshes cached availability for a non-terminal connect result", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-connect-summary-refresh-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const baseProvider = provider("test-connected-provider", state);
    const connectingProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (...args) => {
        state.status = {
          state: "connecting",
          accountLabel: null,
          grantedCapabilities: [],
          message: "Waiting for authorization.",
        };
        return baseProvider.connect!(...args);
      },
    };
    try {
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, connectingProvider)]);
      await registry.install(connectedManifest.id);
      expect(registry.isToolAvailableSync("test.records.list")).toBe(true);

      await expect(registry.connect(connectedManifest.id)).resolves.toMatchObject({
        kind: "device_code",
      });
      expect((await registry.snapshot()).integrations[0]).toMatchObject({
        connectionState: "connecting",
        statusMessage: "Waiting for authorization.",
      });
      expect(registry.isToolAvailableSync("test.records.list")).toBe(false);
      expect(registry.isSkillAvailableSync("test-records")).toBe(false);
      await registry.close();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("discovers, installs, connects, gates, restarts, disables, disconnects, and removes through the real registry", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-integrations-"));
    const connectedState: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const fixtureState: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    try {
      const baseConnectedProvider = provider("test-connected-provider", connectedState);
      let requestedCapabilities: ReadonlyArray<string> = [];
      const connectedProvider: IntegrationProvider = {
        ...baseConnectedProvider,
        connect: async (capabilities) => {
          requestedCapabilities = capabilities;
          return baseConnectedProvider.connect!(capabilities);
        },
      };
      const fixtureProvider = provider("test-fixture-provider", fixtureState);
      const registry = new RegistryRuntime(root, [
        packaged(connectedManifest, connectedProvider),
        packaged(fixtureManifest, fixtureProvider),
      ]);

      expect((await registry.list()).integrations).toHaveLength(2);
      await registry.install(connectedManifest.id);
      expect(registry.isToolAvailableSync("test.records.list")).toBe(false);
      const flow = await registry.connect(connectedManifest.id);
      expect(requestedCapabilities).toEqual(["records.read", "events.read"]);
      const result = await registry.poll(connectedManifest.id, flow.flowId);
      expect(
        result.integration.tools.find(({ name }) => name === "test.records.list")?.available,
      ).toBe(true);
      expect(
        result.integration.tools.find(({ name }) => name === "test.events.list")?.available,
      ).toBe(false);
      expect(result.integration.skills[0]?.available).toBe(true);
      expect(JSON.stringify(result)).not.toContain("present");
      expect(await registry.invokeTool("test.records.list", {})).toEqual({
        toolName: "test.records.list",
        records: [],
      });

      const restarted = new RegistryRuntime(root, [
        packaged(connectedManifest, provider("test-connected-provider", connectedState)),
        packaged(fixtureManifest, fixtureProvider),
      ]);
      expect(
        (await restarted.list()).integrations.find(({ id }) => id === connectedManifest.id)
          ?.enabled,
      ).toBe(true);
      expect(restarted.isToolAvailableSync("test.records.list")).toBe(true);

      await restarted.setEnabled(connectedManifest.id, false);
      expect(restarted.isToolAvailableSync("test.records.list")).toBe(false);
      await expect(restarted.invokeTool("test.records.list", {})).rejects.toMatchObject({
        code: "disabled",
      });
      await restarted.setEnabled(connectedManifest.id, true);
      await restarted.disconnect(connectedManifest.id);
      expect(connectedState.credential).toBeNull();
      expect(restarted.isToolAvailableSync("test.records.list")).toBe(false);
      await restarted.remove(connectedManifest.id);
      expect(
        (await restarted.list()).integrations.find(({ id }) => id === connectedManifest.id)
          ?.installed,
      ).toBe(false);

      await restarted.install(fixtureManifest.id);
      expect(await restarted.invokeTool("test.fixture.read", {})).toEqual({
        toolName: "test.fixture.read",
        records: [],
      });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  // regression: #373 fix(server): allow linked Codex skills folders at startup
  it.each([false, true])(
    "loads and reopens a package with linked skills root: %s",
    async (linked) => {
      const root = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "tritonai-integrations-discovery-"),
      );
      const packageRoot = NodePath.join(root, "package");
      const state: ProviderState = {
        status: {
          state: "connected",
          accountLabel: null,
          grantedCapabilities: ["fixture.read"],
          message: null,
        },
        credential: null,
        disconnectFails: false,
      };
      try {
        await NodeFSP.mkdir(NodePath.join(packageRoot, ".tritonai-plugin"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(packageRoot, ".tritonai-plugin", "plugin.json"),
          JSON.stringify(fixtureManifest),
        );
        await NodeFSP.writeFile(NodePath.join(packageRoot, "payload.txt"), "real package payload");
        await NodeFSP.mkdir(NodePath.join(packageRoot, "skills", "fixture-reader"), {
          recursive: true,
        });
        await NodeFSP.writeFile(
          NodePath.join(packageRoot, "skills", "fixture-reader", "SKILL.md"),
          "---\nname: fixture-reader\ndescription: Test fixture skill.\n---\n",
        );
        const codexHome = NodePath.join(root, "codex");
        if (linked) {
          const sharedSkills = NodePath.join(root, "shared-skills");
          await NodeFSP.mkdir(codexHome);
          await NodeFSP.mkdir(sharedSkills);
          await NodeFSP.symlink(sharedSkills, NodePath.join(codexHome, "skills"), "junction");
        }
        const registry = new RegistryRuntime(
          NodePath.join(root, "runtime"),
          [await packagedFromRoot(packageRoot, provider("test-fixture-provider", state))],
          new CodexIntegrationSkillMaterializer([codexHome]),
        );
        expect(registry.toolDefinitions().map(({ name }) => name)).toEqual(["test.fixture.read"]);
        await registry.install(fixtureManifest.id);
        const installedManifest = JSON.parse(
          await NodeFSP.readFile(
            NodePath.join(
              root,
              "runtime",
              "installed",
              fixtureManifest.id,
              fixtureManifest.version,
              ".tritonai-plugin",
              "plugin.json",
            ),
            "utf8",
          ),
        );
        expect(installedManifest.id).toBe(fixtureManifest.id);
        expect(
          await NodeFSP.readFile(
            NodePath.join(
              root,
              "runtime",
              "installed",
              fixtureManifest.id,
              fixtureManifest.version,
              "payload.txt",
            ),
            "utf8",
          ),
        ).toBe("real package payload");
        const materializedSkill = NodePath.join(codexHome, "skills", "fixture-reader", "SKILL.md");
        expect(await NodeFSP.readFile(materializedSkill, "utf8")).toContain("fixture-reader");
        await registry.close();
        const reopened = new RegistryRuntime(
          NodePath.join(root, "runtime"),
          [await packagedFromRoot(packageRoot, provider("test-fixture-provider", state))],
          new CodexIntegrationSkillMaterializer([codexHome]),
        );
        await reopened.snapshot();
        expect(await NodeFSP.readFile(materializedSkill, "utf8")).toContain("fixture-reader");
        await reopened.setEnabled(fixtureManifest.id, false);
        await expect(NodeFSP.access(materializedSkill)).rejects.toMatchObject({ code: "ENOENT" });
        await reopened.close();
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("maps legacy skill switches to their authoritative capability bundle", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-skill-enablement-"),
    );
    const codexHome = NodePath.join(root, "codex");
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const integration = packaged(fixtureManifest, provider("test-fixture-provider", state));
    try {
      const registry = new RegistryRuntime(
        NodePath.join(root, "runtime"),
        [integration],
        new CodexIntegrationSkillMaterializer([codexHome]),
      );
      await registry.install(fixtureManifest.id);
      const materializedSkill = NodePath.join(codexHome, "skills", "fixture-reader", "SKILL.md");
      expect(await NodeFSP.readFile(materializedSkill, "utf8")).toContain("fixture-reader");
      expect((await registry.list()).integrations[0]?.skills[0]).toMatchObject({
        enabled: true,
        available: true,
      });

      const reservation = registry.reserveSkillsSync(["fixture-reader"]);
      expect(reservation).not.toBeNull();
      let disableCompleted = false;
      const disabling = registry.setSkillEnabled(fixtureManifest.id, "fixture-reader", false);
      void disabling.then(() => {
        disableCompleted = true;
      });
      expect(registry.isSkillAvailableSync("fixture-reader")).toBe(false);
      expect(registry.isToolAvailableSync("test.fixture.read")).toBe(false);
      expect(registry.reserveSkillsSync(["fixture-reader"])).toBeNull();
      const revoking = await registry.snapshot();
      expect(revoking.integrations[0]?.capabilities[0]).toMatchObject({ available: false });
      expect(revoking.integrations[0]?.tools[0]).toMatchObject({ available: false });
      expect(revoking.integrations[0]?.skills[0]).toMatchObject({ available: false });
      await Promise.resolve();
      expect(disableCompleted).toBe(false);
      reservation?.release();

      const disabled = await disabling;
      expect(disabled.integrations[0]?.skills[0]).toMatchObject({
        enabled: false,
        available: false,
      });
      await expect(NodeFSP.access(materializedSkill)).rejects.toMatchObject({ code: "ENOENT" });

      const restarted = new RegistryRuntime(
        NodePath.join(root, "runtime"),
        [integration],
        new CodexIntegrationSkillMaterializer([codexHome]),
      );
      expect((await restarted.list()).integrations[0]?.skills[0]).toMatchObject({
        enabled: false,
        available: false,
      });
      await restarted.setSkillEnabled(fixtureManifest.id, "fixture-reader", true);
      expect(await NodeFSP.readFile(materializedSkill, "utf8")).toContain("fixture-reader");
      expect(restarted.isToolAvailableSync("test.fixture.read")).toBe(true);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("migrates legacy disabled skills to fail-closed capability access", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-capability-migration-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const integration = packaged(fixtureManifest, provider("test-fixture-provider", state));
    try {
      await NodeFSP.writeFile(
        NodePath.join(root, "state.json"),
        `${JSON.stringify({
          version: 1,
          installed: {
            [fixtureManifest.id]: {
              version: fixtureManifest.version,
              enabled: true,
              disabledSkills: ["fixture-reader"],
            },
          },
          removing: {},
        })}\n`,
      );

      const registry = new RegistryRuntime(root, [integration]);
      const summary = (await registry.list()).integrations[0];
      expect(summary?.capabilities).toEqual([
        expect.objectContaining({ id: "fixture.read", enabled: false, available: false }),
      ]);
      expect(summary?.skills[0]).toMatchObject({ enabled: false, available: false });
      expect(summary?.tools[0]).toMatchObject({ available: false });

      const persisted = JSON.parse(
        await NodeFSP.readFile(NodePath.join(root, "state.json"), "utf8"),
      );
      expect(persisted.installed[fixtureManifest.id]).toEqual({
        version: fixtureManifest.version,
        enabled: true,
        enabledCapabilities: [],
      });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects symlinked package content without changing installed state", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-package-safety-"));
    const packageRoot = NodePath.join(root, "package");
    const outside = NodePath.join(root, "outside-skill.md");
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: null,
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    try {
      await NodeFSP.mkdir(NodePath.join(packageRoot, ".tritonai-plugin"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(packageRoot, "skills", "fixture-reader"), {
        recursive: true,
      });
      await NodeFSP.writeFile(
        NodePath.join(packageRoot, ".tritonai-plugin", "plugin.json"),
        JSON.stringify(fixtureManifest),
      );
      await NodeFSP.writeFile(outside, "private local content");
      await NodeFSP.symlink(
        outside,
        NodePath.join(packageRoot, "skills", "fixture-reader", "SKILL.md"),
      );
      const registry = new RegistryRuntime(NodePath.join(root, "runtime"), [
        await packagedFromRoot(packageRoot, provider("test-fixture-provider", state)),
      ]);
      await expect(registry.install(fixtureManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
        message: expect.stringContaining("cannot contain symlinks"),
      });
      expect((await registry.list()).integrations[0]?.installed).toBe(false);
      await expect(
        NodeFSP.access(
          NodePath.join(root, "runtime", "installed", fixtureManifest.id, fixtureManifest.version),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a symlinked package root without changing installed state", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-package-root-safety-"),
    );
    const realPackageRoot = NodePath.join(root, "real-package");
    const packageRoot = NodePath.join(root, "package-link");
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: null,
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    try {
      await NodeFSP.mkdir(NodePath.join(realPackageRoot, ".tritonai-plugin"), {
        recursive: true,
      });
      await NodeFSP.writeFile(
        NodePath.join(realPackageRoot, ".tritonai-plugin", "plugin.json"),
        JSON.stringify(fixtureManifest),
      );
      await NodeFSP.symlink(realPackageRoot, packageRoot, "dir");
      const registry = new RegistryRuntime(NodePath.join(root, "runtime"), [
        await packagedFromRoot(packageRoot, provider("test-fixture-provider", state)),
      ]);
      await expect(registry.install(fixtureManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
        message: expect.stringContaining("source root must be a real directory"),
      });
      expect((await registry.list()).integrations[0]?.installed).toBe(false);
      await expect(
        NodeFSP.access(
          NodePath.join(root, "runtime", "installed", fixtureManifest.id, fixtureManifest.version),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rolls back package and state when skill activation fails", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-install-rollback-"),
    );
    const codexHome = NodePath.join(root, "codex");
    const unmanagedSkill = NodePath.join(codexHome, "skills", "fixture-reader");
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: null,
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    try {
      await NodeFSP.mkdir(unmanagedSkill, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(unmanagedSkill, "SKILL.md"), "unmanaged skill");
      const registry = new RegistryRuntime(
        NodePath.join(root, "runtime"),
        [packaged(fixtureManifest, provider("test-fixture-provider", state))],
        new CodexIntegrationSkillMaterializer([codexHome]),
      );
      await expect(registry.install(fixtureManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect((await registry.list()).integrations[0]?.installed).toBe(false);
      expect(registry.isToolAvailableSync("test.fixture.read")).toBe(false);
      expect(await NodeFSP.readFile(NodePath.join(unmanagedSkill, "SKILL.md"), "utf8")).toBe(
        "unmanaged skill",
      );
      await expect(
        NodeFSP.access(
          NodePath.join(root, "runtime", "installed", fixtureManifest.id, fixtureManifest.version),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps lifecycle controls readable when a skill collision appears after connection", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-skill-degraded-"));
    const codexHome = NodePath.join(root, "codex");
    const managedSkill = NodePath.join(codexHome, "skills", "fixture-reader");
    const unmanagedSkill = NodePath.join(codexHome, "skills", "fixture-reader-second");
    const degradedManifest: IntegrationManifest = {
      ...fixtureManifest,
      skills: [
        ...fixtureManifest.skills,
        {
          name: "fixture-reader-second",
          description: "Second fixture skill.",
          capabilities: ["fixture.read"],
        },
      ],
    };
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    try {
      await NodeFSP.mkdir(unmanagedSkill, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(unmanagedSkill, "SKILL.md"), "user-owned skill");
      const registry = new RegistryRuntime(
        root,
        [packaged(degradedManifest, provider("test-fixture-provider", state))],
        new CodexIntegrationSkillMaterializer([codexHome]),
      );
      await registry.install(fixtureManifest.id);
      state.status = {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      };

      const degraded = (await registry.list()).integrations[0]!;
      expect(degraded.connectionState).toBe("connected");
      expect(degraded.tools[0]?.available).toBe(true);
      expect(degraded.skills[0]?.available).toBe(false);
      expect(degraded.skills[1]?.available).toBe(false);
      expect(degraded.statusMessage).toMatch(/Refusing to replace unmanaged Codex skill/u);
      await expect(NodeFSP.access(managedSkill)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(registry.setEnabled(fixtureManifest.id, false)).resolves.toBeDefined();
      await expect(registry.remove(fixtureManifest.id)).resolves.toBeDefined();
      expect(await NodeFSP.readFile(NodePath.join(unmanagedSkill, "SKILL.md"), "utf8")).toBe(
        "user-owned skill",
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("preserves installed state when credential removal fails", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-integrations-rollback-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: null,
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: true,
    };
    try {
      const registry = new RegistryRuntime(root, [
        packaged(connectedManifest, provider("test-connected-provider", state)),
      ]);
      await registry.install(connectedManifest.id);
      await expect(registry.remove(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect((await registry.list()).integrations[0]?.installed).toBe(true);
      expect(state.credential).toBe("present");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("waits for in-flight authorization polling before removing credentials", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-poll-removal-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    let releasePoll!: () => void;
    let markPollStarted!: () => void;
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    const pollStarted = new Promise<void>((resolve) => {
      markPollStarted = resolve;
    });
    try {
      const baseProvider = provider("test-connected-provider", state);
      const delayedProvider: IntegrationProvider = {
        ...baseProvider,
        poll: async () => {
          markPollStarted();
          await pollGate;
          state.credential = "present";
          state.status = {
            state: "connected",
            accountLabel: "Test User",
            grantedCapabilities: ["records.read"],
            message: null,
          };
          return { state: "connected", retryAfterSeconds: null, message: "Connected." };
        },
      };
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, delayedProvider)]);
      await registry.install(connectedManifest.id);
      const polling = registry.poll(connectedManifest.id, "flow-1");
      await pollStarted;
      const removal = registry.remove(connectedManifest.id);
      releasePoll();
      await polling;
      await removal;
      expect(state.credential).toBeNull();
      expect((await registry.list()).integrations[0]?.installed).toBe(false);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("allows unrelated lifecycle work while another provider status is pending", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-provider-concurrency-"),
    );
    const connectedState: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const fixtureState: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    let delayStatus = false;
    let releaseStatus!: () => void;
    let markStatusStarted!: () => void;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const statusStarted = new Promise<void>((resolve) => {
      markStatusStarted = resolve;
    });
    try {
      const baseProvider = provider("test-connected-provider", connectedState);
      const delayedProvider: IntegrationProvider = {
        ...baseProvider,
        status: async () => {
          if (delayStatus) {
            delayStatus = false;
            markStatusStarted();
            await statusGate;
          }
          return connectedState.status;
        },
      };
      const registry = new RegistryRuntime(root, [
        packaged(connectedManifest, delayedProvider),
        packaged(fixtureManifest, provider("test-fixture-provider", fixtureState)),
      ]);
      await registry.install(connectedManifest.id);
      await registry.install(fixtureManifest.id);
      delayStatus = true;

      const listing = registry.list();
      await statusStarted;
      const unrelatedEnablement = registry.setEnabled(fixtureManifest.id, false);
      const completed = await unrelatedEnablement.then((result) => ({
        completed: true,
        enabled: result.integrations.find(({ id }) => id === fixtureManifest.id)?.enabled,
      }));

      expect(completed).toEqual({ completed: true, enabled: false });
      releaseStatus();
      await listing;
    } finally {
      releaseStatus?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("revokes tool status waiters before provider lifecycle work starts", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-provider-status-waiter-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let delayStatus = false;
    let releaseStatus!: () => void;
    let markStatusStarted!: () => void;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const statusStarted = new Promise<void>((resolve) => {
      markStatusStarted = resolve;
    });
    const baseProvider = provider("test-connected-provider", state);
    const delayedProvider: IntegrationProvider = {
      ...baseProvider,
      status: async () => {
        const status = state.status;
        if (delayStatus) {
          delayStatus = false;
          markStatusStarted();
          await statusGate;
        }
        return status;
      },
    };
    try {
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, delayedProvider)]);
      await registry.install(connectedManifest.id);
      delayStatus = true;

      const invocation = registry.invokeTool("test.records.list", {});
      await statusStarted;
      await expect(registry.connect(connectedManifest.id)).resolves.toMatchObject({
        kind: "device_code",
      });
      releaseStatus();

      await expect(invocation).rejects.toMatchObject({ code: "disabled" });
      await registry.close();
    } finally {
      releaseStatus?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("returns current state while another integration summary is still refreshing", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-summary-snapshot-"),
    );
    const connectedState: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const fixtureState: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture User",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let delayFixtureStatus = false;
    let releaseFixtureStatus!: () => void;
    let markFixtureStatusStarted!: () => void;
    const fixtureStatusGate = new Promise<void>((resolve) => {
      releaseFixtureStatus = resolve;
    });
    const fixtureStatusStarted = new Promise<void>((resolve) => {
      markFixtureStatusStarted = resolve;
    });
    try {
      const baseFixtureProvider = provider("test-fixture-provider", fixtureState);
      const delayedFixtureProvider: IntegrationProvider = {
        ...baseFixtureProvider,
        status: async () => {
          if (delayFixtureStatus) {
            delayFixtureStatus = false;
            markFixtureStatusStarted();
            await fixtureStatusGate;
          }
          return fixtureState.status;
        },
      };
      const registry = new RegistryRuntime(root, [
        packaged(connectedManifest, provider("test-connected-provider", connectedState)),
        packaged(fixtureManifest, delayedFixtureProvider),
      ]);
      await registry.install(connectedManifest.id);
      await registry.install(fixtureManifest.id);
      delayFixtureStatus = true;

      const fixtureDisablement = registry.setEnabled(fixtureManifest.id, false);
      await fixtureStatusStarted;
      const unrelatedResult = await registry.setEnabled(connectedManifest.id, false);
      const fixtureSummary = unrelatedResult.integrations.find(
        ({ id }) => id === fixtureManifest.id,
      );

      expect(fixtureSummary).toMatchObject({ installed: true, enabled: false });
      expect(fixtureSummary?.tools.every(({ available }) => !available)).toBe(true);
      expect(fixtureSummary?.skills.every(({ available }) => !available)).toBe(true);
      releaseFixtureStatus();
      await fixtureDisablement;
    } finally {
      releaseFixtureStatus?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("revokes tool availability and aborts in-flight work before disable completes", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-tool-disable-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let markToolStarted!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      markToolStarted = resolve;
    });
    try {
      const baseProvider = provider("test-connected-provider", state);
      const delayedProvider: IntegrationProvider = {
        ...baseProvider,
        invoke: async (_toolName, _input, context) => {
          markToolStarted();
          return new Promise((_resolve, reject) => {
            context?.signal.addEventListener(
              "abort",
              () => reject(new Error("fixture invocation aborted")),
              { once: true },
            );
          });
        },
      };
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, delayedProvider)]);
      await registry.install(connectedManifest.id);
      expect(registry.isSkillAvailableSync("test-records")).toBe(true);
      const invocation = registry.invokeTool("test.records.list", {});
      await toolStarted;
      const disabling = registry.setEnabled(connectedManifest.id, false);
      expect(registry.isToolAvailableSync("test.records.list")).toBe(false);
      expect(registry.isSkillAvailableSync("test-records")).toBe(false);
      await expect(invocation).rejects.toThrow(/revoked/u);
      await disabling;
      expect((await registry.list()).integrations[0]?.enabled).toBe(false);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("waits for aborted tool cleanup before disconnecting provider credentials", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-tool-drain-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let markToolStarted!: () => void;
    let markAbortObserved!: () => void;
    let releaseCleanup!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      markToolStarted = resolve;
    });
    const abortObserved = new Promise<void>((resolve) => {
      markAbortObserved = resolve;
    });
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let cleanupComplete = false;
    let disconnectCalls = 0;
    const baseProvider = provider("test-connected-provider", state);
    const delayedProvider: IntegrationProvider = {
      ...baseProvider,
      invoke: async (_toolName, _input, context) => {
        markToolStarted();
        return new Promise((_resolve, reject) => {
          context?.signal.addEventListener(
            "abort",
            () => {
              markAbortObserved();
              void cleanupGate.then(() => {
                cleanupComplete = true;
                reject(new Error("fixture invocation cleanup completed"));
              });
            },
            { once: true },
          );
        });
      },
      disconnect: async (context) => {
        disconnectCalls += 1;
        expect(cleanupComplete).toBe(true);
        return baseProvider.disconnect!(context);
      },
    };
    try {
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, delayedProvider)]);
      await registry.install(connectedManifest.id);
      const invocation = registry.invokeTool("test.records.list", {});
      await toolStarted;

      const disconnecting = registry.disconnect(connectedManifest.id);
      await abortObserved;
      await Promise.resolve();
      expect(disconnectCalls).toBe(0);
      expect(state.credential).toBe("present");

      releaseCleanup();
      await expect(invocation).rejects.toThrow(/revoked/u);
      await disconnecting;
      expect(disconnectCalls).toBe(1);
      expect(state.credential).toBeNull();
    } finally {
      releaseCleanup?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to disconnect, without locking, when aborted tool work misses the revocation deadline", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-tool-drain-timeout-"),
    );
    const codexHome = NodePath.join(root, "codex");
    const materializedSkill = NodePath.join(codexHome, "skills", "test-records", "SKILL.md");
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let markToolStarted!: () => void;
    let releaseTool!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      markToolStarted = resolve;
    });
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    let disconnectCalls = 0;
    const baseProvider = provider("test-connected-provider", state);
    const stalledProvider: IntegrationProvider = {
      ...baseProvider,
      invoke: async () => {
        markToolStarted();
        await toolGate;
        return { records: [] };
      },
      disconnect: async (context) => {
        disconnectCalls += 1;
        return baseProvider.disconnect!(context);
      },
      close: async () => {
        releaseTool();
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, stalledProvider)],
        new CodexIntegrationSkillMaterializer([codexHome]),
        undefined,
        { providerStatusTimeoutMs: 20, providerOperationTimeoutMs: 20 },
      );
      await registry.install(connectedManifest.id);
      expect(await NodeFSP.readFile(materializedSkill, "utf8")).toContain("test-records");
      const invocation = registry.invokeTool("test.records.list", {});
      const invocationRejected = expect(invocation).rejects.toThrow(/revoked|disabled/u);
      await toolStarted;

      await expect(registry.disconnect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect(disconnectCalls).toBe(0);
      expect(state.credential).toBe("present");
      expect(registry.isToolAvailableSync("test.records.list")).toBe(true);
      expect(await NodeFSP.readFile(materializedSkill, "utf8")).toContain("test-records");

      releaseTool();
      await invocationRejected;
      await registry.disconnect(connectedManifest.id);
      expect(disconnectCalls).toBe(1);
      expect(state.credential).toBeNull();
      await expect(NodeFSP.access(materializedSkill)).rejects.toMatchObject({ code: "ENOENT" });
      await registry.close();
    } finally {
      releaseTool?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("does not enter provider work when status resolves after revocation completes", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-status-disable-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let delayNextStatus = false;
    let providerInvoked = false;
    let releaseStatus!: () => void;
    let markStatusStarted!: () => void;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const statusStarted = new Promise<void>((resolve) => {
      markStatusStarted = resolve;
    });
    try {
      const baseProvider = provider("test-connected-provider", state);
      const delayedProvider: IntegrationProvider = {
        ...baseProvider,
        status: async () => {
          if (delayNextStatus) {
            delayNextStatus = false;
            markStatusStarted();
            await statusGate;
          }
          return state.status;
        },
        invoke: async () => {
          providerInvoked = true;
          return { records: [] };
        },
      };
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, delayedProvider)]);
      await registry.install(connectedManifest.id);
      delayNextStatus = true;

      const invocation = registry.invokeTool("test.records.list", {});
      const invocationRejected = expect(invocation).rejects.toThrow(/revoked/u);
      await statusStarted;
      const disabling = registry.setEnabled(connectedManifest.id, false);
      releaseStatus();

      await invocationRejected;
      await disabling;
      expect(providerInvoked).toBe(false);
    } finally {
      releaseStatus?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("does not reuse a stale connected status after disconnect", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-status-disconnect-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let holdNextStatus = false;
    let markStatusStarted!: () => void;
    let releaseStatus!: () => void;
    const statusStarted = new Promise<void>((resolve) => {
      markStatusStarted = resolve;
    });
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    try {
      const baseProvider = provider("test-connected-provider", state);
      const delayedProvider: IntegrationProvider = {
        ...baseProvider,
        status: async () => {
          const captured = state.status;
          if (holdNextStatus) {
            holdNextStatus = false;
            markStatusStarted();
            await statusGate;
          }
          return captured;
        },
      };
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, delayedProvider)]);
      await registry.install(connectedManifest.id);
      holdNextStatus = true;

      const invocation = registry.invokeTool("test.records.list", {});
      const invocationRejected = expect(invocation).rejects.toThrow(/revoked/u);
      await statusStarted;
      const result = await registry.disconnect(connectedManifest.id);

      await invocationRejected;
      expect(result.integrations[0]).toMatchObject({
        connectionState: "not_connected",
        tools: [
          expect.objectContaining({ name: "test.records.list", available: false }),
          expect.objectContaining({ name: "test.events.list", available: false }),
        ],
      });
      expect(registry.isToolAvailableSync("test.records.list")).toBe(false);

      releaseStatus();
      await Promise.resolve();
      expect((await registry.snapshot()).integrations[0]).toMatchObject({
        connectionState: "not_connected",
      });
      expect(registry.isToolAvailableSync("test.records.list")).toBe(false);
    } finally {
      releaseStatus?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("restores active skills when disable deactivation partially fails", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-disable-rollback-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    let skillActive = false;
    const materializer: IntegrationSkillMaterializer = {
      reconcileCatalog: async () => undefined,
      sync: async ({ activeSkills }) => {
        if (activeSkills.length === 0) {
          skillActive = false;
          throw new Error("second Codex home is unavailable");
        }
        skillActive = true;
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(fixtureManifest, provider("test-fixture-provider", state))],
        materializer,
      );
      await registry.install(fixtureManifest.id);
      expect(skillActive).toBe(true);
      await expect(registry.setEnabled(fixtureManifest.id, false)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect(skillActive).toBe(true);
      expect((await registry.list()).integrations[0]?.enabled).toBe(true);
      expect(registry.isToolAvailableSync("test.fixture.read")).toBe(true);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("reports a failed skill-state rollback without claiming the old state was restored", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-skill-rollback-failure-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let sabotageNextSync = false;
    const materializer: IntegrationSkillMaterializer = {
      reconcileCatalog: async () => undefined,
      sync: async () => {
        if (!sabotageNextSync) return;
        sabotageNextSync = false;
        const statePath = NodePath.join(root, "state.json");
        await NodeFSP.rm(statePath, { force: true });
        await NodeFSP.mkdir(statePath);
        throw new Error("Skill materialization failed.");
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(fixtureManifest, provider("test-fixture-provider", state))],
        materializer,
      );
      await registry.install(fixtureManifest.id);
      sabotageNextSync = true;

      await expect(
        registry.setSkillEnabled(fixtureManifest.id, "fixture-reader", false),
      ).rejects.toMatchObject({
        code: "operation_failed",
        message: expect.stringContaining("rollback could not be persisted"),
      });
      expect((await registry.snapshot()).integrations[0]?.skills[0]).toMatchObject({
        enabled: false,
        available: false,
      });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps removed state isolated when tombstone cleanup fails", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-remove-package-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(fixtureManifest, provider("test-fixture-provider", state))],
        undefined,
        async () => {
          throw new Error("package directory is locked");
        },
      );
      await registry.install(fixtureManifest.id);
      await expect(registry.remove(fixtureManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect((await registry.list()).integrations[0]?.installed).toBe(false);
      expect(state.credential).toBeNull();
      await expect(
        NodeFSP.access(NodePath.join(root, "installed", fixtureManifest.id)),
      ).rejects.toThrow();
      expect((await NodeFSP.readdir(NodePath.join(root, ".trash"))).length).toBe(1);

      const restarted = new RegistryRuntime(root, [
        packaged(fixtureManifest, provider("test-fixture-provider", state)),
      ]);
      expect((await restarted.list()).integrations[0]?.installed).toBe(false);
      await expect(NodeFSP.access(NodePath.join(root, ".trash"))).rejects.toThrow();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("completes a removal interrupted after the tombstone move on restart", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-remove-restart-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    try {
      const integration = packaged(fixtureManifest, provider("test-fixture-provider", state));
      const registry = new RegistryRuntime(root, [integration]);
      await registry.install(fixtureManifest.id);
      state.credential = null;
      state.status = {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      };
      const tombstoneName = `${fixtureManifest.id}.interrupted`;
      await NodeFSP.mkdir(NodePath.join(root, ".trash"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(root, "state.json"),
        `${JSON.stringify({
          version: 1,
          installed: {
            [fixtureManifest.id]: { version: fixtureManifest.version, enabled: true },
          },
          removing: {
            [fixtureManifest.id]: {
              version: fixtureManifest.version,
              tombstone: tombstoneName,
            },
          },
        })}\n`,
      );
      await NodeFSP.rename(
        NodePath.join(root, "installed", fixtureManifest.id),
        NodePath.join(root, ".trash", tombstoneName),
      );

      const restarted = new RegistryRuntime(root, [integration]);
      expect((await restarted.list()).integrations[0]?.installed).toBe(false);
      await expect(NodeFSP.access(NodePath.join(root, ".trash"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const persisted = JSON.parse(
        await NodeFSP.readFile(NodePath.join(root, "state.json"), "utf8"),
      );
      expect(persisted).toMatchObject({ installed: {}, removing: {} });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("prunes orphaned install trees while preserving stateful retired packages", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-orphan-package-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const integration = packaged(fixtureManifest, provider("test-fixture-provider", state));
    const retiredRoot = NodePath.join(root, "installed", "retired-plugin", "1.0.0");
    try {
      const initial = new RegistryRuntime(root, [integration]);
      await initial.install(fixtureManifest.id);
      await NodeFSP.mkdir(retiredRoot, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(retiredRoot, "retired.txt"), "preserve me");
      await NodeFSP.writeFile(
        NodePath.join(root, "state.json"),
        `${JSON.stringify({
          version: 1,
          installed: { "retired-plugin": { version: "1.0.0", enabled: false } },
          removing: {},
        })}\n`,
      );

      const restarted = new RegistryRuntime(root, [integration]);
      expect((await restarted.list()).integrations[0]?.installed).toBe(false);
      await expect(
        NodeFSP.access(NodePath.join(root, "installed", fixtureManifest.id)),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(await NodeFSP.readFile(NodePath.join(retiredRoot, "retired.txt"), "utf8")).toBe(
        "preserve me",
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("reconciles installed packages to a new catalog version without changing user state", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-upgrade-package-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const implementation = provider("test-fixture-provider", state);
    const versionTwo: IntegrationManifest = { ...fixtureManifest, version: "2.0.0" };
    try {
      const initial = new RegistryRuntime(root, [packaged(fixtureManifest, implementation)]);
      await initial.install(fixtureManifest.id);
      await initial.setSkillEnabled(fixtureManifest.id, "fixture-reader", false);
      await initial.setEnabled(fixtureManifest.id, false);

      const restarted = new RegistryRuntime(root, [packaged(versionTwo, implementation)]);
      const summary = (await restarted.list()).integrations[0];
      expect(summary).toMatchObject({
        version: "2.0.0",
        installed: true,
        enabled: false,
      });
      expect(summary?.skills[0]).toMatchObject({ enabled: false, available: false });
      expect(state.credential).toBe("present");
      expect(await NodeFSP.readdir(NodePath.join(root, "installed", fixtureManifest.id))).toEqual([
        "2.0.0",
      ]);
      await expect(
        NodeFSP.access(
          NodePath.join(root, "installed", fixtureManifest.id, fixtureManifest.version),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
      const persisted = JSON.parse(
        await NodeFSP.readFile(NodePath.join(root, "state.json"), "utf8"),
      );
      expect(persisted.installed[fixtureManifest.id]).toEqual({
        version: "2.0.0",
        enabled: false,
        enabledCapabilities: [],
      });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("reconciles changed package assets without requiring a version bump", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-drift-package-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const implementation = provider("test-fixture-provider", state);
    const firstSkill = "---\nname: fixture-reader\ndescription: First revision.\n---\n";
    const secondSkill = "---\nname: fixture-reader\ndescription: Second revision.\n---\n";
    try {
      const initial = new RegistryRuntime(root, [
        packagedWithSkillContent(fixtureManifest, implementation, "fixture-reader", firstSkill),
      ]);
      await initial.install(fixtureManifest.id);

      const restarted = new RegistryRuntime(root, [
        packagedWithSkillContent(fixtureManifest, implementation, "fixture-reader", secondSkill),
      ]);
      expect((await restarted.list()).integrations[0]).toMatchObject({
        installed: true,
        enabled: true,
      });
      expect(
        await NodeFSP.readFile(
          NodePath.join(
            root,
            "installed",
            fixtureManifest.id,
            fixtureManifest.version,
            "skills",
            "fixture-reader",
            "SKILL.md",
          ),
          "utf8",
        ),
      ).toBe(secondSkill);
      expect(state.credential).toBe("present");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("uses prefix-free package digests when reconciling binary asset changes", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-prefix-free-package-digest-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const implementation = provider("test-fixture-provider", state);
    const basePackage = packaged(fixtureManifest, implementation);
    try {
      const initial = new RegistryRuntime(root, [
        {
          ...basePackage,
          bundledFiles: {
            ...basePackage.bundledFiles,
            a: "X\0file\0b\0Y",
          },
        },
      ]);
      await initial.install(fixtureManifest.id);

      const restarted = new RegistryRuntime(root, [
        {
          ...basePackage,
          bundledFiles: {
            ...basePackage.bundledFiles,
            a: "X",
            b: "Y",
          },
        },
      ]);
      await restarted.list();
      const packageRoot = NodePath.join(
        root,
        "installed",
        fixtureManifest.id,
        fixtureManifest.version,
      );
      expect(await NodeFSP.readFile(NodePath.join(packageRoot, "a"), "utf8")).toBe("X");
      expect(await NodeFSP.readFile(NodePath.join(packageRoot, "b"), "utf8")).toBe("Y");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("replaces a symlinked installed package root during startup reconciliation", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-installed-root-symlink-"),
    );
    const externalRoot = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-external-installed-package-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const implementation = provider("test-fixture-provider", state);
    const integration = packaged(fixtureManifest, implementation);
    try {
      const initial = new RegistryRuntime(root, [integration]);
      await initial.install(fixtureManifest.id);
      const installedRoot = NodePath.join(root, "installed", fixtureManifest.id);
      await NodeFSP.cp(installedRoot, externalRoot, { recursive: true });
      await NodeFSP.rm(installedRoot, { recursive: true, force: true });
      await NodeFSP.symlink(externalRoot, installedRoot, "dir");

      const restarted = new RegistryRuntime(root, [integration]);
      expect((await restarted.list()).integrations[0]).toMatchObject({
        installed: true,
        enabled: true,
      });
      const reconciledRoot = await NodeFSP.lstat(installedRoot);
      expect(reconciledRoot.isDirectory()).toBe(true);
      expect(reconciledRoot.isSymbolicLink()).toBe(false);
      await NodeFSP.writeFile(
        NodePath.join(
          externalRoot,
          fixtureManifest.version,
          "skills",
          "fixture-reader",
          "SKILL.md",
        ),
        "external mutation",
      );
      expect(
        await NodeFSP.readFile(
          NodePath.join(
            installedRoot,
            fixtureManifest.version,
            "skills",
            "fixture-reader",
            "SKILL.md",
          ),
          "utf8",
        ),
      ).not.toBe("external mutation");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
      await NodeFSP.rm(externalRoot, { recursive: true, force: true });
    }
  });

  it("replaces an installed package root symlinked to a file without traversing it", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-installed-root-file-symlink-"),
    );
    const externalFile = NodePath.join(root, "external-file");
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const integration = packaged(fixtureManifest, provider("test-fixture-provider", state));
    try {
      const initial = new RegistryRuntime(root, [integration]);
      await initial.install(fixtureManifest.id);
      const installedRoot = NodePath.join(root, "installed", fixtureManifest.id);
      await NodeFSP.rm(installedRoot, { recursive: true, force: true });
      await NodeFSP.writeFile(externalFile, "outside package content");
      await NodeFSP.symlink(externalFile, installedRoot, "file");

      const restarted = new RegistryRuntime(root, [integration]);
      expect((await restarted.list()).integrations[0]).toMatchObject({
        installed: true,
        enabled: true,
      });
      expect((await NodeFSP.lstat(installedRoot)).isSymbolicLink()).toBe(false);
      expect(await NodeFSP.readFile(externalFile, "utf8")).toBe("outside package content");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("replaces a symlinked installed directory without touching its external target", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-installed-directory-symlink-"),
    );
    const externalRoot = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-external-installed-directory-"),
    );
    const externalFile = NodePath.join(externalRoot, "must-survive.txt");
    try {
      await NodeFSP.writeFile(externalFile, "outside integration state");
      await NodeFSP.symlink(externalRoot, NodePath.join(root, "installed"), "dir");

      const registry = new RegistryRuntime(root, []);
      expect((await registry.list()).integrations).toEqual([]);
      const installedRoot = await NodeFSP.lstat(NodePath.join(root, "installed"));
      expect(installedRoot.isDirectory()).toBe(true);
      expect(installedRoot.isSymbolicLink()).toBe(false);
      expect(await NodeFSP.readFile(externalFile, "utf8")).toBe("outside integration state");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
      await NodeFSP.rm(externalRoot, { recursive: true, force: true });
    }
  });

  it("treats prototype-like integration IDs as ordinary state keys", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-own-key-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const constructorManifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "constructor",
      name: "Constructor Fixture",
    };
    let reconciledCatalog = new Set<string>();
    const materializer: IntegrationSkillMaterializer = {
      sync: async () => undefined,
      reconcileCatalog: async (ids) => {
        reconciledCatalog = new Set(ids);
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(constructorManifest, provider("test-fixture-provider", state))],
        materializer,
      );
      expect((await registry.list()).integrations[0]?.installed).toBe(false);
      expect(reconciledCatalog).toEqual(new Set(["constructor"]));
      expect((await registry.install("constructor")).integrations[0]?.installed).toBe(true);
      expect((await registry.remove("constructor")).integrations[0]?.installed).toBe(false);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("normalizes valid provider status and isolates malformed status from other plugins", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-status-contract-"));
    const malformedState: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Malformed",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const healthyState: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "  Fixture User  ",
        grantedCapabilities: [" fixture.read ", "fixture.read"],
        message: "  Ready  ",
      },
      credential: "present",
      disconnectFails: false,
    };
    const malformedProvider: IntegrationProvider = {
      ...provider("test-connected-provider", malformedState),
      status: async () =>
        ({
          state: "connected",
          accountLabel: "Malformed",
          grantedCapabilities: null,
          message: null,
        }) as unknown as IntegrationProviderStatus,
    };
    try {
      const registry = new RegistryRuntime(root, [
        packaged(connectedManifest, malformedProvider),
        packaged(fixtureManifest, provider("test-fixture-provider", healthyState)),
      ]);
      await registry.install(connectedManifest.id);
      await registry.install(fixtureManifest.id);
      const result = await registry.list();
      expect(result.integrations.find(({ id }) => id === connectedManifest.id)).toMatchObject({
        connectionState: "error",
        accountLabel: null,
        statusMessage: "The integration provider could not report its status.",
      });
      expect(result.integrations.find(({ id }) => id === fixtureManifest.id)).toMatchObject({
        connectionState: "connected",
        accountLabel: "Fixture User",
        statusMessage: "Ready",
        capabilities: [{ id: "fixture.read", granted: true }],
      });
      await registry.close();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed persisted state before mutating package trees", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-state-decode-"));
    const marker = NodePath.join(root, "installed", fixtureManifest.id, "marker.txt");
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    try {
      await NodeFSP.mkdir(NodePath.dirname(marker), { recursive: true });
      await NodeFSP.writeFile(marker, "preserve me");
      await NodeFSP.writeFile(
        NodePath.join(root, "state.json"),
        JSON.stringify({
          version: 1,
          futureTopLevelKey: true,
          installed: {
            [fixtureManifest.id]: {
              version: "1.0.0-01",
              enabled: true,
              futurePluginKey: "ignored",
            },
          },
          removing: {},
        }),
      );
      const registry = new RegistryRuntime(root, [
        packaged(fixtureManifest, provider("test-fixture-provider", state)),
      ]);
      await expect(registry.list()).rejects.toThrow(/Invalid installed integration state/u);
      expect(await NodeFSP.readFile(marker, "utf8")).toBe("preserve me");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("ignores unknown keys in persisted state while preserving known fields", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-state-unknown-keys-"),
    );
    const connectedState: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Test User",
        grantedCapabilities: ["records.read", "events.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    const fixtureState: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const tombstoneName = `${fixtureManifest.id}.downgrade-tombstone`;
    let registry: RegistryRuntime | undefined;
    try {
      await NodeFSP.mkdir(NodePath.join(root, "installed", connectedManifest.id), {
        recursive: true,
      });
      await NodeFSP.mkdir(NodePath.join(root, ".trash", tombstoneName), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(root, "state.json"),
        JSON.stringify({
          version: 1,
          futureTopLevelMetadata: { writtenBy: "nightly", build: 999 },
          installed: {
            [connectedManifest.id]: {
              version: connectedManifest.version,
              enabled: true,
              enabledCapabilities: ["records.read"],
              futurePluginSetting: { mode: "experimental" },
            },
          },
          removing: {
            [fixtureManifest.id]: {
              version: fixtureManifest.version,
              tombstone: tombstoneName,
              futureRemovalReason: "channel-switch",
            },
          },
          uninstalled: ["retired-plugin"],
        }),
      );
      registry = new RegistryRuntime(root, [
        packaged(connectedManifest, provider("test-connected-provider", connectedState)),
        packaged(fixtureManifest, provider("test-fixture-provider", fixtureState)),
      ]);
      const listed = await registry.list();
      const cloud = listed.integrations.find(({ id }) => id === connectedManifest.id);
      const removed = listed.integrations.find(({ id }) => id === fixtureManifest.id);
      expect(cloud).toMatchObject({
        installed: true,
        enabled: true,
        capabilities: [
          { id: "records.read", enabled: true },
          { id: "events.read", enabled: false },
        ],
      });
      expect(removed).toMatchObject({ installed: false, enabled: false });
      await expect(NodeFSP.access(NodePath.join(root, ".trash"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const persisted = JSON.parse(
        await NodeFSP.readFile(NodePath.join(root, "state.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(persisted.futureTopLevelMetadata).toBeUndefined();
      expect(persisted.uninstalled).toEqual(["retired-plugin", fixtureManifest.id].toSorted());
    } finally {
      await registry?.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("holds a provider only until timed-out lifecycle work settles, without overlapping calls", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-lifecycle-timeout-"),
    );
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    let connectCalls = 0;
    let closeCalls = 0;
    const signals: Array<AbortSignal> = [];
    const baseProvider = provider("test-connected-provider", state);
    const hangingProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (capabilities, context) => {
        connectCalls += 1;
        if (context) signals.push(context.signal);
        await connectGate;
        return baseProvider.connect!(capabilities, context);
      },
      close: async () => {
        closeCalls += 1;
        releaseConnect();
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, hangingProvider)],
        undefined,
        undefined,
        { providerStatusTimeoutMs: 20, providerOperationTimeoutMs: 20 },
      );
      await registry.install(connectedManifest.id);
      state.status = {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["records.read"],
        message: null,
      };
      await registry.list();
      expect(registry.isToolAvailableSync("test.records.list")).toBe(true);
      expect(registry.isSkillAvailableSync("test-records")).toBe(true);
      await expect(registry.connect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      await expect(registry.connect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect(connectCalls).toBe(1);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
      expect(registry.toolAvailabilitySync("test.records.list")).toMatchObject({
        available: false,
        reason: "connection_changing",
      });
      expect(registry.isSkillAvailableSync("test-records")).toBe(false);
      expect(registry.getAvailableSkillsSync()).toEqual([]);
      expect((await registry.snapshot()).integrations[0]?.tools[0]?.available).toBe(false);

      releaseConnect();
      await expect(registry.awaitToolAvailability("test.records.list")).resolves.toEqual({
        available: true,
      });
      expect(registry.isSkillAvailableSync("test-records")).toBe(true);

      await registry.close();

      expect(closeCalls).toBe(1);
      expect(registry.isToolAvailableSync("test.records.list")).toBe(false);
      await expect(registry.list()).rejects.toMatchObject({ code: "disabled" });
    } finally {
      releaseConnect();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("drains admitted tools and skills before connect and poll mutate credentials", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-lifecycle-admission-drain-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let markInvocationStarted!: () => void;
    const invocationStarted = new Promise<void>((resolve) => {
      markInvocationStarted = resolve;
    });
    let releaseInvocationCleanup!: () => void;
    const invocationCleanup = new Promise<void>((resolve) => {
      releaseInvocationCleanup = resolve;
    });
    let connectCalls = 0;
    let pollCalls = 0;
    const baseProvider = provider("test-connected-provider", state);
    const drainingProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (...args) => {
        connectCalls += 1;
        return baseProvider.connect!(...args);
      },
      poll: async (...args) => {
        pollCalls += 1;
        return baseProvider.poll!(...args);
      },
      invoke: async (_name, _input, context) => {
        if (!context) throw new Error("Invocation context is required.");
        markInvocationStarted();
        if (!context.signal.aborted) {
          await new Promise<void>((resolve) =>
            context.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        await invocationCleanup;
        return { records: [] };
      },
    };
    try {
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, drainingProvider)]);
      await registry.install(connectedManifest.id);
      const invocation = registry.invokeTool("test.records.list", {});
      await invocationStarted;

      const connecting = registry.connect(connectedManifest.id);
      await Promise.resolve();
      expect(connectCalls).toBe(0);
      expect(registry.getAvailableSkillsSync()).toEqual([]);
      releaseInvocationCleanup();
      await expect(invocation).rejects.toMatchObject({ code: "disabled" });
      await connecting;
      expect(connectCalls).toBe(1);

      const reservation = registry.reserveSkillsSync(["test-records"]);
      expect(reservation).not.toBeNull();
      const polling = registry.poll(connectedManifest.id, "flow-1");
      await Promise.resolve();
      expect(pollCalls).toBe(0);
      reservation!.release();
      await polling;
      expect(pollCalls).toBe(1);
      await registry.close();
    } finally {
      releaseInvocationCleanup?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("propagates caller cancellation before a provider lifecycle commit is admitted", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-lifecycle-caller-cancel-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let markConnectStarted!: () => void;
    const connectStarted = new Promise<void>((resolve) => {
      markConnectStarted = resolve;
    });
    let providerSignal: AbortSignal | undefined;
    let releaseCancelledConnect!: () => void;
    const cancelledConnectGate = new Promise<void>((resolve) => {
      releaseCancelledConnect = resolve;
    });
    let connectCalls = 0;
    let toolCalls = 0;
    const baseProvider = provider("test-connected-provider", state);
    const cancellableProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (_capabilities, context) => {
        connectCalls += 1;
        if (connectCalls > 1) return baseProvider.connect!([]);
        if (!context) throw new Error("Lifecycle context is required.");
        providerSignal = context.signal;
        markConnectStarted();
        if (!context.signal.aborted) {
          await new Promise<void>((resolve) =>
            context.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        await cancelledConnectGate;
        throw new Error("Cancelled provider work settled.");
      },
      invoke: async (...args) => {
        toolCalls += 1;
        return baseProvider.invoke(...args);
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, cancellableProvider)],
        undefined,
        undefined,
        { providerStatusTimeoutMs: 20, providerOperationTimeoutMs: 20 },
      );
      await registry.install(connectedManifest.id);
      await registry.list();
      expect(registry.isToolAvailableSync("test.records.list")).toBe(true);
      const controller = new AbortController();
      const connecting = registry.connect(connectedManifest.id, undefined, {
        signal: controller.signal,
      });
      await connectStarted;
      controller.abort(new Error("RPC caller cancelled."));

      await expect(connecting).rejects.toMatchObject({ code: "operation_failed" });
      expect(providerSignal?.aborted).toBe(true);
      expect(registry.isToolAvailableSync("test.records.list")).toBe(false);
      expect(registry.isSkillAvailableSync("test-records")).toBe(false);
      expect(registry.reserveSkillsSync(["test-records"])).toBeNull();
      await expect(registry.invokeTool("test.records.list", {})).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect(toolCalls).toBe(0);
      expect((await registry.list()).integrations[0]?.tools[0]?.available).toBe(false);
      expect(registry.isToolAvailableSync("test.records.list")).toBe(false);
      const queuedConnect = registry.connect(connectedManifest.id);
      await expect(queuedConnect).rejects.toMatchObject({ code: "operation_failed" });
      expect(connectCalls).toBe(1);
      releaseCancelledConnect();
      await registry.close();
    } finally {
      releaseCancelledConnect?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses commit admission once the caller has cancelled, without locking the provider", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-cancelled-commit-admission-"),
    );
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const controller = new AbortController();
    let connectCalls = 0;
    let markCleanupStarted!: () => void;
    const cleanupStarted = new Promise<void>((resolve) => {
      markCleanupStarted = resolve;
    });
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const baseProvider = provider("test-connected-provider", state);
    const cancelledAdmissionProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (...args) => {
        connectCalls += 1;
        if (connectCalls > 1) return baseProvider.connect!(...args);
        const context = args[1];
        if (!context) throw new Error("Lifecycle context is required.");
        controller.abort(new Error("RPC caller cancelled."));
        try {
          await context.beginCommit();
          throw new Error("Cancelled commit admission unexpectedly succeeded.");
        } finally {
          markCleanupStarted();
          await cleanupGate;
        }
      },
    };
    try {
      const registry = new RegistryRuntime(root, [
        packaged(connectedManifest, cancelledAdmissionProvider),
      ]);
      await registry.install(connectedManifest.id);
      let connectionSettled = false;
      const connecting = registry
        .connect(connectedManifest.id, undefined, { signal: controller.signal })
        .finally(() => {
          connectionSettled = true;
        });
      await cleanupStarted;
      await Promise.resolve();
      expect(connectionSettled).toBe(false);
      releaseCleanup();
      await expect(connecting).rejects.toMatchObject({ code: "operation_failed" });

      await expect(registry.connect(connectedManifest.id)).resolves.toMatchObject({
        kind: "device_code",
      });
      expect(connectCalls).toBe(2);
      await registry.close();
    } finally {
      releaseCleanup?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("does not publish a stale deferred cancellation refresh after disconnect", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-cancel-refresh-serialization-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let markConnectStarted!: () => void;
    const connectStarted = new Promise<void>((resolve) => {
      markConnectStarted = resolve;
    });
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    let delayStatus = false;
    let markStatusStarted!: () => void;
    const statusStarted = new Promise<void>((resolve) => {
      markStatusStarted = resolve;
    });
    let markStatusReturned!: () => void;
    const statusReturned = new Promise<void>((resolve) => {
      markStatusReturned = resolve;
    });
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    let disconnectCalls = 0;
    const skillSyncs: Array<ReadonlyArray<string>> = [];
    const materializer: IntegrationSkillMaterializer = {
      reconcileCatalog: async () => undefined,
      sync: async ({ activeSkills }) => {
        skillSyncs.push([...activeSkills]);
      },
    };
    const baseProvider = provider("test-connected-provider", state);
    const delayedProvider: IntegrationProvider = {
      ...baseProvider,
      status: async () => {
        const captured = state.status;
        if (delayStatus) {
          delayStatus = false;
          markStatusStarted();
          await statusGate;
          markStatusReturned();
        }
        return captured;
      },
      connect: async (_capabilities, context) => {
        if (!context) throw new Error("Lifecycle context is required.");
        markConnectStarted();
        if (!context.signal.aborted) {
          await new Promise<void>((resolve) =>
            context.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        await connectGate;
        throw new Error("Cancelled connection settled.");
      },
      disconnect: async (...args) => {
        disconnectCalls += 1;
        return baseProvider.disconnect!(...args);
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, delayedProvider)],
        materializer,
        undefined,
        { providerOperationTimeoutMs: 200 },
      );
      await registry.install(connectedManifest.id);
      const controller = new AbortController();
      const connecting = registry.connect(connectedManifest.id, undefined, {
        signal: controller.signal,
      });
      await connectStarted;
      controller.abort();
      await expect(connecting).rejects.toMatchObject({ code: "operation_failed" });

      skillSyncs.length = 0;
      delayStatus = true;
      releaseConnect();
      await statusStarted;
      const disconnecting = registry.disconnect(connectedManifest.id);
      await disconnecting;
      expect(disconnectCalls).toBe(1);
      expect(skillSyncs.length).toBeGreaterThan(0);
      expect(skillSyncs.every((activeSkills) => activeSkills.length === 0)).toBe(true);
      expect((await registry.snapshot()).integrations[0]).toMatchObject({
        connectionState: "not_connected",
      });
      releaseStatus();
      await statusReturned;
      // statusStarted proves the deferred refresh is already inside #summarize, so close drains
      // that exact refresh instead of allowing the closing guard to skip it.
      await registry.close();
      expect(skillSyncs.every((activeSkills) => activeSkills.length === 0)).toBe(true);
      expect(registry.isToolAvailableSync("test.records.list")).toBe(false);
    } finally {
      releaseConnect?.();
      releaseStatus?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("serializes stale skill materialization behind a newer disconnect", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-cancel-skill-sync-serialization-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let markConnectStarted!: () => void;
    const connectStarted = new Promise<void>((resolve) => {
      markConnectStarted = resolve;
    });
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    let delayNextActiveSync = false;
    let markStaleSyncStarted!: () => void;
    const staleSyncStarted = new Promise<void>((resolve) => {
      markStaleSyncStarted = resolve;
    });
    let releaseStaleSync!: () => void;
    const staleSyncGate = new Promise<void>((resolve) => {
      releaseStaleSync = resolve;
    });
    let staleSyncActive = false;
    let watchingInactiveSync = false;
    let inactiveSyncStarted = false;
    let skillActive = false;
    const materializer: IntegrationSkillMaterializer = {
      reconcileCatalog: async () => undefined,
      sync: async ({ activeSkills }) => {
        if (delayNextActiveSync && activeSkills.length > 0) {
          delayNextActiveSync = false;
          staleSyncActive = true;
          markStaleSyncStarted();
          await staleSyncGate;
          staleSyncActive = false;
        }
        if (watchingInactiveSync && activeSkills.length === 0) {
          expect(staleSyncActive).toBe(false);
          inactiveSyncStarted = true;
        }
        skillActive = activeSkills.length > 0;
      },
    };
    const baseProvider = provider("test-connected-provider", state);
    const cancellableProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (_capabilities, context) => {
        if (!context) throw new Error("Lifecycle context is required.");
        markConnectStarted();
        if (!context.signal.aborted) {
          await new Promise<void>((resolve) =>
            context.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        await connectGate;
        throw new Error("Cancelled connection settled.");
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, cancellableProvider)],
        materializer,
        undefined,
        { providerOperationTimeoutMs: 200 },
      );
      await registry.install(connectedManifest.id);
      expect(skillActive).toBe(true);

      const controller = new AbortController();
      const connecting = registry.connect(connectedManifest.id, undefined, {
        signal: controller.signal,
      });
      await connectStarted;
      controller.abort();
      await expect(connecting).rejects.toMatchObject({ code: "operation_failed" });

      delayNextActiveSync = true;
      releaseConnect();
      await staleSyncStarted;
      watchingInactiveSync = true;
      const disconnecting = registry.disconnect(connectedManifest.id);
      expect(inactiveSyncStarted).toBe(false);

      releaseStaleSync();
      await disconnecting;
      await registry.close();
      expect(inactiveSyncStarted).toBe(true);
      expect(skillActive).toBe(false);
    } finally {
      releaseConnect?.();
      releaseStaleSync?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("does not let stale skill-sync cleanup erase a newer successful sync", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-stale-skill-cleanup-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let markFirstConnectStarted!: () => void;
    const firstConnectStarted = new Promise<void>((resolve) => {
      markFirstConnectStarted = resolve;
    });
    let releaseFirstConnect!: () => void;
    const firstConnectGate = new Promise<void>((resolve) => {
      releaseFirstConnect = resolve;
    });
    let markSecondConnectReturned!: () => void;
    const secondConnectReturned = new Promise<void>((resolve) => {
      markSecondConnectReturned = resolve;
    });
    let failNextActiveSync = false;
    let markStaleSyncStarted!: () => void;
    const staleSyncStarted = new Promise<void>((resolve) => {
      markStaleSyncStarted = resolve;
    });
    let releaseStaleSync!: () => void;
    const staleSyncGate = new Promise<void>((resolve) => {
      releaseStaleSync = resolve;
    });
    let watchingInactiveSync = false;
    let inactiveSyncs = 0;
    let skillActive = false;
    const materializer: IntegrationSkillMaterializer = {
      reconcileCatalog: async () => undefined,
      sync: async ({ activeSkills }) => {
        if (failNextActiveSync && activeSkills.length > 0) {
          failNextActiveSync = false;
          markStaleSyncStarted();
          await staleSyncGate;
          throw new Error("Stale materialization failed.");
        }
        if (watchingInactiveSync && activeSkills.length === 0) inactiveSyncs += 1;
        skillActive = activeSkills.length > 0;
      },
    };
    const baseProvider = provider("test-connected-provider", state);
    let connectCalls = 0;
    const reconnectableProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (_capabilities, context) => {
        connectCalls += 1;
        if (connectCalls === 1) {
          if (!context) throw new Error("Lifecycle context is required.");
          markFirstConnectStarted();
          if (!context.signal.aborted) {
            await new Promise<void>((resolve) =>
              context.signal.addEventListener("abort", () => resolve(), { once: true }),
            );
          }
          await firstConnectGate;
          throw new Error("Cancelled connection settled.");
        }
        markSecondConnectReturned();
        return {
          kind: "device_code",
          flowId: "flow-2",
          verificationUri: "https://fixture.invalid/device",
          verificationUriComplete: null,
          userCode: "IJKL-MNOP",
          message: "Sign in.",
          expiresAt: "2100-01-01T00:00:00.000Z",
          intervalSeconds: 1,
        };
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, reconnectableProvider)],
        materializer,
        undefined,
        { providerOperationTimeoutMs: 200 },
      );
      await registry.install(connectedManifest.id);
      expect(skillActive).toBe(true);

      const controller = new AbortController();
      const connecting = registry.connect(connectedManifest.id, undefined, {
        signal: controller.signal,
      });
      await firstConnectStarted;
      controller.abort();
      await expect(connecting).rejects.toMatchObject({ code: "operation_failed" });

      failNextActiveSync = true;
      releaseFirstConnect();
      await staleSyncStarted;
      watchingInactiveSync = true;
      const reconnecting = registry.connect(connectedManifest.id);
      await secondConnectReturned;
      releaseStaleSync();

      await reconnecting;
      await registry.close();
      expect(connectCalls).toBe(2);
      expect(inactiveSyncs).toBe(0);
      expect(skillActive).toBe(true);
    } finally {
      releaseFirstConnect?.();
      releaseStaleSync?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("does not disconnect a provider while timed-out lifecycle work is still settling", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-lifecycle-reset-race-"),
    );
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    let markConnectSettled!: () => void;
    const connectSettled = new Promise<void>((resolve) => {
      markConnectSettled = resolve;
    });
    let disconnectCalls = 0;
    const baseProvider = provider("test-connected-provider", state);
    const slowProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async () => {
        await connectGate;
        state.credential = "present";
        markConnectSettled();
        throw new Error("Timed-out provider work settled late.");
      },
      disconnect: async (context) => {
        disconnectCalls += 1;
        return baseProvider.disconnect!(context);
      },
      close: async () => releaseConnect(),
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, slowProvider)],
        undefined,
        undefined,
        { providerStatusTimeoutMs: 20, providerOperationTimeoutMs: 20 },
      );
      await registry.install(connectedManifest.id);
      await expect(registry.connect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });

      await expect(registry.disconnect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect(disconnectCalls).toBe(0);

      releaseConnect();
      await connectSettled;
      await Promise.resolve();
      expect(state.credential).toBe("present");
      await registry.disconnect(connectedManifest.id);
      expect(disconnectCalls).toBe(1);
      expect(state.credential).toBeNull();
      await registry.close();
    } finally {
      releaseConnect?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("makes close wait for an admitted bounded external commit without overlapping provider close", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-commit-handshake-"),
    );
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    let markCommitStarted!: () => void;
    let releaseCommit!: () => void;
    const commitStarted = new Promise<void>((resolve) => {
      markCommitStarted = resolve;
    });
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    let closeCalls = 0;
    let closeOverlappedCommit = false;
    let commitActive = false;
    const baseProvider = provider("test-connected-provider", state);
    const committingProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (_capabilities, context) => {
        if (!context) throw new Error("Lifecycle context is required.");
        await context.beginCommit();
        commitActive = true;
        markCommitStarted();
        await commitGate;
        expect(context.signal.aborted).toBe(false);
        commitActive = false;
        return baseProvider.connect!(["records.read"], context);
      },
      close: async () => {
        closeCalls += 1;
        closeOverlappedCommit = commitActive;
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, committingProvider)],
        undefined,
        undefined,
        { providerStatusTimeoutMs: 20, providerOperationTimeoutMs: 200 },
      );
      await registry.install(connectedManifest.id);
      const connecting = registry.connect(connectedManifest.id);
      await commitStarted;
      const closing = registry.close();

      expect(closeCalls).toBe(0);
      expect(commitActive).toBe(true);
      releaseCommit();
      await expect(connecting).resolves.toMatchObject({ kind: "device_code" });
      await closing;
      expect(closeCalls).toBe(1);
      expect(closeOverlappedCommit).toBe(false);
    } finally {
      releaseCommit?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("drains aborted tool work before admitting a commit and closes after it settles", async () => {
    const root = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "tritonai-commit-and-invoke-close-"),
    );
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let markInvocationStarted!: () => void;
    const invocationStarted = new Promise<void>((resolve) => {
      markInvocationStarted = resolve;
    });
    let markCommitStarted!: () => void;
    const commitStarted = new Promise<void>((resolve) => {
      markCommitStarted = resolve;
    });
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    let commitActive = false;
    let closeCalls = 0;
    let closeOverlappedCommit = false;
    const baseProvider = provider("test-connected-provider", state);
    const mixedWorkProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (_capabilities, context) => {
        if (!context) throw new Error("Lifecycle context is required.");
        await context.beginCommit();
        commitActive = true;
        markCommitStarted();
        await commitGate;
        commitActive = false;
        return baseProvider.connect!(["records.read"], context);
      },
      invoke: async (_name, _input, context) => {
        if (!context) throw new Error("Invocation context is required.");
        markInvocationStarted();
        if (!context.signal.aborted) {
          await new Promise<void>((resolve) =>
            context.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        return { records: [] };
      },
      close: async () => {
        closeCalls += 1;
        closeOverlappedCommit ||= commitActive;
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, mixedWorkProvider)],
        undefined,
        undefined,
        { providerStatusTimeoutMs: 100, providerOperationTimeoutMs: 100 },
      );
      await registry.install(connectedManifest.id);
      const invocationResult = registry.invokeTool("test.records.list", {}).then(
        () => ({ resolved: true as const }),
        (error: unknown) => ({ resolved: false as const, error }),
      );
      await invocationStarted;
      const connecting = registry.connect(connectedManifest.id);
      await commitStarted;

      const closing = registry.close();
      expect(closeCalls).toBe(0);
      releaseCommit();

      await expect(connecting).resolves.toMatchObject({ kind: "device_code" });
      await closing;

      expect(closeCalls).toBe(1);
      expect(closeOverlappedCommit).toBe(false);
      const invocation = await invocationResult;
      expect(invocation.resolved).toBe(false);
      if (!invocation.resolved) expect(invocation.error).toMatchObject({ code: "disabled" });
    } finally {
      releaseCommit?.();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("reports a commit tail that misses its bounded deadline without locking after restart", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-commit-deadline-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    let markCommitStarted!: () => void;
    const commitStarted = new Promise<void>((resolve) => {
      markCommitStarted = resolve;
    });
    let closeCalls = 0;
    let commitSignalAborted = false;
    const baseProvider = provider("test-connected-provider", state);
    const dispose = vi.fn();
    const broker = new HostedPluginAuth("https://broker.example", vi.fn(), Date.now, [], dispose);
    const hangingProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (_capabilities, context) => {
        if (!context) throw new Error("Lifecycle context is required.");
        const commitSignal = await context.beginCommit();
        commitSignal.addEventListener(
          "abort",
          () => {
            commitSignalAborted = true;
          },
          { once: true },
        );
        markCommitStarted();
        return new Promise<never>(() => undefined);
      },
      close: async () => {
        closeCalls += 1;
      },
    };
    const faults: Array<{ readonly integrationId: string; readonly reason: string }> = [];
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, hangingProvider)],
        undefined,
        undefined,
        {
          hostedPluginAuth: broker,
          providerStatusTimeoutMs: 50,
          providerOperationTimeoutMs: 500,
          onProviderFault: (fault) => faults.push(fault),
        },
      );
      await registry.install(connectedManifest.id);
      const connecting = registry
        .connect(connectedManifest.id, undefined, {
          localDesktop: true,
          signal: new AbortController().signal,
        })
        .then(
          (value) => ({ resolved: true as const, value }),
          (error: unknown) => ({ resolved: false as const, error }),
        );
      const commitAdmitted = await Promise.race([
        commitStarted.then(() => true),
        connecting.then(() => false),
      ]);
      expect(commitAdmitted).toBe(true);
      const connection = await connecting;
      expect(connection.resolved).toBe(false);
      if (!connection.resolved)
        expect(connection.error).toMatchObject({ code: "operation_failed" });
      expect(commitSignalAborted).toBe(true);
      expect(faults).toEqual([
        {
          integrationId: connectedManifest.id,
          reason: "The integration provider operation timed out.",
        },
      ]);
      // The hung tail is still running, so a disconnect must not overlap it.
      await expect(registry.disconnect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });

      await expect(registry.close()).rejects.toThrow(/drain/u);
      expect(dispose).toHaveBeenCalledTimes(1);

      expect(closeCalls).toBe(0);

      const recoveryState: ProviderState = {
        status: {
          state: "connected",
          accountLabel: "Indeterminate account",
          grantedCapabilities: ["records.read"],
          message: null,
        },
        credential: "present",
        disconnectFails: false,
      };
      const restarted = new RegistryRuntime(root, [
        packaged(connectedManifest, provider("test-connected-provider", recoveryState)),
      ]);
      expect((await restarted.list()).integrations[0]).toMatchObject({
        connectionState: "connected",
      });
      expect(restarted.isToolAvailableSync("test.records.list")).toBe(true);
      expect(recoveryState.credential).toBe("present");
      await restarted.close();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("lets provider status decide after an admitted connect rejects promptly", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-rejected-commit-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const baseProvider = provider("test-connected-provider", state);
    const rejectingProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (_capabilities, context) => {
        if (!context) throw new Error("Lifecycle context is required.");
        await context.beginCommit();
        state.credential = "present";
        state.status = {
          state: "connected",
          accountLabel: "Committed account",
          grantedCapabilities: ["records.read"],
          message: null,
        };
        throw new Error("Credential commit result was ambiguous.");
      },
    };
    const faults: Array<{ readonly integrationId: string; readonly reason: string }> = [];
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, rejectingProvider)],
        undefined,
        undefined,
        { onProviderFault: (fault) => faults.push(fault) },
      );
      await registry.install(connectedManifest.id);
      await expect(registry.connect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect(faults).toEqual([
        // A raw provider error is logged by name only; its message is not public.
        { integrationId: connectedManifest.id, reason: "Error" },
      ]);
      expect((await registry.snapshot()).integrations[0]).toMatchObject({
        connectionState: "connected",
        accountLabel: "Committed account",
      });
      expect(registry.isToolAvailableSync("test.records.list")).toBe(true);
      await registry.close();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("adopts the grants a provider reports after an unclear sign-in", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-unclear-grant-"));
    const manifest: IntegrationManifest = {
      ...fixtureManifest,
      id: "test-unclear-grant",
      name: "Test Unclear Grant",
      provider: "test-unclear-grant-provider",
      capabilities: [
        { id: "fixture.read", displayName: "Read", description: "Read.", access: "authorization" },
        {
          id: "fixture.write",
          displayName: "Write",
          description: "Write.",
          access: "authorization",
        },
      ],
      tools: [
        {
          name: "test.fixture.read",
          displayName: "Read fixture",
          description: "Read fixture.",
          capabilities: ["fixture.read"],
          effect: "read",
        },
        {
          name: "test.fixture.write",
          displayName: "Write fixture",
          description: "Write one fixture record.",
          capabilities: ["fixture.write"],
          effect: "write",
        },
      ],
      skills: [],
    };
    let granted: ReadonlyArray<string> = ["fixture.read"];
    let mode: "sign-in" | "reject" | "finish-late" = "sign-in";
    let releaseLate!: () => void;
    const lateGate = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });
    const implementation: IntegrationProvider = {
      id: "test-unclear-grant-provider",
      tools: ["test.fixture.read", "test.fixture.write"].map((name) => ({
        name,
        description: "Fixture.",
        input: EmptyIntegrationToolInput,
        readOnly: name.endsWith(".read"),
        openWorld: false,
      })),
      status: async () => ({
        state: "connected",
        accountLabel: "Fixture user",
        grantedCapabilities: granted,
        message: null,
      }),
      connect: async (_capabilities, context) => {
        if (mode === "sign-in") {
          return { kind: "connected", flowId: "fixture-flow", message: "Connected." };
        }
        await context!.beginCommit();
        if (mode === "reject") {
          granted = ["fixture.read", "fixture.write"];
          throw new Error("The sign-in result was unclear.");
        }
        await lateGate;
        granted = ["fixture.read", "fixture.write"];
        return { kind: "connected", flowId: "fixture-flow", message: "Connected." };
      },
      disconnect: async () => undefined,
      invoke: async () => ({ ok: true }),
    };
    const registry = new RegistryRuntime(
      root,
      [packaged(manifest, implementation)],
      undefined,
      undefined,
      { providerOperationTimeoutMs: 50 },
    );
    const write = async () => (await registry.list()).integrations[0]?.capabilities[1];
    try {
      await registry.install(manifest.id);
      await registry.connect(manifest.id);
      expect(await write()).toMatchObject({ id: "fixture.write", enabled: false });

      // The sign-in fails promptly, but its commit landed.
      mode = "reject";
      await expect(registry.connect(manifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect(await write()).toMatchObject({ enabled: true, available: true });

      // The sign-in overruns its deadline and lands only after Harness reported the failure.
      granted = ["fixture.read"];
      mode = "sign-in";
      await registry.connect(manifest.id);
      expect(await write()).toMatchObject({ enabled: false });
      mode = "finish-late";
      await expect(registry.connect(manifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      releaseLate();
      await expect(registry.awaitToolAvailability("test.fixture.read")).resolves.toEqual({
        available: true,
      });
      expect(await write()).toMatchObject({ enabled: true, available: true });
    } finally {
      releaseLate?.();
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a provider usable after an admitted poll returns an invalid result", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-invalid-poll-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const baseProvider = provider("test-connected-provider", state);
    const malformedProvider: IntegrationProvider = {
      ...baseProvider,
      poll: async (_flowId, context) => {
        if (!context) throw new Error("Lifecycle context is required.");
        await context.beginCommit();
        state.credential = "present";
        state.status = {
          state: "connected",
          accountLabel: "Committed account",
          grantedCapabilities: ["records.read"],
          message: null,
        };
        return {
          state: "connected",
          retryAfterSeconds: 0,
          message: null,
        } as never;
      },
    };
    try {
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, malformedProvider)]);
      await registry.install(connectedManifest.id);
      const flow = await registry.connect(connectedManifest.id);

      await expect(registry.poll(connectedManifest.id, flow.flowId)).rejects.toMatchObject({
        code: "operation_failed",
      });
      expect((await registry.snapshot()).integrations[0]).toMatchObject({
        connectionState: "connected",
      });
      expect(registry.isToolAvailableSync("test.records.list")).toBe(true);
      await expect(registry.invokeTool("test.records.list", {})).resolves.toBeDefined();
      await registry.close();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed connection results at the provider boundary", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-invalid-connect-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    const baseProvider = provider("test-connected-provider", state);
    const malformedProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async () => ({
        kind: "device_code",
        flowId: "flow-1",
        verificationUri: "https://fixture.invalid/device",
        verificationUriComplete: null,
        userCode: "ABCD-EFGH",
        message: "Sign in.",
        expiresAt: "2100-01-01T00:00:00.000Z",
        intervalSeconds: 0,
      }),
    } as IntegrationProvider;
    try {
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, malformedProvider)]);
      await registry.install(connectedManifest.id);
      await expect(registry.connect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      await registry.close();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a commit point after the lifecycle deadline has already won", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-late-commit-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    let markCommitRefused!: () => void;
    const commitRefused = new Promise<void>((resolve) => {
      markCommitRefused = resolve;
    });
    const baseProvider = provider("test-connected-provider", state);
    const lateProvider: IntegrationProvider = {
      ...baseProvider,
      connect: async (_capabilities, context) => {
        if (!context) throw new Error("Lifecycle context is required.");
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        await expect(context.beginCommit()).rejects.toThrow(/cancelled/u);
        markCommitRefused();
        throw new Error("Late commit was refused.");
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(connectedManifest, lateProvider)],
        undefined,
        undefined,
        { providerOperationTimeoutMs: 20 },
      );
      await registry.install(connectedManifest.id);
      await expect(registry.connect(connectedManifest.id)).rejects.toMatchObject({
        code: "operation_failed",
      });
      await commitRefused;
      expect(registry.isToolAvailableSync("test.records.list")).toBe(false);
      await registry.close();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("aborts and drains an in-flight tool before close completes", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-invoke-close-"));
    const state: ProviderState = {
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["fixture.read"],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let invocationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      invocationStarted = resolve;
    });
    let releaseInvocation!: () => void;
    const invocationGate = new Promise<void>((resolve) => {
      releaseInvocation = resolve;
    });
    let closeCalls = 0;
    const delayedProvider: IntegrationProvider = {
      ...provider("test-fixture-provider", state),
      invoke: async () => {
        invocationStarted();
        await invocationGate;
        return { records: [] };
      },
      close: async () => {
        closeCalls += 1;
        releaseInvocation();
      },
    };
    try {
      const registry = new RegistryRuntime(
        root,
        [packaged(fixtureManifest, delayedProvider)],
        undefined,
        undefined,
        { providerStatusTimeoutMs: 20 },
      );
      await registry.install(fixtureManifest.id);
      const invocation = registry.invokeTool("test.fixture.read", {});
      const invocationResult = invocation.then(
        () => ({ resolved: true as const }),
        (error: unknown) => ({ resolved: false as const, error }),
      );
      await started;

      await registry.close();

      const result = await invocationResult;
      expect(result.resolved).toBe(false);
      if (!result.resolved) expect(result.error).toMatchObject({ code: "disabled" });
      expect(closeCalls).toBe(1);
    } finally {
      releaseInvocation();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("closes each provider once without disconnecting its credentials", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-provider-close-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: "present",
      disconnectFails: false,
    };
    let closeCalls = 0;
    const closableProvider: IntegrationProvider = {
      ...provider("test-fixture-provider", state),
      close: async () => {
        closeCalls += 1;
      },
    };
    try {
      const registry = new RegistryRuntime(root, [packaged(fixtureManifest, closableProvider)]);
      await registry.list();
      await Promise.all([registry.close(), registry.close()]);
      expect(closeCalls).toBe(1);
      expect(state.credential).toBe("present");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("waits for in-flight connect before removing generic provider credentials", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-connect-remove-"));
    const state: ProviderState = {
      status: {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      },
      credential: null,
      disconnectFails: false,
    };
    let releaseConnect!: () => void;
    let markConnectStarted!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const connectStarted = new Promise<void>((resolve) => {
      markConnectStarted = resolve;
    });
    try {
      const baseProvider = provider("test-connected-provider", state);
      const delayedProvider: IntegrationProvider = {
        ...baseProvider,
        connect: async () => {
          markConnectStarted();
          await connectGate;
          state.credential = "present";
          return baseProvider.connect!(["records.read"]);
        },
      };
      const registry = new RegistryRuntime(root, [packaged(connectedManifest, delayedProvider)]);
      await registry.install(connectedManifest.id);
      const connecting = registry.connect(connectedManifest.id);
      await connectStarted;
      const removal = registry.remove(connectedManifest.id);
      releaseConnect();
      await connecting;
      await removal;
      expect(state.credential).toBeNull();
      expect((await registry.list()).integrations[0]?.installed).toBe(false);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe("IntegrationRegistry tool availability reasons", () => {
  const optInEventsManifest: IntegrationManifest = {
    ...connectedManifest,
    capabilities: connectedManifest.capabilities.map((capability) =>
      capability.id === "events.read" ? { ...capability, access: "opt-in" } : capability,
    ),
  };
  const connectedState = (grantedCapabilities: Array<string>): ProviderState => ({
    status: { state: "connected", accountLabel: "Test User", grantedCapabilities, message: null },
    credential: "present",
    disconnectFails: false,
  });
  const withRegistry = async (
    prefix: string,
    integrations: ConstructorParameters<typeof RegistryRuntime>[1],
    run: (registry: RegistryRuntime) => Promise<void>,
  ) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
    const registry = new RegistryRuntime(root, integrations);
    try {
      await run(registry);
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  };
  const blockingPrepare = (state: ProviderState) => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let block = false;
    const implementation: IntegrationProvider = {
      ...provider("test-fixture-provider", state),
      prepare: async () => {
        if (!block) return;
        markStarted();
        await released;
      },
    };
    return {
      implementation,
      started,
      release,
      arm: () => {
        block = true;
      },
    };
  };

  // regression: #328 fix(integrations): explain dynamic tool rejections and wait out credential refresh
  it("names the capability that is not selected and the one that is not granted", async () => {
    const state = connectedState(["records.read"]);
    await withRegistry(
      "tritonai-tool-reasons-capability-",
      [packaged(optInEventsManifest, provider("test-connected-provider", state))],
      async (registry) => {
        await registry.list();
        expect(registry.toolAvailabilitySync("test.events.list")).toEqual({
          available: false,
          reason: "not_installed",
          detail: "Test Cloud Records is turned off. Turn it on in Settings > Plugins.",
        });
        await registry.install(optInEventsManifest.id);
        expect(registry.toolAvailabilitySync("test.records.list")).toEqual({ available: true });
        expect(registry.toolAvailabilitySync("test.events.list")).toEqual({
          available: false,
          reason: "capability_not_selected",
          detail:
            "the Events capability is not enabled. Enable it for Test Cloud Records in Settings > Plugins.",
        });

        await registry.setCapabilityEnabled(optInEventsManifest.id, "events.read", true);
        expect(registry.toolAvailabilitySync("test.events.list")).toEqual({
          available: false,
          reason: "capability_not_granted",
          detail:
            "the Events capability is enabled but not granted. Reconnect Test Cloud Records in Settings > Plugins to authorize it.",
        });
        expect(registry.isToolAvailableSync("test.events.list")).toBe(false);

        state.status = { ...state.status, grantedCapabilities: ["records.read", "events.read"] };
        await registry.list();
        expect(registry.toolAvailabilitySync("test.events.list")).toEqual({ available: true });

        await registry.setEnabled(optInEventsManifest.id, false);
        expect(registry.toolAvailabilitySync("test.events.list")).toMatchObject({
          available: false,
          reason: "disabled",
        });
        expect(registry.toolAvailabilitySync("test.missing.tool")).toMatchObject({
          available: false,
          reason: "unknown_tool",
        });
      },
    );
  });

  // regression: #328 fix(integrations): explain dynamic tool rejections and wait out credential refresh
  it("treats an in-flight credential refresh as transient and waits for it", async () => {
    const state = connectedState(["fixture.read"]);
    const prepare = blockingPrepare(state);
    await withRegistry(
      "tritonai-tool-reasons-refresh-",
      [packaged(fixtureManifest, prepare.implementation)],
      async (registry) => {
        await registry.install(fixtureManifest.id);
        await registry.list();
        expect(registry.toolAvailabilitySync("test.fixture.read")).toEqual({ available: true });

        prepare.arm();
        const invocation = registry.invokeTool("test.fixture.read", {});
        await prepare.started;
        expect(registry.toolAvailabilitySync("test.fixture.read")).toEqual({
          available: false,
          reason: "connection_changing",
          detail: "Test Fixture is refreshing its connection. Try again shortly.",
        });

        const waited = registry.awaitToolAvailability("test.fixture.read");
        prepare.release();
        await expect(waited).resolves.toEqual({ available: true });
        await expect(invocation).resolves.toMatchObject({ toolName: "test.fixture.read" });
      },
    );
  });

  // regression: #339 fix(integrations): re-sample a stale tool summary instead of reporting a phantom refresh
  it("re-samples a stale summary when no provider work remains to wait on", async () => {
    const state = connectedState(["records.read", "events.read"]);
    let markStatusStarted!: () => void;
    const statusStarted = new Promise<void>((resolve) => {
      markStatusStarted = resolve;
    });
    let releaseStatus!: () => void;
    const statusReleased = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    let blockStatus = false;
    let statusChecks = 0;
    const blockingStatus: IntegrationProvider = {
      ...provider("test-connected-provider", state),
      status: async () => {
        statusChecks += 1;
        if (blockStatus) {
          blockStatus = false;
          markStatusStarted();
          await statusReleased;
        }
        return state.status;
      },
    };
    await withRegistry(
      "tritonai-tool-reasons-stale-summary-",
      [packaged(optInEventsManifest, blockingStatus)],
      async (registry) => {
        await registry.install(optInEventsManifest.id);
        await registry.list();
        expect(registry.toolAvailabilitySync("test.events.list")).toMatchObject({
          available: false,
        });

        // The capability is persisted before its summary lands, and no provider work is in
        // flight, so the cached summary is all that stands between the tool and the caller.
        blockStatus = true;
        const checksBeforeEnabling = statusChecks;
        const enabling = registry.setCapabilityEnabled(optInEventsManifest.id, "events.read", true);
        await statusStarted;
        expect(registry.toolAvailabilitySync("test.events.list")).toMatchObject({
          available: false,
          reason: "connection_changing",
        });

        const waited = [
          registry.awaitToolAvailability("test.events.list"),
          registry.awaitToolAvailability("test.events.list"),
        ];
        releaseStatus();
        await expect(Promise.all(waited)).resolves.toEqual([
          { available: true },
          { available: true },
        ]);
        await enabling;
        // The enable's own summary corrected availability, so neither queued sample re-checks.
        expect(statusChecks - checksBeforeEnabling).toBe(1);
      },
    );
  });
});
