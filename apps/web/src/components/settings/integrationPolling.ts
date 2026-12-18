import {
  HOSTED_PLUGIN_FLOW_PREFIX,
  type IntegrationConnectResult,
  type IntegrationSummary,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";

type PollingIntegrationFlow = Extract<
  IntegrationConnectResult,
  { readonly kind: "device_code" | "authorization_url" }
>;

export type ScheduledIntegrationFlow = PollingIntegrationFlow & {
  readonly nextPollAtMilliseconds: number;
};

export function scheduleIntegrationFlow(
  flow: PollingIntegrationFlow,
  nowMilliseconds = Date.now(),
): ScheduledIntegrationFlow {
  const expiresAtMilliseconds = Date.parse(flow.expiresAt);
  const requestedPollAt = nowMilliseconds + flow.intervalSeconds * 1000;
  return {
    ...flow,
    nextPollAtMilliseconds: Number.isFinite(expiresAtMilliseconds)
      ? Math.min(requestedPollAt, expiresAtMilliseconds)
      : requestedPollAt,
  };
}

export function withIntegrationPollDelay(
  flow: PollingIntegrationFlow,
  retryAfterSeconds: number | null,
): PollingIntegrationFlow {
  return retryAfterSeconds === null
    ? flow
    : { ...flow, intervalSeconds: Math.max(1, retryAfterSeconds) };
}

export function integrationFlowIsActive(
  flow: PollingIntegrationFlow,
  nowMilliseconds: number,
): boolean {
  const expiresAt = Date.parse(flow.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > nowMilliseconds;
}

export function isHostedSignIn(
  flow: Pick<IntegrationConnectResult, "kind" | "flowId"> | undefined,
) {
  return flow?.kind === "authorization_url" && flow.flowId.startsWith(HOSTED_PLUGIN_FLOW_PREFIX);
}

export function integrationFlowCanRetryAfterPollError(
  flow: PollingIntegrationFlow,
  nowMilliseconds: number,
  cause?: unknown,
): boolean {
  if (!integrationFlowIsActive(flow, nowMilliseconds)) return false;
  if (flow.kind === "device_code") return true;
  // A phone can lose its socket while the browser or MFA app is in front.
  return (
    isHostedSignIn(flow) &&
    !(
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "IntegrationOperationError"
    )
  );
}

export function isInactiveSignInError(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "_tag" in cause &&
    cause._tag === "IntegrationOperationError" &&
    "code" in cause &&
    cause.code === "invalid_input"
  );
}

export function signInFailureMessage(
  updated: IntegrationSummary | undefined,
  cause: unknown,
  message: string,
): string {
  return updated?.connectionState === "connected" && isInactiveSignInError(cause)
    ? m(
        msg(
          "This sign-in could not be confirmed. Check the connected account and access before trying again.",
        ),
      )
    : message;
}

// Inventory can show the grant saved while offline, but cannot identify the flow that saved it.
export async function refreshHostedIntegration(
  flow: PollingIntegrationFlow,
  read: () => Promise<IntegrationSummary | undefined>,
) {
  if (!isHostedSignIn(flow)) return undefined;
  return read().catch(() => undefined);
}

export function integrationConnectResultNeedsPolling(
  flow: IntegrationConnectResult,
): flow is PollingIntegrationFlow {
  return flow.kind === "device_code" || flow.kind === "authorization_url";
}

export function updateIntegrationFlowIfCurrent<Flow extends { readonly flowId: string }>(
  current: ReadonlyMap<string, Flow>,
  integrationId: string,
  flowId: string,
  next: Flow | null,
): ReadonlyMap<string, Flow> {
  if (current.get(integrationId)?.flowId !== flowId) return current;
  const updated = new Map(current);
  if (next) updated.set(integrationId, next);
  else updated.delete(integrationId);
  return updated;
}
