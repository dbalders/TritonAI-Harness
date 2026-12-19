import { describe, expect, it } from "@effect/vitest";
import type { IntegrationConnectResult } from "@t3tools/contracts";
import {
  integrationFlowCanRetryAfterPollError,
  scheduleIntegrationFlow,
  refreshHostedIntegration,
  updateIntegrationFlowIfCurrent,
} from "./integrationPolling";

const flow = {
  kind: "device_code",
  flowId: "flow-1",
  verificationUri: "https://fixture.invalid/device",
  verificationUriComplete: null,
  userCode: "ABCD-EFGH",
  message: "Sign in.",
  expiresAt: "2030-01-01T00:00:00.000Z",
  intervalSeconds: 5,
} satisfies IntegrationConnectResult;

const browserFlow = {
  kind: "authorization_url",
  flowId: "browser-flow-1",
  authorizationUrl: "https://fixture.invalid/authorize",
  message: "Continue in your browser.",
  expiresAt: "2030-01-01T00:00:00.000Z",
  intervalSeconds: 2,
} satisfies IntegrationConnectResult;

describe("withIntegrationPollDelay", () => {
  it("retries recoverable device-code poll errors but clears single-use browser callbacks", () => {
    const beforeExpiry = Date.parse(flow.expiresAt) - 1;
    expect(integrationFlowCanRetryAfterPollError(flow, beforeExpiry)).toBe(true);
    expect(integrationFlowCanRetryAfterPollError(flow, Date.parse(flow.expiresAt))).toBe(false);
    expect(integrationFlowCanRetryAfterPollError(browserFlow, beforeExpiry)).toBe(false);
    const hosted = { ...browserFlow, hosted: true as const, flowId: "hosted.once" };
    expect(integrationFlowCanRetryAfterPollError(hosted, beforeExpiry, new Error("offline"))).toBe(
      true,
    );
    expect(
      integrationFlowCanRetryAfterPollError(hosted, beforeExpiry, {
        _tag: "IntegrationOperationError",
        code: "invalid_input",
      }),
    ).toBe(false);
    expect(integrationFlowCanRetryAfterPollError(hosted, beforeExpiry + 1)).toBe(false);
  });

  it("refreshes inventory after an uncertain hosted poll only", async () => {
    let reads = 0;
    const read = async () => {
      reads++;
      return undefined;
    };
    await refreshHostedIntegration(browserFlow, read);
    await refreshHostedIntegration({ ...browserFlow, flowId: "hosted.native" }, read);
    await refreshHostedIntegration({ ...flow, flowId: "hosted.native" }, read);
    expect(reads).toBe(0);
    await refreshHostedIntegration({ ...browserFlow, hosted: true, flowId: "hosted.once" }, read);
    expect(reads).toBe(1);
  });

  it("cannot restore a cleared or replaced flow from a stale poll completion", () => {
    const scheduled = scheduleIntegrationFlow(flow, 1_000);
    const replacement = scheduleIntegrationFlow({ ...flow, flowId: "flow-2" }, 2_000);

    expect(updateIntegrationFlowIfCurrent(new Map(), "plugin", flow.flowId, scheduled)).toEqual(
      new Map(),
    );
    expect(
      updateIntegrationFlowIfCurrent(
        new Map([["plugin", replacement]]),
        "plugin",
        flow.flowId,
        scheduled,
      ),
    ).toEqual(new Map([["plugin", replacement]]));
    expect(
      updateIntegrationFlowIfCurrent(new Map([["plugin", scheduled]]), "plugin", flow.flowId, null),
    ).toEqual(new Map());
  });
});
