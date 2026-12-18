import * as Schema from "effect/Schema";
import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const IntegrationCapabilityId = TrimmedNonEmptyString;
export type IntegrationCapabilityId = typeof IntegrationCapabilityId.Type;

export const IntegrationConnectionState = Schema.Literals([
  "not_connected",
  "connecting",
  "connected",
  "error",
]);
export type IntegrationConnectionState = typeof IntegrationConnectionState.Type;

export const IntegrationCapability = Schema.Struct({
  id: IntegrationCapabilityId,
  displayName: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  access: Schema.Literals(["default", "opt-in", "authorization"]),
  enabled: Schema.Boolean,
  granted: Schema.Boolean,
  available: Schema.Boolean,
});

export const IntegrationTool = Schema.Struct({
  name: TrimmedNonEmptyString,
  displayName: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  capabilities: Schema.Array(IntegrationCapabilityId),
  effect: Schema.Literals(["read", "write"]),
  available: Schema.Boolean,
});

export const IntegrationSkill = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  capabilities: Schema.Array(IntegrationCapabilityId),
  /** Derived from enabled capability bundles; never an independent user switch. */
  enabled: Schema.Boolean,
  available: Schema.Boolean,
});

export const IntegrationServiceEnvironmentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^[a-z][a-z0-9-]*$/u),
);
export type IntegrationServiceEnvironmentId = typeof IntegrationServiceEnvironmentId.Type;

/** A deployment of the plugin's service (such as Prod or Dev). Each keeps its own connection. */
export const IntegrationServiceEnvironment = Schema.Struct({
  id: IntegrationServiceEnvironmentId,
  displayName: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  /** The environment the plugin's connection, status, and tools currently use. */
  selected: Schema.Boolean,
});
export type IntegrationServiceEnvironment = typeof IntegrationServiceEnvironment.Type;

export const IntegrationSummary = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  apiVersion: Schema.Literal("tritonai.harness/v2"),
  installed: Schema.Boolean,
  enabled: Schema.Boolean,
  requiresConnection: Schema.Boolean,
  connectionState: IntegrationConnectionState,
  accountLabel: Schema.NullOr(TrimmedNonEmptyString),
  statusMessage: Schema.NullOr(TrimmedNonEmptyString),
  capabilities: Schema.Array(IntegrationCapability),
  tools: Schema.Array(IntegrationTool),
  skills: Schema.Array(IntegrationSkill),
  /** Present only for plugins that offer more than one service environment. */
  serviceEnvironments: Schema.optional(Schema.Array(IntegrationServiceEnvironment)),
});
export type IntegrationSummary = typeof IntegrationSummary.Type;

export const IntegrationsListResult = Schema.Struct({
  integrations: Schema.Array(IntegrationSummary),
});
export type IntegrationsListResult = typeof IntegrationsListResult.Type;

export const IntegrationIdInput = Schema.Struct({ id: TrimmedNonEmptyString });
export const IntegrationSetEnabledInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export const IntegrationSetCapabilityEnabledInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  capability: IntegrationCapabilityId,
  enabled: Schema.Boolean,
});
export const IntegrationSetServiceEnvironmentInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  serviceEnvironment: IntegrationServiceEnvironmentId,
});
export const IntegrationApiKeySubmission = Schema.Struct({
  kind: Schema.Literal("api_key"),
  flowId: TrimmedNonEmptyString,
  value: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(16_384)),
});
export type IntegrationApiKeySubmission = typeof IntegrationApiKeySubmission.Type;

export const IntegrationConnectionSubmission = IntegrationApiKeySubmission;
export type IntegrationConnectionSubmission = typeof IntegrationConnectionSubmission.Type;

