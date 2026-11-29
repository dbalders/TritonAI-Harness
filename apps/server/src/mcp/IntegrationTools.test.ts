import * as ServerSettings from "../serverSettings.ts";
import { expect, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  IntegrationOperationError,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpRouter } from "effect/http";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { EmptyIntegrationToolInput } from "../integrations/IntegrationTool.ts";
import * as Integrations from "../integrations/IntegrationRegistry.ts";
import type { IntegrationToolAvailabilityProbe } from "../integrations/IntegrationToolGate.ts";
import {
  integrationToolsRegistrationLayer as registrationLayer,
  integrationToolsRegistrationLayerFor as registrationLayerFor,
  toolkitRegistration,
  layerMcpTransport,
} from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { liveThreadShell, liveThreadsLayer } from "./McpToolAccess.testkit.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "integration-mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "integration-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const invocation = (
  capabilities: McpInvocationContext.McpInvocationScope["capabilities"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  client: undefined,
  thread: {
    threadId: ThreadId.make("thread-1"),
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  capabilities,
  issuedAt: 1,
  expiresAt: 2,
});

const fixtureTool = {
  name: "fixture.read",
  description: "Read deterministic fixture data.",
  input: EmptyIntegrationToolInput,
  readOnly: true,
  openWorld: false,
} as const;

const writeFixtureTool = {
  ...fixtureTool,
  name: "fixture.write",
  description: "Write deterministic fixture data.",
  readOnly: false,
  destructive: true,
  idempotent: false,
} as const;

const availableProbe: IntegrationToolAvailabilityProbe = {
  checkSync: (name) => ({ available: true, canonicalName: name }),
};

const registryWith = (definitions: ReadonlyArray<typeof fixtureTool>) => ({
  toolDefinitions: () => definitions,
});

const testLayer = registrationLayerFor([fixtureTool], availableProbe).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      McpServer.McpServer.layer,
      Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: () => Effect.succeed(null),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    ),
  ),
);

const builtInFixtureToolkit = Toolkit.make(
  Tool.make(fixtureTool.name, {
    description: "Existing built-in fixture tool.",
    parameters: EmptyIntegrationToolInput,
    success: Schema.Unknown,
  }),
);
const serverWithBuiltInFixture = toolkitRegistration(
  builtInFixtureToolkit,
  McpToolAccess.toLayer(builtInFixtureToolkit, {
    "fixture.read": McpToolAccess.reads(() => Effect.succeed({ existing: true })),
  }),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      McpServer.McpServer.layer,
      Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: () => Effect.succeed(null),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    ),
  ),
);

it.effect("awaits the canonical registry catalog before the MCP layer becomes available", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      expect(server.tools.map(({ tool }) => tool.name)).toEqual([fixtureTool.name]);
    }).pipe(
      Effect.provide(
        registrationLayer(new Set(), async () => registryWith([fixtureTool])).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              McpServer.McpServer.layer,
              Layer.succeed(ThreadManagementService.ThreadManagementService, {
                getThreadShell: () => Effect.succeed(null),
              } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
            ),
          ),
        ),
      ),
    ),
  ),
);

it.effect("registers write-capable tools with conservative MCP annotations", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      expect(server.tools[0]?.tool.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      });
    }).pipe(
      Effect.provide(
        registrationLayerFor([writeFixtureTool], availableProbe).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              McpServer.McpServer.layer,
              Layer.succeed(ThreadManagementService.ThreadManagementService, {
                getThreadShell: () => Effect.succeed(null),
              } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
            ),
          ),
        ),
      ),
    ),
  ),
);

it.effect("rejects integration tool names that collide with existing MCP tools", () =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      Effect.void.pipe(
        Effect.provide(
          registrationLayerFor([fixtureTool], availableProbe).pipe(
            Layer.provideMerge(serverWithBuiltInFixture),
          ),
        ),
      ),
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(Cause.pretty(exit.cause)).toContain(
        "Integration tool fixture.read conflicts with an existing MCP tool name.",
      );
    }
  }).pipe(Effect.scoped),
);

