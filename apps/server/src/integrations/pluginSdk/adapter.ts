import {
  IntegrationConnectResult,
  IntegrationProviderPollResult,
  type IntegrationConnectionSubmission,
} from "@t3tools/contracts";
import {
  type JsonObject,
  type JsonSchema as PluginJsonSchema,
  type JsonValue,
  validateJsonValue,
} from "@t3tools/shared/pluginSdkContract";
import {
  type PluginSdkArtifactFile,
  type VerifiedPluginSdkArtifact,
  verifyPluginSdkArtifact,
} from "@t3tools/shared/pluginSdkArtifact";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SchemaIssue from "effect/SchemaIssue";

import type * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import {
  IntegrationProviderPublicError,
  type IntegrationInvocationContext,
  type IntegrationLifecycleContext,
  type IntegrationPackage,
  type IntegrationProvider,
  type IntegrationProviderStatus,
} from "../IntegrationRegistry.ts";
import { scopeIntegrationSecretStore } from "../IntegrationSecretStore.ts";
import { importPluginModule as importDiskPluginModule } from "../importPluginModule.ts";
import {
  type IntegrationProviderTool,
  vettedIntegrationToolInputIssue,
} from "../IntegrationTool.ts";

interface PluginSdkOperationContext {
  readonly signal: AbortSignal;
  /** Level 3: the selected service environment, for plugins that declare environments. */
  readonly serviceEnvironment?: string;
}

interface PluginSdkLifecycleContext extends PluginSdkOperationContext {
  readonly hostedCredentials?: IntegrationLifecycleContext["hostedCredentials"];
  beginCommit(): Promise<AbortSignal>;
}

interface PluginSdkInvocationContext extends PluginSdkOperationContext {
  readonly writeApproved: boolean;
  beginCommit(): Promise<AbortSignal>;
}

interface PluginSdkSecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  remove(name: string): Promise<void>;
}

interface PluginSdkProvider {
  readonly id: string;
  status(context: PluginSdkOperationContext): Promise<IntegrationProviderStatus>;
  prepare?(context: PluginSdkLifecycleContext): Promise<void>;
  connect?(
    capabilities: ReadonlyArray<string>,
    context: PluginSdkLifecycleContext,
    submission?: IntegrationConnectionSubmission,
  ): Promise<IntegrationConnectResult>;
  completeHostedSignIn?(grant: string, context: PluginSdkLifecycleContext): Promise<void>;
  poll?(flowId: string, context: PluginSdkLifecycleContext): Promise<IntegrationProviderPollResult>;
  disconnect?(context: PluginSdkLifecycleContext): Promise<void>;
  invoke(
    toolName: string,
    input: JsonObject,
    context: PluginSdkInvocationContext,
  ): Promise<JsonValue>;
  close?(): Promise<void>;
}

interface PluginSdkModule {
  readonly createIntegrationProvider?: (input: {
    readonly secrets: PluginSdkSecretStore;
    readonly configuration: JsonObject;
  }) => PluginSdkProvider;
}

const DEFAULT_ADMISSION_TIMEOUT_MS = 5_000;