export const IntegrationConnectInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  submission: Schema.optional(IntegrationConnectionSubmission),
  /** The service environment the client showed; the server refuses if the selection changed. */
  serviceEnvironment: Schema.optional(IntegrationServiceEnvironmentId),
});
export const IntegrationDisconnectInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** The service environment the client showed; the server refuses if the selection changed. */
  serviceEnvironment: Schema.optional(IntegrationServiceEnvironmentId),
});
export const HOSTED_PLUGIN_FLOW_PREFIX = "hosted.";
export const IntegrationPollInput = Schema.Struct({
  cancel: Schema.optional(Schema.Literal(true)),
  id: TrimmedNonEmptyString,
  flowId: TrimmedNonEmptyString,
});

export const IntegrationDeviceCodeConnectResult = Schema.Struct({
  kind: Schema.Literal("device_code"),
  flowId: TrimmedNonEmptyString,
  verificationUri: TrimmedNonEmptyString,
  verificationUriComplete: Schema.NullOr(TrimmedNonEmptyString),
  userCode: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
  intervalSeconds: PositiveInt,
});
export type IntegrationDeviceCodeConnectResult = typeof IntegrationDeviceCodeConnectResult.Type;

const AuthorizationExpiresAt = IsoDateTime.check(
  Schema.makeFilter(
    (value) =>
      (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) &&
        Number.isFinite(Date.parse(value))) ||
      "Authorization expiry must be an RFC 3339 timestamp.",
  ),
);

export const IntegrationAuthorizationUrlConnectResult = Schema.Struct({
  kind: Schema.Literal("authorization_url"),
  /** Only the Harness broker sets this. Native providers own their opaque flow IDs. */
  hosted: Schema.optional(Schema.Literal(true)),
  flowId: TrimmedNonEmptyString,
  authorizationUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(8_192),
    Schema.isPattern(/^https:\/\/[^\s]+$/),
  ),
  message: TrimmedNonEmptyString,
  expiresAt: AuthorizationExpiresAt,
  intervalSeconds: PositiveInt,
});
export type IntegrationAuthorizationUrlConnectResult =
  typeof IntegrationAuthorizationUrlConnectResult.Type;

export const IntegrationApiKeyConnectResult = Schema.Struct({
  kind: Schema.Literal("api_key"),
  flowId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  placeholder: Schema.NullOr(TrimmedNonEmptyString),
  message: TrimmedNonEmptyString,
  setupUrl: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(8_192), Schema.isPattern(/^https:\/\/[^\s]+$/)),
  ),
  setupInstructions: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(500))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(6),
    ),
  ),
});
export type IntegrationApiKeyConnectResult = typeof IntegrationApiKeyConnectResult.Type;

export const IntegrationConnectedConnectResult = Schema.Struct({
  kind: Schema.Literal("connected"),
  flowId: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
});
export type IntegrationConnectedConnectResult = typeof IntegrationConnectedConnectResult.Type;

// Keep connection UX discriminated from the first version so redirect, API-key,
// and other authorization flows can extend this contract without optional-field
// ambiguity in clients.
export const IntegrationConnectResult = Schema.Union([
  IntegrationDeviceCodeConnectResult,
  IntegrationAuthorizationUrlConnectResult,
  IntegrationApiKeyConnectResult,
  IntegrationConnectedConnectResult,
]);
export type IntegrationConnectResult = typeof IntegrationConnectResult.Type;

export const IntegrationProviderPollResult = Schema.Struct({
  state: Schema.Literals(["pending", "connected", "expired", "failed"]),
  retryAfterSeconds: Schema.NullOr(PositiveInt),
  message: Schema.NullOr(TrimmedNonEmptyString),
});
export type IntegrationProviderPollResult = typeof IntegrationProviderPollResult.Type;

export const IntegrationPollResult = Schema.Struct({
  ...IntegrationProviderPollResult.fields,
  integration: IntegrationSummary,
});
export type IntegrationPollResult = typeof IntegrationPollResult.Type;

export class IntegrationOperationError extends Schema.TaggedError<IntegrationOperationError>()(
  "IntegrationOperationError",
  {
    code: Schema.Literals([
      "not_found",
      "invalid_manifest",
      "not_installed",
      "disabled",
      "not_connected",
      "capability_required",
      "invalid_input",
      "operation_failed",
    ]),
    message: TrimmedNonEmptyString,
  },
) {}