it.effect("rejects reserved built-in names before built-in registration completes", () =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      Effect.void.pipe(
        Effect.provide(
          registrationLayerFor([fixtureTool], availableProbe, new Set([fixtureTool.name])).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                McpServer.McpServer.layer,
                Layer.succeed(ThreadManagementService.ThreadManagementService, {
                  getThreadShell: () => Effect.succeed(null),
                } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
              ),
            ),
          ),
        ),
      ),
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(Cause.pretty(exit.cause)).toContain(
        "Integration tool fixture.read conflicts with an existing MCP tool name.",
      );
    }
  }).pipe(Effect.scoped),
);

// regression: fc95a4c143 fix(server): bound model-facing integration results
it.effect("preserves bounded results and reports omitted results as completed MCP calls", () => {
  const invokeTool = vi
    .fn<Integrations.RegistryRuntime["invokeTool"]>()
    .mockResolvedValueOnce({ records: [{ id: "record-1" }] })
    .mockResolvedValueOnce(Integrations.INTEGRATION_TOOL_RESULT_OMITTED);
  const registrySpy = vi.spyOn(Integrations, "getIntegrationRegistry").mockReturnValue({
    invokeTool,
  } as unknown as Integrations.RegistryRuntime);
  const authorized = invocation(new Set(["integrations.invoke"]));

  return Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const bounded = yield* server
        .callTool({ name: "fixture.read", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, authorized),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(bounded.isError).toBe(false);
      expect(bounded.structuredContent).toEqual({ records: [{ id: "record-1" }] });
      expect(bounded.content).toEqual([{ type: "text", text: '{"records":[{"id":"record-1"}]}' }]);

      const omitted = yield* server
        .callTool({ name: "fixture.read", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, authorized),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(omitted.isError).toBe(false);
      expect(omitted.structuredContent).toEqual(Integrations.INTEGRATION_TOOL_RESULT_OMITTED);
      expect(omitted.content).toEqual([
        {
          type: "text",
          text: '{"resultOmitted":true,"reason":"integration_tool_result_omitted","message":"Integration tool completed, but its result was omitted."}',
        },
      ]);
      expect(invokeTool).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(testLayer)),
  ).pipe(Effect.ensuring(Effect.sync(() => registrySpy.mockRestore())));
});

it.effect("preserves both outer MCP channels for a deduplicated remote MCP result", () => {
  const structuredContent = { records: [{ id: "record-1" }], nextCursor: "page-2" };
  const normalized = Integrations.normalizeIntegrationToolResult({
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
    resultType: "complete",
  });
  const registrySpy = vi.spyOn(Integrations, "getIntegrationRegistry").mockReturnValue({
    invokeTool: async () => normalized,
  } as unknown as Integrations.RegistryRuntime);
  return Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({ name: "fixture.read", arguments: {} })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(new Set(["integrations.invoke"])),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const expected = { structuredContent, resultType: "complete" };
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual(expected);
      expect(result.content).toEqual([{ type: "text", text: JSON.stringify(expected) }]);
    }).pipe(Effect.provide(testLayer)),
  ).pipe(Effect.ensuring(Effect.sync(() => registrySpy.mockRestore())));
});

