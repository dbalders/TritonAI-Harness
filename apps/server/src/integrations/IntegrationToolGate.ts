import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type {
  IntegrationInvocationContext,
  IntegrationToolAvailability,
  RegistryRuntime,
} from "./IntegrationRegistry.ts";
import {
  describeIntegrationToolFailure,
  describeUnavailableIntegrationTool,
  IntegrationToolUnavailableError,
  type IntegrationToolFailure,
  type IntegrationToolUnavailableDetails,
} from "./IntegrationToolFailure.ts";

type IntegrationToolDeliveryTransport = "codex-dynamic" | "mcp";

export type IntegrationToolGateAvailability =
  | { readonly available: true; readonly canonicalName?: string }
  | {
      readonly available: false;
      /** Integration tool behind the transport name, when there is one. */
      readonly canonicalName?: string;
      readonly reason: string;
      readonly detail?: string;
      /** In-flight provider work (such as a credential refresh) may make the tool available. */
      readonly transient?: boolean;
      /**
       * True when a transiently unavailable tool was already granted on the last confirmed
       * connection and may stay disclosed to MCP clients while refreshing.
       */
      readonly disclosable?: boolean;
    };

export interface IntegrationToolAvailabilityProbe {
  readonly checkSync: (name: string) => IntegrationToolGateAvailability;
  readonly awaitAvailable?: (
    name: string,
    options: { readonly signal: AbortSignal },
  ) => Promise<IntegrationToolGateAvailability>;
}

interface IntegrationToolRejection {
  readonly transport: IntegrationToolDeliveryTransport;
  readonly threadId?: ThreadId | undefined;
  readonly clientSessionId?: string | undefined;
  readonly toolName: string;
  readonly canonicalName?: string | undefined;
  readonly reason: string;
  readonly detail?: string | undefined;
}

type IntegrationToolGateDecision =
  | {
      readonly available: true;
      readonly canonicalName?: string;
      readonly waited: boolean;
    }
  | {
      readonly available: false;
      readonly code: "integration_tool_unavailable";
      readonly text: string;
    };

type IntegrationToolInvocationOutcome<A> =
  | { readonly ok: true; readonly value: A; readonly serialized: string }
  | { readonly ok: false; readonly failure: IntegrationToolFailure };

class IntegrationToolGateInvocationError extends Schema.TaggedError<IntegrationToolGateInvocationError>()(
  "IntegrationToolGateInvocationError",
  { cause: Schema.Defect() },
) {}

function mapRegistryAvailability(
  canonicalName: string,
  availability: IntegrationToolAvailability,
  disclosable = false,
): IntegrationToolGateAvailability {
  return availability.available
    ? { available: true, canonicalName }
    : {
        ...availability,
        canonicalName,
        transient: availability.reason === "connection_changing",
        ...(disclosable ? { disclosable: true } : {}),
      };
}

export function registryToolAvailability(
  registry:
    | (Pick<RegistryRuntime, "toolAvailabilitySync"> &
        Partial<Pick<RegistryRuntime, "isToolDisclosableSync">>)
    | null
    | undefined,
  canonicalName: string,
): IntegrationToolGateAvailability {
  if (!registry) {
    return {
      available: false,
      canonicalName,
      reason: "registry_unavailable",
      detail: "Integration plugins are not ready yet.",
    };
  }
  const current = registry.toolAvailabilitySync(canonicalName);
  const disclosable =
    !current.available &&
    current.reason === "connection_changing" &&
    registry.isToolDisclosableSync?.(canonicalName) === true;
  return mapRegistryAvailability(canonicalName, current, disclosable);
}

export async function awaitRegistryToolAvailability(
  registry:
    | (Pick<RegistryRuntime, "toolAvailabilitySync" | "awaitToolAvailability"> &
        Partial<Pick<RegistryRuntime, "isToolDisclosableSync">>)
    | null
    | undefined,
  canonicalName: string,
  options: { readonly signal: AbortSignal },
): Promise<IntegrationToolGateAvailability> {
  if (!registry) {
    return registryToolAvailability(registry, canonicalName);
  }
  const current = await registry.awaitToolAvailability(canonicalName, options);
  const disclosable =
    !current.available &&
    current.reason === "connection_changing" &&
    registry.isToolDisclosableSync?.(canonicalName) === true;
  return mapRegistryAvailability(canonicalName, current, disclosable);
}

