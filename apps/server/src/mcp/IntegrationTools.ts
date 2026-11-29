import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import * as Integrations from "../integrations/IntegrationRegistry.ts";
import type { IntegrationProviderTool } from "../integrations/IntegrationRegistry.ts";
import { integrationToolJsonSchema } from "../integrations/IntegrationTool.ts";
import { describeUnavailableIntegrationTool } from "../integrations/IntegrationToolFailure.ts";
import {
  checkIntegrationToolAvailabilitySync,
  createRegistryAvailabilityProbe,
  gateIntegrationToolAvailability,
  integrationToolInvocationContext,
  invokeGatedIntegrationTool,
  isToolDisclosable,
  traceIntegrationToolRejection,
  type IntegrationToolAvailabilityProbe,
} from "../integrations/IntegrationToolGate.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { assertLiveCaller, loadCaller, type Caller } from "./threadAccess.ts";

export class IntegrationToolRegistrationError extends Schema.TaggedError<IntegrationToolRegistrationError>()(
  "IntegrationToolRegistrationError",
  { toolName: Schema.String },
) {
  override get message(): string {
    return `Integration tool ${this.toolName} conflicts with an existing MCP tool name.`;
  }
}

const INTEGRATION_INVOCATION_CAPABILITY = "integrations.invoke" as const;

const canUseIntegrationMcpTools = (scope: McpInvocationContext.McpInvocationScope) =>
  scope.capabilities.has(INTEGRATION_INVOCATION_CAPABILITY) &&
  scope.thread?.integrationToolsViaDynamicTools !== true;

const canApproveMcpPluginWrite = (scope: McpInvocationContext.McpInvocationScope) =>
  scope.thread !== undefined || scope.client?.access === "full-access";

const invocationCanUseIntegrations = (): boolean => {
  const fiber = Fiber.getCurrent();
  if (!fiber) return false;
  const scope = Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope !== undefined && canUseIntegrationMcpTools(scope);
};

function mcpToolErrorResult(code: string, text: string): McpSchema.CallToolResult {
  return new McpSchema.CallToolResult({
    isError: true,
    structuredContent: { error: code },
    content: [{ type: "text", text }],
  });
}

function sameAuthorizingRunOrTask(before: Caller, after: Caller): boolean {
  if (before.caller === undefined) return true;
  if (after.caller === undefined) return false;
  const providerInstanceId = before.scope.thread?.providerInstanceId;
  if (before.caller.activeRunId !== null) {
    if (after.caller.activeRunId === before.caller.activeRunId) return true;
    // A background subagent launched during `before.caller.activeRunId` keeps acting after that
    // root run settles; `pendingBackgroundTasks` is hidden while an active run exists.
    return (
      after.caller.activeRunId === null &&
      after.caller.latestRunId === before.caller.activeRunId &&
      (after.caller.pendingBackgroundTasks ?? []).some(
        (task) => task.kind === "subagent" && task.providerInstanceId === providerInstanceId,
      )
    );
  }
  const beforeTaskIds = new Set(
    (before.caller.pendingBackgroundTasks ?? [])
      .filter((task) => task.kind === "subagent" && task.providerInstanceId === providerInstanceId)
      .map((task) => task.taskId),
  );
  return (after.caller.pendingBackgroundTasks ?? []).some(
    (task) =>
      task.kind === "subagent" &&
      task.providerInstanceId === providerInstanceId &&
      beforeTaskIds.has(task.taskId),
  );
}

