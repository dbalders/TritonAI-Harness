import {
  HOSTED_PLUGIN_FLOW_PREFIX,
  type IntegrationConnectResult,
  type IntegrationSummary,
} from "@t3tools/contracts";

type PollableConnectResult = Extract<
  IntegrationConnectResult,
  { readonly kind: "device_code" | "authorization_url" }
>;

export type PollingIntegrationFlow = PollableConnectResult & {
  // A pre-existing account cannot prove a reauthorization or scope upgrade succeeded.
  readonly startedConnected?: boolean;
};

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

export function integrationFlowCanRetryAfterPollError(
  flow: PollingIntegrationFlow,
  nowMilliseconds: number,
  cause?: unknown,
): boolean {
  if (!integrationFlowIsActive(flow, nowMilliseconds)) return false;
  if (flow.kind === "device_code") return true;
  // A phone can lose its socket while the browser or MFA app is in front.
  return (
    flow.flowId.startsWith(HOSTED_PLUGIN_FLOW_PREFIX) &&
    !(
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "IntegrationOperationError"
    )
  );
}

// The backend can finish redemption while a mobile browser is reconnecting.
export async function recoverHostedConnection(
  flow: PollingIntegrationFlow,
  read: () => Promise<IntegrationSummary | undefined>,
) {
  if (flow.startedConnected || !flow.flowId.startsWith(HOSTED_PLUGIN_FLOW_PREFIX)) return undefined;
  const current = await read().catch(() => undefined);
  return current?.connectionState === "connected" ? current : undefined;
}

export function integrationConnectResultNeedsPolling(
  flow: IntegrationConnectResult,
): flow is PollableConnectResult {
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