export function createRegistryAvailabilityProbe(
  getRegistry: () =>
    | Pick<
        RegistryRuntime,
        "toolAvailabilitySync" | "awaitToolAvailability" | "isToolDisclosableSync"
      >
    | null
    | undefined,
): IntegrationToolAvailabilityProbe {
  return {
    checkSync: (name) => registryToolAvailability(getRegistry(), name),
    awaitAvailable: (name, options) => awaitRegistryToolAvailability(getRegistry(), name, options),
  };
}

export function checkIntegrationToolAvailabilitySync(
  name: string,
  check: ((name: string) => IntegrationToolGateAvailability) | undefined,
): IntegrationToolGateAvailability {
  if (!check) return { available: true };
  try {
    return check(name);
  } catch {
    return {
      available: false,
      reason: "availability_check_failed",
      detail: "Harness could not check whether this tool is available.",
    };
  }
}

export function isToolDisclosable(availability: IntegrationToolGateAvailability): boolean {
  return (
    availability.available || (availability.transient === true && availability.disclosable === true)
  );
}

export function integrationToolUnavailableError(
  details: IntegrationToolUnavailableDetails,
): IntegrationToolUnavailableError {
  return new IntegrationToolUnavailableError(describeUnavailableIntegrationTool(details), details);
}

/**
 * Builds the host invocation context passed to `IntegrationRegistry.invokeTool`.
 * Callers must pass `writeApproved: true` only after satisfying their transport's approval
 * boundary; omitted or `false` leaves the registry's write gate closed.
 */
export function integrationToolInvocationContext(input: {
  readonly signal: AbortSignal;
  readonly writeApproved?: boolean | undefined;
  readonly expectedServiceEnvironment?: string | undefined;
}): IntegrationInvocationContext {
  return {
    signal: input.signal,
    ...(input.writeApproved === true ? { writeApproved: true } : {}),
    ...(input.expectedServiceEnvironment === undefined
      ? {}
      : { expectedServiceEnvironment: input.expectedServiceEnvironment }),
  };
}

function serializeIntegrationToolResult(value: unknown): string | undefined {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return undefined;
  }
}

/**
 * Records a refused plugin tool call in the server trace. Logs reach the trace file only as events
 * on an active span, so each rejection gets its own.
 */
export const traceIntegrationToolRejection = (rejection: IntegrationToolRejection) =>
  Effect.logWarning("integrations.tool.rejected", rejection).pipe(
    Effect.withSpan("integrations.tool.rejected", {
      attributes: {
        "integration.transport": rejection.transport,
        ...(rejection.threadId ? { "thread.id": rejection.threadId } : {}),
        ...(rejection.clientSessionId
          ? { "mcp.client.session_id": rejection.clientSessionId }
          : {}),
        "tool.name": rejection.toolName,
        "integration.tool.unavailable.reason": rejection.reason,
        ...(rejection.canonicalName ? { "integration.tool.name": rejection.canonicalName } : {}),
        ...(rejection.detail ? { "integration.tool.unavailable.detail": rejection.detail } : {}),
      },
    }),
  );

const traceIntegrationToolFailure = (failure: {
  readonly transport: IntegrationToolDeliveryTransport;
  readonly threadId?: ThreadId | undefined;
  readonly clientSessionId?: string | undefined;
  readonly toolName: string;
  readonly canonicalName?: string | undefined;
  readonly code: string;
}) =>
  Effect.logWarning("integrations.tool.failed", failure).pipe(
    Effect.withSpan("integrations.tool.failed", {
      attributes: {
        "integration.transport": failure.transport,
        ...(failure.threadId ? { "thread.id": failure.threadId } : {}),
        ...(failure.clientSessionId ? { "mcp.client.session_id": failure.clientSessionId } : {}),
        "tool.name": failure.toolName,
        "integration.tool.failure.code": failure.code,
        ...(failure.canonicalName ? { "integration.tool.name": failure.canonicalName } : {}),
      },
    }),
  );

/**
 * Shared host availability gate for plugin tool calls across Codex dynamic tools and MCP.
 * Transient unavailability (`connection_changing`) is waited out once via `awaitAvailability`
 * before refusing; every refusal is traced and formatted with the same agent-facing explanation.
 */