/** Runtime JSON schemas come from the plugin SDK; access declarations remain host-owned. */
export function toolRegistration(
  definition: IntegrationProviderTool,
  probe: IntegrationToolAvailabilityProbe,
) {
  const invokeTool = (payload: unknown, beforeWriteCaller?: Caller) =>
    Effect.withFiber((fiber) => {
      const invocation = Context.getUnsafe(
        fiber.context,
        McpInvocationContext.McpInvocationContext,
      );
      return Effect.gen(function* () {
        const threadId = invocation.thread?.threadId;
        const clientSessionId = invocation.client?.sessionId;
        const rejectSession = (detail: string) =>
          traceIntegrationToolRejection({
            transport: "mcp",
            threadId,
            clientSessionId,
            toolName: definition.name,
            canonicalName: definition.name,
            reason: "session_unavailable",
            detail,
          }).pipe(
            Effect.as(
              mcpToolErrorResult(
                "integration_tool_unavailable",
                describeUnavailableIntegrationTool({
                  toolName: definition.name,
                  reason: "session_unavailable",
                  detail,
                }),
              ),
            ),
          );
        if (!canUseIntegrationMcpTools(invocation)) {
          return yield* rejectSession("This MCP credential cannot invoke plugin tools.");
        }
        const expectedServiceEnvironment = definition.readOnly
          ? undefined
          : Integrations.getIntegrationRegistryOptional()?.toolServiceEnvironmentSync?.(
              definition.name,
            )?.id;
        const gate = yield* gateIntegrationToolAvailability({
          transport: "mcp",
          threadId,
          clientSessionId,
          toolName: definition.name,
          checkAvailability: probe.checkSync,
          awaitAvailability: probe.awaitAvailable,
        });
        if (!gate.available) {
          return mcpToolErrorResult(gate.code, gate.text);
        }
        if (gate.waited) {
          if (
            invocation.expiresAt !== undefined &&
            (yield* Clock.currentTimeMillis) >= invocation.expiresAt
          ) {
            return yield* rejectSession("This MCP credential expired while waiting for the tool.");
          }
          if (invocation.revalidate !== undefined) {
            const fresh = yield* invocation.revalidate();
            if (
              fresh === undefined ||
              !canUseIntegrationMcpTools(fresh) ||
              (!definition.readOnly && !canApproveMcpPluginWrite(fresh))
            ) {
              return yield* rejectSession("This MCP credential is no longer valid.");
            }
          }
          if (beforeWriteCaller !== undefined) {
            const afterWriteCaller = yield* loadCaller();
            yield* assertLiveCaller(afterWriteCaller);
            if (!sameAuthorizingRunOrTask(beforeWriteCaller, afterWriteCaller)) {
              return yield* new OrchestratorMcpFailure({
                code: "parent_not_active",
                message: "The calling provider no longer owns an active thread run.",
              });
            }
          }
        }
        // Harness gives this bearer only to its managed provider runtime (which enforces the
        // selected task mode before issuing an MCP write call) or a full-access outside MCP
        // client. The write wrapper enforces that boundary before reaching here.
        const outcome = yield* invokeGatedIntegrationTool({
          transport: "mcp",
          threadId,
          clientSessionId,
          toolName: definition.name,
          canonicalName: gate.canonicalName ?? definition.name,
          invoke: (signal) =>
            Integrations.getIntegrationRegistry().invokeTool(
              definition.name,
              payload,
              integrationToolInvocationContext({
                signal,
                writeApproved: !definition.readOnly,
                expectedServiceEnvironment,
              }),
            ),
        });
        if (!outcome.ok) {
          return mcpToolErrorResult(outcome.failure.code, outcome.failure.text);
        }
        return new McpSchema.CallToolResult({
          isError: false,
          structuredContent: outcome.value,
          content: [{ type: "text", text: outcome.serialized }],
        });
      });
    });

  const registration = {
    tool: new McpSchema.Tool({
      name: definition.name,
      description: definition.description,
      inputSchema: integrationToolJsonSchema(definition),
      annotations: {
        title: definition.name,
        readOnlyHint: definition.readOnly,
        destructiveHint: definition.destructive ?? !definition.readOnly,
        idempotentHint: definition.idempotent ?? definition.readOnly,
        openWorldHint: definition.openWorld,
      },
    }),
    annotations: Context.make(
      McpSchema.EnabledWhen,
      () =>
        invocationCanUseIntegrations() &&
        isToolDisclosable(checkIntegrationToolAvailabilitySync(definition.name, probe.checkSync)),
    ),
  };
  return {
    tool: registration.tool,
    annotations: registration.annotations,
    handler: definition.readOnly
      ? McpToolAccess.reads((payload: unknown) => invokeTool(payload))
      : McpToolAccess.writesWithCapability((payload: unknown, caller) =>
          canApproveMcpPluginWrite(caller.scope)
            ? invokeTool(payload, caller)
            : Effect.fail(
                new OrchestratorMcpFailure({
                  code: "capability_denied",
                  message:
                    "Plugin writes require a full-access outside MCP client or approval through a T3-launched provider.",
                }),
              ),
        ),
  };
}

export const activeToolAvailability = createRegistryAvailabilityProbe(
  Integrations.getIntegrationRegistryOptional,
);
