// @effect-diagnostics nodeBuiltinImport:off - the persisted tool catalog fingerprint must be synchronous and deterministic.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import type { ThreadId, ProviderApprovalDecision, RuntimeMode } from "@t3tools/contracts";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";
import { describeUnavailableIntegrationTool } from "../integrations/IntegrationToolFailure.ts";
import {
  checkIntegrationToolAvailabilitySync,
  gateIntegrationToolAvailability,
  invokeGatedIntegrationTool,
  traceIntegrationToolRejection,
  type IntegrationToolGateAvailability,
} from "../integrations/IntegrationToolGate.ts";
import { describeToolCallForApproval } from "../integrations/IntegrationToolPreview.ts";
import {
  BROWSER_NAVIGATION_GRANT,
  browserNavigationRequest,
  browserProfileRequest,
  describeBrowserNavigationForApproval,
  describeBrowserProfileOpenForApproval,
  isBrowserNavigationTool,
} from "../preview/BrowserNavigationApproval.ts";
export interface CodexDynamicToolOptions {
  readonly threadId: ThreadId;
  readonly dynamicTools?: ReadonlyArray<CodexDynamicToolDefinition>;
  readonly dynamicToolAvailability?: (name: string) => CodexDynamicToolAvailability;
  readonly awaitDynamicToolAvailability?: (
    name: string,
    options: { readonly signal: AbortSignal },
  ) => Promise<CodexDynamicToolAvailability>;
  readonly invokeDynamicTool?: (input: CodexDynamicToolInvocation) => Promise<unknown>;
  /** The plugin service environment (such as "n8n Dev") a call to this tool would reach now. */
  readonly dynamicToolServiceEnvironment?: (name: string) => CodexDynamicToolServiceEnvironment;
}

export type CodexDynamicToolServiceEnvironment =
  | { readonly id: string; readonly label: string }
  | undefined;
export interface CodexDynamicToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Marks a write tool whose confirmation follows the task runtime mode. */
  readonly requiresApproval?: boolean;
  /** Groups a deferred tool for Codex tool search; Codex requires one for deferral. */
  readonly namespace?: string;
  /** Leaves the tool out of each request until the model finds it with tool search. */
  readonly deferLoading?: boolean;
}

export interface CodexDynamicToolInvocation {
  readonly name: string;
  readonly arguments: unknown;
  readonly signal: AbortSignal;
  readonly writeApproved?: boolean;
  /** The plugin service environment this call was approved for; a later switch refuses it. */
  readonly serviceEnvironment?: string;
}

export function dynamicToolInvocationAllowed(
  requiresApproval: boolean | undefined,
  decision: ProviderApprovalDecision | undefined,
): boolean {
  return requiresApproval !== true || decision === "accept" || decision === "acceptForSession";
}

export function dynamicToolApprovalRequired(
  requiresApproval: boolean | undefined,
  approvedForSession: boolean,
  runtimeMode: RuntimeMode,
): boolean {
  return requiresApproval === true && runtimeMode !== "full-access" && !approvedForSession;
}

export type CodexDynamicToolAvailability = IntegrationToolGateAvailability;

/**
 * Agent-facing text for a call to a tool missing from this session's dynamic tool list. Codex fixes
 * the list when a thread's session starts, so only a new thread can pick up a newly available tool.
 */
function dynamicToolNotInSessionText(
  name: string,
  current: CodexDynamicToolAvailability | undefined,
): string {
  if (current && !current.available) {
    const unavailable = describeUnavailableIntegrationTool({
      toolName: current.canonicalName ?? name,
      reason: current.reason,
      ...(current.detail ? { detail: current.detail } : {}),
    });
    return `${unavailable} It is also missing from this thread's session (not_in_session), so start a new thread once that is fixed.`;
  }
  return `${current?.canonicalName ?? name} is unavailable (not_in_session): it was not available when this thread's session started. Start a new thread to pick it up.`;
}

export type CodexDynamicToolGate =
  | {
      readonly allowed: true;
      readonly definition: CodexDynamicToolDefinition;
      readonly canonicalName?: string;
    }
  | { readonly allowed: false; readonly response: EffectCodexSchema.DynamicToolCallResponse };

/**
 * Admits a dynamic tool call only if this session disclosed the tool and it is available now.
 * Transient unavailability is waited out once (bounded by the callback) before refusing. Every
 * refusal is traced and tells the agent which tool failed and why.
 */