// regression: #304 fix(server): show agents why integration tool calls fail
it.effect("tells MCP agents why a call failed only through safe errors", () => {
  const invokeTool = vi
    .fn<Integrations.RegistryRuntime["invokeTool"]>()
    .mockRejectedValueOnce(
      new IntegrationOperationError({
        code: "invalid_input",
        message:
          "Input for integration tool fixture.read did not match its declared schema: operations[0].changes: unexpected property",
      }),
    )
    .mockRejectedValueOnce(
      new Integrations.IntegrationProviderPublicError("Workflow wf-1 was not found."),
    )
    .mockRejectedValueOnce(new Error("401 from https://n8n.invalid?token=SECRET_TOKEN"));
  const registrySpy = vi.spyOn(Integrations, "getIntegrationRegistry").mockReturnValue({
    invokeTool,
  } as unknown as Integrations.RegistryRuntime);
  const authorized = invocation(new Set(["integrations.invoke"]));

  return Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = server
        .callTool({ name: "fixture.read", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, authorized),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

      const invalid = yield* call;
      expect(invalid.isError).toBe(true);
      expect(invalid.structuredContent).toEqual({ error: "invalid_input" });
      expect(invalid.content).toEqual([
        {
          type: "text",
          text: "Integration tool call failed (invalid_input): Input for integration tool fixture.read did not match its declared schema: operations[0].changes: unexpected property",
        },
      ]);

      const providerFailure = yield* call;
      expect(providerFailure.isError).toBe(true);
      expect(providerFailure.structuredContent).toEqual({ error: "provider_error" });
      expect(providerFailure.content).toEqual([
        { type: "text", text: "Integration tool call failed: Workflow wf-1 was not found." },
      ]);

      const unknown = yield* call;
      expect(unknown.isError).toBe(true);
      expect(unknown.structuredContent).toEqual({ error: "integration_tool_failed" });
      expect(unknown.content).toEqual([{ type: "text", text: "Tool call failed." }]);
    }).pipe(Effect.provide(testLayer)),
  ).pipe(Effect.ensuring(Effect.sync(() => registrySpy.mockRestore())));
});

it.effect("hides integration tools from MCP credentials without integration access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const enabledWhen = Context.getUnsafe(server.tools[0]!.annotations, McpSchema.EnabledWhen);
      const visible = yield* Effect.sync(() => enabledWhen({} as never)).pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          invocation(new Set(["preview"])),
        ),
      );
      expect(visible).toBe(false);
      const result = yield* server
        .callTool({ name: "fixture.read", arguments: {} })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(new Set(["preview"])),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.flip,
        );
      expect(result).toBeInstanceOf(McpSchema.InvalidParams);
      expect(result.message).toContain("not found");
    }).pipe(Effect.provide(testLayer)),
  ),
);

it.effect("hides and rejects an unavailable tool despite read authorization", () => {
  let availabilityChecks = 0;
  const unavailableProbe: IntegrationToolAvailabilityProbe = {
    checkSync: (name) => {
      availabilityChecks += 1;
      return {
        available: false,
        canonicalName: name,
        reason: "not_connected",
        detail: "Fixture is not connected.",
      };
    },
  };
  return Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const enabledWhen = Context.getUnsafe(server.tools[0]!.annotations, McpSchema.EnabledWhen);
      const authorized = invocation(new Set(["integrations.invoke"]));
      const visible = yield* Effect.sync(() => enabledWhen({} as never)).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, authorized),
      );
      expect(visible).toBe(false);
      const result = yield* server
        .callTool({ name: "fixture.read", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, authorized),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.flip,
        );
      expect(result).toBeInstanceOf(McpSchema.InvalidParams);
      expect(result.message).toContain("not found");
      expect(availabilityChecks).toBe(2);
    }).pipe(
      Effect.provide(
        registrationLayerFor([fixtureTool], unavailableProbe).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              McpServer.McpServer.layer,
              Layer.succeed(ThreadManagementService.ThreadManagementService, {
                getThreadShell: () => Effect.succeed(null),
              } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
            ),
          ),
        ),
      ),
    ),
  );
});

it.effect.each(["approval-required", "auto"] as const)(
  "denies an outside plugin write without full-access approval: %s",
  (access) => {
    const invokeTool = vi
      .fn<Integrations.RegistryRuntime["invokeTool"]>()
      .mockResolvedValue({ ok: true });
    const registrySpy = vi
      .spyOn(Integrations, "getIntegrationRegistry")
      .mockReturnValue({ invokeTool } as unknown as Integrations.RegistryRuntime);
    const scope: McpInvocationContext.McpInvocationScope = {
      ...invocation(new Set(["integrations.invoke"])),
      thread: undefined,
      client: { sessionId: "outside-read", label: "fixture", access },
    };
    return Effect.scoped(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const result = yield* server
          .callTool({ name: writeFixtureTool.name, arguments: {} })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toEqual({ error: "capability_denied" });
        expect(invokeTool).not.toHaveBeenCalled();
      }).pipe(
        Effect.provide(
          registrationLayerFor([writeFixtureTool], availableProbe).pipe(
            Layer.provideMerge(Layer.mergeAll(McpServer.McpServer.layer, liveThreadsLayer)),
          ),
        ),
      ),
    ).pipe(Effect.ensuring(Effect.sync(() => registrySpy.mockRestore())));
  },
);

