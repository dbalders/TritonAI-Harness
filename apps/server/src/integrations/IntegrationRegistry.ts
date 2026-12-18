import * as HostProcess from "@t3tools/shared/HostProcess";
// The registry deliberately owns atomic filesystem installation semantics instead of
// exposing the filesystem through its Effect service boundary.
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off cryptoRandomUUID:off
import {
  HOSTED_PLUGIN_FLOW_PREFIX,
  IntegrationConnectResult,
  IntegrationProviderPollResult,
  IntegrationOperationError,
  type IntegrationConnectionSubmission,
  type IntegrationProviderPollResult as IntegrationProviderPollResultType,
  type IntegrationPollResult,
  type IntegrationSummary,
  type IntegrationsListResult,
} from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  configuredPluginAuth,
  type HostedPluginAuth,
  type PluginSignInCaller,
} from "./HostedPluginAuth.ts";
import { loadBuiltinIntegrations } from "./builtins.ts";
import {
  isIntegrationId,
  isIntegrationServiceEnvironmentId,
  isIntegrationSkillName,
  isIntegrationVersion,
  type IntegrationManifest,
  validateIntegrationManifest,
} from "./manifest.ts";
import {
  CodexIntegrationSkillMaterializer,
  declaredIntegrationSkillName,
  type IntegrationSkillMaterializer,
  type IntegrationSkillSync,
  noIntegrationSkills,
  resolveIntegrationCodexHomes,
} from "./IntegrationSkillMaterializer.ts";
import {
  decodeIntegrationToolInput,
  describeIntegrationToolInputIssues,
  type IntegrationProviderTool,
} from "./IntegrationTool.ts";
import {
  codexDynamicIntegrationToolName,
  validateIntegrationPackageContract,
} from "./packageContract.ts";

import {
  makeDocumentTextExtractor,
  type DocumentTextRequest,
  type DocumentTextResult,
  type IntegrationDocumentTextExtractor,
} from "./IntegrationDocumentText.ts";

export { codexDynamicIntegrationToolName } from "./packageContract.ts";
export type { IntegrationProviderTool } from "./IntegrationTool.ts";

export interface IntegrationProviderStatus {
  readonly state: "not_connected" | "connecting" | "connected" | "error";
  readonly accountLabel: string | null;
  readonly grantedCapabilities: ReadonlyArray<string>;
  readonly message: string | null;
}

export interface IntegrationInvocationContext {
  readonly signal: AbortSignal;
  /**
   * The user-selected service environment (such as Prod or Dev). Present on every provider
   * operation, including status, for plugins whose manifest declares `serviceEnvironments`.
   */
  readonly serviceEnvironment?: string;
  /**
   * Host-only. The service environment a caller approved or displayed. Registry operations reject
   * the call instead of running it when the plugin's selection no longer matches. Never forwarded
   * to providers.
   */
  readonly expectedServiceEnvironment?: string;
  /** Set only by a trusted Harness adapter after crossing its task-approval boundary. */
  readonly writeApproved?: boolean;
  /**
   * Present for read invocations. Extracts bounded text from PDF or DOCX bytes in an isolated,
   * time- and memory-limited process bound to this invocation's signal, so a provider never has
   * to hand raw document bytes to the model. Older hosts omit it.
   */
  extractDocumentText?(request: DocumentTextRequest): Promise<DocumentTextResult>;
  /**
   * Present only for a write invocation. Providers must await this immediately before their
   * narrow external mutation and use the returned signal for every fallible commit-tail step.
   */
  beginCommit?(): Promise<AbortSignal>;
}

interface SignInContext extends IntegrationInvocationContext {
  /** From the authenticated socket only. Never passed to plugins. */
  readonly caller?: PluginSignInCaller;
  readonly localDesktop?: true;
}

export interface IntegrationLifecycleContext extends IntegrationInvocationContext {
  readonly hostedCredentials?: ReturnType<HostedPluginAuth["credentials"]>;
  /**
   * Await admission immediately before a bounded external commit tail; recover before rejection.
   * The host rejects prior cancellation and reports a watchdog overrun as an unknown outcome.
   * Use the returned signal for fallible tail work; it aborts before the watchdog.
   */
  beginCommit(): Promise<AbortSignal>;
}

/** Longest provider message passed to agents and users; longer messages are cut, not dropped. */
const MAX_PROVIDER_PUBLIC_MESSAGE_LENGTH = 1_024;

// @effect-diagnostics-next-line extendsNativeError:off -- This error is part of the Promise-based plugin API.
export class IntegrationProviderPublicError extends Error {
  readonly _tag = "IntegrationProviderPublicError";
  /**
   * The external service definitively refused the operation, so nothing changed. The agent is
   * told the write was refused instead of being asked to check an unknown outcome.
   */
  readonly unchanged: boolean;

  constructor(message: string, options?: { readonly unchanged?: boolean }) {
    const trimmed = message.trim();
    super(
      trimmed.length > MAX_PROVIDER_PUBLIC_MESSAGE_LENGTH
        ? `${trimmed.slice(0, MAX_PROVIDER_PUBLIC_MESSAGE_LENGTH - 1)}…`
        : trimmed || "Integration provider operation failed.",
    );
    this.name = "IntegrationProviderPublicError";
    this.unchanged = options?.unchanged === true;
  }
}

function isUnchangedProviderError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "_tag" in error &&
    error._tag === "IntegrationProviderPublicError" &&
    "unchanged" in error &&
    error.unchanged === true
  );
}

/** Every context-aware method must settle promptly after its AbortSignal aborts. */
export interface IntegrationProvider {
  readonly id: string;
  readonly tools: ReadonlyArray<IntegrationProviderTool>;
  /** Status is observational only. Provider work must settle promptly after its signal aborts. */
  status(context?: IntegrationInvocationContext): Promise<IntegrationProviderStatus>;
  /**
   * Prepare ephemeral provider state needed for invocation, such as refreshing an access token.
   * Credential mutations must use beginCommit so the host can bound the commit tail.
   */
  prepare?(context: IntegrationLifecycleContext): Promise<void>;
  connect?(
    capabilities: ReadonlyArray<string>,
    context?: IntegrationLifecycleContext,
    submission?: IntegrationConnectionSubmission,
  ): Promise<IntegrationConnectResult>;
  /** Validate the broker grant and admit its storage through beginCommit. Never return credentials. */
  completeHostedSignIn?(grant: string, context: IntegrationLifecycleContext): Promise<void>;
  poll?(
    flowId: string,
    context?: IntegrationLifecycleContext,
  ): Promise<IntegrationProviderPollResultType>;
  disconnect?(context?: IntegrationLifecycleContext): Promise<void>;
  invoke(
    toolName: string,
    input: unknown,
    context?: IntegrationInvocationContext,
  ): Promise<unknown>;
  /** Close must be idempotent and tolerate previously aborted provider work. */
  close?(): Promise<void>;
}

type ConnectedIntegrationProvider = IntegrationProvider &
  Required<Pick<IntegrationProvider, "connect" | "disconnect">>;

type PollingIntegrationProvider = ConnectedIntegrationProvider &
  Required<Pick<IntegrationProvider, "poll">>;

function hasConnectionLifecycle(
  provider: IntegrationProvider | undefined,
): provider is ConnectedIntegrationProvider {
  return Boolean(
    provider && typeof provider.connect === "function" && typeof provider.disconnect === "function",
  );
}

function hasPollingLifecycle(
  provider: IntegrationProvider | undefined,
): provider is PollingIntegrationProvider {
  return hasConnectionLifecycle(provider) && typeof provider.poll === "function";
}

export interface IntegrationPackage {
  readonly manifest: IntegrationManifest;
  readonly provider?: IntegrationProvider;
  readonly sourceRoot?: string;
  readonly bundledFiles?: Readonly<Record<string, string | Uint8Array>>;
}

export interface IntegrationRuntimeSkill {
  readonly name: string;
  readonly description: string;
  readonly path: string;
}

export interface PreparedIntegrationRuntimeSkill extends IntegrationRuntimeSkill {
  readonly root: string;
}

export interface IntegrationSkillRuntime {
  readonly root: string;
  readonly skills: ReadonlyArray<PreparedIntegrationRuntimeSkill>;
}

export interface IntegrationSkillReservation {
  readonly release: () => void;
}

export interface IntegrationAvailabilityChange {
  readonly generation: number;
  readonly skills: ReadonlyArray<string>;
  readonly tools: ReadonlyArray<string>;
}

interface PersistedIntegrationState {
  readonly version: 1;
  readonly installed: Record<
    string,
    {
      readonly version: string;
      readonly enabled: boolean;
      readonly enabledCapabilities?: ReadonlyArray<string>;
      /** The selected service environment; absent or no longer declared means the default. */
      readonly serviceEnvironment?: string;
      /** Legacy v1 state accepted only for migration; capability access now owns availability. */
      readonly disabledSkills?: ReadonlyArray<string>;
    }
  >;
  readonly removing?: Record<string, { readonly version: string; readonly tombstone: string }>;
  /** Explicit removals must survive startup defaults and later catalog reintroductions. */
  readonly uninstalled?: ReadonlyArray<string>;
}

type InstalledIntegrationState = PersistedIntegrationState["installed"][string];
type RemovingIntegrationState = NonNullable<PersistedIntegrationState["removing"]>[string];

export interface IntegrationProviderFault {
  readonly integrationId: string;
  readonly reason: string;
}

/**
 * Records a provider fault in the server trace. Server logs reach the trace file only as events on
 * an active span, and a fault is reported from outside any span, so the warning gets its own.
 */
const logProviderFault = (fault: IntegrationProviderFault) =>
  Effect.logWarning("integrations.provider.fault", fault).pipe(
    Effect.withSpan("integrations.provider.fault", {
      attributes: {
        "integration.id": fault.integrationId,
        "integration.fault.reason": fault.reason,
      },
    }),
  );

/**
 * Why an integration tool cannot be called right now. `connection_changing` is the only transient
 * reason: provider preparation (such as a credential refresh) or other lifecycle work is in flight,
 * and `awaitToolAvailability` waits it out.
 */
export type IntegrationToolUnavailableReason =
  | "registry_closing"
  | "unknown_tool"
  | "not_installed"
  | "version_mismatch"
  | "disabled"
  | "capability_not_selected"
  | "capability_not_granted"
  | "not_connected"
  | "revoking"
  | "connection_changing";

export type IntegrationToolAvailability =
  | { readonly available: true }
  | {
      readonly available: false;
      readonly reason: IntegrationToolUnavailableReason;
      /** Agent-facing explanation naming the plugin, capability, and the fix. */
      readonly detail: string;
    };

export interface RegistryRuntimeOptions {
  readonly hostedPluginAuth?: HostedPluginAuth | undefined;
  readonly providerStatusTimeoutMs?: number;
  readonly providerOperationTimeoutMs?: number;
  /** Defaults to the isolated `__document-text` process extractor. */
  readonly documentText?: IntegrationDocumentTextExtractor;
  /**
   * Observes provider faults: unknown write outcomes, timeouts, and contract violations. Faults are
   * recorded and returned to the caller as errors; they never make a plugin unavailable.
   */
  readonly onProviderFault?: (fault: IntegrationProviderFault) => void;
}

const DEFAULT_PROVIDER_STATUS_TIMEOUT_MS = 5_000;
const DEFAULT_PROVIDER_OPERATION_TIMEOUT_MS = 30_000;

/**
 * Maximum UTF-8 bytes in normalized model-facing JSON. A 256 KiB ceiling rejects compatibility
 * payloads that repeat a 50,000-character, three-byte UTF-8 field.
 */
export const MAX_INTEGRATION_TOOL_RESULT_BYTES = 512 * 1024;

export const INTEGRATION_TOOL_RESULT_OMITTED = Object.freeze({
  resultOmitted: true,
  reason: "integration_tool_result_omitted",
  message: "Integration tool completed, but its result was omitted.",
});

function isBinaryIntegrationToolResultValue(value: unknown): boolean {
  return Buffer.isBuffer(value) || value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function withoutDuplicateMcpText(result: Record<string, unknown>): Record<string, unknown> {
  const structured = result.structuredContent;
  if (structured === null || typeof structured !== "object" || Array.isArray(structured))
    return result;
  if (!Array.isArray(result.content)) return result;
  const structuredJson = JSON.stringify(structured);
  const content = result.content.filter((item: unknown) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return true;
    const block = item as Record<string, unknown>;
    if (block.type !== "text" || typeof block.text !== "string" || Object.keys(block).length !== 2)
      return true;
    try {
      JSON.parse(block.text);
    } catch {
      return true;
    }
    // Compare JSON spelling, not parsed values: rounding and duplicate keys must not lose text.
    const compact = block.text.replace(
      /("(?:\\.|[^"\\])*")|[\t\n\r ]+/gu,
      (_match, token: string | undefined) => token ?? "",
    );
    return compact !== structuredJson;
  });
  if (content.length === result.content.length) return result;
  const { content: _content, ...rest } = result;
  return content.length === 0 ? rest : { ...rest, content };
}

/** Snapshot provider JSON once, remove redundant MCP text, then enforce the encoded-byte limit. */
export function normalizeIntegrationToolResult(value: unknown): Record<string, unknown> {
  if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol") {
    throw new Error("Integration tool results must be JSON-serializable.");
  }
  const candidate =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? value
      : { result: value ?? null };
  let serialized: string | undefined;
  let containsBinary = false;
  try {
    serialized = JSON.stringify(candidate, function (key, item: unknown) {
      const original = (this as Record<string, unknown>)[key];
      if (
        isBinaryIntegrationToolResultValue(original) ||
        isBinaryIntegrationToolResultValue(item)
      ) {
        containsBinary = true;
        return null;
      }
      return item;
    });
  } catch (error) {
    throw new Error("Integration tool results must be JSON-serializable.", { cause: error });
  }
  if (containsBinary) return INTEGRATION_TOOL_RESULT_OMITTED;
  if (!serialized) throw new Error("Integration tool results must be JSON-serializable.");
  // Budget extra parsing for the structured object plus its escaped MCP compatibility copy.
  if (Buffer.byteLength(serialized, "utf8") > MAX_INTEGRATION_TOOL_RESULT_BYTES * 3) {
    return INTEGRATION_TOOL_RESULT_OMITTED;
  }
  const parsed: unknown = JSON.parse(serialized);
  const normalized =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? withoutDuplicateMcpText(parsed as Record<string, unknown>)
      : { result: parsed };
  const normalizedJson = normalized === parsed ? serialized : JSON.stringify(normalized);
  if (Buffer.byteLength(normalizedJson, "utf8") > MAX_INTEGRATION_TOOL_RESULT_BYTES) {
    return INTEGRATION_TOOL_RESULT_OMITTED;
  }
  return normalized;
}

const decodeProviderConnectResult = Schema.decodeUnknownPromise(IntegrationConnectResult);
const decodeProviderPollResult = Schema.decodeUnknownPromise(IntegrationProviderPollResult);

function emptyRecord<A>(): Record<string, A> {
  return Object.create(null) as Record<string, A>;
}

function copyOwnRecord<A>(record: Readonly<Record<string, A>> | undefined): Record<string, A> {
  const copy = emptyRecord<A>();
  for (const [key, value] of Object.entries(record ?? {})) copy[key] = value;
  return copy;
}

function hasOwnRecordKey<A>(record: Readonly<Record<string, A>> | undefined, key: string): boolean {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key);
}

function ownRecordValue<A>(
  record: Readonly<Record<string, A>> | undefined,
  key: string,
): A | undefined {
  return hasOwnRecordKey(record, key) ? record![key] : undefined;
}

function withoutOwnKey<A>(
  record: Readonly<Record<string, A>> | undefined,
  key: string,
): Record<string, A> {
  const copy = copyOwnRecord(record);
  delete copy[key];
  return copy;
}

/**
 * Unknown keys are ignored so older builds (such as Stable after Nightly) can still load v1 state;
 * any future field that restricts access or changes existing semantics must bump `version` instead.
 */
function decodePersistedState(value: unknown): PersistedIntegrationState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Integration state must be an object.");
  }
  const state = value as Record<string, unknown>;
  if (
    state.version !== 1 ||
    !state.installed ||
    typeof state.installed !== "object" ||
    Array.isArray(state.installed) ||
    (state.removing !== undefined &&
      (!state.removing || typeof state.removing !== "object" || Array.isArray(state.removing))) ||
    (state.uninstalled !== undefined &&
      (!Array.isArray(state.uninstalled) ||
        state.uninstalled.some((id) => !isIntegrationId(id)) ||
        new Set(state.uninstalled).size !== state.uninstalled.length))
  ) {
    throw new Error("Unsupported integration state version or shape.");
  }
  const installed = emptyRecord<InstalledIntegrationState>();
  for (const [id, raw] of Object.entries(state.installed as Record<string, unknown>)) {
    if (!isIntegrationId(id) || !raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Invalid installed integration state for ${id}.`);
    }
    const entry = raw as Record<string, unknown>;
    const disabledSkills = entry.disabledSkills;
    const enabledCapabilities = entry.enabledCapabilities;
    const serviceEnvironment = entry.serviceEnvironment;
    if (
      (serviceEnvironment !== undefined &&
        !isIntegrationServiceEnvironmentId(serviceEnvironment)) ||
      !isIntegrationVersion(entry.version) ||
      typeof entry.enabled !== "boolean" ||
      (enabledCapabilities !== undefined &&
        (!Array.isArray(enabledCapabilities) ||
          enabledCapabilities.some((capability) => !isIntegrationId(capability)) ||
          new Set(enabledCapabilities).size !== enabledCapabilities.length)) ||
      (disabledSkills !== undefined &&
        (!Array.isArray(disabledSkills) ||
          disabledSkills.some((skill) => !isIntegrationSkillName(skill)) ||
          new Set(disabledSkills).size !== disabledSkills.length))
    ) {
      throw new Error(`Invalid installed integration state for ${id}.`);
    }
    installed[id] = {
      version: entry.version,
      enabled: entry.enabled,
      ...(enabledCapabilities
        ? {
            enabledCapabilities: [...(enabledCapabilities as ReadonlyArray<string>)].toSorted(),
          }
        : {}),
      ...(serviceEnvironment !== undefined
        ? { serviceEnvironment: serviceEnvironment as string }
        : {}),
      ...(disabledSkills
        ? { disabledSkills: [...(disabledSkills as ReadonlyArray<string>)].toSorted() }
        : {}),
    };
  }
  const removing = emptyRecord<RemovingIntegrationState>();
  for (const [id, raw] of Object.entries((state.removing ?? {}) as Record<string, unknown>)) {
    if (!isIntegrationId(id) || !raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Invalid removal recovery record for ${id}.`);
    }
    const entry = raw as Record<string, unknown>;
    if (
      !isIntegrationVersion(entry.version) ||
      typeof entry.tombstone !== "string" ||
      NodePath.basename(entry.tombstone) !== entry.tombstone ||
      !entry.tombstone.startsWith(`${id}.`)
    ) {
      throw new Error(`Invalid removal recovery record for ${id}.`);
    }
    removing[id] = { version: entry.version, tombstone: entry.tombstone };
  }
  return {
    version: 1,
    installed,
    removing,
    ...(state.uninstalled !== undefined
      ? { uninstalled: [...(state.uninstalled as ReadonlyArray<string>)].toSorted() }
      : {}),
  };
}

