import {
  type EnvironmentId,
  type IntegrationConnectResult,
  type IntegrationSummary,
} from "@t3tools/contracts";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  integrationConnectResultNeedsPolling,
  integrationFlowCanRetryAfterPollError,
  integrationFlowIsActive,
  isHostedSignIn,
  refreshHostedIntegration,
  scheduleIntegrationFlow,
  signInFailureMessage,
  withIntegrationPollDelay,
  type ScheduledIntegrationFlow,
} from "../settings/integrationPolling";
import { integrationNeedsConnectionAction } from "../settings/pluginStatus";

/**
 * One plugin's connection for the guided tour. It turns the plugin on when needed,
 * starts sign-in, opens the provider's page, and follows the sign-in until it finishes.
 * Settings > Plugins remains the full view of every plugin and capability.
 */
export type IntegrationConnectionStatus =
  | "loading"
  | "unavailable"
  | "ready"
  | "starting"
  | "waiting"
  | "connected"
  | "failed";

export interface IntegrationConnection {
  readonly status: IntegrationConnectionStatus;
  readonly integration: IntegrationSummary | null;
  /** The sign-in in progress: a device code to enter, or a page to finish on. */
  readonly flow: IntegrationConnectResult | null;
  readonly error: string | null;
  readonly connect: () => Promise<void>;
}

interface ConnectionSession {
  readonly key: string;
  /** Which sign-in attempt this is; see `attempts` in the hook. */
  readonly attempt: number;
  readonly starting: boolean;
  readonly scheduled: ScheduledIntegrationFlow | null;
  readonly hostedFailure?: boolean;
  readonly error: string | null;
}

function unwrap<A, E>(result: AtomCommandResult<A, E>): A {
  if (result._tag === "Success") return result.value;
  throw squashAtomCommandFailure(result);
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "Something went wrong. Try again.";
}

function integrationSignInUrl(flow: IntegrationConnectResult | null): string | null {
  if (!flow) return null;
  if (flow.kind === "device_code") return flow.verificationUriComplete ?? flow.verificationUri;
  if (flow.kind === "authorization_url") return flow.authorizationUrl;
  return null;
}

/** Signed in is not enough: a disabled plugin, or one missing an approval, gives no tools. */
function integrationIsUsable(integration: IntegrationSummary | null): boolean {
  return (
    integration !== null &&
    integration.installed &&
    integration.enabled &&
    integration.connectionState === "connected" &&
    !integrationNeedsConnectionAction(integration)
  );
}

export function connectionStatusFor(input: {
  readonly loading: boolean;
  /** The plugin list couldn't be read; unknown is not the same as "not installed". */
  readonly loadFailed?: boolean;
  readonly integration: IntegrationSummary | null;
  readonly starting: boolean;
  readonly flow: IntegrationConnectResult | null;
  readonly error: string | null;
}): IntegrationConnectionStatus {
  if (input.starting) return "starting";
  if (input.flow && integrationConnectResultNeedsPolling(input.flow)) return "waiting";
  if (input.error) return "failed";
  if (integrationIsUsable(input.integration)) return "connected";
  if (input.loading) return "loading";
  if (input.loadFailed) return "failed";
  if (!input.integration) return "unavailable";
  return "ready";
}

function openSignIn(url: string | null) {
  if (!url) return;
  void ensureLocalApi()
    .shell.openExternal(url)
    .catch(() => {
      // The sign-in link stays on screen, so the person can open it themselves.
    });
}