it.effect.each([true, false])(
  "permits a plugin write only while the provider owns a live run: %s",
  (active) => {
    const invokeTool = vi
      .fn<Integrations.RegistryRuntime["invokeTool"]>()
      .mockResolvedValue({ ok: true });
    const registrySpy = vi
      .spyOn(Integrations, "getIntegrationRegistry")
      .mockReturnValue({ invokeTool } as unknown as Integrations.RegistryRuntime);
    const scope = invocation(new Set(["integrations.invoke"]));
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed(liveThreadShell(threadId, active ? {} : { activeRunId: null })),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const result = yield* server
          .callTool({ name: writeFixtureTool.name, arguments: {} })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(result.isError).toBe(!active);
        if (active)
          expect(invokeTool).toHaveBeenCalledWith(
            writeFixtureTool.name,
            {},
            expect.objectContaining({ writeApproved: true }),
          );
        else {
          expect(result.structuredContent).toEqual({ error: "parent_not_active" });
          expect(invokeTool).not.toHaveBeenCalled();
        }
      }).pipe(
        Effect.provide(
          registrationLayerFor([writeFixtureTool], availableProbe).pipe(
            Layer.provideMerge(Layer.mergeAll(McpServer.McpServer.layer, threads)),
          ),
        ),
      ),
    ).pipe(Effect.ensuring(Effect.sync(() => registrySpy.mockRestore())));
  },
);

// regression: #460 avoid eager MCP copies of Codex dynamic plugin tools
it("keeps Codex plugin tools on their dynamic route while preserving core MCP and other clients", async () => {
  const invokeTool = vi
    .fn<Integrations.RegistryRuntime["invokeTool"]>()
    .mockResolvedValue({ ok: true });
  const registrySpy = vi
    .spyOn(Integrations, "getIntegrationRegistry")
    .mockReturnValue({ invokeTool } as unknown as Integrations.RegistryRuntime);
  const base = invocation(new Set(["integrations.invoke"]));
  const codexScope = {
    ...base,
    thread: { ...base.thread!, integrationToolsViaDynamicTools: true },
  };
  const claudeScope = {
    ...base,
    thread: { ...base.thread!, integrationToolsViaDynamicTools: false },
  };
  const scopes = new Map<string, McpInvocationContext.McpInvocationScope>([
    ["codexdynamic", codexScope],
    ["claudemcp", claudeScope],
    ["defaultmcp", base],
    [
      "outsidemcp",
      {
        ...base,
        thread: undefined,
        client: { sessionId: "outside-fixture", label: "Outside fixture", access: "full-access" },
      },
    ],
  ]);
  const core = Toolkit.make(
    Tool.make("core_fixture", {
      description: "Core fixture.",
      parameters: EmptyIntegrationToolInput,
      success: Schema.Unknown,
    }),
  );
  const coreLayer = toolkitRegistration(
    core,
    McpToolAccess.toLayer(core, {
      core_fixture: McpToolAccess.reads(() => Effect.succeed({ core: true })),
    }),
  );
  const app = HttpRouter.toWebHandler(
    layerMcpTransport(
      Layer.mergeAll(
        coreLayer,
        registrationLayerFor([fixtureTool, writeFixtureTool], availableProbe),
      ),
    ).pipe(
      Layer.provide(
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          resolve: (token) =>
            Effect.succeed(
              scopes.get(token) as McpInvocationContext.McpThreadInvocationScope | undefined,
            ),
        }),
      ),
      Layer.provide(liveThreadsLayer),
      Layer.provide(ServerSettings.layerTest()),
    ),
    { disableLogger: true },
  );
  const rpc = async (
    token: string,
    id: number,
    method: string,
    params: unknown,
    sessionId?: string,
  ) => {
    const response = await app.handler(
      new Request("http://fixture.invalid/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          ...(sessionId
            ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" }
            : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      }),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    const payload = JSON.parse(
      text.trim().startsWith("data:")
        ? text
            .split("\n")
            .find((line) => line.startsWith("data:"))!
            .slice(5)
        : text,
    );
    return { payload, sessionId: response.headers.get("mcp-session-id")! };
  };
  try {
    for (const token of scopes.keys()) {
      const hidden = token === "codexdynamic";
      const init = await rpc(token, 1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      });
      const list = await rpc(token, 2, "tools/list", {}, init.sessionId);
      expect(list.payload.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(
        hidden
          ? ["core_fixture"]
          : ["core_fixture", fixtureTool.name, writeFixtureTool.name].sort(),
      );
      const coreResult = await rpc(
        token,
        3,
        "tools/call",
        { name: "core_fixture", arguments: {} },
        init.sessionId,
      );
      expect(coreResult.payload.result.isError).not.toBe(true);
      for (const tool of [fixtureTool, writeFixtureTool]) {
        const before = invokeTool.mock.calls.length;
        const call = await rpc(
          token,
          4,
          "tools/call",
          { name: tool.name, arguments: {} },
          init.sessionId,
        );
        if (hidden) {
          expect(call.payload.error).toMatchObject({ code: -32602 });
          expect(call.payload.error.message).toContain("not found");
          expect(invokeTool.mock.calls.length).toBe(before);
        } else {
          expect(call.payload.result.isError).toBe(false);
          expect(invokeTool.mock.calls.length).toBe(before + 1);
        }
      }
    }
  } finally {
    await app.dispose();
    registrySpy.mockRestore();
  }
});