function dependencyCapabilityIds(input: {
  readonly capabilities: ReadonlyArray<string>;
}): ReadonlyArray<string> {
  return input.capabilities;
}

function selectedCapabilityIds(
  manifest: IntegrationManifest,
  installed: InstalledIntegrationState | undefined,
): ReadonlySet<string> {
  const known = new Set(manifest.capabilities.map(({ id }) => id));
  if (installed?.enabledCapabilities) {
    return new Set(installed.enabledCapabilities.filter((capability) => known.has(capability)));
  }

  const disabledCapabilities = new Set(
    manifest.skills
      .filter(({ name }) => installed?.disabledSkills?.includes(name))
      .flatMap(dependencyCapabilityIds),
  );
  return new Set(
    manifest.capabilities
      .filter(({ id, access }) => access !== "opt-in" && !disabledCapabilities.has(id))
      .map(({ id }) => id),
  );
}

function connectionCapabilityIds(
  manifest: IntegrationManifest,
  installed: InstalledIntegrationState,
): ReadonlyArray<string> {
  const selected = selectedCapabilityIds(manifest, installed);
  return manifest.capabilities
    .filter(({ id, access }) => selected.has(id) || access === "authorization")
    .map(({ id }) => id);
}

/** The environment provider operations use: the saved choice when still declared, else the first. */
function selectedServiceEnvironmentId(
  manifest: IntegrationManifest,
  installed: InstalledIntegrationState | undefined,
): string | undefined {
  const environments = manifest.serviceEnvironments;
  if (!environments || environments.length === 0) return undefined;
  const saved = installed?.serviceEnvironment;
  return environments.some(({ id }) => id === saved) ? saved : environments[0]!.id;
}

/**
 * Claude allows a plugin write in its permission callback and dispatches it to MCP right after,
 * outside Harness's admission check. Switching environments waits this long after such a write is
 * allowed, so the write cannot reach the newly selected environment.
 */
const PLUGIN_WRITE_SETTLE_MS = 15_000;

function assertExpectedServiceEnvironment(
  manifest: IntegrationManifest,
  installed: InstalledIntegrationState | undefined,
  expected: string | undefined,
  action: string,
): void {
  if (expected === undefined || !manifest.serviceEnvironments) return;
  const selected = selectedServiceEnvironmentId(manifest, installed);
  if (selected === expected) return;
  const current = manifest.serviceEnvironments.find(({ id }) => id === selected);
  throw operationError(
    "invalid_input",
    `${manifest.name} switched to ${current?.displayName ?? "another environment"}, so ${action} was not run. Try again.`,
  );
}

const EMPTY_STATE: PersistedIntegrationState = {
  version: 1,
  installed: emptyRecord(),
  removing: emptyRecord(),
};

// @effect-diagnostics-next-line extendsNativeError:off -- This error is part of the Promise-based plugin API.
class ProviderStatusTimeoutError extends Error {
  constructor() {
    super("The integration provider timed out while reporting its status.");
    this.name = "ProviderStatusTimeoutError";
  }
}

// @effect-diagnostics-next-line extendsNativeError:off -- This error is part of the Promise-based plugin API.
class ProviderStatusContractError extends Error {
  constructor() {
    super("The integration provider returned an invalid status.");
    this.name = "ProviderStatusContractError";
  }
}

// @effect-diagnostics-next-line extendsNativeError:off -- This error is part of the Promise-based plugin API.
class ProviderOperationTimeoutError extends Error {
  constructor() {
    super("The integration provider operation timed out.");
    this.name = "ProviderOperationTimeoutError";
  }
}

interface ProviderStatusAttempt {
  readonly controller: AbortController;
  readonly result: Promise<IntegrationProviderStatus>;
  timedOut: boolean;
}

function validateProviderStatus(value: unknown): IntegrationProviderStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProviderStatusContractError();
  }
  const status = value as Record<string, unknown>;
  const accountLabel =
    typeof status.accountLabel === "string" ? status.accountLabel.trim() : status.accountLabel;
  const message = typeof status.message === "string" ? status.message.trim() : status.message;
  if (
    typeof status.state !== "string" ||
    !["not_connected", "connecting", "connected", "error"].includes(status.state) ||
    (accountLabel !== null && (typeof accountLabel !== "string" || accountLabel.length === 0)) ||
    !Array.isArray(status.grantedCapabilities) ||
    status.grantedCapabilities.some(
      (capability) => typeof capability !== "string" || capability.trim().length === 0,
    ) ||
    (message !== null && (typeof message !== "string" || message.length === 0))
  ) {
    throw new ProviderStatusContractError();
  }
  return {
    state: status.state as IntegrationProviderStatus["state"],
    accountLabel: accountLabel as string | null,
    grantedCapabilities: [
      ...new Set(
        (status.grantedCapabilities as Array<string>).map((capability) => capability.trim()),
      ),
    ],
    message: message as string | null,
  };
}

function operationError(
  code: ConstructorParameters<typeof IntegrationOperationError>[0]["code"],
  message: string,
) {
  return new IntegrationOperationError({ code, message });
}

/**
 * A fault reason for logs. Only host messages and messages a provider marked public are kept;
 * other errors log their name or system code, since raw messages can carry paths or remote text.
 */
function faultReason(error: unknown): string {
  if (!(error instanceof Error)) return "Unknown failure.";
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === "string") return `${error.name} (${code})`;
  const message =
    error instanceof ProviderOperationTimeoutError
      ? error.message
      : providerPublicMessage(error, error.name);
  return message.length > 200 ? `${message.slice(0, 199)}…` : message;
}

function safeMessage(error: unknown): string {
  return error instanceof Error && error.message.trim()
    ? error.message
    : "Integration operation failed.";
}

function cancellationError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Integration tool invocation was cancelled.");
}

function overdueProviderDetail(pluginName: string): string {
  return `${pluginName} is still finishing an earlier request that did not finish in time. It becomes available again when that request ends or after Harness restarts.`;
}

function providerPublicMessage(error: unknown, fallback: string): string {
  return error instanceof Error &&
    "_tag" in error &&
    error._tag === "IntegrationProviderPublicError" &&
    error.message.trim()
    ? error.message
    : fallback;
}

/**
 * Only success proves an admitted write settled, so any other failure leaves its outcome unknown.
 * The plugin stays usable; the agent gets the plugin's own explanation and is told to check first.
 */
function unknownWriteOutcomeMessage(toolName: string, pluginName: string, error: unknown): string {
  const check =
    "read the record back to check whether the change happened before you retry or adjust the request.";
  if (error instanceof ProviderOperationTimeoutError) {
    return `${toolName} may or may not have made its change. ${pluginName} did not finish in time. It becomes available again when that change finishes; then ${check}`;
  }
  const said = providerPublicMessage(error, "");
  return `${toolName} may or may not have made its change. Before you retry or adjust the request, read the record back to check whether the change happened. ${pluginName} ${said ? `said: ${said}` : "did not confirm the outcome."}`;
}

function assertCurrentPackageVersion(
  manifest: IntegrationManifest,
  installedVersion: string,
): void {
  if (installedVersion !== manifest.version) {
    throw operationError(
      "operation_failed",
      `Installed plugin version ${installedVersion} does not match included version ${manifest.version}. Restart Harness to reconcile it before activation.`,
    );
  }
}

/** Where users manage plugins, named in agent-facing refusals. */
const PLUGIN_SETTINGS = "Settings > Plugins";

function capabilityNames(manifest: IntegrationManifest, ids: ReadonlyArray<string>): string {
  return ids
    .map(
      (id) => manifest.capabilities.find((capability) => capability.id === id)?.displayName ?? id,
    )
    .join(" or ");
}

/**
 * The refusal, if any, that the persisted install state alone imposes on a tool: not installed,
 * a version that does not match the catalog, disabled, or none of its capabilities selected.
 */
function persistedToolUnavailability(
  manifest: IntegrationManifest,
  tool: IntegrationManifest["tools"][number],
  installed: InstalledIntegrationState | undefined,
): Extract<IntegrationToolAvailability, { available: false }> | undefined {
  if (!installed) {
    return {
      available: false,
      reason: "not_installed",
      // Included plugins are installed by turning them on, so name the control users see.
      detail: `${manifest.name} is turned off. Turn it on in ${PLUGIN_SETTINGS}.`,
    };
  }
  if (installed.version !== manifest.version) {
    return {
      available: false,
      reason: "version_mismatch",
      detail: `the installed ${manifest.name} plugin (${installed.version}) does not match the included version (${manifest.version}). Restart Harness to reconcile it.`,
    };
  }
  if (!installed.enabled) {
    return {
      available: false,
      reason: "disabled",
      detail: `${manifest.name} is not enabled. Enable it in ${PLUGIN_SETTINGS}.`,
    };
  }
  const toolCapabilities = dependencyCapabilityIds(tool);
  const selected = selectedCapabilityIds(manifest, installed);
  if (!toolCapabilities.some((id) => selected.has(id))) {
    return {
      available: false,
      reason: "capability_not_selected",
      detail: `the ${capabilityNames(manifest, toolCapabilities)} capability is not enabled. Enable it for ${manifest.name} in ${PLUGIN_SETTINGS}.`,
    };
  }
  return undefined;
}

async function awaitWithSignal<A>(work: Promise<A>, signal: AbortSignal): Promise<A> {
  if (signal.aborted) throw cancellationError(signal);
  let removeAbortListener: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(cancellationError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    removeAbortListener();
  }
}

async function atomicJson(path: string, value: unknown): Promise<void> {
  const directory = NodePath.dirname(path);
  const directoryExisted = (await lstatOrNull(directory)) !== null;
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    const file = await NodeFSP.open(temporary, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await NodeFSP.rename(temporary, path);
    await syncDirectory(directory);
    if (!directoryExisted) await syncDirectory(NodePath.dirname(directory));
  } catch (error) {
    await NodeFSP.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function syncDirectory(path: string): Promise<void> {
  let directory: Awaited<ReturnType<typeof NodeFSP.open>> | null = null;
  try {
    directory = await NodeFSP.open(path, "r");
    await directory.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EISDIR" || code === "EINVAL" || code === "ENOTSUP" || code === "EPERM") {
      return;
    }
    throw error;
  } finally {
    await directory?.close();
  }
}

async function lstatOrNull(
  path: string,
): Promise<Awaited<ReturnType<typeof NodeFSP.lstat>> | null> {
  try {
    return await NodeFSP.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function ensureManagedDirectory(path: string): Promise<void> {
  const entry = await lstatOrNull(path);
  if (entry?.isDirectory() && !entry.isSymbolicLink()) return;
  if (entry) await NodeFSP.unlink(path);
  await NodeFSP.mkdir(path, { recursive: true, mode: 0o700 });
  const created = await NodeFSP.lstat(path);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`Managed integration path ${path} must be a real directory.`);
  }
}

async function readManagedDirectory(path: string) {
  const entry = await lstatOrNull(path);
  if (!entry) return [];
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error(`Managed integration path ${path} must be a real directory.`);
  }
  return NodeFSP.readdir(path, { withFileTypes: true });
}

async function validateStagedPackage(root: string, expected: IntegrationManifest): Promise<void> {
  const rootEntry = await NodeFSP.lstat(root);
  if (rootEntry.isSymbolicLink() || !rootEntry.isDirectory()) {
    throw new Error("The staged integration package root must be a real directory.");
  }
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    for (const entry of await NodeFSP.readdir(directory, { withFileTypes: true })) {
      const path = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Integration packages cannot contain symlinks.");
      if (entry.isDirectory()) pending.push(path);
      else if (!entry.isFile()) throw new Error("Integration packages can contain only files.");
    }
  }
  const installed = validateIntegrationManifest(
    JSON.parse(
      await NodeFSP.readFile(NodePath.join(root, ".tritonai-plugin", "plugin.json"), "utf8"),
    ),
  );
  if (
    installed.apiVersion !== expected.apiVersion ||
    installed.kind !== expected.kind ||
    installed.manifestVersion !== expected.manifestVersion ||
    installed.id !== expected.id ||
    installed.name !== expected.name ||
    installed.description !== expected.description ||
    installed.version !== expected.version ||
    installed.provider !== expected.provider ||
    JSON.stringify(installed.capabilities) !== JSON.stringify(expected.capabilities) ||
    JSON.stringify(installed.tools) !== JSON.stringify(expected.tools) ||
    JSON.stringify(installed.skills) !== JSON.stringify(expected.skills) ||
    JSON.stringify(installed.serviceEnvironments ?? null) !==
      JSON.stringify(expected.serviceEnvironments ?? null)
  ) {
    throw new Error("The staged manifest changed after discovery.");
  }
  for (const skill of expected.skills) {
    const skillPath = NodePath.join(root, "skills", skill.name, "SKILL.md");
    const skillIsFile = await NodeFSP.stat(skillPath)
      .then((value) => value.isFile())
      .catch(() => false);
    if (!skillIsFile) {
      throw new Error(`Integration package is missing skills/${skill.name}/SKILL.md.`);
    }
    const skillContent = await NodeFSP.readFile(skillPath, "utf8");
    if (declaredIntegrationSkillName(skillContent) !== skill.name) {
      throw new Error(
        `Integration skill ${skill.name} must declare matching SKILL.md frontmatter.`,
      );
    }
  }
}