export const gateIntegrationToolAvailability = Effect.fn("IntegrationToolGate.gateAvailability")(
  function* (input: {
    readonly transport: IntegrationToolDeliveryTransport;
    readonly threadId?: ThreadId | undefined;
    readonly clientSessionId?: string | undefined;
    readonly toolName: string;
    readonly checkAvailability?: ((name: string) => IntegrationToolGateAvailability) | undefined;
    readonly awaitAvailability?:
      | ((
          name: string,
          options: { readonly signal: AbortSignal },
        ) => Promise<IntegrationToolGateAvailability>)
      | undefined;
  }): Effect.fn.Return<IntegrationToolGateDecision> {
    let availability = checkIntegrationToolAvailabilitySync(
      input.toolName,
      input.checkAvailability,
    );
    let waited = false;
    const awaitAvailability = input.awaitAvailability;
    if (!availability.available && availability.transient && awaitAvailability) {
      waited = true;
      const initial = availability;
      // @effect-diagnostics-next-line effectTryWithoutCatch:off -- A failed availability wait retains the initial observed state.
      availability = yield* Effect.tryPromise((signal) =>
        awaitAvailability(input.toolName, { signal }),
      ).pipe(Effect.orElseSucceed(() => initial));
    }
    if (!availability.available) {
      const details: IntegrationToolUnavailableDetails = {
        toolName: availability.canonicalName ?? input.toolName,
        reason: availability.reason,
        ...(availability.detail ? { detail: availability.detail } : {}),
      };
      yield* traceIntegrationToolRejection({
        transport: input.transport,
        threadId: input.threadId,
        clientSessionId: input.clientSessionId,
        toolName: input.toolName,
        canonicalName: availability.canonicalName,
        reason: availability.reason,
        detail: availability.detail,
      });
      return {
        available: false,
        code: "integration_tool_unavailable",
        text: describeUnavailableIntegrationTool(details),
      } as const;
    }
    return {
      available: true,
      ...(availability.canonicalName ? { canonicalName: availability.canonicalName } : {}),
      waited,
    } as const;
  },
);

/**
 * Runs an admitted plugin tool invocation through the shared failure-classification, serialization,
 * and tracing boundary. Invoke-time unavailability rejections, provider/operation failures, and
 * unserializable results are traced on dedicated spans and mapped through
 * `describeIntegrationToolFailure`.
 */
export const invokeGatedIntegrationTool = Effect.fn("IntegrationToolGate.invoke")(function* <
  A,
>(input: {
  readonly transport: IntegrationToolDeliveryTransport;
  readonly threadId?: ThreadId | undefined;
  readonly clientSessionId?: string | undefined;
  readonly toolName: string;
  readonly canonicalName?: string | undefined;
  readonly invoke: (signal: AbortSignal) => Promise<A>;
}): Effect.fn.Return<IntegrationToolInvocationOutcome<A>> {
  const result = yield* Effect.result(
    Effect.tryPromise({
      try: (signal) => input.invoke(signal),
      catch: (cause) => new IntegrationToolGateInvocationError({ cause }),
    }),
  );
  if (result._tag === "Failure") {
    const { cause } = result.failure;
    const failure = describeIntegrationToolFailure(cause);
    if (cause instanceof IntegrationToolUnavailableError && cause.details) {
      yield* traceIntegrationToolRejection({
        transport: input.transport,
        threadId: input.threadId,
        clientSessionId: input.clientSessionId,
        toolName: input.toolName,
        canonicalName: cause.details.toolName,
        reason: cause.details.reason,
        detail: cause.details.detail,
      });
    } else {
      yield* traceIntegrationToolFailure({
        transport: input.transport,
        threadId: input.threadId,
        clientSessionId: input.clientSessionId,
        toolName: input.toolName,
        canonicalName: input.canonicalName,
        code: failure.code,
      });
    }
    return { ok: false, failure } as const;
  }
  const serialized = serializeIntegrationToolResult(result.success);
  if (serialized === undefined) {
    yield* traceIntegrationToolFailure({
      transport: input.transport,
      threadId: input.threadId,
      clientSessionId: input.clientSessionId,
      toolName: input.toolName,
      canonicalName: input.canonicalName,
      code: "invalid_result",
    });
    return {
      ok: false,
      failure: {
        code: "integration_tool_failed",
        text: "The tool returned an invalid result.",
      },
    } as const;
  }
  return { ok: true, value: result.success, serialized } as const;
});