export function useIntegrationConnection(
  integrationId: string,
  environmentId: EnvironmentId | null,
  refreshKey = "",
): IntegrationConnection {
  const listCommand = useAtomCommand(serverEnvironment.listIntegrations, { reportFailure: false });
  const installCommand = useAtomCommand(serverEnvironment.installIntegration, {
    reportFailure: false,
  });
  const enabledCommand = useAtomCommand(serverEnvironment.setIntegrationEnabled, {
    reportFailure: false,
  });
  const connectCommand = useAtomCommand(serverEnvironment.connectIntegration, {
    reportFailure: false,
  });
  const pollCommand = useAtomCommand(serverEnvironment.pollIntegration, { reportFailure: false });

  // Everything is stored with the environment and plugin it belongs to, so switching
  // either shows that connection's own state. Only native flows resume on return.
  const key = environmentId === null ? null : `${environmentId}:${integrationId}`;
  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly integration: IntegrationSummary | null;
    readonly failed: boolean;
  } | null>(null);
  const [session, setSession] = useState<ConnectionSession | null>(null);
  // Results that arrive after unmounting or switching environments are ignored, so a
  // late response can never open a sign-in page or poll the wrong server.
  const generation = useRef(0);
  const abandonHosted = useRef<(() => void) | null>(null);
  // Plugin summaries are applied newest-request-first: a slow list that started before a
  // sign-in finished must not put back the "not connected" it saw.
  const requests = useRef(0);
  const appliedRequest = useRef(new Map<string, { request: number; usable: boolean }>());
  const applyLoaded = (
    forKey: string,
    request: number,
    next: IntegrationSummary | null,
    failed = false,
  ) => {
    if ((appliedRequest.current.get(forKey)?.request ?? 0) > request) return false;
    appliedRequest.current.set(forKey, { request, usable: integrationIsUsable(next) });
    setLoaded({ key: forKey, integration: next, failed });
    return true;
  };

  const integration = loaded !== null && loaded.key === key ? loaded.integration : null;
  const loading = key !== null && loaded?.key !== key;
  const loadFailed = loaded !== null && loaded.key === key && loaded.failed;
  const current = session !== null && session.key === key ? session : null;
  const scheduled = current?.scheduled ?? null;

  const listCurrent = useEffectEvent(listCommand);
  const pollCurrent = useEffectEvent(pollCommand);
  const applyCurrent = useEffectEvent(applyLoaded);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only leaving this server or plugin invalidates in-flight sign-in work.
  useEffect(() => {
    if (key === null) return;
    return () => {
      generation.current++;
      abandonHosted.current?.();
      abandonHosted.current = null;
    };
  }, [key]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Focus and inventory notifications refresh the row without restarting the sign-in timer.
  useEffect(() => {
    if (!environmentId || key === null) return;
    let cancelled = false;
    const request = ++requests.current;
    void (async () => {
      let found: IntegrationSummary | null = null;
      let failed = false;
      try {
        const result = unwrap(await listCurrent({ environmentId, input: {} }));
        found = result.integrations.find((item) => item.id === integrationId) ?? null;
      } catch {
        failed = true;
      }
      if (cancelled || !applyCurrent(key, request, found, failed)) return;
      if (integrationIsUsable(found)) {
        // Another connection can satisfy a native setup prompt, but cannot confirm a hosted attempt.
        setSession((previous) =>
          previous?.key === key && previous.error && !previous.hostedFailure ? null : previous,
        );
      }
    })();
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Focus or an explicit refresh requests a new inventory read for this same plugin.
  }, [environmentId, integrationId, key, refreshKey]);

  // The latest sign-in attempt for each environment. "Start over" begins a new attempt,
  // so a late answer for an earlier one changes neither the sign-in nor the plugin.
  const attempts = useRef(new Map<string, number>());
  const nextAttempt = useRef(0);
  const attempt = current?.attempt ?? null;

  // Follow the sign-in until the provider reports it finished, failed, or expired.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own and cancel the external integration sign-in polling timer for the active flow.
  useEffect(() => {
    if (!environmentId || key === null || !scheduled || attempt === null) return;
    const owner = generation.current;
    const live = () => generation.current === owner && attempts.current.get(key) === attempt;
    const finish = (error: string | null) => {
      abandonHosted.current = null;
      attempts.current.delete(key);
      // Discard a stale native failure permanently, even if the account later disconnects.
      if (error && !isHostedSignIn(scheduled) && appliedRequest.current.get(key)?.usable) {
        setSession(null);
        return;
      }
      setSession({
        key,
        attempt,
        starting: false,
        scheduled: null,
        error,
        hostedFailure: error !== null && isHostedSignIn(scheduled),
      });
    };
    const reconcile = async (message: string, cause?: unknown) => {
      const recoveryRequest = ++requests.current;
      const refreshed = await refreshHostedIntegration(scheduled, async () =>
        unwrap(await listCurrent({ environmentId, input: {} })).integrations.find(
          (row) => row.id === integrationId,
        ),
      );
      if (!live()) return;
      const updated =
        refreshed && applyCurrent(key, recoveryRequest, refreshed) ? refreshed : undefined;
      finish(signInFailureMessage(updated, cause, message));
    };
    const timer = window.setTimeout(
      async () => {
        if (!live()) return;
        if (!integrationFlowIsActive(scheduled, Date.now())) {
          await reconcile("The sign-in expired. Try again.");
          return;
        }
        const request = ++requests.current;
        try {
          const result = unwrap(
            await pollCurrent({
              environmentId,
              input: { id: integrationId, flowId: scheduled.flowId },
            }),
          );
          if (!live()) return;
          // A concurrent focus read can see the account before redemption or a later
          // environment switch. Only a fresh read can tell which row is current.
          if (result.state === "connected" && requests.current !== request) {
            const refresh = ++requests.current;
            try {
              const inventory = unwrap(await listCurrent({ environmentId, input: {} }));
              if (!live()) return;
              applyCurrent(
                key,
                refresh,
                inventory.integrations.find((row) => row.id === integrationId) ?? null,
              );
            } catch {
              if (!live()) return;
              // Keep any newer inventory even if this follow-up read failed.
              applyCurrent(key, request, result.integration);
            }
          } else {
            applyCurrent(key, request, result.integration);
          }
          if (result.state === "pending") {
            setSession({
              key,
              attempt,
              starting: false,
              error: null,
              scheduled: scheduleIntegrationFlow(
                withIntegrationPollDelay(scheduled, result.retryAfterSeconds),
              ),
            });
            return;
          }
          finish(
            result.state === "connected"
              ? null
              : (result.message ?? "The sign-in did not finish. Try again."),
          );
        } catch (cause) {
          if (!live()) return;
          if (integrationFlowCanRetryAfterPollError(scheduled, Date.now(), cause)) {
            setSession({
              key,
              attempt,
              starting: false,
              error: null,
              scheduled: scheduleIntegrationFlow(scheduled),
            });
          } else {
            await reconcile(errorMessage(cause), cause);
          }
        }
      },
      Math.max(0, scheduled.nextPollAtMilliseconds - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [attempt, environmentId, integrationId, key, scheduled]);

  const connect = async () => {
    if (!environmentId || key === null) return;
    if (!integration) {
      // "Try again" after the plugin list couldn't be read checks again.
      if (!loadFailed) return;
      const owner = generation.current;
      const request = ++requests.current;
      setLoaded((previous) => (previous?.key === key ? null : previous));
      let found: IntegrationSummary | null = null;
      let failed = false;
      try {
        const result = unwrap(await listCommand({ environmentId, input: {} }));
        found = result.integrations.find((item) => item.id === integrationId) ?? null;
      } catch {
        failed = true;
      }
      if (generation.current === owner) applyLoaded(key, request, found, failed);
      return;
    }
    const owner = generation.current;
    abandonHosted.current?.();
    abandonHosted.current = null;
    const attempt = ++nextAttempt.current;
    attempts.current.set(key, attempt);
    const live = () => generation.current === owner && attempts.current.get(key) === attempt;
    const settle = (next: Pick<ConnectionSession, "scheduled" | "error">) => {
      if (live()) {
        setSession({ key, attempt, starting: false, ...next });
        return;
      }
      // An attempt abandoned by switching environments must not stay "starting".
      setSession((previous) =>
        previous?.key === key && previous.attempt === attempt ? null : previous,
      );
    };
    setSession({ key, attempt, starting: true, scheduled: null, error: null });
    try {
      let latest = integration;
      if (!latest.installed || !latest.enabled) {
        const request = ++requests.current;
        const result = unwrap(
          await (latest.installed
            ? enabledCommand({ environmentId, input: { id: integrationId, enabled: true } })
            : installCommand({ environmentId, input: { id: integrationId } })),
        );
        if (live()) {
          latest = result.integrations.find((item) => item.id === integrationId) ?? latest;
          applyLoaded(key, request, latest);
        }
      }
      if (!live() || integrationIsUsable(latest)) {
        settle({ scheduled: null, error: null });
        return;
      }
      const serviceEnvironment = latest.serviceEnvironments?.find((item) => item.selected);
      const started = unwrap(
        await connectCommand({
          environmentId,
          input: {
            id: integrationId,
            ...(serviceEnvironment ? { serviceEnvironment: serviceEnvironment.id } : {}),
          },
        }),
      );
      if (isHostedSignIn(started)) {
        const cancel = () => {
          void pollCommand({
            environmentId,
            input: { id: integrationId, flowId: started.flowId, cancel: true },
          }).catch(() => undefined);
        };
        if (!live()) cancel();
        else {
          abandonHosted.current = () => {
            cancel();
            setSession((previous) => (previous?.attempt === attempt ? null : previous));
          };
        }
      }
      if (!live()) {
        settle({ scheduled: null, error: null });
        return;
      }
      if (started.kind === "connected") {
        const request = ++requests.current;
        const refreshed = unwrap(await listCommand({ environmentId, input: {} }));
        if (live()) {
          applyLoaded(
            key,
            request,
            refreshed.integrations.find((item) => item.id === integrationId) ?? null,
          );
        }
        settle({ scheduled: null, error: null });
        return;
      }
      if (!integrationConnectResultNeedsPolling(started)) {
        settle({ scheduled: null, error: "Finish connecting this account in Settings → Plugins." });
        return;
      }
      settle({
        scheduled: scheduleIntegrationFlow(started),
        error: null,
      });
      // Take them straight to the provider's page instead of asking them to find it.
      if (live()) openSignIn(integrationSignInUrl(started));
    } catch (cause) {
      settle({ scheduled: null, error: errorMessage(cause) });
    }
  };

  const flow = scheduled;
  const starting = current?.starting ?? false;
  const error =
    current?.error ?? (loadFailed ? "Couldn't check this account with TritonAI. Try again." : null);
  return {
    status: connectionStatusFor({ loading, loadFailed, integration, starting, flow, error }),
    integration,
    flow,
    error,
    connect,
  };
}