it.effect(
  "waits out disclosable transient refreshes on MCP while hiding ungranted refreshes and throwing probes",
  () => {
    const invokeTool = vi
      .fn<Integrations.RegistryRuntime["invokeTool"]>()
      .mockResolvedValue({ ok: true });
    const registrySpy = vi
      .spyOn(Integrations, "getIntegrationRegistry")
      .mockReturnValue({ invokeTool } as unknown as Integrations.RegistryRuntime);
    const authorized = invocation(new Set(["integrations.invoke"]));
    let nextResolution:
      | { readonly available: true; readonly canonicalName: string }
      | {
          readonly available: false;
          readonly canonicalName: string;
          readonly reason: string;
          readonly detail: string;
        } = { available: true, canonicalName: fixtureTool.name };

    const disclosableTransientProbe: IntegrationToolAvailabilityProbe = {
      checkSync: (name) => ({
        available: false,
        canonicalName: name,
        reason: "connection_changing",
        detail: "Fixture is refreshing its connection. Try again shortly.",
        transient: true,
        disclosable: true,
      }),
      awaitAvailable: async () => nextResolution,
    };
    const ungrantedTransientProbe: IntegrationToolAvailabilityProbe = {
      checkSync: (name) => ({
        available: false,
        canonicalName: name,
        reason: "connection_changing",
        detail: "Fixture is refreshing its connection. Try again shortly.",
        transient: true,
      }),
    };
    const throwingProbe: IntegrationToolAvailabilityProbe = {
      checkSync: () => {
        throw new Error("availability probe exploded");
      },
    };

    return Effect.scoped(
      Effect.gen(function* () {
        const disclosableServer = yield* McpServer.McpServer.pipe(
          Effect.provide(
            registrationLayerFor([fixtureTool], disclosableTransientProbe).pipe(
              Layer.provideMerge(Layer.mergeAll(McpServer.McpServer.layer, liveThreadsLayer)),
            ),
          ),
        );
        const succeeded = yield* disclosableServer
          .callTool({ name: fixtureTool.name, arguments: {} })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, authorized),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(succeeded.isError).toBe(false);
        expect(invokeTool).toHaveBeenCalledTimes(1);

        nextResolution = {
          available: false,
          canonicalName: fixtureTool.name,
          reason: "not_connected",
          detail: "Fixture is not connected. Connect it in Settings > Plugins.",
        };
        const refused = yield* disclosableServer
          .callTool({ name: fixtureTool.name, arguments: {} })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, authorized),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(refused.isError).toBe(true);
        expect(refused.structuredContent).toEqual({ error: "integration_tool_unavailable" });
        expect(refused.content).toEqual([
          {
            type: "text",
            text: "fixture.read is unavailable (not_connected): Fixture is not connected. Connect it in Settings > Plugins.",
          },
        ]);
        expect(invokeTool).toHaveBeenCalledTimes(1);

        for (const hiddenProbe of [ungrantedTransientProbe, throwingProbe]) {
          const hiddenServer = yield* McpServer.McpServer.pipe(
            Effect.provide(
              registrationLayerFor([fixtureTool], hiddenProbe).pipe(
                Layer.provideMerge(Layer.mergeAll(McpServer.McpServer.layer, liveThreadsLayer)),
              ),
            ),
          );
          const enabledWhen = Context.getUnsafe(
            hiddenServer.tools[0]!.annotations,
            McpSchema.EnabledWhen,
          );
          const visible = yield* Effect.sync(() => enabledWhen({} as never)).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, authorized),
          );
          expect(visible).toBe(false);
          const error = yield* hiddenServer
            .callTool({ name: fixtureTool.name, arguments: {} })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, authorized),
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.flip,
            );
          expect(error).toBeInstanceOf(McpSchema.InvalidParams);
        }
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => registrySpy.mockRestore())));
  },
);