export const gateDynamicToolCall = Effect.fn("CodexDynamicTools.gateDynamicToolCall")(
  function* (input: {
    readonly options: Pick<
      CodexDynamicToolOptions,
      | "threadId"
      | "dynamicTools"
      | "dynamicToolAvailability"
      | "awaitDynamicToolAvailability"
      | "invokeDynamicTool"
    >;
    readonly payload: Pick<EffectCodexSchema.DynamicToolCallParams, "tool" | "namespace">;
  }): Effect.fn.Return<CodexDynamicToolGate> {
    const { options, payload } = input;
    // A deferred tool is called in its namespace, which must match what this session disclosed.
    // Threads started before plugin tools were deferred still call them by name alone.
    const definition = options.dynamicTools?.find(
      (tool) =>
        tool.name === payload.tool &&
        (payload.namespace == null || tool.namespace === payload.namespace),
    );
    if (!definition || !options.invokeDynamicTool) {
      const current = payload.namespace
        ? undefined
        : options.dynamicToolAvailability
          ? checkIntegrationToolAvailabilitySync(payload.tool, options.dynamicToolAvailability)
          : undefined;
      yield* traceIntegrationToolRejection({
        transport: "codex-dynamic",
        threadId: options.threadId,
        toolName: payload.namespace ? `${payload.namespace}/${payload.tool}` : payload.tool,
        canonicalName: current?.canonicalName,
        reason: "not_in_session",
        detail:
          current?.available === false
            ? current.detail
              ? `${current.reason}: ${current.detail}`
              : current.reason
            : undefined,
      });
      return {
        allowed: false,
        response: dynamicToolResponse(false, dynamicToolNotInSessionText(payload.tool, current)),
      } as const;
    }
    const gate = yield* gateIntegrationToolAvailability({
      transport: "codex-dynamic",
      threadId: options.threadId,
      toolName: definition.name,
      checkAvailability: options.dynamicToolAvailability,
      awaitAvailability: options.awaitDynamicToolAvailability,
    });
    if (!gate.available) {
      return {
        allowed: false,
        response: dynamicToolResponse(false, gate.text),
      } as const;
    }
    return {
      allowed: true,
      definition,
      ...(gate.canonicalName ? { canonicalName: gate.canonicalName } : {}),
    } as const;
  },
);

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Readonly<Record<string, unknown>>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function computeDynamicToolFingerprint(
  dynamicTools: ReadonlyArray<CodexDynamicToolDefinition> | undefined,
): string {
  const definitions = [...(dynamicTools ?? [])]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map(({ name, description, inputSchema, requiresApproval }) => ({
      name,
      description,
      inputSchema,
      ...(requiresApproval === true ? { requiresApproval: true } : {}),
    }));
  return NodeCrypto.createHash("sha256").update(canonicalJson(definitions), "utf8").digest("hex");
}

export function dynamicToolResponse(
  success: boolean,
  text: string,
): EffectCodexSchema.DynamicToolCallResponse {
  return {
    success,
    contentItems: [{ type: "inputText", text }],
  };
}

/** What the user approves: the tool and the change it will make, never a bare tool name. */
export function dynamicToolApprovalPrompt(
  payload: Pick<EffectCodexSchema.DynamicToolCallParams, "tool" | "arguments">,
): string {
  return describeToolCallForApproval(payload.tool, payload.arguments);
}

export interface DynamicToolApprovalPlan {
  readonly requiresApproval: boolean;
  /** The session grant ("Allow for this session") that covers this call. */
  readonly grantKey: string;
  readonly prompt: string;
}

/**
 * Plugin writes approve per tool. Browser calls share a browsing session grant;
 * external destinations and named profiles require consent, blank/local pages do not.
 * Full access bypasses dynamic-tool approval.
 */