async function packageTreeDigest(root: string): Promise<string> {
  const rootEntry = await NodeFSP.lstat(root);
  if (rootEntry.isSymbolicLink() || !rootEntry.isDirectory()) {
    throw new Error("The integration package root must be a real directory.");
  }
  const digest = NodeCrypto.createHash("sha256");
  const updateField = (value: string | Buffer): void => {
    const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
    const length = Buffer.allocUnsafe(8);
    length.writeBigUInt64BE(BigInt(bytes.byteLength));
    digest.update(length);
    digest.update(bytes);
  };
  const visit = async (relativeDirectory: string): Promise<void> => {
    const directory = NodePath.join(root, relativeDirectory);
    const entries = (await NodeFSP.readdir(directory, { withFileTypes: true })).toSorted((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const relativePath = NodePath.join(relativeDirectory, entry.name);
      const path = NodePath.join(root, relativePath);
      if (entry.isSymbolicLink()) throw new Error("Integration packages cannot contain symlinks.");
      if (entry.isDirectory()) {
        digest.update(Buffer.from([0x01]));
        updateField(relativePath);
        await visit(relativePath);
      } else if (entry.isFile()) {
        digest.update(Buffer.from([0x02]));
        updateField(relativePath);
        updateField(await NodeFSP.readFile(path));
      } else {
        throw new Error("Integration packages can contain only files.");
      }
    }
  };
  await visit("");
  return digest.digest("hex");
}

export class RegistryRuntime {
  readonly #root: string;
  readonly #hostedPluginAuth: HostedPluginAuth | undefined;
  readonly #statePath: string;
  readonly #catalog = new Map<string, IntegrationPackage>();
  #state: PersistedIntegrationState = EMPTY_STATE;
  #ready: Promise<void>;
  #stateMutation: Promise<void> = Promise.resolve();
  readonly #integrationOperations = new Map<string, Promise<void>>();
  readonly #summaries = new Map<string, IntegrationSummary>();
  readonly #summaryGenerations = new Map<string, number>();
  #availableTools = new Set<string>();
  #availabilityGeneration = 0;
  #availabilitySignature = JSON.stringify({ skills: [], tools: [] });
  readonly #availabilityObservers = new Set<(change: IntegrationAvailabilityChange) => void>();
  readonly #revocations = new Map<string, number>();
  readonly #capabilityRevocations = new Map<string, Map<string, number>>();
  readonly #activeInvocations = new Map<string, Set<AbortController>>();
  readonly #activeInvocationToolNames = new Map<AbortController, string>();
  readonly #activeInvocationGrantedCapabilities = new Map<AbortController, ReadonlySet<string>>();
  readonly #activeInvocationCompletionsByController = new Map<AbortController, Promise<void>>();
  readonly #activeSkillReservations = new Map<string, number>();
  readonly #skillReservationWaiters = new Map<string, Set<() => void>>();
  readonly #skills: IntegrationSkillMaterializer;
  readonly #removeInstalledPackage: (path: string) => Promise<void>;
  readonly #providerStatusTimeoutMs: number;
  readonly #providerOperationTimeoutMs: number;
  readonly #onProviderFault: ((fault: IntegrationProviderFault) => void) | undefined;
  readonly #activeStatusChecks = new Set<AbortController>();
  readonly #activeStatusWork = new Set<Promise<IntegrationProviderStatus>>();
  readonly #providerStatusAttempts = new Map<IntegrationProvider, ProviderStatusAttempt>();
  /** Providers whose operation passed its deadline and has not settled yet. */
  readonly #overdueProviders = new Set<IntegrationProvider>();
  readonly #activeInvocationWork = new Set<Promise<unknown>>();
  readonly #activeInvocationCompletions = new Set<Promise<void>>();
  readonly #activeInvocationCompletionsByIntegration = new Map<string, Set<Promise<void>>>();
  readonly #closedProviders = new Set<IntegrationProvider>();
  readonly #providerCloseWork = new Map<IntegrationProvider, Promise<void>>();
  readonly #activeLifecycleControllers = new Set<AbortController>();
  readonly #committingLifecycleControllers = new Set<AbortController>();
  readonly #activeLifecycleWork = new Set<Promise<unknown>>();
  readonly #activeProviderLifecycleWork = new Map<IntegrationProvider, Set<Promise<unknown>>>();
  readonly #activeProviderCommitWork = new Map<IntegrationProvider, Set<Promise<unknown>>>();
  readonly #providerPreparationWork = new Map<IntegrationProvider, Promise<void>>();
  readonly #providerLastPreparedAt = new Map<IntegrationProvider, number>();
  /** When a provider last allowed a write for each plugin before dispatching it to MCP. */
  readonly #pluginWritesAllowedAt = new Map<string, number>();
  /** Switches in progress per plugin (queued ones included), from their start until they settle. */
  readonly #serviceEnvironmentSwitches = new Map<string, number>();
  readonly #activeSummaryRefreshWork = new Set<Promise<void>>();
  readonly #providerSummaryRefreshWork = new Map<IntegrationProvider, Set<Promise<void>>>();
  readonly #skillSyncOperations = new Map<string, Promise<void>>();
  readonly #documentText: IntegrationDocumentTextExtractor;
  #closing = false;
  #closePromise: Promise<void> | null = null;

  constructor(
    root: string,
    packages: ReadonlyArray<IntegrationPackage>,
    skills: IntegrationSkillMaterializer = noIntegrationSkills,
    removeInstalledPackage: (path: string) => Promise<void> = (path) =>
      NodeFSP.rm(path, { recursive: true, force: true }),
    options: RegistryRuntimeOptions = {},
  ) {
    this.#root = root;
    this.#hostedPluginAuth = options.hostedPluginAuth;
    this.#statePath = NodePath.join(root, "state.json");
    this.#skills = skills;
    this.#removeInstalledPackage = removeInstalledPackage;
    this.#providerStatusTimeoutMs =
      options.providerStatusTimeoutMs ?? DEFAULT_PROVIDER_STATUS_TIMEOUT_MS;
    this.#providerOperationTimeoutMs =
      options.providerOperationTimeoutMs ?? DEFAULT_PROVIDER_OPERATION_TIMEOUT_MS;
    this.#onProviderFault = options.onProviderFault;
    this.#documentText = options.documentText ?? makeDocumentTextExtractor();
    if (
      !Number.isSafeInteger(this.#providerStatusTimeoutMs) ||
      this.#providerStatusTimeoutMs <= 0 ||
      !Number.isSafeInteger(this.#providerOperationTimeoutMs) ||
      this.#providerOperationTimeoutMs <= 0
    ) {
      throw new Error("Provider timeouts must be positive integers.");
    }
    for (const integration of packages) this.#register(integration);
    this.#ready = this.#load();
  }

  #register(integration: IntegrationPackage): void {
    if (this.#closing) throw new Error("Integration registry is closing.");
    const manifest = validateIntegrationPackageContract(integration);
    if (this.#catalog.has(manifest.id)) {
      throw new Error(`Integration ${manifest.id} is already registered.`);
    }
    const provider = integration.provider;
    if (
      provider &&
      [...this.#catalog.values()].some((entry) => entry.provider?.id === provider.id)
    ) {
      throw new Error(`Integration provider ${provider.id} is already registered.`);
    }
    const toolNames = new Set(manifest.tools.map(({ name }) => name));
    const skillNames = new Set(manifest.skills.map(({ name }) => name));
    const dynamicToolNames = new Map(
      manifest.tools.map(({ name }) => [codexDynamicIntegrationToolName(name), name] as const),
    );
    for (const registered of this.#catalog.values()) {
      const toolCollision = registered.manifest.tools.find(({ name }) => toolNames.has(name));
      if (toolCollision) {
        throw new Error(
          "Integration tool " +
            toolCollision.name +
            " is already declared by " +
            registered.manifest.id +
            ".",
        );
      }
      const skillCollision = registered.manifest.skills.find(({ name }) => skillNames.has(name));
      if (skillCollision) {
        throw new Error(
          "Integration skill " +
            skillCollision.name +
            " is already declared by " +
            registered.manifest.id +
            ".",
        );
      }
      for (const registeredTool of registered.manifest.tools) {
        const dynamicName = codexDynamicIntegrationToolName(registeredTool.name);
        const incoming = dynamicToolNames.get(dynamicName);
        if (incoming) {
          throw new Error(
            "Integration tools " +
              registeredTool.name +
              " and " +
              incoming +
              " map to the same Codex function name.",
          );
        }
      }
    }
    for (const definition of provider?.tools ?? []) {
      for (const existing of this.#catalog.values()) {
        if (existing.provider?.tools.some(({ name }) => name === definition.name)) {
          throw new Error(`Integration tool ${definition.name} is already registered.`);
        }
      }
    }
    this.#catalog.set(manifest.id, {
      manifest,
      ...(integration.provider ? { provider: integration.provider } : {}),
      ...(integration.sourceRoot ? { sourceRoot: integration.sourceRoot } : {}),
      ...(integration.bundledFiles ? { bundledFiles: integration.bundledFiles } : {}),
    });
  }

  async #stagePackage(integration: IntegrationPackage, staging: string): Promise<void> {
    const { manifest, sourceRoot, bundledFiles } = integration;
    if (sourceRoot) {
      const sourceEntry = await NodeFSP.lstat(sourceRoot);
      if (sourceEntry.isSymbolicLink() || !sourceEntry.isDirectory()) {
        throw new Error("The integration package source root must be a real directory.");
      }
      await NodeFSP.cp(sourceRoot, staging, { recursive: true, errorOnExist: true });
    } else if (bundledFiles) {
      for (const [relativePath, contents] of Object.entries(bundledFiles)) {
        if (NodePath.isAbsolute(relativePath) || relativePath.split(/[\\/]/u).includes("..")) {
          throw new Error(`Bundled integration file path ${relativePath} is unsafe.`);
        }
        const target = NodePath.join(staging, relativePath);
        await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true, mode: 0o700 });
        await NodeFSP.writeFile(target, contents, { mode: 0o600 });
      }
    } else {
      // Inline packages are useful for tests and embedders; production catalog packages
      // provide a complete sourceRoot so installation stages the manifest and bundled assets.
      await NodeFSP.mkdir(NodePath.join(staging, ".tritonai-plugin"), {
        recursive: true,
        mode: 0o700,
      });
      await NodeFSP.writeFile(
        NodePath.join(staging, ".tritonai-plugin", "plugin.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        { mode: 0o600 },
      );
    }
    await validateStagedPackage(staging, manifest);
  }

  async #reconcileInstalledCatalogPackages(): Promise<void> {
    const stagingRoot = NodePath.join(this.#root, ".staging");
    await NodeFSP.rm(stagingRoot, { recursive: true, force: true });
    for (const integration of this.#catalog.values()) {
      const { manifest } = integration;
      // Only this reviewed included plugin starts enabled; capability defaults install nothing.
      // Explicit removal wins. For this new package ID, absent install/removal records mean
      // first appearance; unpublished experimental removals cannot be inferred from legacy state.
      const installed =
        ownRecordValue(this.#state.installed, manifest.id) ??
        (manifest.id === "ucsd-assistant" && !this.#state.uninstalled?.includes(manifest.id)
          ? {
              version: manifest.version,
              enabled: true,
              enabledCapabilities: [...selectedCapabilityIds(manifest, undefined)].toSorted(),
            }
          : undefined);
      if (!installed) continue;

      const staging = NodePath.join(stagingRoot, `${manifest.id}.${crypto.randomUUID()}`);
      const installedRoot = NodePath.join(this.#root, "installed", manifest.id);
      try {
        await this.#stagePackage(integration, staging);
        const stagedDigest = await packageTreeDigest(staging);
        const safeInstalledVersion =
          installed.version.length > 0 &&
          NodePath.basename(installed.version) === installed.version;
        const installedVersionRoot = safeInstalledVersion
          ? NodePath.join(installedRoot, installed.version)
          : null;
        const installedRootEntry = await lstatOrNull(installedRoot);
        const installedRootIsSafe =
          installedRootEntry?.isDirectory() === true && !installedRootEntry.isSymbolicLink();
        const installedVersionEntry =
          installedRootIsSafe && installedVersionRoot
            ? await lstatOrNull(installedVersionRoot)
            : null;
        const installedVersionIsSafe =
          installedVersionEntry?.isDirectory() === true && !installedVersionEntry.isSymbolicLink();
        const installedDigest = installedVersionIsSafe
          ? await packageTreeDigest(installedVersionRoot!).catch(() => null)
          : null;
        const installedEntries = installedRootIsSafe
          ? await NodeFSP.readdir(installedRoot, { withFileTypes: true })
          : [];
        const cleanVersionTree =
          installedRootIsSafe &&
          installedEntries.length === 1 &&
          installedEntries[0]?.name === installed.version &&
          installedEntries[0].isDirectory() &&
          !installedEntries[0].isSymbolicLink();
        if (
          installed.version === manifest.version &&
          cleanVersionTree &&
          installedDigest === stagedDigest
        ) {
          continue;
        }

        const trashRoot = NodePath.join(this.#root, ".trash");
        const backup = NodePath.join(trashRoot, `${manifest.id}.reconcile.${crypto.randomUUID()}`);
        const target = NodePath.join(installedRoot, manifest.version);
        const installedRootExists = (await lstatOrNull(installedRoot)) !== null;
        let oldMoved = false;
        let replacementRootCreated = false;
        try {
          await NodeFSP.mkdir(trashRoot, { recursive: true, mode: 0o700 });
          if (installedRootExists) {
            await NodeFSP.rename(installedRoot, backup);
            oldMoved = true;
          }
          await NodeFSP.mkdir(installedRoot, { recursive: true, mode: 0o700 });
          replacementRootCreated = true;
          await NodeFSP.rename(staging, target);
          await this.#save({
            ...this.#state,
            installed: {
              ...this.#state.installed,
              [manifest.id]: { ...installed, version: manifest.version },
            },
          });
        } catch (error) {
          const rollbackFailures: Array<unknown> = [];
          if (replacementRootCreated) {
            await NodeFSP.rm(installedRoot, { recursive: true, force: true }).catch((failure) =>
              rollbackFailures.push(failure),
            );
          }
          if (oldMoved) {
            await NodeFSP.rename(backup, installedRoot).catch((failure) =>
              rollbackFailures.push(failure),
            );
          }
          if (rollbackFailures.length > 0) {
            throw new Error(
              `Integration package reconciliation failed and rollback was incomplete: ${safeMessage(rollbackFailures[0])}`,
              { cause: error },
            );
          }
          throw error;
        }
        await this.#removeInstalledPackage(backup).catch(() => undefined);
      } finally {
        await NodeFSP.rm(staging, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    await NodeFSP.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  async #load(): Promise<void> {
    await ensureManagedDirectory(this.#root);
    await Promise.all(
      ["installed", ".trash", ".staging"].map((name) =>
        ensureManagedDirectory(NodePath.join(this.#root, name)),
      ),
    );
    await NodeFSP.rm(NodePath.join(this.#root, "runtime-skills"), {
      recursive: true,
      force: true,
    });
    try {
      this.#state = decodePersistedState(
        JSON.parse(await NodeFSP.readFile(this.#statePath, "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let capabilityMigrationRequired = false;
    const migratedInstalled = copyOwnRecord(this.#state.installed);
    for (const { manifest } of this.#catalog.values()) {
      const installed = ownRecordValue(migratedInstalled, manifest.id);
      if (!installed || installed.enabledCapabilities !== undefined) continue;
      migratedInstalled[manifest.id] = {
        version: installed.version,
        enabled: installed.enabled,
        enabledCapabilities: [...selectedCapabilityIds(manifest, installed)].toSorted(),
        ...(installed.serviceEnvironment !== undefined
          ? { serviceEnvironment: installed.serviceEnvironment }
          : {}),
      };
      capabilityMigrationRequired = true;
    }
    if (capabilityMigrationRequired) {
      await this.#save({ ...this.#state, installed: migratedInstalled });
    }
    await this.#reconcileRemovals();
    await this.#pruneOrphanedInstalledPackages();
    await this.#reconcileInstalledCatalogPackages();
    await this.#clearLegacyCommitJournals();
    await this.#skills.reconcileCatalog(new Set(this.#catalog.keys()));
    const trashRoot = NodePath.join(this.#root, ".trash");
    try {
      await NodeFSP.access(trashRoot);
      await this.#removeInstalledPackage(trashRoot).catch(() => undefined);
    } catch {}
    await Promise.all(
      [...this.#catalog.values()].map((integration) => this.#summarize(integration)),
    );
  }

  /**
   * Older builds kept a journal per unsettled write and locked that plugin on every launch until
   * the user reset it. Record each one as a fault, then delete them all.
   */
  async #clearLegacyCommitJournals(): Promise<void> {
    const journalRoot = NodePath.join(this.#root, "commit-journal");
    const entries = await NodeFSP.readdir(journalRoot).catch(() => []);
    for (const name of entries) {
      const integrationId = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
      if (!isIntegrationId(integrationId)) continue;
      this.#reportProviderFault(
        integrationId,
        "A change from an earlier session never confirmed its outcome; it may or may not have happened.",
      );
    }
    await NodeFSP.rm(journalRoot, { recursive: true, force: true, maxRetries: 4 }).catch(
      () => undefined,
    );
  }

  async #pruneOrphanedInstalledPackages(): Promise<void> {
    const installedRoot = NodePath.join(this.#root, "installed");
    const entries = await readManagedDirectory(installedRoot);
    for (const entry of entries) {
      if (hasOwnRecordKey(this.#state.installed, entry.name)) continue;
      const trashRoot = NodePath.join(this.#root, ".trash");
      const tombstone = NodePath.join(trashRoot, `${entry.name}.orphan.${crypto.randomUUID()}`);
      await NodeFSP.mkdir(trashRoot, { recursive: true, mode: 0o700 });
      await NodeFSP.rename(NodePath.join(installedRoot, entry.name), tombstone);
      await this.#removeInstalledPackage(tombstone).catch(() => undefined);
    }
  }

  async #reconcileRemovals(): Promise<void> {
    for (const [id, removal] of Object.entries(this.#state.removing ?? {})) {
      if (
        !isIntegrationId(id) ||
        !removal ||
        !isIntegrationVersion(removal.version) ||
        typeof removal.tombstone !== "string" ||
        NodePath.basename(removal.tombstone) !== removal.tombstone ||
        !removal.tombstone.startsWith(`${id}.`)
      ) {
        throw new Error(`Invalid removal recovery record for ${id}.`);
      }
      const installedRoot = NodePath.join(this.#root, "installed", id);
      const trashRoot = NodePath.join(this.#root, ".trash");
      const tombstone = NodePath.join(trashRoot, removal.tombstone);
      const installedExists = (await lstatOrNull(installedRoot)) !== null;
      const tombstoneExists = (await lstatOrNull(tombstone)) !== null;
      if (installedExists && tombstoneExists) {
        throw new Error(`Removal recovery found both installed and tombstoned copies for ${id}.`);
      }
      if (installedExists) {
        await NodeFSP.mkdir(trashRoot, { recursive: true, mode: 0o700 });
        await NodeFSP.rename(installedRoot, tombstone);
      }
      await this.#save({
        ...this.#state,
        installed: withoutOwnKey(this.#state.installed, id),
        removing: withoutOwnKey(this.#state.removing, id),
        uninstalled: [...new Set([...(this.#state.uninstalled ?? []), id])].toSorted(),
      });
      await this.#removeInstalledPackage(tombstone).catch(() => undefined);
    }
  }

  #serializeState<A>(operation: () => Promise<A>): Promise<A> {
    const run = this.#stateMutation.then(operation, operation);
    this.#stateMutation = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #serializeIntegration<A>(id: string, operation: () => Promise<A>): Promise<A> {
    if (this.#closing) {
      return Promise.reject(operationError("disabled", "Integration registry is closing."));
    }
    const previous = this.#integrationOperations.get(id) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#integrationOperations.set(id, tail);
    void tail.then(() => {
      if (this.#integrationOperations.get(id) === tail) this.#integrationOperations.delete(id);
    });
    return run;
  }

  #syncSkills(input: IntegrationSkillSync): Promise<void> {
    const previous = this.#skillSyncOperations.get(input.integrationId) ?? Promise.resolve();
    const run = previous.then(() => this.#skills.sync(input));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#skillSyncOperations.set(input.integrationId, tail);
    void tail.then(() => {
      if (this.#skillSyncOperations.get(input.integrationId) === tail) {
        this.#skillSyncOperations.delete(input.integrationId);
      }
    });
    return run;
  }

  #skillKey(id: string, skill: string): string {
    return `${id}\0${skill}`;
  }

  #waitForSkillReservations(id: string, skill?: string): Promise<void> {
    const exact = skill === undefined ? null : this.#skillKey(id, skill);
    const prefix = `${id}\0`;
    const keys = [...this.#activeSkillReservations.keys()].filter((key) =>
      exact === null ? key.startsWith(prefix) : key === exact,
    );
    if (keys.length === 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const pending = new Set(keys);
      const registered = new Map<string, () => void>();
      let settled = false;
      const cleanup = () => {
        for (const [key, waiter] of registered) {
          const waiters = this.#skillReservationWaiters.get(key);
          waiters?.delete(waiter);
          if (waiters?.size === 0) this.#skillReservationWaiters.delete(key);
        }
      };
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          operationError(
            "operation_failed",
            `${this.#catalog.get(id)?.manifest.name ?? id} did not finish active skill submission before the revocation timeout.`,
          ),
        );
      }, this.#providerOperationTimeoutMs);
      for (const key of keys) {
        const waiter = () => {
          if (settled) return;
          pending.delete(key);
          if (pending.size > 0) return;
          settled = true;
          clearTimeout(timeout);
          cleanup();
          resolve();
        };
        registered.set(key, waiter);
        const waiters = this.#skillReservationWaiters.get(key) ?? new Set<() => void>();
        waiters.add(waiter);
        this.#skillReservationWaiters.set(key, waiters);
      }
    });
  }

  #beginRevocation(id: string): {
    readonly ready: Promise<void>;
    readonly finish: () => void;
  } {
    if (this.#catalog.has(id)) {
      this.#summaryGenerations.set(id, (this.#summaryGenerations.get(id) ?? 0) + 1);
    }
    this.#revocations.set(id, (this.#revocations.get(id) ?? 0) + 1);
    this.#publishAvailabilityChangeIfNeeded();
    for (const controller of this.#activeInvocations.get(id) ?? []) controller.abort();
    const invocationCompletions = [
      ...(this.#activeInvocationCompletionsByIntegration.get(id) ?? []),
    ];
    const invocationsReady =
      invocationCompletions.length === 0
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => {
              const integration = this.#catalog.get(id);
              this.#reportProviderFault(id, faultReason(new ProviderOperationTimeoutError()));
              reject(
                operationError(
                  "operation_failed",
                  `${integration?.manifest.name ?? id} did not stop active tool work before the revocation timeout.`,
                ),
              );
            }, this.#providerOperationTimeoutMs);
            void Promise.allSettled(invocationCompletions).then(() => {
              clearTimeout(timeout);
              resolve();
            });
          });
    return {
      ready: Promise.all([this.#waitForSkillReservations(id), invocationsReady]).then(
        () => undefined,
      ),
      finish: () => {
        const remaining = (this.#revocations.get(id) ?? 1) - 1;
        if (remaining > 0) this.#revocations.set(id, remaining);
        else this.#revocations.delete(id);
        this.#publishAvailabilityChangeIfNeeded();
      },
    };
  }

  #beginCapabilityRevocation(
    manifest: IntegrationManifest,
    installed: InstalledIntegrationState | undefined,
    capability: string,
  ): {
    readonly ready: Promise<void>;
    readonly finish: () => void;
  } {
    const remainingCapabilities = new Set(selectedCapabilityIds(manifest, installed));
    remainingCapabilities.delete(capability);
    const alreadyRevoking = this.#capabilityRevocations.get(manifest.id);
    for (const revokingCapability of alreadyRevoking?.keys() ?? []) {
      remainingCapabilities.delete(revokingCapability);
    }
    const effectivelyAvailableCapabilities = new Set(
      this.#summaries
        .get(manifest.id)
        ?.capabilities.filter(({ id, available }) => available && remainingCapabilities.has(id))
        .map(({ id }) => id) ?? [],
    );
    const affectedSkills = manifest.skills
      .filter((skill) => {
        const dependencies = dependencyCapabilityIds(skill);
        return (
          dependencies.includes(capability) &&
          !dependencies.some((dependency) => effectivelyAvailableCapabilities.has(dependency))
        );
      })
      .map(({ name }) => name);

    this.#summaryGenerations.set(manifest.id, (this.#summaryGenerations.get(manifest.id) ?? 0) + 1);
    const revoking = this.#capabilityRevocations.get(manifest.id) ?? new Map<string, number>();
    revoking.set(capability, (revoking.get(capability) ?? 0) + 1);
    this.#capabilityRevocations.set(manifest.id, revoking);
    this.#publishAvailabilityChangeIfNeeded();

    const abortedControllers = new Set<AbortController>();
    for (const controller of this.#activeInvocations.get(manifest.id) ?? []) {
      const toolName = this.#activeInvocationToolNames.get(controller);
      const tool = manifest.tools.find(({ name }) => name === toolName);
      if (!tool) continue;
      const dependencies = dependencyCapabilityIds(tool);
      if (!dependencies.includes(capability)) continue;
      const grantedCapabilities = this.#activeInvocationGrantedCapabilities.get(controller);
      const hasEffectiveAlternative = dependencies.some(
        (dependency) =>
          remainingCapabilities.has(dependency) &&
          (grantedCapabilities
            ? grantedCapabilities.has(dependency)
            : effectivelyAvailableCapabilities.has(dependency)),
      );
      if (hasEffectiveAlternative) continue;
      abortedControllers.add(controller);
      controller.abort();
    }
    const invocationCompletions = [...abortedControllers]
      .map((controller) => this.#activeInvocationCompletionsByController.get(controller))
      .filter((completion): completion is Promise<void> => completion !== undefined);
    const invocationsReady =
      invocationCompletions.length === 0
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => {
              this.#reportProviderFault(
                manifest.id,
                faultReason(new ProviderOperationTimeoutError()),
              );
              reject(
                operationError(
                  "operation_failed",
                  `${manifest.name} did not stop affected tool work before the revocation timeout.`,
                ),
              );
            }, this.#providerOperationTimeoutMs);
            void Promise.allSettled(invocationCompletions).then(() => {
              clearTimeout(timeout);
              resolve();
            });
          });

    return {
      ready: Promise.all([
        ...affectedSkills.map((skill) => this.#waitForSkillReservations(manifest.id, skill)),
        invocationsReady,
      ]).then(() => undefined),
      finish: () => {
        const current = this.#capabilityRevocations.get(manifest.id);
        const remaining = (current?.get(capability) ?? 1) - 1;
        if (remaining > 0) current?.set(capability, remaining);
        else current?.delete(capability);
        if (current?.size === 0) this.#capabilityRevocations.delete(manifest.id);
        this.#publishAvailabilityChangeIfNeeded();
      },
    };
  }

  #isRevoking(id: string): boolean {
    return this.#revocations.has(id);
  }

  #isSurfaceRevoking(manifest: IntegrationManifest, dependencies: ReadonlyArray<string>): boolean {
    if (this.#isRevoking(manifest.id)) return true;
    const revoking = this.#capabilityRevocations.get(manifest.id);
    if (!revoking || revoking.size === 0) return false;
    return !dependencies.some(
      (capability) =>
        !revoking.has(capability) &&
        this.#summaries
          .get(manifest.id)
          ?.capabilities.some(({ id, available }) => id === capability && available) === true,
    );
  }

  async #save(state: PersistedIntegrationState): Promise<void> {
    const normalized: PersistedIntegrationState = {
      ...state,
      installed: copyOwnRecord(state.installed),
      removing: copyOwnRecord(state.removing),
    };
    await atomicJson(this.#statePath, normalized);
    this.#state = normalized;
  }

  #updateState(
    update: (state: PersistedIntegrationState) => PersistedIntegrationState,
  ): Promise<void> {
    return this.#serializeState(() => this.#save(update(this.#state)));
  }

  #package(id: string): IntegrationPackage {
    const integration = this.#catalog.get(id);
    if (!integration) throw operationError("not_found", `Integration ${id} was not found.`);
    return integration;
  }

  #reportProviderFault(integrationId: string, reason: string): void {
    try {
      this.#onProviderFault?.({ integrationId, reason });
    } catch {
      // Fault reporting is diagnostic and must never change the operation it observes.
    }
  }

  #recordProviderFault(provider: IntegrationProvider, cause: unknown): void {
    for (const { manifest, provider: registered } of this.#catalog.values()) {
      if (registered === provider) this.#reportProviderFault(manifest.id, faultReason(cause));
    }
  }

  /** Why a provider with unsettled work refuses calls; a hung one must not promise "shortly". */
  #settlingDetail(
    manifest: IntegrationManifest,
    provider: IntegrationProvider | undefined,
    fallback: string,
  ): string {
    return provider && this.#overdueProviders.has(provider)
      ? overdueProviderDetail(manifest.name)
      : fallback;
  }

  /** Bind a provider operation to the plugin's currently selected service environment. */
  #serviceEnvironmentContext(provider: IntegrationProvider): {
    readonly serviceEnvironment?: string;
  } {
    for (const { manifest, provider: registered } of this.#catalog.values()) {
      if (registered !== provider) continue;
      const serviceEnvironment = selectedServiceEnvironmentId(
        manifest,
        ownRecordValue(this.#state.installed, manifest.id),
      );
      return serviceEnvironment === undefined ? {} : { serviceEnvironment };
    }
    return {};
  }

  #invalidateProviderStatus(provider: IntegrationProvider): void {
    const attempt = this.#providerStatusAttempts.get(provider);
    if (!attempt) return;
    this.#providerStatusAttempts.delete(provider);
  }

  async #providerStatus(
    provider: IntegrationProvider,
    parentSignal?: AbortSignal,
  ): Promise<IntegrationProviderStatus> {
    if (this.#closing) throw new Error("The integration provider status check was cancelled.");
    const pending = this.#providerStatusAttempts.get(provider);
    if (pending) return this.#awaitProviderStatus(pending, parentSignal);

    const controller = new AbortController();
    this.#activeStatusChecks.add(controller);
    let timedOut = false;
    let removeAbortListener: () => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () => {
        reject(
          timedOut
            ? new ProviderStatusTimeoutError()
            : new Error("The integration provider status check was cancelled."),
        );
      };
      if (controller.signal.aborted) onAbort();
      else {
        controller.signal.addEventListener("abort", onAbort, { once: true });
        removeAbortListener = () => controller.signal.removeEventListener("abort", onAbort);
      }
    });
    const statusWork = Promise.resolve()
      .then(() => {
        if (controller.signal.aborted || this.#closing) {
          throw new Error("The integration provider status check was cancelled.");
        }
        return provider.status({
          signal: controller.signal,
          ...this.#serviceEnvironmentContext(provider),
        });
      })
      .then(validateProviderStatus);
    this.#activeStatusWork.add(statusWork);
    const attempt: ProviderStatusAttempt = {
      controller,
      result: Promise.race([statusWork, aborted]),
      timedOut: false,
    };
    this.#providerStatusAttempts.set(provider, attempt);
    const timeout = setTimeout(() => {
      timedOut = true;
      attempt.timedOut = true;
      controller.abort();
    }, this.#providerStatusTimeoutMs);
    const finish = () => {
      clearTimeout(timeout);
      removeAbortListener();
      this.#activeStatusChecks.delete(controller);
      this.#activeStatusWork.delete(statusWork);
      if (this.#providerStatusAttempts.get(provider) === attempt) {
        this.#providerStatusAttempts.delete(provider);
      }
    };
    void statusWork.then(finish, finish);
    void attempt.result.catch(() => undefined);
    return this.#awaitProviderStatus(attempt, parentSignal);
  }

  async #awaitProviderStatus(
    attempt: ProviderStatusAttempt,
    parentSignal?: AbortSignal,
  ): Promise<IntegrationProviderStatus> {
    if (attempt.timedOut) throw new ProviderStatusTimeoutError();
    if (!parentSignal) return attempt.result;
    if (parentSignal.aborted) {
      throw new Error("The integration provider status check was cancelled.");
    }
    let removeAbortListener: () => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () => {
        reject(new Error("The integration provider status check was cancelled."));
      };
      parentSignal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => parentSignal.removeEventListener("abort", onAbort);
    });
    try {
      return await Promise.race([attempt.result, aborted]);
    } finally {
      removeAbortListener();
    }
  }

  async #providerOperation<A>(
    provider: IntegrationProvider,
    operation: (context: IntegrationLifecycleContext) => Promise<A>,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<A> {
    if (this.#closing) {
      throw new Error("The integration provider operation was cancelled.");
    }
    if (this.#activeProviderLifecycleWork.has(provider)) {
      throw new Error("The integration provider operation is still settling.");
    }
    const registered = [...this.#catalog.values()].find((item) => item.provider === provider);
    if (!registered) throw new Error("Integration provider is not registered.");
    this.#invalidateProviderStatus(provider);
    const controller = new AbortController();
    this.#activeLifecycleControllers.add(controller);
    let removeCallerAbortListener: () => void = () => undefined;
    if (options.signal) {
      const abortFromCaller = () => controller.abort(options.signal?.reason);
      if (options.signal.aborted) abortFromCaller();
      else {
        options.signal.addEventListener("abort", abortFromCaller, { once: true });
        removeCallerAbortListener = () =>
          options.signal?.removeEventListener("abort", abortFromCaller);
      }
    }
    let timedOut = false;
    let commitStarted = false;
    const commitController = new AbortController();
    let rejectOperation: (error: Error) => void = () => undefined;
    let timeout = setTimeout(() => {
      timedOut = true;
      this.#overdueProviders.add(provider);
      if (!commitStarted) this.#recordProviderFault(provider, new ProviderOperationTimeoutError());
      controller.abort();
    }, this.#providerOperationTimeoutMs);
    let commitAbortTimeout: ReturnType<typeof setTimeout> | undefined;
    let removeAbortListener: () => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectOperation = reject;
      const onAbort = () => {
        if (commitStarted) return;
        reject(
          timedOut
            ? new ProviderOperationTimeoutError()
            : new Error("The integration provider operation was cancelled."),
        );
      };
      if (controller.signal.aborted) onAbort();
      else {
        controller.signal.addEventListener("abort", onAbort, { once: true });
        removeAbortListener = () => controller.signal.removeEventListener("abort", onAbort);
      }
    });
    let work!: Promise<A>;
    work = Promise.resolve().then(() => {
      if (controller.signal.aborted || this.#closing) {
        throw new Error("The integration provider operation was cancelled.");
      }
      const environment = this.#serviceEnvironmentContext(provider);
      return operation({
        signal: controller.signal,
        ...environment,
        ...(this.#hostedPluginAuth && provider.completeHostedSignIn
          ? {
              hostedCredentials: this.#hostedPluginAuth.credentials(
                registered.manifest.id,
                environment.serviceEnvironment,
                () => (commitStarted ? commitController.signal : controller.signal),
              ),
            }
          : {}),
        beginCommit: async () => {
          if (commitStarted) return commitController.signal;
          if (controller.signal.aborted || this.#closing) {
            throw new Error("The integration provider operation was cancelled.");
          }
          commitStarted = true;
          clearTimeout(timeout);
          this.#committingLifecycleControllers.add(controller);
          const commits = this.#activeProviderCommitWork.get(provider) ?? new Set();
          commits.add(work);
          this.#activeProviderCommitWork.set(provider, commits);
          const forgetCommit = () => {
            commits.delete(work);
            if (commits.size === 0) this.#activeProviderCommitWork.delete(provider);
          };
          void work.then(forgetCommit, forgetCommit);
          const abortHeadroomMs = Math.min(
            250,
            Math.max(1, Math.floor(this.#providerOperationTimeoutMs / 10)),
          );
          commitAbortTimeout = setTimeout(
            () => commitController.abort(),
            Math.max(0, this.#providerOperationTimeoutMs - abortHeadroomMs),
          );
          timeout = setTimeout(() => {
            timedOut = true;
            this.#overdueProviders.add(provider);
            const timeoutError = new ProviderOperationTimeoutError();
            this.#recordProviderFault(provider, timeoutError);
            rejectOperation(timeoutError);
          }, this.#providerOperationTimeoutMs);
          return commitController.signal;
        },
      });
    });
    // Waiters must observe finalization, not the already-settled provider promise, so the work
    // stays tracked (and blocks overlapping operations) until it has truly finished.
    let resolveSettlement!: () => void;
    const settlement = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });
    this.#activeLifecycleWork.add(settlement);
    const providerWork = this.#activeProviderLifecycleWork.get(provider) ?? new Set();
    providerWork.add(settlement);
    this.#activeProviderLifecycleWork.set(provider, providerWork);
    let providerWorkSettled = false;
    let finalizationFinished = false;
    const finishWork = (): void => {
      if (!providerWorkSettled) return;
      clearTimeout(timeout);
      if (commitAbortTimeout) clearTimeout(commitAbortTimeout);
      if (!finalizationFinished) return;
      this.#activeLifecycleWork.delete(settlement);
      providerWork.delete(settlement);
      resolveSettlement();
      if (providerWork.size === 0) {
        this.#activeProviderLifecycleWork.delete(provider);
        this.#overdueProviders.delete(provider);
      }
      this.#activeLifecycleControllers.delete(controller);
      this.#committingLifecycleControllers.delete(controller);
      this.#invalidateProviderStatus(provider);
    };
    const workSettled = (): void => {
      providerWorkSettled = true;
      finishWork();
    };
    void work.then(workSettled, workSettled);
    try {
      return await Promise.race([work, aborted]);
    } catch (error) {
      // Only success proves an admitted commit settled. Record the unknown outcome; the caller
      // reports it, and the provider stays available for the next status check or call.
      if (commitStarted && !timedOut && !isUnchangedProviderError(error)) {
        this.#recordProviderFault(provider, error);
      }
      throw error;
    } finally {
      finalizationFinished = true;
      finishWork();
      removeAbortListener();
      removeCallerAbortListener();
    }
  }

  async #prepareProvider(provider: IntegrationProvider, signal: AbortSignal): Promise<void> {
    if (!provider.prepare) return;
    const existing = this.#providerPreparationWork.get(provider);
    if (existing) {
      await awaitWithSignal(existing, signal);
      return;
    }
    // Preparation is shared by concurrent invocations. One caller cancelling must not abort the
    // refresh needed by another caller; registry shutdown and capability revocation still abort
    // the tracked lifecycle operation itself.
    const work = this.#providerOperation(provider, (context) => provider.prepare!(context));
    this.#providerPreparationWork.set(provider, work);
    const remove = () => {
      if (this.#providerPreparationWork.get(provider) === work) {
        this.#providerPreparationWork.delete(provider);
      }
    };
    void work.then(() => {
      this.#providerLastPreparedAt.set(provider, Date.now());
      remove();
    }, remove);
    await awaitWithSignal(work, signal);
  }

  /**
   * Refresh idle credentials via prepare so finite-lived remote grants keep rotating.
   * Failures remain opportunistic: provider status and the next invocation surface them.
   */
  async refreshIdleCredentials(options: {
    readonly idleThresholdMs: number;
    readonly signal?: AbortSignal;
  }): Promise<ReadonlyArray<string>> {
    if (this.#closing) return [];
    await this.#ready;
    const now = Date.now();
    const refreshed: string[] = [];
    for (const integration of this.#catalog.values()) {
      if (this.#closing || options.signal?.aborted) break;
      await this.#serializeIntegration(integration.manifest.id, async () => {
        const { manifest, provider } = integration;
        if (this.#closing || options.signal?.aborted || this.#isRevoking(manifest.id)) return;
        if (this.#catalog.get(manifest.id) !== integration || !provider?.prepare) return;
        if (!ownRecordValue(this.#state.installed, manifest.id)?.enabled) return;
        // n8n 1.1.0 is the first shipped bundle with durable rotation and bounded cleanup.
        // Keep an older Installer composition from activating background refresh prematurely.
        if (manifest.id === "n8n" && compareSemverVersions(manifest.version, "1.1.0") < 0) return;
        if (this.#activeProviderLifecycleWork.has(provider)) return;
        if (this.#summaries.get(manifest.id)?.connectionState === "error") {
          await this.#summarize(integration).catch(() => undefined);
          if (this.#closing || options.signal?.aborted || this.#isRevoking(manifest.id)) return;
          if (this.#activeProviderLifecycleWork.has(provider)) return;
        }
        if (this.#summaries.get(manifest.id)?.connectionState !== "connected") return;
        const lastPreparedAt = this.#providerLastPreparedAt.get(provider);
        if (lastPreparedAt !== undefined && now - lastPreparedAt < options.idleThresholdMs) return;
        try {
          // Keep the integration slot until shared preparation settles. Caller cancellation
          // stops later providers, while shutdown still cancels the tracked operation.
          await this.#prepareProvider(provider, new AbortController().signal);
          refreshed.push(manifest.id);
        } catch {
          // A failed provider must not stop the sweep or leave cached availability stale.
        } finally {
          if (!this.#closing) await this.#summarize(integration).catch(() => undefined);
        }
      });
    }
    return refreshed;
  }

  #refreshSummaryAfterProviderSettlement(
    integration: IntegrationPackage,
    provider: IntegrationProvider,
    options: { readonly adoptGrants?: boolean } = {},
  ): Promise<void> {
    const active = [...(this.#activeProviderLifecycleWork.get(provider) ?? [])];
    const refresh = Promise.allSettled(active)
      .then(async () => {
        if (this.#closing) return;
        if (options.adoptGrants) {
          // Serialized so a disconnect or environment switch cannot interleave with the adoption.
          await this.#serializeIntegration(integration.manifest.id, () =>
            this.#adoptProviderAuthorizedCapabilities(integration).catch(() => undefined),
          );
        }
        await this.#summarize(integration);
      })
      .catch(() => undefined);
    this.#activeSummaryRefreshWork.add(refresh);
    const providerRefreshes = this.#providerSummaryRefreshWork.get(provider) ?? new Set();
    providerRefreshes.add(refresh);
    this.#providerSummaryRefreshWork.set(provider, providerRefreshes);
    void refresh.then(() => {
      this.#activeSummaryRefreshWork.delete(refresh);
      providerRefreshes.delete(refresh);
      if (providerRefreshes.size === 0) this.#providerSummaryRefreshWork.delete(provider);
    });
    return refresh;
  }

  #createSummary(
    manifest: IntegrationManifest,
    providerStatus: IntegrationProviderStatus,
    state: PersistedIntegrationState = this.#state,
  ): IntegrationSummary {
    const installed = ownRecordValue(state.installed, manifest.id);
    const enabled = installed?.enabled === true;
    const selectedCapabilities = selectedCapabilityIds(manifest, installed);
    const catalogCurrent = installed?.version === manifest.version;
    const provider = this.#catalog.get(manifest.id)?.provider;
    const providerSettling = provider ? this.#activeProviderLifecycleWork.has(provider) : false;
    const available = (capability: string) =>
      Boolean(
        installed &&
        catalogCurrent &&
        enabled &&
        selectedCapabilities.has(capability) &&
        !providerSettling &&
        providerStatus.state === "connected" &&
        providerStatus.grantedCapabilities.includes(capability),
      );
    return {
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      version: manifest.version,
      apiVersion: manifest.apiVersion,
      installed: Boolean(installed),
      enabled,
      requiresConnection: hasConnectionLifecycle(this.#catalog.get(manifest.id)?.provider),
      connectionState: providerStatus.state,
      accountLabel: providerStatus.accountLabel,
      statusMessage: providerStatus.message,
      capabilities: manifest.capabilities.map((capability) => ({
        id: capability.id,
        displayName: capability.displayName,
        description: capability.description,
        access: capability.access,
        enabled: selectedCapabilities.has(capability.id),
        granted: providerStatus.grantedCapabilities.includes(capability.id),
        available: available(capability.id),
      })),
      tools: manifest.tools.map((tool) => ({
        name: tool.name,
        displayName: tool.displayName,
        description: tool.description,
        capabilities: dependencyCapabilityIds(tool),
        effect: tool.effect,
        available: dependencyCapabilityIds(tool).some(available),
      })),
      skills: manifest.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        capabilities: dependencyCapabilityIds(skill),
        enabled: dependencyCapabilityIds(skill).some((capability) =>
          selectedCapabilities.has(capability),
        ),
        available: dependencyCapabilityIds(skill).some(available),
      })),
      ...(manifest.serviceEnvironments
        ? {
            serviceEnvironments: manifest.serviceEnvironments.map((environment) => ({
              id: environment.id,
              displayName: environment.displayName,
              description: environment.description,
              selected: environment.id === selectedServiceEnvironmentId(manifest, installed),
            })),
          }
        : {}),
    };
  }

  async #adoptProviderAuthorizedCapabilities({
    manifest,
    provider,
  }: IntegrationPackage): Promise<void> {
    const authorizationCapabilities = manifest.capabilities.filter(
      ({ access }) => access === "authorization",
    );
    if (!provider || authorizationCapabilities.length === 0) return;
    const status = await this.#providerStatus(provider);
    if (status.state !== "connected") return;
    const installed = ownRecordValue(this.#state.installed, manifest.id);
    if (!installed || installed.version !== manifest.version) return;
    const granted = new Set(status.grantedCapabilities);
    const selected = new Set(selectedCapabilityIds(manifest, installed));
    for (const capability of authorizationCapabilities) {
      if (granted.has(capability.id)) selected.add(capability.id);
      else selected.delete(capability.id);
    }
    const enabledCapabilities = [...selected].toSorted();
    if (
      installed.enabledCapabilities &&
      installed.enabledCapabilities.length === enabledCapabilities.length &&
      installed.enabledCapabilities.every(
        (capability, index) => capability === enabledCapabilities[index],
      )
    ) {
      return;
    }
    await this.#updateState((state) => ({
      ...state,
      installed: {
        ...state.installed,
        [manifest.id]: { ...installed, enabledCapabilities },
      },
    }));
  }

  async #summarize(
    { manifest, provider }: IntegrationPackage,
    strictSkillSync = false,
  ): Promise<IntegrationSummary> {
    const generation = (this.#summaryGenerations.get(manifest.id) ?? 0) + 1;
    this.#summaryGenerations.set(manifest.id, generation);
    const currentOrUnavailable = (): IntegrationSummary =>
      this.#summaries.get(manifest.id) ??
      this.#createSummary(manifest, {
        state: "not_connected",
        accountLabel: null,
        grantedCapabilities: [],
        message: null,
      });
    const installed = ownRecordValue(this.#state.installed, manifest.id);
    let providerStatus: IntegrationProviderStatus = {
      state: "not_connected",
      accountLabel: null,
      grantedCapabilities: [],
      message: null,
    };
    if (installed && installed.version === manifest.version) {
      if (provider) {
        try {
          providerStatus = await this.#providerStatus(provider);
        } catch (error) {
          providerStatus = {
            state: "error",
            accountLabel: null,
            grantedCapabilities: [],
            message:
              error instanceof ProviderStatusTimeoutError
                ? error.message
                : "The integration provider could not report its status.",
          };
        }
      } else {
        providerStatus = {
          state: "connected",
          accountLabel: null,
          grantedCapabilities: manifest.capabilities.map(({ id }) => id),
          message: "No connection required.",
        };
      }
    }
    if (this.#summaryGenerations.get(manifest.id) !== generation) {
      return currentOrUnavailable();
    }
    let integration = this.#createSummary(manifest, providerStatus);
    // Capture settlement when availability is sampled, before skill synchronization can wait.
    if (provider && this.#activeProviderLifecycleWork.has(provider)) {
      const registered = this.#catalog.get(manifest.id);
      if (registered?.provider === provider) {
        void this.#refreshSummaryAfterProviderSettlement(registered, provider);
      }
    }
    try {
      await this.#syncSkills({
        integrationId: integration.id,
        packageRoot: installed
          ? NodePath.join(this.#root, "installed", integration.id, installed.version)
          : null,
        activeSkills: integration.skills
          .filter(({ available }) => available)
          .map(({ name }) => name),
      });
    } catch (error) {
      if (this.#summaryGenerations.get(manifest.id) !== generation) {
        return currentOrUnavailable();
      }
      if (strictSkillSync) throw error;
      await this.#syncSkills({
        integrationId: integration.id,
        packageRoot: null,
        activeSkills: [],
      }).catch(() => undefined);
      const skillMessage = `Bundled skills could not be activated: ${safeMessage(error)}`;
      integration = {
        ...integration,
        statusMessage: integration.statusMessage
          ? `${integration.statusMessage} ${skillMessage}`
          : skillMessage,
        skills: integration.skills.map((skill) => ({ ...skill, available: false })),
      };
    }
    if (this.#summaryGenerations.get(manifest.id) !== generation) {
      return currentOrUnavailable();
    }
    const integrationToolNames = new Set(manifest.tools.map(({ name }) => name));
    this.#availableTools = new Set(
      [...this.#availableTools].filter((name) => !integrationToolNames.has(name)),
    );
    for (const tool of integration.tools) {
      if (tool.available) this.#availableTools.add(tool.name);
    }
    this.#summaries.set(manifest.id, integration);
    this.#publishAvailabilityChangeIfNeeded();
    return integration;
  }

  #publishAvailabilityChangeIfNeeded(): void {
    if (this.#closing) return;
    const availability = {
      skills: this.getAvailableSkillsSync()
        .map(({ name }) => name)
        .toSorted(),
      tools: this.getAvailableToolDefinitionsSync()
        .map(({ name }) => name)
        .toSorted(),
    };
    const signature = JSON.stringify(availability);
    if (signature === this.#availabilitySignature) return;
    this.#availabilitySignature = signature;
    this.#availabilityGeneration += 1;
    const change = { generation: this.#availabilityGeneration, ...availability };
    for (const observer of this.#availabilityObservers) {
      try {
        observer(change);
      } catch {
        // Availability notification is observational. A broken Harness consumer must never roll
        // back a completed integration mutation or weaken the registry's fail-closed checks.
      }
    }
  }

  #cachedList(): IntegrationsListResult {
    const state = this.#state;
    const unavailable: IntegrationProviderStatus = {
      state: "not_connected",
      accountLabel: null,
      grantedCapabilities: [],
      message: null,
    };
    return {
      integrations: [...this.#catalog.values()].map(({ manifest }) => {
        const summary = this.#summaries.get(manifest.id);
        if (!summary) return this.#createSummary(manifest, unavailable, state);
        const installed = ownRecordValue(state.installed, manifest.id);
        const enabled = installed?.enabled === true;
        if (!installed) return this.#createSummary(manifest, unavailable, state);
        const current =
          summary.installed === true && summary.enabled === enabled
            ? summary
            : {
                ...summary,
                installed: true,
                enabled,
                tools: summary.tools.map((tool) => ({ ...tool, available: false })),
                skills: summary.skills.map((skill) => ({ ...skill, available: false })),
              };
        const provider = this.#catalog.get(manifest.id)?.provider;
        if (
          this.#isRevoking(manifest.id) ||
          (provider && this.#activeProviderLifecycleWork.has(provider))
        ) {
          return {
            ...current,
            ...(provider && this.#overdueProviders.has(provider)
              ? { statusMessage: overdueProviderDetail(manifest.name) }
              : {}),
            capabilities: current.capabilities.map((capability) => ({
              ...capability,
              available: false,
            })),
            tools: current.tools.map((tool) => ({ ...tool, available: false })),
            skills: current.skills.map((skill) => ({ ...skill, available: false })),
          };
        }
        const capabilityRevocations = this.#capabilityRevocations.get(manifest.id);
        if (capabilityRevocations?.size) {
          const integrationAvailable = current.enabled;
          const capabilityAvailable = (capability: string) =>
            !capabilityRevocations?.has(capability) &&
            current.capabilities.some(({ id, available }) => id === capability && available);
          return {
            ...current,
            capabilities: current.capabilities.map((capability) => ({
              ...capability,
              available: capabilityAvailable(capability.id),
            })),
            tools: current.tools.map((tool) => {
              const declared = manifest.tools.find(({ name }) => name === tool.name);
              return {
                ...tool,
                available:
                  integrationAvailable &&
                  tool.available &&
                  Boolean(declared && dependencyCapabilityIds(declared).some(capabilityAvailable)),
              };
            }),
            skills: current.skills.map((skill) => {
              const declared = manifest.skills.find(({ name }) => name === skill.name);
              return {
                ...skill,
                available:
                  integrationAvailable &&
                  skill.available &&
                  Boolean(declared && dependencyCapabilityIds(declared).some(capabilityAvailable)),
              };
            }),
          };
        }
        return current;
      }),
    };
  }

  async #list(): Promise<IntegrationsListResult> {
    if (this.#closing) throw operationError("disabled", "Integration registry is closing.");
    await this.#ready;
    if (this.#closing) throw operationError("disabled", "Integration registry is closing.");
    await Promise.all(
      [...this.#catalog.values()].map((integration) =>
        this.#serializeIntegration(integration.manifest.id, () => this.#summarize(integration)),
      ),
    );
    // Return the state as of now, not each summary as captured while slower plugins were still
    // reporting; an environment switch can complete in between.
    return this.#cachedList();
  }

  list(): Promise<IntegrationsListResult> {
    return this.#list();
  }

  async snapshot(): Promise<IntegrationsListResult> {
    if (this.#closing) throw operationError("disabled", "Integration registry is closing.");
    await this.#ready;
    if (this.#closing) throw operationError("disabled", "Integration registry is closing.");
    return this.#cachedList();
  }

  get availabilityGeneration(): number {
    return this.#availabilityGeneration;
  }

  subscribeAvailabilityChanges(
    observer: (change: IntegrationAvailabilityChange) => void,
  ): () => void {
    if (this.#closing) return () => undefined;
    this.#availabilityObservers.add(observer);
    return () => this.#availabilityObservers.delete(observer);
  }

  isToolAvailableSync(name: string): boolean {
    return this.toolAvailabilitySync(name).available;
  }

  /**
   * True when a tool is available now or only transiently unavailable (`connection_changing`)
   * while its capability was already granted on the last confirmed connection. Keeps ungranted
   * or disconnected tools hidden from MCP disclosure during a refresh or write on the provider.
   */
  isToolDisclosableSync(name: string): boolean {
    const availability = this.toolAvailabilitySync(name);
    if (availability.available) return true;
    if (availability.reason !== "connection_changing") return false;
    const integration = [...this.#catalog.values()].find(({ manifest }) =>
      manifest.tools.some((candidate) => candidate.name === name),
    );
    const tool = integration?.manifest.tools.find((candidate) => candidate.name === name);
    if (!integration || !tool) return false;
    const { manifest } = integration;
    const installed = ownRecordValue(this.#state.installed, manifest.id);
    if (persistedToolUnavailability(manifest, tool, installed)) return false;
    const summary = this.#summaries.get(manifest.id);
    if (!summary || summary.connectionState !== "connected") return false;
    const selected = selectedCapabilityIds(manifest, installed);
    const granted = new Set(
      summary.capabilities.filter((capability) => capability.granted).map(({ id }) => id),
    );
    return dependencyCapabilityIds(tool).some((id) => selected.has(id) && granted.has(id));
  }

  /**
   * Explains whether a tool can be called right now. Availability itself is exactly the cached
   * gate `isToolAvailableSync` has always applied; the reason only describes a refusal.
   */
  toolAvailabilitySync(name: string): IntegrationToolAvailability {
    if (this.#closing) {
      return {
        available: false,
        reason: "registry_closing",
        detail: "Harness is shutting down its integration plugins.",
      };
    }
    const integration = [...this.#catalog.values()].find(({ manifest }) =>
      manifest.tools.some((candidate) => candidate.name === name),
    );
    const tool = integration?.manifest.tools.find((candidate) => candidate.name === name);
    if (!integration || !tool) {
      return {
        available: false,
        reason: "unknown_tool",
        detail: "No included integration plugin provides this tool.",
      };
    }
    const { manifest, provider } = integration;
    const toolCapabilities = dependencyCapabilityIds(tool);
    const revoking = this.#isSurfaceRevoking(manifest, toolCapabilities);
    const settling = provider ? this.#activeProviderLifecycleWork.has(provider) : false;
    if (this.#availableTools.has(name) && !revoking && !settling) {
      return { available: true };
    }
    const unavailable = (reason: IntegrationToolUnavailableReason, detail: string) =>
      ({ available: false, reason, detail }) as const;
    const installed = ownRecordValue(this.#state.installed, manifest.id);
    const refusal = persistedToolUnavailability(manifest, tool, installed);
    if (refusal) return refusal;
    const selected = selectedCapabilityIds(manifest, installed);
    const selectedToolCapabilities = toolCapabilities.filter((id) => selected.has(id));
    if (revoking) {
      return unavailable("revoking", `${manifest.name} access is being revoked.`);
    }
    const changing = unavailable(
      "connection_changing",
      this.#settlingDetail(
        manifest,
        provider,
        `${manifest.name} is refreshing its connection. Try again shortly.`,
      ),
    );
    if (settling) return changing;
    const summary = this.#summaries.get(manifest.id);
    if (!summary || summary.connectionState !== "connected") {
      return unavailable(
        "not_connected",
        `${manifest.name} is not connected. Connect it in ${PLUGIN_SETTINGS}.`,
      );
    }
    const granted = new Set(
      summary.capabilities.filter((capability) => capability.granted).map(({ id }) => id),
    );
    if (!selectedToolCapabilities.some((id) => granted.has(id))) {
      return unavailable(
        "capability_not_granted",
        `the ${capabilityNames(manifest, selectedToolCapabilities)} capability is enabled but not granted. Reconnect ${manifest.name} in ${PLUGIN_SETTINGS} to authorize it.`,
      );
    }
    // Entitled by every durable check, so the cached summary is behind: it was sampled while the
    // provider was settling or before a durable change, and its refresh has not landed yet.
    return changing;
  }

  /**
   * Like `toolAvailabilitySync`, but waits out transient provider work (a shared credential
   * refresh, a write commit) before deciding, and re-samples a stale cached summary once when no
   * such work remains. Bounded by the provider operation timeout (overdue work can outlast it),
   * the caller's signal, and registry shutdown.
   */
  async awaitToolAvailability(
    name: string,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
  ): Promise<IntegrationToolAvailability> {
    const initial = this.toolAvailabilitySync(name);
    if (initial.available || initial.reason !== "connection_changing") return initial;
    const integration = [...this.#catalog.values()].find(({ manifest }) =>
      manifest.tools.some((candidate) => candidate.name === name),
    );
    if (!integration) return initial;
    const { provider } = integration;
    const signal = options.signal ?? new AbortController().signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(
        () => resolve("timeout"),
        options.timeoutMs ?? this.#providerOperationTimeoutMs,
      );
    });
    let resampled = false;
    try {
      for (;;) {
        if (this.#closing) break;
        const pending: Array<Promise<unknown>> = provider
          ? [
              ...(this.#activeProviderLifecycleWork.get(provider) ?? []),
              ...(this.#providerSummaryRefreshWork.get(provider) ?? []),
            ]
          : [];
        if (pending.length === 0) {
          // Nothing in flight will correct the cached summary (its post-settlement refresh failed,
          // or it lags a durable change), so sample it once more instead of refusing on stale data.
          if (resampled) break;
          resampled = true;
          pending.push(
            this.#serializeIntegration(integration.manifest.id, async () => {
              // Concurrent callers queue behind each other; skip once an earlier sample fixed it.
              const current = this.toolAvailabilitySync(name);
              if (current.available || current.reason !== "connection_changing") return;
              await this.#summarize(integration);
            }),
          );
        }
        const settled = await awaitWithSignal(
          Promise.race([Promise.allSettled(pending), deadline]),
          signal,
        );
        if (settled === "timeout") break;
        // Settled work may queue more (a summary refresh, a follow-up operation); re-sample.
        const current = this.toolAvailabilitySync(name);
        if (current.available || current.reason !== "connection_changing") break;
      }
    } finally {
      clearTimeout(timer);
    }
    return this.toolAvailabilitySync(name);
  }

  isSkillAvailableSync(name: string): boolean {
    if (this.#closing) return false;
    for (const { manifest, provider } of this.#catalog.values()) {
      const declaredSkill = manifest.skills.find((skill) => skill.name === name);
      if (!declaredSkill) continue;
      if (provider && this.#activeProviderLifecycleWork.has(provider)) return false;
      if (this.#isSurfaceRevoking(manifest, dependencyCapabilityIds(declaredSkill))) return false;
      return (
        this.#summaries
          .get(manifest.id)
          ?.skills.some((skill) => skill.name === name && skill.available) === true
      );
    }
    return false;
  }

  reserveSkillsSync(names: ReadonlyArray<string>): IntegrationSkillReservation | null {
    const reservationKeys = new Set<string>();
    for (const name of new Set(names)) {
      const integration = [...this.#catalog.values()].find(({ manifest }) =>
        manifest.skills.some((skill) => skill.name === name),
      );
      if (!integration || !this.isSkillAvailableSync(name)) return null;
      reservationKeys.add(this.#skillKey(integration.manifest.id, name));
    }
    for (const key of reservationKeys) {
      this.#activeSkillReservations.set(key, (this.#activeSkillReservations.get(key) ?? 0) + 1);
    }
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        for (const key of reservationKeys) {
          const remaining = (this.#activeSkillReservations.get(key) ?? 1) - 1;
          if (remaining > 0) {
            this.#activeSkillReservations.set(key, remaining);
            continue;
          }
          this.#activeSkillReservations.delete(key);
          const waiters = this.#skillReservationWaiters.get(key);
          this.#skillReservationWaiters.delete(key);
          for (const resolve of waiters ?? []) resolve();
        }
      },
    };
  }

  toolDefinitions(): ReadonlyArray<IntegrationProviderTool> {
    return [...this.#catalog.values()].flatMap(({ provider }) => provider?.tools ?? []);
  }

  getAvailableToolDefinitionsSync(): ReadonlyArray<IntegrationProviderTool> {
    return this.toolDefinitions().filter(({ name }) => this.isToolAvailableSync(name));
  }

  /**
   * Records that a provider is about to dispatch this plugin write (see PLUGIN_WRITE_SETTLE_MS).
   * Returns false while the plugin's environment is switching; the provider must refuse the write
   * then. This and a switch's start run one at a time, so an allowed write blocks a later switch.
   */
  notePluginWriteAllowed(toolName: string, now = Date.now()): boolean {
    for (const { manifest } of this.#catalog.values()) {
      if (!manifest.serviceEnvironments) continue;
      if (!manifest.tools.some((tool) => tool.name === toolName && tool.effect === "write"))
        continue;
      if ((this.#serviceEnvironmentSwitches.get(manifest.id) ?? 0) > 0) return false;
      this.#pluginWritesAllowedAt.set(manifest.id, now);
      return true;
    }
    return true;
  }

  #assertPluginWritesSettled(manifest: IntegrationManifest): void {
    const allowedAt = this.#pluginWritesAllowedAt.get(manifest.id);
    if (allowedAt === undefined || Date.now() - allowedAt >= PLUGIN_WRITE_SETTLE_MS) return;
    throw operationError(
      "operation_failed",
      `${manifest.name} is starting a change you just approved. Try switching again in a few seconds.`,
    );
  }

  /**
   * For a tool whose plugin offers service environments, the environment a call would reach now,
   * labeled for approval prompts (for example "n8n Dev"). Undefined for single-environment plugins.
   */
  toolServiceEnvironmentSync(
    name: string,
  ): { readonly id: string; readonly label: string } | undefined {
    for (const { manifest } of this.#catalog.values()) {
      if (!manifest.tools.some((tool) => tool.name === name)) continue;
      const id = selectedServiceEnvironmentId(
        manifest,
        ownRecordValue(this.#state.installed, manifest.id),
      );
      const environment = manifest.serviceEnvironments?.find((candidate) => candidate.id === id);
      return environment
        ? { id: environment.id, label: `${manifest.name} ${environment.displayName}` }
        : undefined;
    }
    return undefined;
  }

  toolRequiresApprovalSync(name: string): boolean {
    return [...this.#catalog.values()].some(({ manifest }) =>
      manifest.tools.some((tool) => tool.name === name && tool.effect === "write"),
    );
  }

  getAvailableSkillsSync(): ReadonlyArray<IntegrationRuntimeSkill> {
    if (this.#closing) return [];
    return [...this.#catalog.values()].flatMap(({ manifest }) => {
      const installed = ownRecordValue(this.#state.installed, manifest.id);
      const summary = this.#summaries.get(manifest.id);
      if (!installed || !summary) return [];
      return summary.skills
        .filter(({ name, available }) => available && this.isSkillAvailableSync(name))
        .map(({ name, description }) => ({
          name,
          description,
          path: NodePath.join(
            this.#root,
            "installed",
            manifest.id,
            installed.version,
            "skills",
            name,
            "SKILL.md",
          ),
        }));
    });
  }

  async prepareSkillRuntime(): Promise<IntegrationSkillRuntime | null> {
    if (this.#closing) throw operationError("disabled", "Integration registry is closing.");
    await this.#ready;
    if (this.#closing) throw operationError("disabled", "Integration registry is closing.");
    const skills = this.getAvailableSkillsSync();
    if (skills.length === 0) return null;
    const runtimeParent = NodePath.join(this.#root, "runtime-skills");
    const runtimeRoot = NodePath.join(runtimeParent, crypto.randomUUID());
    const staging = runtimeRoot + ".staging";
    try {
      await NodeFSP.mkdir(staging, { recursive: true, mode: 0o700 });
      for (const skill of skills) {
        const source = NodePath.dirname(skill.path);
        const pending = [source];
        while (pending.length > 0) {
          const directory = pending.pop()!;
          for (const entry of await NodeFSP.readdir(directory, { withFileTypes: true })) {
            const path = NodePath.join(directory, entry.name);
            if (entry.isSymbolicLink()) {
              throw new Error("Integration skill " + skill.name + " contains a symbolic link.");
            }
            if (entry.isDirectory()) pending.push(path);
            else if (!entry.isFile()) {
              throw new Error(
                "Integration skill " + skill.name + " contains an unsupported entry.",
              );
            }
          }
        }
        await NodeFSP.cp(source, NodePath.join(staging, skill.name, skill.name), {
          recursive: true,
          errorOnExist: true,
        });
      }
      await NodeFSP.rename(staging, runtimeRoot);
    } catch (error) {
      await NodeFSP.rm(staging, { recursive: true, force: true }).catch(() => undefined);
      throw operationError(
        "operation_failed",
        "Integration skills could not be prepared: " + safeMessage(error),
      );
    }
    return {
      root: runtimeRoot,
      skills: skills.map((skill) => ({
        ...skill,
        root: NodePath.join(runtimeRoot, skill.name),
        path: NodePath.join(runtimeRoot, skill.name, skill.name, "SKILL.md"),
      })),
    };
  }

  async releaseSkillRuntime(runtimeRoot: string): Promise<void> {
    const parent = NodePath.resolve(this.#root, "runtime-skills");
    const candidate = NodePath.resolve(runtimeRoot);
    if (NodePath.dirname(candidate) !== parent) return;
    await NodeFSP.rm(candidate, { recursive: true, force: true });
  }

  install(id: string): Promise<IntegrationsListResult> {
    return this.#serializeIntegration(id, async () => {
      await this.#ready;
      const integration = this.#package(id);
      const { manifest } = integration;
      const installed = ownRecordValue(this.#state.installed, id);
      if (installed) {
        assertCurrentPackageVersion(manifest, installed.version);
        await this.#summarize(integration);
        return;
      }
      const explicitlyUninstalled = this.#state.uninstalled?.includes(id) === true;
      const versionRoot = NodePath.join(this.#root, "installed", id, manifest.version);
      const staging = `${versionRoot}.${crypto.randomUUID()}.staging`;
      try {
        await this.#stagePackage(integration, staging);
        await NodeFSP.mkdir(NodePath.dirname(versionRoot), { recursive: true, mode: 0o700 });
        await NodeFSP.rename(staging, versionRoot);
        await this.#updateState((state) => ({
          ...state,
          ...(state.uninstalled !== undefined
            ? { uninstalled: state.uninstalled.filter((uninstalledId) => uninstalledId !== id) }
            : {}),
          installed: {
            ...state.installed,
            [id]: {
              version: manifest.version,
              enabled: true,
              enabledCapabilities: [...selectedCapabilityIds(manifest, undefined)].toSorted(),
            },
          },
        }));
        await this.#summarize(integration, true);
      } catch (error) {
        await this.#updateState((state) => {
          const nextInstalled = { ...state.installed };
          delete nextInstalled[id];
          return {
            ...state,
            installed: nextInstalled,
            ...(explicitlyUninstalled
              ? { uninstalled: [...new Set([...(state.uninstalled ?? []), id])].toSorted() }
              : {}),
          };
        }).catch(() => undefined);
        await this.#syncSkills({ integrationId: id, packageRoot: null, activeSkills: [] }).catch(
          () => undefined,
        );
        await NodeFSP.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        await NodeFSP.rm(versionRoot, { recursive: true, force: true }).catch(() => undefined);
        await this.#summarize(integration).catch(() => undefined);
        throw operationError(
          "operation_failed",
          `Installation failed without changing active state: ${safeMessage(error)}`,
        );
      }
    }).then(() => this.#cachedList());
  }

  setEnabled(id: string, enabled: boolean): Promise<IntegrationsListResult> {
    const revocation = enabled ? null : this.#beginRevocation(id);
    const current = ownRecordValue(this.#state.installed, id);
    if (current && current.enabled !== enabled) this.#hostedPluginAuth?.interruptPoll(id);
    const operation = this.#serializeIntegration(id, async () => {
      await this.#ready;
      await revocation?.ready;
      const integration = this.#package(id);
      const { manifest } = integration;
      const installed = ownRecordValue(this.#state.installed, id);
      if (!installed) throw operationError("not_installed", `Integration ${id} is not installed.`);
      assertCurrentPackageVersion(manifest, installed.version);
      try {
        if (!enabled) {
          await this.#syncSkills({ integrationId: id, packageRoot: null, activeSkills: [] });
        }
        await this.#updateState((state) => ({
          ...state,
          installed: { ...state.installed, [id]: { ...installed, enabled } },
        }));
        await this.#summarize(integration, enabled);
        if (installed.enabled !== enabled) this.#hostedPluginAuth?.invalidate(id);
      } catch (error) {
        let rollbackFailure: unknown;
        try {
          await this.#updateState((state) => ({
            ...state,
            installed: { ...state.installed, [id]: installed },
          }));
        } catch (rollbackError) {
          rollbackFailure = rollbackError;
        }
        await this.#summarize(integration).catch(() => undefined);
        if (rollbackFailure !== undefined) {
          this.#hostedPluginAuth?.invalidate(id);
          throw operationError(
            "operation_failed",
            `Enablement change failed and its rollback could not be persisted: ${safeMessage(error)} Rollback failure: ${safeMessage(rollbackFailure)}`,
          );
        }
        throw operationError(
          "operation_failed",
          `Enablement change was rolled back: ${safeMessage(error)}`,
        );
      }
    });
    const result = operation.then(() => this.#cachedList());
    return revocation ? result.finally(revocation.finish) : result;
  }

  setCapabilityEnabled(
    id: string,
    capability: string,
    enabled: boolean,
  ): Promise<IntegrationsListResult> {
    const registered = this.#catalog.get(id);
    if (!registered) {
      return Promise.reject(operationError("not_found", `Integration ${id} was not found.`));
    }
    const registeredCapability = registered.manifest.capabilities.find(
      ({ id }) => id === capability,
    );
    if (!registeredCapability) {
      return Promise.reject(
        operationError("not_found", `Integration capability ${capability} was not found in ${id}.`),
      );
    }
    if (registeredCapability.access === "authorization") {
      return Promise.reject(
        operationError(
          "invalid_input",
          `Integration capability ${capability} is chosen during provider authorization.`,
        ),
      );
    }
    const installedForRevocation = ownRecordValue(this.#state.installed, id);
    const changesAccess = (manifest: IntegrationManifest, installed: InstalledIntegrationState) =>
      selectedCapabilityIds(manifest, installed).has(capability) !== enabled;
    if (installedForRevocation && changesAccess(registered.manifest, installedForRevocation)) {
      this.#hostedPluginAuth?.interruptPoll(id);
    }
    const revocation = !enabled
      ? this.#beginCapabilityRevocation(registered.manifest, installedForRevocation, capability)
      : null;
    const operation = this.#serializeIntegration(id, async () => {
      await this.#ready;
      const integration = this.#package(id);
      const { manifest } = integration;
      const installed = ownRecordValue(this.#state.installed, id);
      if (!installed) throw operationError("not_installed", `Integration ${id} is not installed.`);
      const currentCapability = manifest.capabilities.find(({ id }) => id === capability);
      if (!currentCapability) {
        throw operationError(
          "not_found",
          `Integration capability ${capability} was not found in ${id}.`,
        );
      }
      if (currentCapability.access === "authorization") {
        throw operationError(
          "invalid_input",
          `Integration capability ${capability} is chosen during provider authorization.`,
        );
      }
      assertCurrentPackageVersion(manifest, installed.version);
      await revocation?.ready;
      const enabledCapabilities = new Set(selectedCapabilityIds(manifest, installed));
      if (enabled) enabledCapabilities.add(capability);
      else enabledCapabilities.delete(capability);
      const next: InstalledIntegrationState = {
        version: installed.version,
        enabled: installed.enabled,
        enabledCapabilities: [...enabledCapabilities].toSorted(),
        ...(installed.serviceEnvironment !== undefined
          ? { serviceEnvironment: installed.serviceEnvironment }
          : {}),
      };
      try {
        await this.#updateState((state) => ({
          ...state,
          installed: { ...state.installed, [id]: next },
        }));
        await this.#summarize(integration, true);
        if (changesAccess(manifest, installed)) this.#hostedPluginAuth?.invalidate(id);
      } catch (error) {
        let rollbackFailure: unknown;
        try {
          await this.#updateState((state) => ({
            ...state,
            installed: { ...state.installed, [id]: installed },
          }));
        } catch (rollbackError) {
          rollbackFailure = rollbackError;
        }
        await this.#summarize(integration).catch(() => undefined);
        if (rollbackFailure !== undefined) {
          this.#hostedPluginAuth?.invalidate(id);
          throw operationError(
            "operation_failed",
            `Capability access change failed and its rollback could not be persisted: ${safeMessage(error)} Rollback failure: ${safeMessage(rollbackFailure)}`,
          );
        }
        throw operationError(
          "operation_failed",
          `Capability access change was rolled back: ${safeMessage(error)}`,
        );
      }
    });
    const result = operation.then(() => this.#cachedList());
    return revocation ? result.finally(revocation.finish) : result;
  }

  /**
   * Switch which service environment (such as Prod or Dev) a plugin uses. Each environment keeps
   * its own connection inside the provider, so switching never signs the user out of the other.
   * In-flight tool calls stop first, the same as for connect and disconnect.
   */
  setServiceEnvironment(id: string, serviceEnvironment: string): Promise<IntegrationsListResult> {
    const registered = this.#catalog.get(id);
    if (!registered) {
      return Promise.reject(operationError("not_found", `Integration ${id} was not found.`));
    }
    const environments = registered.manifest.serviceEnvironments;
    if (!environments) {
      return Promise.reject(
        operationError(
          "invalid_input",
          `${registered.manifest.name} does not offer service environments.`,
        ),
      );
    }
    if (!environments.some(({ id: candidate }) => candidate === serviceEnvironment)) {
      return Promise.reject(
        operationError(
          "not_found",
          `${registered.manifest.name} has no ${serviceEnvironment} environment.`,
        ),
      );
    }
    try {
      this.#assertPluginWritesSettled(registered.manifest);
    } catch (error) {
      return Promise.reject(error);
    }
    // From here until the switch settles, providers refuse new writes for this plugin.
    this.#serviceEnvironmentSwitches.set(id, (this.#serviceEnvironmentSwitches.get(id) ?? 0) + 1);
    const revocation = this.#beginRevocation(id);
    // Interrupt a live poll immediately only for an actual switch. Recheck in the queue
    // because a different switch or a new sign-in may already be ahead of us.
    const current = ownRecordValue(this.#state.installed, id);
    if (
      current &&
      selectedServiceEnvironmentId(registered.manifest, current) !== serviceEnvironment
    ) {
      this.#hostedPluginAuth?.interruptPoll(id);
    }
    const operation = this.#serializeIntegration(id, async () => {
      await this.#ready;
      await revocation.ready;
      const integration = this.#package(id);
      const { manifest, provider } = integration;
      const installed = ownRecordValue(this.#state.installed, id);
      if (!installed) throw operationError("not_installed", `Integration ${id} is not installed.`);
      assertCurrentPackageVersion(manifest, installed.version);
      if (selectedServiceEnvironmentId(manifest, installed) === serviceEnvironment) {
        await this.#summarize(integration);
        return;
      }
      if (provider && this.#activeProviderLifecycleWork.has(provider)) {
        throw operationError(
          "operation_failed",
          `${manifest.name} is still finishing a connection change. Try again in a moment.`,
        );
      }
      const next: InstalledIntegrationState = { ...installed, serviceEnvironment };
      try {
        await this.#updateState((state) => ({
          ...state,
          installed: { ...state.installed, [id]: next },
        }));
        this.#hostedPluginAuth?.invalidate(id);
        if (provider) {
          this.#invalidateProviderStatus(provider);
          this.#providerLastPreparedAt.delete(provider);
        }
      } catch (error) {
        let rollbackFailure: unknown;
        try {
          await this.#updateState((state) => ({
            ...state,
            installed: { ...state.installed, [id]: installed },
          }));
        } catch (rollbackError) {
          rollbackFailure = rollbackError;
        }
        await this.#summarize(integration).catch(() => undefined);
        if (rollbackFailure !== undefined) {
          this.#hostedPluginAuth?.invalidate(id);
          throw operationError(
            "operation_failed",
            `Environment change failed and its rollback could not be persisted: ${safeMessage(error)} Rollback failure: ${safeMessage(rollbackFailure)}`,
          );
        }
        throw operationError(
          "operation_failed",
          `Environment change was rolled back: ${safeMessage(error)}`,
        );
      }
      // Read and Write are chosen during each environment's own sign-in. Follow the newly
      // selected environment's grant; availability still requires that grant either way.
      await this.#adoptProviderAuthorizedCapabilities(this.#package(id)).catch(() => undefined);
      await this.#summarize(this.#package(id));
    });
    // Build the returned list only after the switch's revocation ends; a list taken while it is
    // still active shows every capability and tool as unavailable.
    return operation
      .finally(() => {
        const remaining = (this.#serviceEnvironmentSwitches.get(id) ?? 1) - 1;
        if (remaining > 0) this.#serviceEnvironmentSwitches.set(id, remaining);
        else this.#serviceEnvironmentSwitches.delete(id);
        revocation.finish();
      })
      .then(() => this.#cachedList());
  }

  /** Compatibility for pre-capability callers; the referenced Access bundle remains authoritative. */
  async setSkillEnabled(
    id: string,
    skillName: string,
    enabled: boolean,
  ): Promise<IntegrationsListResult> {
    const { manifest } = this.#package(id);
    const skill = manifest.skills.find(({ name }) => name === skillName);
    if (!skill) {
      throw operationError("not_found", `Integration skill ${skillName} was not found in ${id}.`);
    }
    const capabilities = dependencyCapabilityIds(skill);
    if (capabilities.length !== 1) {
      throw operationError(
        "operation_failed",
        `Integration skill ${skillName} is controlled by multiple Access abilities.`,
      );
    }
    return this.setCapabilityEnabled(id, capabilities[0]!, enabled);
  }

  /**
   * After a failed sign-in the provider's status decides: an unclear commit may have landed, so
   * once its work settles, adopt the grants it reports, as a successful sign-in would.
   */
  async #refreshAfterFailedSignIn(id: string, provider: IntegrationProvider) {
    if (this.#activeProviderLifecycleWork.has(provider)) {
      return {
        deferred: this.#refreshSummaryAfterProviderSettlement(this.#package(id), provider, {
          adoptGrants: true,
        }),
      };
    }
    await this.#adoptProviderAuthorizedCapabilities(this.#package(id)).catch(() => undefined);
    await this.#summarize(this.#package(id)).catch(() => undefined);
    return undefined;
  }

  connect(
    id: string,
    submission?: IntegrationConnectionSubmission,
    context?: SignInContext,
  ): Promise<IntegrationConnectResult> {
    if (this.#hostedPluginAuth && !context?.caller && !context?.localDesktop) {
      return Promise.reject(operationError("invalid_input", "Missing sign-in session."));
    }
    const hosted = context?.caller && this.#hostedPluginAuth;
    // Opening a broker page has no provider side effects. Drain tools only when saving a grant.
    const native =
      !hosted ||
      (hosted.allowsNative(id) && !this.#catalog.get(id)?.provider?.completeHostedSignIn);
    const revocation = native ? this.#beginRevocation(id) : undefined;
    const operation = this.#serializeIntegration(id, async () => {
      await this.#ready;
      await revocation?.ready;
      const { manifest, provider } = this.#package(id);
      const installed = ownRecordValue(this.#state.installed, id);
      if (!installed) throw operationError("not_installed", `Integration ${id} is not installed.`);
      assertCurrentPackageVersion(manifest, installed.version);
      if (!installed.enabled) {
        throw operationError("disabled", `Enable ${manifest.name} before connecting.`);
      }
      assertExpectedServiceEnvironment(
        manifest,
        installed,
        context?.expectedServiceEnvironment,
        "sign-in",
      );
      if (!hasConnectionLifecycle(provider)) {
        throw operationError("operation_failed", `${manifest.name} does not require a connection.`);
      }
      // Harness-managed abilities follow their persisted selection. Provider-authorized abilities
      // are always offered to a fresh sign-in, then become selected only when that explicit flow
      // reports the corresponding grant.
      const capabilities = connectionCapabilityIds(manifest, installed);
      if (this.#hostedPluginAuth?.occupied(id, context?.caller)) {
        throw operationError(
          "operation_failed",
          "Another session is signing in to this plugin. Finish or cancel there, or wait for it to expire.",
        );
      }
      if (hosted && context?.caller && provider.completeHostedSignIn) {
        if (this.#closing) throw operationError("disabled", "Integration registry is closing.");
        if (submission)
          throw operationError("invalid_input", "Unexpected hosted sign-in submission.");
        try {
          return await hosted.start(
            id,
            capabilities,
            context.caller,
            selectedServiceEnvironmentId(manifest, installed),
            context.signal,
          );
        } catch {
          throw operationError(
            "operation_failed",
            `${manifest.name} authorization could not start. Try again.`,
          );
        }
      }
      if (hosted && !hosted.allowsNative(id)) {
        throw operationError(
          "operation_failed",
          `${manifest.name} is not set up for remote sign-in. Ask the server administrator to enable it.`,
        );
      }
      try {
        const result = await this.#providerOperation<IntegrationConnectResult>(
          provider,
          async (providerContext) => {
            const decoded = await decodeProviderConnectResult(
              await provider.connect(capabilities, providerContext, submission),
              {
                onExcessProperty: "error",
              },
            );
            if (decoded.kind === "authorization_url" && decoded.hosted) {
              throw new Error("Only the broker can start a hosted sign-in.");
            }
            if (
              this.#hostedPluginAuth &&
              (decoded.kind === "device_code" || decoded.kind === "authorization_url") &&
              decoded.flowId.startsWith(HOSTED_PLUGIN_FLOW_PREFIX)
            ) {
              throw new Error("Native provider returned a reserved hosted flow ID.");
            }
            if (hosted && decoded.kind === "authorization_url") {
              throw new IntegrationProviderPublicError(
                `${manifest.name} needs a plugin update for remote sign-in.`,
              );
            }
            if (
              (decoded.kind === "device_code" || decoded.kind === "authorization_url") &&
              !hasPollingLifecycle(provider)
            ) {
              throw new Error(
                `Provider ${provider.id} returned a polling authorization flow without implementing poll.`,
              );
            }
            return decoded;
          },
          context ? { signal: context.signal } : {},
        );
        if (result.kind === "connected") {
          await this.#adoptProviderAuthorizedCapabilities(this.#package(id));
        }
        await this.#summarize(this.#package(id));
        return result;
      } catch (error) {
        await this.#refreshAfterFailedSignIn(id, provider);
        throw operationError(
          "operation_failed",
          providerPublicMessage(
            error,
            `${manifest.name} authorization could not start. Try again.`,
          ),
        );
      }
    });
    return revocation ? operation.finally(revocation.finish) : operation;
  }

  invalidateSignIns(sessionId: string) {
    this.#hostedPluginAuth?.invalidateSession(sessionId);
  }

  poll(
    id: string,
    flowId: string,
    context?: SignInContext & {
      readonly cancel?: boolean;
      /** Recheck the socket session at grant admission, even before removal events arrive. */
      readonly sessionActive?: (signal: AbortSignal) => Promise<boolean>;
    },
  ): Promise<IntegrationPollResult> {
    const caller = context?.caller;
    const broker = this.#hostedPluginAuth;
    const hosted = broker !== undefined && flowId.startsWith(HOSTED_PLUGIN_FLOW_PREFIX);
    if (broker && !caller && !context?.localDesktop) {
      return Promise.reject(operationError("invalid_input", "Missing sign-in session."));
    }
    if (hosted && (!caller || !broker?.owns(id, flowId, caller))) {
      return Promise.reject(
        operationError("invalid_input", "This sign-in is no longer active. Start again."),
      );
    }
    if (context?.cancel) {
      if (!hosted)
        return Promise.reject(
          operationError("invalid_input", "This flow cannot be cancelled here."),
        );
      broker?.invalidate(id);
    }
    if (!hosted && caller && broker && !broker.allowsNative(id)) {
      return Promise.reject(operationError("invalid_input", "Invalid remote sign-in method."));
    }
    let revocation = hosted ? undefined : this.#beginRevocation(id);
    const operation = this.#serializeIntegration(id, async () => {
      await this.#ready;
      await revocation?.ready;
      const { manifest, provider } = this.#package(id);
      const installed = ownRecordValue(this.#state.installed, id);
      if (!installed) throw operationError("not_installed", `Integration ${id} is not installed.`);
      assertCurrentPackageVersion(manifest, installed.version);
      if (!installed.enabled) {
        throw operationError("disabled", `${manifest.name} is disabled.`);
      }
      if (hosted && !context?.cancel && (!caller || !broker?.owns(id, flowId, caller))) {
        throw operationError("invalid_input", "This sign-in is no longer active. Start again.");
      }
      if (!hasConnectionLifecycle(provider)) {
        throw operationError("operation_failed", `${manifest.name} does not support polling.`);
      }
      try {
        let result: IntegrationProviderPollResultType;
        if (hosted && caller && broker && provider.completeHostedSignIn) {
          const complete = provider.completeHostedSignIn.bind(provider);
          result = await broker.poll(
            id,
            flowId,
            caller,
            selectedServiceEnvironmentId(manifest, installed),
            async (grant, signal, admit) => {
              revocation = this.#beginRevocation(id);
              await revocation.ready;
              await this.#providerOperation(
                provider,
                (lifecycle) =>
                  complete(grant, {
                    ...lifecycle,
                    beginCommit: async () => {
                      if (
                        context?.sessionActive &&
                        !(await context.sessionActive(lifecycle.signal))
                      ) {
                        this.invalidateSignIns(caller.sessionId);
                        throw new Error("Sign-in session ended.");
                      }
                      const tail = await lifecycle.beginCommit();
                      admit();
                      return tail;
                    },
                  }).catch(() => {
                    throw new Error("Hosted credential could not be saved.");
                  }),
                { signal },
              );
            },
          );
        } else {
          if (hosted || !hasPollingLifecycle(provider)) {
            throw new Error("Invalid sign-in method.");
          }
          result = await this.#providerOperation(
            provider,
            async (providerContext) =>
              decodeProviderPollResult(await provider.poll(flowId, providerContext), {
                onExcessProperty: "error",
              }),
            context ? { signal: context.signal } : {},
          );
        }
        if (result.state === "connected") {
          await this.#adoptProviderAuthorizedCapabilities(this.#package(id));
        }
        const integration = await this.#summarize(this.#package(id));
        if (hosted && result.state === "connected" && integration.connectionState !== "connected") {
          throw new Error("The plugin did not confirm the hosted sign-in.");
        }
        return { ...result, integration };
      } catch (error) {
        const refresh = await this.#refreshAfterFailedSignIn(id, provider);
        // A timed-out commit may settle later. Keep the old grant hidden without blocking the RPC.
        if (hosted && revocation && refresh) {
          void refresh.deferred.finally(revocation.finish);
          revocation = undefined;
        }
        throw operationError(
          "operation_failed",
          hosted
            ? `Check ${manifest.name} in Plugins. Harness could not confirm whether sign-in finished.`
            : providerPublicMessage(
                error,
                `${manifest.name} authorization status could not be checked. Try again.`,
              ),
        );
      }
    });
    return operation.finally(() => revocation?.finish());
  }

  async disconnect(
    id: string,
    context?: IntegrationInvocationContext,
  ): Promise<IntegrationsListResult> {
    const assertTarget = () =>
      assertExpectedServiceEnvironment(
        this.#package(id).manifest,
        ownRecordValue(this.#state.installed, id),
        context?.expectedServiceEnvironment,
        "disconnect",
      );
    // A stale tab must not abort another environment's poll, including one queued ahead of us.
    if (ownRecordValue(this.#state.installed, id)) assertTarget();
    const revocation = this.#beginRevocation(id);
    this.#hostedPluginAuth?.invalidate(id);
    const operation = this.#serializeIntegration(id, async () => {
      await this.#ready;
      await revocation.ready;
      const integration = this.#package(id);
      const { manifest, provider } = integration;
      if (!ownRecordValue(this.#state.installed, id))
        throw operationError("not_installed", `Integration ${id} is not installed.`);
      if (!hasConnectionLifecycle(provider)) {
        throw operationError("operation_failed", `${manifest.name} does not have a connection.`);
      }
      assertTarget();
      this.#hostedPluginAuth?.invalidate(id);
      try {
        await this.#syncSkills({ integrationId: id, packageRoot: null, activeSkills: [] });
        await this.#providerOperation(
          provider,
          (providerContext) => provider.disconnect(providerContext),
          context ? { signal: context.signal } : {},
        );
        this.#providerLastPreparedAt.delete(provider);
        await this.#summarize(integration);
      } catch (error) {
        await this.#summarize(integration).catch(() => undefined);
        throw operationError(
          "operation_failed",
          providerPublicMessage(
            error,
            `${manifest.name} could not disconnect; its installation was preserved.`,
          ),
        );
      }
    });
    return operation.then(() => this.#cachedList()).finally(revocation.finish);
  }

  remove(id: string): Promise<IntegrationsListResult> {
    const revocation = this.#beginRevocation(id);
    this.#hostedPluginAuth?.invalidate(id);
    const operation = this.#serializeIntegration(id, async () => {
      this.#hostedPluginAuth?.invalidate(id);
      await this.#ready;
      await revocation.ready;
      const integration = this.#package(id);
      const { manifest, provider } = integration;
      const installed = ownRecordValue(this.#state.installed, id);
      if (!installed) {
        await this.#summarize(integration);
        return;
      }
      try {
        await this.#syncSkills({ integrationId: id, packageRoot: null, activeSkills: [] });
        if (hasConnectionLifecycle(provider)) {
          await this.#providerOperation(provider, (context) => provider.disconnect(context));
        }
      } catch (error) {
        await this.#summarize(integration).catch(() => undefined);
        throw operationError(
          "operation_failed",
          providerPublicMessage(
            error,
            `${manifest.name} could not disconnect, so removal stopped before changing installed state.`,
          ),
        );
      }
      const previousRemoval = ownRecordValue(this.#state.removing, id);
      const installedRoot = NodePath.join(this.#root, "installed", id);
      const trashRoot = NodePath.join(this.#root, ".trash");
      const tombstoneName = `${id}.${crypto.randomUUID()}`;
      const tombstone = NodePath.join(trashRoot, tombstoneName);
      let moved = false;
      try {
        await NodeFSP.mkdir(trashRoot, { recursive: true, mode: 0o700 });
        await this.#updateState((state) => ({
          ...state,
          removing: {
            ...state.removing,
            [id]: { version: installed.version, tombstone: tombstoneName },
          },
        }));
        await NodeFSP.rename(installedRoot, tombstone);
        moved = true;
        await this.#updateState((state) => {
          const nextInstalled = { ...state.installed };
          const nextRemovals = { ...state.removing };
          delete nextInstalled[id];
          delete nextRemovals[id];
          return {
            ...state,
            installed: nextInstalled,
            removing: nextRemovals,
            uninstalled: [...new Set([...(state.uninstalled ?? []), id])].toSorted(),
          };
        });
      } catch (error) {
        if (moved) await NodeFSP.rename(tombstone, installedRoot).catch(() => undefined);
        await this.#updateState((state) => {
          const nextRemovals = { ...state.removing };
          if (previousRemoval) nextRemovals[id] = previousRemoval;
          else delete nextRemovals[id];
          return {
            ...state,
            installed: { ...state.installed, [id]: installed },
            removing: nextRemovals,
          };
        }).catch(() => undefined);
        await this.#summarize(integration).catch(() => undefined);
        throw operationError(
          "operation_failed",
          `Credentials were removed, but package removal was rolled back: ${safeMessage(error)}`,
        );
      }
      try {
        await this.#removeInstalledPackage(tombstone);
      } catch (error) {
        await this.#summarize(integration).catch(() => undefined);
        throw operationError(
          "operation_failed",
          `${id} was removed, but staged package cleanup will be retried after restart: ${safeMessage(error)}`,
        );
      }
      await this.#summarize(integration);
    });
    return operation.then(() => this.#cachedList()).finally(revocation.finish);
  }

  close(): Promise<void> {
    if (!this.#closePromise) {
      this.#closing = true;
      this.#hostedPluginAuth?.cancelPending();
      const closing = this.#closeRuntime().finally(() => this.#hostedPluginAuth?.close());
      this.#closePromise = closing;
      void closing.then(
        () => undefined,
        () => {
          if (this.#closePromise === closing) this.#closePromise = null;
        },
      );
    }
    return this.#closePromise;
  }

  async #waitForClosePhase(work: Promise<unknown>, deadline: number): Promise<void> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error("Integration registry work did not drain before the close timeout.");
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () =>
              reject(
                new Error("Integration registry work did not drain before the close timeout."),
              ),
            remaining,
          );
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async #drainCloseWork(deadline: number): Promise<void> {
    await this.#waitForClosePhase(
      this.#ready.catch(() => undefined),
      deadline,
    );
    while (
      this.#integrationOperations.size > 0 ||
      this.#activeStatusWork.size > 0 ||
      this.#activeLifecycleWork.size > 0 ||
      this.#activeSummaryRefreshWork.size > 0 ||
      this.#activeInvocationWork.size > 0 ||
      this.#activeInvocationCompletions.size > 0 ||
      this.#skillSyncOperations.size > 0
    ) {
      const work = new Set<Promise<unknown>>([
        ...this.#integrationOperations.values(),
        ...this.#activeStatusWork,
        ...this.#activeLifecycleWork,
        ...this.#activeSummaryRefreshWork,
        ...this.#activeInvocationWork,
        ...this.#activeInvocationCompletions,
        ...this.#skillSyncOperations.values(),
      ]);
      await this.#waitForClosePhase(
        Promise.allSettled(work).then(() => undefined),
        deadline,
      );
      await Promise.resolve();
    }
    await this.#waitForClosePhase(this.#stateMutation, deadline);
  }

  async #drainProviderCommitWork(deadline: number): Promise<void> {
    while (this.#activeProviderCommitWork.size > 0) {
      const work = new Set(
        [...this.#activeProviderCommitWork.values()].flatMap((commits) => [...commits]),
      );
      await this.#waitForClosePhase(
        Promise.allSettled(work).then(() => undefined),
        deadline,
      );
      await Promise.resolve();
    }
  }

  async #closeProviders(deadline: number): Promise<void> {
    const providers = new Set(
      [...this.#catalog.values()].flatMap(({ provider }) =>
        provider &&
        !this.#closedProviders.has(provider) &&
        !this.#activeProviderCommitWork.has(provider)
          ? [provider]
          : [],
      ),
    );
    const results = Promise.allSettled(
      [...providers].map((provider) => {
        const existing = this.#providerCloseWork.get(provider);
        if (existing) return existing;
        const work = Promise.resolve()
          .then(() => provider.close?.())
          .then(() => {
            this.#closedProviders.add(provider);
          });
        this.#providerCloseWork.set(provider, work);
        void work.then(
          () => this.#providerCloseWork.delete(provider),
          () => this.#providerCloseWork.delete(provider),
        );
        return work;
      }),
    );
    await this.#waitForClosePhase(
      results.then(() => undefined),
      deadline,
    );
    const failure = (await results).find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure) throw failure.reason;
  }

  async #closeRuntime(): Promise<void> {
    for (const controller of this.#activeStatusChecks) controller.abort();
    for (const controller of this.#activeLifecycleControllers) {
      if (!this.#committingLifecycleControllers.has(controller)) controller.abort();
    }
    for (const controllers of this.#activeInvocations.values()) {
      for (const controller of controllers) controller.abort();
    }
    const deadline = Date.now() + this.#providerOperationTimeoutMs + this.#providerStatusTimeoutMs;
    const closeDeadline = () => Math.min(deadline, Date.now() + this.#providerStatusTimeoutMs);
    // Provider close is the cancellation backstop for work that cannot make progress from its
    // AbortSignal alone. Admitted commit work is excluded by #closeProviders until it settles.
    let closeFailure: unknown;
    try {
      await this.#closeProviders(closeDeadline());
    } catch (error) {
      closeFailure = error;
    }

    // Wait only on admitted commits before the second close pass. Mixing these promises with an
    // abort-ignoring invocation would deadlock because provider.close is its cancellation backstop.
    await this.#drainProviderCommitWork(deadline);
    try {
      await this.#closeProviders(closeDeadline());
    } catch (error) {
      closeFailure ??= error;
    }

    await this.#drainCloseWork(deadline);
    if (closeFailure !== undefined) throw closeFailure;
  }

  async invokeTool(
    name: string,
    input: unknown,
    context?: IntegrationInvocationContext,
  ): Promise<Record<string, unknown>> {
    if (this.#closing) throw operationError("disabled", "Integration registry is closing.");
    await this.#ready;
    if (this.#closing) throw operationError("disabled", "Integration registry is closing.");
    if (context?.signal.aborted) throw cancellationError(context.signal);
    for (const { manifest, provider } of this.#catalog.values()) {
      const tool = manifest.tools.find((candidate) => candidate.name === name);
      if (!tool) continue;
      if (!provider) {
        throw operationError("not_found", `Integration tool ${name} has no provider.`);
      }
      const toolCapabilities = dependencyCapabilityIds(tool);
      if (this.#isSurfaceRevoking(manifest, toolCapabilities)) {
        throw operationError("disabled", `${manifest.name} access is being revoked.`);
      }
      const installed = ownRecordValue(this.#state.installed, manifest.id);
      if (!installed?.enabled) {
        throw operationError("disabled", `${manifest.name} is not enabled.`);
      }
      // Checked synchronously before this call registers as active work: a later switch then
      // revokes it, and an earlier one is caught here.
      assertExpectedServiceEnvironment(
        manifest,
        installed,
        context?.expectedServiceEnvironment,
        `${tool.displayName}`,
      );
      if (tool.effect === "write" && context?.writeApproved !== true) {
        throw operationError(
          "operation_failed",
          `${tool.displayName} requires task access approval before it can run.`,
        );
      }
      assertCurrentPackageVersion(manifest, installed.version);
      const selectedBeforePreparation = selectedCapabilityIds(manifest, installed);
      if (!toolCapabilities.some((capability) => selectedBeforePreparation.has(capability))) {
        throw operationError(
          "capability_required",
          `${tool.displayName} requires enabled access to ${toolCapabilities.join(" or ")}.`,
        );
      }
      if (
        this.#activeProviderLifecycleWork.has(provider) &&
        !this.#providerPreparationWork.has(provider)
      ) {
        throw operationError(
          "operation_failed",
          this.#settlingDetail(
            manifest,
            provider,
            `${manifest.name} is unavailable while its connection is changing.`,
          ),
        );
      }
      const controller = new AbortController();
      const signal = context
        ? AbortSignal.any([controller.signal, context.signal])
        : controller.signal;
      let finishInvocation!: () => void;
      const invocationCompletion = new Promise<void>((resolve) => {
        finishInvocation = resolve;
      });
      this.#activeInvocationCompletions.add(invocationCompletion);
      this.#activeInvocationCompletionsByController.set(controller, invocationCompletion);
      const integrationCompletions =
        this.#activeInvocationCompletionsByIntegration.get(manifest.id) ?? new Set<Promise<void>>();
      integrationCompletions.add(invocationCompletion);
      this.#activeInvocationCompletionsByIntegration.set(manifest.id, integrationCompletions);
      const active = this.#activeInvocations.get(manifest.id) ?? new Set<AbortController>();
      active.add(controller);
      this.#activeInvocationToolNames.set(controller, name);
      this.#activeInvocations.set(manifest.id, active);
      let writeCommitAdmitted = false;
      try {
        await this.#prepareProvider(provider, signal);
        if (this.#activeProviderLifecycleWork.has(provider)) {
          throw operationError(
            "operation_failed",
            this.#settlingDetail(
              manifest,
              provider,
              `${manifest.name} is unavailable while its connection is changing.`,
            ),
          );
        }
        const status = await this.#providerStatus(provider, signal);
        this.#activeInvocationGrantedCapabilities.set(
          controller,
          new Set(status.grantedCapabilities),
        );
        if (controller.signal.aborted || this.#isSurfaceRevoking(manifest, toolCapabilities)) {
          throw operationError("disabled", `${manifest.name} access is being revoked.`);
        }
        if (context?.signal.aborted) throw cancellationError(context.signal);
        if (status.state !== "connected") {
          throw operationError("not_connected", `${manifest.name} is not connected.`);
        }
        const currentInstalled = ownRecordValue(this.#state.installed, manifest.id);
        if (!currentInstalled?.enabled) {
          throw operationError("disabled", `${manifest.name} is not enabled.`);
        }
        const selectedCapabilities = selectedCapabilityIds(manifest, currentInstalled);
        const authorizedCapability = toolCapabilities.find(
          (capability) =>
            selectedCapabilities.has(capability) &&
            !this.#capabilityRevocations.get(manifest.id)?.has(capability) &&
            status.grantedCapabilities.includes(capability),
        );
        if (!authorizedCapability) {
          throw operationError(
            "capability_required",
            `${tool.displayName} requires enabled access to ${toolCapabilities.join(" or ")}.`,
          );
        }
        const definition = provider.tools.find((candidate) => candidate.name === name);
        if (!definition) {
          throw operationError("not_found", `Integration tool ${name} has no definition.`);
        }
        let decodedInput: unknown;
        try {
          decodedInput = await decodeIntegrationToolInput(definition, input);
        } catch (error) {
          const issues = describeIntegrationToolInputIssues(error);
          throw operationError(
            "invalid_input",
            `Input for integration tool ${name} did not match its declared schema${issues ? `: ${issues}` : "."}`,
          );
        }
        const invokeProvider = (providerContext?: IntegrationLifecycleContext) => {
          if (
            signal.aborted ||
            this.#closing ||
            this.#isSurfaceRevoking(manifest, toolCapabilities)
          ) {
            if (context?.signal.aborted) throw cancellationError(context.signal);
            throw operationError("disabled", `${manifest.name} access is being revoked.`);
          }
          return provider.invoke(
            name,
            decodedInput,
            tool.effect === "write" && providerContext
              ? {
                  signal: providerContext.signal,
                  ...this.#serviceEnvironmentContext(provider),
                  writeApproved: true,
                  beginCommit: async () => {
                    const commitSignal = await providerContext.beginCommit();
                    writeCommitAdmitted = true;
                    return commitSignal;
                  },
                }
              : {
                  signal,
                  ...this.#serviceEnvironmentContext(provider),
                  extractDocumentText: (request: DocumentTextRequest) =>
                    this.#documentText(request, signal),
                },
          );
        };
        const invocationWork = Promise.resolve().then(() => {
          // Nothing may overlap a write or credential change still in flight, and a read must not
          // observe one. Only reads may run beside a shared credential refresh.
          if (
            this.#activeProviderLifecycleWork.has(provider) &&
            (tool.effect === "write" || !this.#providerPreparationWork.has(provider))
          ) {
            throw operationError(
              "operation_failed",
              this.#settlingDetail(
                manifest,
                provider,
                `${manifest.name} is finishing another change. Try again shortly.`,
              ),
            );
          }
          return tool.effect === "write"
            ? this.#providerOperation(provider, invokeProvider, { signal })
            : invokeProvider();
        });
        this.#activeInvocationWork.add(invocationWork);
        void invocationWork.then(
          () => this.#activeInvocationWork.delete(invocationWork),
          () => this.#activeInvocationWork.delete(invocationWork),
        );
        const result = await invocationWork;
        if (tool.effect === "write" && !writeCommitAdmitted) {
          // The plugin skipped beginCommit, a contract violation worth recording. Its result is
          // still its account of the write; dropping it would invite a duplicate retry.
          this.#reportProviderFault(manifest.id, "A write returned without commit admission.");
        }
        if (controller.signal.aborted && !writeCommitAdmitted) {
          throw operationError("disabled", `${manifest.name} access was revoked.`);
        }
        if (context?.signal.aborted && !writeCommitAdmitted)
          throw cancellationError(context.signal);
        try {
          return normalizeIntegrationToolResult(result);
        } catch (error) {
          // The provider has already returned and the write may already be externally committed.
          // Omit its unusable result rather than report a completed mutation as a failed call.
          // Read-result contract failures still reject.
          if (tool.effect === "write") return INTEGRATION_TOOL_RESULT_OMITTED;
          throw error;
        }
      } catch (error) {
        if (controller.signal.aborted && !writeCommitAdmitted) {
          throw operationError("disabled", `${manifest.name} access was revoked.`);
        }
        if (context?.signal.aborted && !writeCommitAdmitted)
          throw cancellationError(context.signal);
        if (error instanceof ProviderStatusTimeoutError) {
          throw operationError(
            "operation_failed",
            `${manifest.name} did not become ready before the status timeout.`,
          );
        }
        if (error instanceof ProviderStatusContractError) {
          throw operationError(
            "operation_failed",
            `${manifest.name} returned an invalid provider status.`,
          );
        }
        if (writeCommitAdmitted && !isUnchangedProviderError(error)) {
          throw operationError(
            "operation_failed",
            unknownWriteOutcomeMessage(tool.displayName, manifest.name, error),
          );
        }
        if (error instanceof ProviderOperationTimeoutError) {
          throw operationError(
            "operation_failed",
            tool.effect === "write"
              ? `${manifest.name} did not respond in time, before ${tool.displayName} started its change. Try again.`
              : `${manifest.name} did not respond in time. Try again.`,
          );
        }
        throw error;
      } finally {
        active.delete(controller);
        this.#activeInvocationToolNames.delete(controller);
        this.#activeInvocationGrantedCapabilities.delete(controller);
        this.#activeInvocationCompletionsByController.delete(controller);
        if (active.size === 0) this.#activeInvocations.delete(manifest.id);
        finishInvocation();
        this.#activeInvocationCompletions.delete(invocationCompletion);
        integrationCompletions.delete(invocationCompletion);
        if (integrationCompletions.size === 0) {
          this.#activeInvocationCompletionsByIntegration.delete(manifest.id);
        }
      }
    }
    throw operationError("not_found", `Integration tool ${name} was not found.`);
  }
}

export async function createRegistryRuntime(
  root: string,
  packages: ReadonlyArray<IntegrationPackage>,
  skills: IntegrationSkillMaterializer = noIntegrationSkills,
  options: RegistryRuntimeOptions = {},
): Promise<RegistryRuntime> {
  try {
    return new RegistryRuntime(root, packages, skills, undefined, options);
  } catch (error) {
    for (const { provider } of packages.toReversed()) {
      try {
        await provider?.close?.();
      } catch {
        // Constructor validation owns the startup failure. Provider cleanup is best-effort and
        // must neither mask that failure nor prevent the remaining snapshots from being closed.
      }
    }
    throw error;
  }
}

let activeRegistry: RegistryRuntime | null = null;
const registryObservers = new Set<(registry: RegistryRuntime) => void>();
const registryLifecycleObservers = new Set<(registry: RegistryRuntime) => void>();

function notifyRegistryLifecycleObserver(
  observer: (registry: RegistryRuntime) => void,
  registry: RegistryRuntime,
): void {
  try {
    observer(registry);
  } catch {
    // Lifecycle notification is observational. One broken subscriber must not break the active
    // registry or prevent other consumers from receiving startup and restart notifications.
  }
}

export function getIntegrationRegistry(): RegistryRuntime {
  if (!activeRegistry) throw new Error("Integration registry has not started.");
  return activeRegistry;
}

export function getIntegrationRegistryOptional(): RegistryRuntime | null {
  return activeRegistry;
}

/** Installed, enabled integrations; empty when the registry is not running or does not answer in time. */
export const listEnabledIntegrations = Effect.suspend(() => {
  const registry = activeRegistry;
  if (!registry) return Effect.succeed<ReadonlyArray<IntegrationSummary>>([]);
  // @effect-diagnostics-next-line effectTryWithoutCatch:off -- A failed registry observation falls back to an empty inventory.
  return Effect.tryPromise(() => registry.list()).pipe(
    Effect.timeoutOption(Duration.seconds(5)),
    Effect.map(
      Option.match({
        onNone: (): ReadonlyArray<IntegrationSummary> => [],
        onSome: (listed) =>
          listed.integrations.filter((integration) => integration.installed && integration.enabled),
      }),
    ),
    Effect.orElseSucceed((): ReadonlyArray<IntegrationSummary> => []),
  );
});

export function awaitIntegrationRegistry(): Promise<RegistryRuntime> {
  if (activeRegistry) return Promise.resolve(activeRegistry);
  return new Promise((resolve) => {
    const observer = (registry: RegistryRuntime) => {
      registryObservers.delete(observer);
      resolve(registry);
    };
    registryObservers.add(observer);
  });
}

export function observeIntegrationRegistry(
  observer: (registry: RegistryRuntime) => void,
): () => void {
  registryLifecycleObservers.add(observer);
  if (activeRegistry) notifyRegistryLifecycleObserver(observer, activeRegistry);
  return () => registryLifecycleObservers.delete(observer);
}

export const startupLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const settings = yield* settingsService.getSettings;
    const skillMaterializer = new CodexIntegrationSkillMaterializer(
      resolveIntegrationCodexHomes(config.baseDir, settings),
    );
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const hostEnvironment = yield* HostProcess.Environment;
    const hostedPluginAuth = yield* Effect.acquireRelease(
      configuredPluginAuth(hostEnvironment),
      (broker) => Effect.sync(() => broker?.close()),
    );
    const builtinIntegrations = yield* Effect.promise(() =>
      loadBuiltinIntegrations(secrets, {
        includeFixtures: hostEnvironment.TRITONAI_ENABLE_INTEGRATION_FIXTURES === "1",
      }),
    );
    const registry = yield* Effect.promise(() =>
      createRegistryRuntime(
        NodePath.join(config.stateDir, "integrations"),
        builtinIntegrations,
        skillMaterializer,
        {
          hostedPluginAuth,
          onProviderFault: (fault) => {
            runFork(logProviderFault(fault));
          },
        },
      ),
    );
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => registry.close()).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("integration registry shutdown failed", { cause }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (activeRegistry === registry) activeRegistry = null;
          }),
        ),
      ),
    );
    yield* Effect.promise(() => registry.snapshot());
    activeRegistry = registry;
    for (const observer of registryObservers) observer(registry);
    for (const observer of registryLifecycleObservers) {
      notifyRegistryLifecycleObserver(observer, registry);
    }
    yield* settingsService.streamChanges.pipe(
      Stream.runForEach((nextSettings) =>
        Effect.tryPromise({
          try: async () => {
            await skillMaterializer.setCodexHomes(
              resolveIntegrationCodexHomes(config.baseDir, nextSettings),
            );
            await registry.list();
          },
          catch: () => undefined,
        }).pipe(Effect.ignore),
      ),
      Effect.forkScoped,
    );
  }),
);