it.effect(
  "refuses an MCP write if its authorizing run ends, changes, or its credential is revoked during an availability wait",
  () => {
    const invokeTool = vi
      .fn<Integrations.RegistryRuntime["invokeTool"]>()
      .mockResolvedValue({ ok: true });
    const registrySpy = vi
      .spyOn(Integrations, "getIntegrationRegistry")
      .mockReturnValue({ invokeTool } as unknown as Integrations.RegistryRuntime);

    let activeRunId: RunId | null = RunId.make("run:initial");
    let latestRunId: RunId | null = RunId.make("run:initial");
    let pendingBackgroundTasks: ReadonlyArray<{
      readonly taskId: string;
      readonly kind: "subagent";
      readonly providerInstanceId: ProviderInstanceId;
    }> = [];
    let onWait: () => void = () => undefined;
    let credentialStillValid = true;
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed({
          ...liveThreadShell(threadId, { activeRunId }),
          latestRunId,
          pendingBackgroundTasks,
        }),
    });
    const probe: IntegrationToolAvailabilityProbe = {
      checkSync: (name) => ({
        available: false,
        canonicalName: name,
        reason: "connection_changing",
        detail: "Fixture is refreshing its connection.",
        transient: true,
        disclosable: true,
      }),
      awaitAvailable: async (name) => {
        onWait();
        return { available: true, canonicalName: name };
      },
    };
    const scope: McpInvocationContext.McpInvocationScope = {
      ...invocation(new Set(["integrations.invoke"])),
      revalidate: () => Effect.succeed(credentialStillValid ? scope : undefined),
    };

    return Effect.scoped(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const callWrite = () =>
          server
            .callTool({ name: writeFixtureTool.name, arguments: {} })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        // Case 1: run ends while availability wait is pending.
        activeRunId = RunId.make("run:first");
        credentialStillValid = true;
        onWait = () => {
          activeRunId = null;
        };
        const endedRun = yield* callWrite();
        expect(endedRun.isError).toBe(true);
        expect(endedRun.structuredContent).toEqual({ error: "parent_not_active" });

        // Case 2: original run ends and a different run starts while availability wait is pending.
        activeRunId = RunId.make("run:second");
        onWait = () => {
          activeRunId = RunId.make("run:third");
        };
        const switchedRun = yield* callWrite();
        expect(switchedRun.isError).toBe(true);
        expect(switchedRun.structuredContent).toEqual({ error: "parent_not_active" });

        // Case 3: credential is revoked while availability wait is pending.
        activeRunId = RunId.make("run:fourth");
        latestRunId = activeRunId;
        pendingBackgroundTasks = [];
        onWait = () => {
          credentialStillValid = false;
        };
        const revoked = yield* callWrite();
        expect(revoked.isError).toBe(true);
        expect(revoked.structuredContent).toEqual({ error: "integration_tool_unavailable" });

        // Case 4: original run settles, a later run settles with a subagent -> refused.
        activeRunId = RunId.make("run:stale");
        latestRunId = activeRunId;
        pendingBackgroundTasks = [];
        credentialStillValid = true;
        onWait = () => {
          activeRunId = null;
          latestRunId = RunId.make("run:later");
          pendingBackgroundTasks = [
            {
              taskId: "subagent-later",
              kind: "subagent",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          ];
        };
        const laterSubagent = yield* callWrite();
        expect(laterSubagent.isError).toBe(true);
        expect(laterSubagent.structuredContent).toEqual({ error: "parent_not_active" });

        expect(invokeTool).not.toHaveBeenCalled();

        // Case 5: root run settles while its own background subagent continues -> allowed.
        activeRunId = RunId.make("run:background-owner");
        latestRunId = activeRunId;
        pendingBackgroundTasks = [];
        credentialStillValid = true;
        onWait = () => {
          activeRunId = null;
          pendingBackgroundTasks = [
            {
              taskId: "subagent-owner",
              kind: "subagent",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          ];
        };
        const continuingSubagent = yield* callWrite();
        expect(continuingSubagent.isError).toBe(false);
        expect(invokeTool).toHaveBeenCalledTimes(1);

        // Case 6: valid write that waits still pins the pre-wait service environment.
        let currentEnv = "development";
        const optionalSpy = vi
          .spyOn(Integrations, "getIntegrationRegistryOptional")
          .mockReturnValue({
            toolServiceEnvironmentSync: () => ({ id: currentEnv, label: `Env ${currentEnv}` }),
          } as unknown as Integrations.RegistryRuntime);
        try {
          activeRunId = RunId.make("run:fifth");
          latestRunId = activeRunId;
          pendingBackgroundTasks = [];
          credentialStillValid = true;
          onWait = () => {
            currentEnv = "production";
          };
          const pinned = yield* callWrite();
          expect(pinned.isError).toBe(false);
          expect(invokeTool).toHaveBeenCalledWith(
            writeFixtureTool.name,
            {},
            expect.objectContaining({
              writeApproved: true,
              expectedServiceEnvironment: "development",
            }),
          );
        } finally {
          optionalSpy.mockRestore();
        }
      }).pipe(
        Effect.provide(
          registrationLayerFor([writeFixtureTool], probe).pipe(
            Layer.provideMerge(Layer.mergeAll(McpServer.McpServer.layer, threads)),
          ),
        ),
      ),
    ).pipe(Effect.ensuring(Effect.sync(() => registrySpy.mockRestore())));
  },
);