// @effect-diagnostics-next-line extendsNativeError:off -- This error is part of the Promise-based plugin API.
export class PluginSdkQuarantineError extends Error {
  constructor(cause?: unknown) {
    super("A plugin SDK provider was quarantined.", cause === undefined ? undefined : { cause });
    this.name = "PluginSdkQuarantineError";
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

// Never include submitted values in agent-visible validation errors. Cap property keys
// from paths/additionalProperties; ignore value-bearing params such as propertyName.
// This assumes compileJsonSchema disables discriminator/$data/custom keywords/formats
// and strict mode rejects unknown formats.
function pluginSchemaIssue(error: ErrorObject): SchemaIssue.Issue {
  const path = error.instancePath
    .split("/")
    .slice(1)
    .map((token) => {
      const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
      return /^(?:0|[1-9]\d*)$/u.test(key) ? Number(key) : key;
    });
  const params = error.params as Record<string, unknown>;
  switch (error.keyword) {
    case "additionalProperties":
      return vettedIntegrationToolInputIssue(
        [...path, String(params.additionalProperty)],
        "unexpected property",
      );
    case "unevaluatedProperties":
      return vettedIntegrationToolInputIssue(
        [...path, String(params.unevaluatedProperty)],
        "unexpected property",
      );
    case "required":
      return vettedIntegrationToolInputIssue(
        [...path, String(params.missingProperty)],
        "missing required property",
      );
    case "enum":
      return vettedIntegrationToolInputIssue(
        path,
        `Expected ${(params.allowedValues as ReadonlyArray<unknown>).map((value) => JSON.stringify(value)).join(" | ")}`,
      );
    case "const":
      return vettedIntegrationToolInputIssue(
        path,
        `Expected ${JSON.stringify(params.allowedValue)}`,
      );
    default:
      return vettedIntegrationToolInputIssue(path, error.message ?? "invalid value");
  }
}

function compileJsonSchema(schema: PluginJsonSchema): Schema.Decoder<unknown> {
  // Plugin contracts are draft-2020-12 JSON Schema. Validate that exact document:
  // Effect's best-effort importer cannot represent all patternProperties scopes.
  const validator = new Ajv2020({
    allErrors: true,
    strict: true,
    strictTypes: false,
    strictTuples: false,
    strictRequired: false,
    allowMatchingProperties: true,
  });
  const validate = validator.compile(schema);
  if ("$async" in validate && validate.$async) {
    throw new Error("Plugin schemas must validate synchronously.");
  }
  // Any keeps this JSON-native check on the encoded side of Effect's codec;
  // Unknown would derive a separate JSON codec and drop the advertised check.
  return Schema.Any.check(
    Schema.makeFilter<unknown>(
      (input) =>
        validate(input) ||
        (validate.errors?.length ? validate.errors.map(pluginSchemaIssue) : "Invalid input."),
      { toJsonSchema: () => schema as JsonSchema.JsonSchema },
    ),
  );
}

const decodeConnectResult = Schema.decodeUnknownPromise(IntegrationConnectResult);
const decodePollResult = Schema.decodeUnknownPromise(IntegrationProviderPollResult);

function validateStatusResult(value: unknown): IntegrationProviderStatus {
  const status = validateJsonValue(value, "Plugin SDK status");
  if (!isRecord(status) || Object.keys(status).length !== 4) {
    throw new Error("Plugin SDK status is invalid.");
  }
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
    throw new Error("Plugin SDK status is invalid.");
  }
  return {
    state: status.state as IntegrationProviderStatus["state"],
    accountLabel: accountLabel as string | null,
    grantedCapabilities: [
      ...new Set(status.grantedCapabilities.map((capability) => capability.trim())),
    ],
    message: message as string | null,
  };
}

function validateVoidResult(value: unknown): void {
  if (value !== undefined) throw new Error("Plugin SDK lifecycle result must be undefined.");
}

const validateConnectResult = (value: unknown): Promise<IntegrationConnectResult> =>
  decodeConnectResult(validateJsonValue(value, "Plugin SDK connect result"), {
    onExcessProperty: "error",
  });

const validatePollResult = (value: unknown): Promise<IntegrationProviderPollResult> =>
  decodePollResult(validateJsonValue(value, "Plugin SDK poll result"), {
    onExcessProperty: "error",
  });

function secretStore(
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  pluginId: string,
): PluginSdkSecretStore {
  const scoped = scopeIntegrationSecretStore(secrets, pluginId);
  return {
    get: async (name) =>
      Option.match(await Effect.runPromise(scoped.get(name)), {
        onNone: () => null,
        onSome: (value) => new TextDecoder("utf-8", { fatal: true }).decode(value),
      }),
    set: (name, value) => Effect.runPromise(scoped.set(name, new TextEncoder().encode(value))),
    remove: (name) => Effect.runPromise(scoped.remove(name)),
  };
}

function beginCommit(
  context: IntegrationInvocationContext | undefined,
): () => Promise<AbortSignal> {
  return () =>
    context?.beginCommit
      ? context.beginCommit()
      : Promise.reject(new Error("The host did not admit an external commit."));
}

function serviceEnvironment(context: IntegrationInvocationContext | undefined): {
  readonly serviceEnvironment?: string;
} {
  return context?.serviceEnvironment === undefined
    ? {}
    : { serviceEnvironment: context.serviceEnvironment };
}

function operationContext(
  context: IntegrationInvocationContext | undefined,
): PluginSdkOperationContext {
  return {
    signal: context?.signal ?? new AbortController().signal,
    ...serviceEnvironment(context),
  };
}

function lifecycleContext(
  context: IntegrationLifecycleContext | undefined,
): PluginSdkLifecycleContext {
  return {
    ...operationContext(context),
    ...(context?.hostedCredentials ? { hostedCredentials: context.hostedCredentials } : {}),
    beginCommit: beginCommit(context),
  };
}

function invocationContext(
  context: IntegrationInvocationContext | undefined,
): PluginSdkInvocationContext {
  return {
    ...operationContext(context),
    writeApproved: context?.writeApproved === true,
    beginCommit: beginCommit(context),
  };
}

/**
 * A plugin failure whose details say `committed: false` is the plugin proving the external
 * service refused the change (for example a permission or validation refusal). Harness then
 * reports a refusal instead of asking the agent to check an unknown outcome.
 * Unknown outcomes never qualify.
 */
function provesNothingChanged(error: Record<string, unknown>): boolean {
  return (
    error._tag === "PluginFailure" && isRecord(error.details) && error.details.committed === false
  );
}

async function invokeBoundary<A>(
  operation: () => unknown | Promise<unknown>,
  validate: (value: unknown) => A | Promise<A>,
): Promise<A> {
  try {
    return await validate(await operation());
  } catch (error) {
    if (
      isRecord(error) &&
      (error._tag === "PluginFailure" || error._tag === "ExternalCommitOutcomeUnknown") &&
      typeof error.message === "string" &&
      error.message.trim()
    ) {
      throw new IntegrationProviderPublicError(error.message, {
        unchanged: provesNothingChanged(error),
      });
    }
    throw error;
  }
}

function adaptProvider(
  provider: PluginSdkProvider,
  tools: ReadonlyArray<IntegrationProviderTool>,
): IntegrationProvider {
  return {
    id: provider.id,
    tools,
    status: (context) =>
      invokeBoundary(() => provider.status(operationContext(context)), validateStatusResult),
    ...(provider.prepare
      ? {
          prepare: (context) =>
            invokeBoundary(() => provider.prepare!(lifecycleContext(context)), validateVoidResult),
        }
      : {}),
    ...(provider.connect
      ? {
          connect: (capabilities, context, submission) =>
            invokeBoundary(
              () => provider.connect!(capabilities, lifecycleContext(context), submission),
              validateConnectResult,
            ),
        }
      : {}),
    ...(provider.completeHostedSignIn
      ? {
          completeHostedSignIn: (grant, context) =>
            invokeBoundary(
              () => provider.completeHostedSignIn!(grant, lifecycleContext(context)),
              validateVoidResult,
            ),
        }
      : {}),
    ...(provider.poll
      ? {
          poll: (flowId, context) =>
            invokeBoundary(
              () => provider.poll!(flowId, lifecycleContext(context)),
              validatePollResult,
            ),
        }
      : {}),
    ...(provider.disconnect
      ? {
          disconnect: (context) =>
            invokeBoundary(
              () => provider.disconnect!(lifecycleContext(context)),
              validateVoidResult,
            ),
        }
      : {}),
    invoke: (toolName, input, context) => {
      if (!isRecord(input)) {
        return Promise.reject(new Error(`Plugin SDK tool ${toolName} input must be an object.`));
      }
      return invokeBoundary(
        () => provider.invoke(toolName, input as JsonObject, invocationContext(context)),
        (value) => validateJsonValue(value, "Plugin SDK invocation result"),
      );
    },
    ...(provider.close
      ? { close: () => invokeBoundary(() => provider.close!(), validateVoidResult) }
      : {}),
  };
}

function admitProvider(
  value: Record<string, unknown>,
  expectedId: string,
  requiresConnection: boolean,
  contractLevel: number,
): PluginSdkProvider {
  const id = value.id;
  const status = value.status;
  const invoke = value.invoke;
  if (id !== expectedId || typeof status !== "function" || typeof invoke !== "function") {
    throw new Error("Invalid provider shape.");
  }
  const prepare = value.prepare;
  const connect = value.connect;
  const completeHostedSignIn = value.completeHostedSignIn;
  const poll = value.poll;
  const disconnect = value.disconnect;
  const close = value.close;
  for (const hook of [prepare, connect, completeHostedSignIn, poll, disconnect, close]) {
    if (hook !== undefined && typeof hook !== "function") {
      throw new Error("Invalid optional provider hook.");
    }
  }
  const hasConnect = typeof connect === "function";
  const hasDisconnect = typeof disconnect === "function";
  if (
    completeHostedSignIn !== undefined &&
    (contractLevel < 4 || !hasConnect || typeof prepare !== "function")
  ) {
    throw new Error("Hosted sign-in requires a level 4 connection lifecycle.");
  }
  if (
    (hasConnect || hasDisconnect || typeof poll === "function" || requiresConnection) &&
    (!hasConnect || !hasDisconnect)
  ) {
    throw new Error("Provider must implement connect and disconnect together.");
  }
  return {
    id,
    status: status.bind(value) as PluginSdkProvider["status"],
    invoke: invoke.bind(value) as PluginSdkProvider["invoke"],
    ...(typeof prepare === "function"
      ? { prepare: prepare.bind(value) as NonNullable<PluginSdkProvider["prepare"]> }
      : {}),
    ...(typeof connect === "function"
      ? { connect: connect.bind(value) as NonNullable<PluginSdkProvider["connect"]> }
      : {}),
    ...(typeof completeHostedSignIn === "function"
      ? {
          completeHostedSignIn: completeHostedSignIn.bind(value) as NonNullable<
            PluginSdkProvider["completeHostedSignIn"]
          >,
        }
      : {}),
    ...(typeof poll === "function"
      ? { poll: poll.bind(value) as NonNullable<PluginSdkProvider["poll"]> }
      : {}),
    ...(typeof disconnect === "function"
      ? { disconnect: disconnect.bind(value) as NonNullable<PluginSdkProvider["disconnect"]> }
      : {}),
    ...(typeof close === "function"
      ? { close: close.bind(value) as NonNullable<PluginSdkProvider["close"]> }
      : {}),
  };
}

function installedFiles(artifact: VerifiedPluginSdkArtifact): Readonly<Record<string, Uint8Array>> {
  const manifest = Buffer.from(`${JSON.stringify(artifact.manifest, null, 2)}\n`, "utf8");
  return {
    ".tritonai-plugin/plugin.json": manifest,
    ...artifact.skillFiles,
  };
}

async function importPluginModule(moduleUrl: string, timeoutMs: number): Promise<PluginSdkModule> {
  // Native import is not abortable. This bounds how long admission waits; trusted module evaluation
  // that began before the timeout can continue until the future process-isolation boundary exists.
  const loaded = await Effect.runPromise(
    Effect.promise(() => importDiskPluginModule(moduleUrl)).pipe(Effect.timeoutOption(timeoutMs)),
  );
  return Option.match(loaded, {
    onNone: () => {
      throw new PluginSdkQuarantineError();
    },
    onSome: (module) => module as PluginSdkModule,
  });
}

export async function closeRejectedProvider(value: unknown, timeoutMs: number): Promise<void> {
  try {
    if (!isRecord(value)) return;
    const close = value.close;
    if (typeof close !== "function") return;
    const result = Promise.resolve(close.call(value) as unknown).catch(() => undefined);
    await Effect.runPromise(Effect.promise(() => result).pipe(Effect.timeoutOption(timeoutMs)));
  } catch {
    // Admission already failed. Cleanup is bounded and best-effort before quarantine.
  }
}

export async function loadPluginSdkIntegration(input: {
  readonly files: ReadonlyArray<PluginSdkArtifactFile>;
  readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly expected: { readonly id: string; readonly version: string };
  readonly hostNodeVersion?: string | null;
  readonly admissionTimeoutMs?: number;
}): Promise<IntegrationPackage> {
  const admissionTimeoutMs = input.admissionTimeoutMs ?? DEFAULT_ADMISSION_TIMEOUT_MS;
  if (!Number.isSafeInteger(admissionTimeoutMs) || admissionTimeoutMs <= 0) {
    throw new Error("Plugin SDK admission timeout must be a positive integer.");
  }
  let created: unknown = undefined;
  try {
    const artifact = verifyPluginSdkArtifact(
      input.files,
      input.hostNodeVersion === undefined ? {} : { hostNodeVersion: input.hostNodeVersion },
    );
    if (
      artifact.sdkManifest.id !== input.expected.id ||
      artifact.sdkManifest.version !== input.expected.version
    ) {
      throw new Error("Plugin SDK artifact identity does not match its composition.");
    }

    const configurationSchema = compileJsonSchema(artifact.sdkManifest.configurationSchema);
    const configuration = await Schema.decodePromise(configurationSchema)(input.configuration, {
      errors: "all",
      onExcessProperty: "error",
    });
    if (!isRecord(configuration)) {
      throw new Error("Plugin SDK configuration must decode to an object.");
    }
    const tools = artifact.sdkManifest.tools.map((tool): IntegrationProviderTool => ({
      name: tool.name,
      description: tool.description,
      input: compileJsonSchema(tool.inputSchema),
      readOnly: tool.effect === "read",
      destructive: tool.destructive,
      idempotent: tool.idempotent,
      openWorld: tool.openWorld,
    }));

    const moduleUrl = `data:text/javascript;base64,${Buffer.from(artifact.entryBytes).toString("base64")}#artifact-sha256=${artifact.descriptorSha256}`;
    const loaded = await importPluginModule(moduleUrl, admissionTimeoutMs);
    if (typeof loaded.createIntegrationProvider !== "function") {
      throw new Error("Plugin SDK provider factory is missing.");
    }
    created = loaded.createIntegrationProvider({
      secrets: secretStore(input.secrets, artifact.sdkManifest.id),
      configuration: configuration as JsonObject,
    });
    if (isPromiseLike(created)) {
      const pending = created;
      created = undefined;
      void Promise.resolve(pending)
        .then((resolved) => closeRejectedProvider(resolved, admissionTimeoutMs))
        .catch(() => undefined);
      throw new Error("Invalid provider factory.");
    }
    if (!isRecord(created)) throw new Error("Invalid provider factory.");
    const provider = admitProvider(
      created,
      artifact.sdkManifest.provider,
      artifact.manifest.tools.some((tool) => tool.effect === "write") ||
        artifact.manifest.capabilities.some((capability) => capability.access === "authorization"),
      artifact.sdkManifest.sdk.requiredHostContractLevel,
    );
    return {
      manifest: artifact.manifest,
      bundledFiles: installedFiles(artifact),
      provider: adaptProvider(provider, tools),
    };
  } catch (error) {
    await closeRejectedProvider(created, admissionTimeoutMs);
    throw new PluginSdkQuarantineError(error);
  }
}