export function planDynamicToolApproval(input: {
  readonly requiresApproval: boolean | undefined;
  readonly payload: Pick<EffectCodexSchema.DynamicToolCallParams, "tool" | "arguments">;
  /**
   * A plugin write that targets a service environment approves per environment, so allowing a
   * Dev write for the session never also allows the same write after switching to Prod.
   */
  readonly serviceEnvironment?: CodexDynamicToolServiceEnvironment;
}): DynamicToolApprovalPlan {
  if (isBrowserNavigationTool(input.payload.tool)) {
    const navigation = browserNavigationRequest(input.payload.tool, input.payload.arguments);
    const profileId = browserProfileRequest(input.payload.tool, input.payload.arguments);
    const grantKey = BROWSER_NAVIGATION_GRANT;
    if (navigation)
      return {
        requiresApproval: true,
        grantKey,
        prompt: describeBrowserNavigationForApproval(navigation),
      };
    if (profileId)
      return {
        requiresApproval: true,
        grantKey,
        prompt: describeBrowserProfileOpenForApproval(profileId),
      };
    return {
      requiresApproval: false,
      grantKey,
      prompt: dynamicToolApprovalPrompt(input.payload),
    };
  }
  const environment = input.serviceEnvironment;
  return {
    requiresApproval: input.requiresApproval === true,
    grantKey: environment ? `${input.payload.tool}@${environment.id}` : input.payload.tool,
    prompt: dynamicToolApprovalPrompt(
      environment
        ? { ...input.payload, tool: `${input.payload.tool} (${environment.label})` }
        : input.payload,
    ),
  };
}

/**
 * Runs a dynamic tool call the gate admitted. The original failure reaches the shared failure
 * classifier, so the agent learns why the call failed (reconnect, validation, a public provider
 * message), and refusals found at invoke time are traced.
 */
export const invokeAdmittedDynamicTool = (input: {
  readonly options: Pick<CodexDynamicToolOptions, "threadId" | "invokeDynamicTool">;
  readonly invocation: Omit<CodexDynamicToolInvocation, "signal">;
  readonly canonicalName?: string;
}): Effect.Effect<EffectCodexSchema.DynamicToolCallResponse> => {
  const invoke = input.options.invokeDynamicTool;
  if (!invoke)
    return Effect.succeed(dynamicToolResponse(false, "This tool is unavailable in this session."));
  return invokeGatedIntegrationTool({
    transport: "codex-dynamic",
    threadId: input.options.threadId,
    toolName: input.invocation.name,
    canonicalName: input.canonicalName,
    invoke: (signal) => invoke({ ...input.invocation, signal }),
  }).pipe(
    Effect.map((outcome) =>
      outcome.ok
        ? dynamicToolResponse(true, outcome.serialized)
        : dynamicToolResponse(false, outcome.failure.text),
    ),
  );
};

export interface CodexPluginSkillDefinition {
  readonly name: string;
  readonly path: string;
  readonly root: string;
}

export interface CodexPluginSkillLease {
  readonly release: () => void;
}

interface PluginSkillAvailabilityInput {
  readonly pluginSkills?: ReadonlyArray<CodexPluginSkillDefinition>;
  readonly isPluginSkillAvailable?: (name: string) => boolean;
}

export interface PluginSkillAvailability {
  readonly skills: ReadonlyArray<CodexPluginSkillDefinition>;
  readonly extraRoots: ReadonlyArray<string>;
}

function resolvePluginSkillAvailability(
  input: PluginSkillAvailabilityInput,
): PluginSkillAvailability {
  const configured = input.pluginSkills ?? [];
  const skills = input.isPluginSkillAvailable
    ? configured.filter((skill) => input.isPluginSkillAvailable!(skill.name))
    : configured;
  return {
    skills,
    extraRoots: skills.map((skill) => skill.root),
  };
}

function samePluginSkillAvailability(
  left: PluginSkillAvailability,
  right: PluginSkillAvailability,
): boolean {
  return (
    left.skills.length === right.skills.length &&
    left.skills.every(
      (skill, index) =>
        skill.name === right.skills[index]?.name &&
        skill.path === right.skills[index]?.path &&
        skill.root === right.skills[index]?.root,
    )
  );
}

export const reconcilePluginSkillAvailability = Effect.fn(
  "CodexDynamicTools.reconcilePluginSkillAvailability",
)(function* <E, R>(
  input: PluginSkillAvailabilityInput,
  setExtraRoots: (extraRoots: ReadonlyArray<string>) => Effect.Effect<unknown, E, R>,
): Effect.fn.Return<PluginSkillAvailability, E, R> {
  if (!input.pluginSkills?.length) return resolvePluginSkillAvailability(input);
  let candidate = resolvePluginSkillAvailability(input);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    yield* setExtraRoots(candidate.extraRoots);
    const current = resolvePluginSkillAvailability(input);
    if (samePluginSkillAvailability(candidate, current)) return current;
    candidate = current;
  }
  yield* setExtraRoots([]);
  return { skills: [], extraRoots: [] };
});

export function withPluginSkillLease<A, E, R>(
  lease: CodexPluginSkillLease | null,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return lease ? effect.pipe(Effect.ensuring(Effect.sync(lease.release))) : effect;
}