it.effect("surfaces post-gate registry operation refusals with their exact code and text", () => {
  const invokeTool = vi
    .fn<Integrations.RegistryRuntime["invokeTool"]>()
    .mockRejectedValueOnce(
      new IntegrationOperationError({
        code: "disabled",
        message: "Fixture is not enabled.",
      }),
    )
    .mockRejectedValueOnce(
      new IntegrationOperationError({
        code: "capability_required",
        message: "Fixture read requires enabled access to fixture.read.",
      }),
    );
  const registrySpy = vi
    .spyOn(Integrations, "getIntegrationRegistry")
    .mockReturnValue({ invokeTool } as unknown as Integrations.RegistryRuntime);
  const authorized = invocation(new Set(["integrations.invoke"]));

  return Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = server
        .callTool({ name: fixtureTool.name, arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, authorized),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

      const disabled = yield* call;
      expect(disabled.isError).toBe(true);
      expect(disabled.structuredContent).toEqual({ error: "disabled" });
      expect(disabled.content).toEqual([
        { type: "text", text: "Integration tool call failed (disabled): Fixture is not enabled." },
      ]);

      const capability = yield* call;
      expect(capability.isError).toBe(true);
      expect(capability.structuredContent).toEqual({ error: "capability_required" });
      expect(capability.content).toEqual([
        {
          type: "text",
          text: "Integration tool call failed (capability_required): Fixture read requires enabled access to fixture.read.",
        },
      ]);
    }).pipe(Effect.provide(testLayer)),
  ).pipe(Effect.ensuring(Effect.sync(() => registrySpy.mockRestore())));
});
