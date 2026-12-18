import { GettingStartedContextHint } from "../onboarding/GettingStartedContextHint";
import {
  type IntegrationConnectResult,
  type EnvironmentId,
  type IntegrationSummary,
  type IntegrationsListResult,
} from "@t3tools/contracts";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  BookOpenIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  LockKeyholeIcon,
  PlugIcon,
  PuzzleIcon,
  RefreshCwIcon,
  UnplugIcon,
  WrenchIcon,
} from "lucide-react";
import { msg, T } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { m } from "../../i18n/messages";
import { ensureLocalApi } from "../../localApi";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import {
  integrationConnectResultNeedsPolling,
  integrationFlowCanRetryAfterPollError,
  integrationFlowIsActive,
  isHostedSignIn,
  isInactiveSignInError,
  signInFailureMessage,
  refreshHostedIntegration,
  scheduleIntegrationFlow,
  type ScheduledIntegrationFlow,
  updateIntegrationFlowIfCurrent,
  withIntegrationPollDelay,
} from "./integrationPolling";
import {
  accessSummary,
  capabilityUsesWriteTool,
  integrationNeedsConnectionAction,
  pluginStatus,
  selectedServiceEnvironment,
  type PluginSignInProgress,
  type PluginStatus,
  type PluginTone,
} from "./pluginStatus";

function requireConfirmedApiKey(result: IntegrationConnectResult, flowId: string): void {
  if (result.kind !== "connected" || result.flowId !== flowId) {
    throw new Error("The plugin did not confirm the API-key connection.");
  }
}

function unwrap<A, E>(result: AtomCommandResult<A, E>): A {
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The plugin operation failed.";
}

/** Names the selected environment in sign-in prompts, such as "n8n Dev". */
function connectionTargetName(integration: IntegrationSummary): string {
  const environment = selectedServiceEnvironment(integration);
  return environment ? `${integration.name} ${environment.displayName}` : integration.name;
}

/** Sent with connection changes so the server refuses them if the environment has changed. */
function serviceEnvironmentInput(integration: IntegrationSummary): {
  readonly serviceEnvironment?: string;
} {
  const environment = selectedServiceEnvironment(integration);
  return environment ? { serviceEnvironment: environment.id } : {};
}

function signInUrl(flow: IntegrationConnectResult): string | null {
  if (flow.kind === "device_code") return flow.verificationUriComplete ?? flow.verificationUri;
  if (flow.kind === "authorization_url") return flow.authorizationUrl;
  return null;
}

function openInBrowser(url: string | null) {
  if (!url) return;
  void ensureLocalApi()
    .shell.openExternal(url)
    .catch(() => {
      // The sign-in link stays on screen, so the person can open it themselves.
    });
}

/** Best effort: the code also stays on screen with its own Copy button. */
async function copyDeviceCode(code: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(code);
    return true;
  } catch {
    return false;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const STATUS_BADGE: Record<PluginTone, "success" | "warning" | "error" | "info" | "outline"> = {
  ready: "success",
  attention: "warning",
  problem: "error",
  pending: "info",
  off: "outline",
};

const STATUS_DOT: Record<PluginTone, string> = {
  ready: "bg-emerald-500",
  attention: "bg-amber-500",
  problem: "bg-red-500",
  pending: "bg-sky-500",
  off: "bg-muted-foreground/40",
};

function StatusBadge({ status }: { readonly status: PluginStatus }) {
  return (
    <Badge variant={STATUS_BADGE[status.tone]}>
      <span className={`size-1.5 rounded-full ${STATUS_DOT[status.tone]}`} aria-hidden="true" />
      {status.label}
    </Badge>
  );
}

function ServiceEnvironmentPicker({
  integration,
  disabled,
  onSelect,
}: {
  readonly integration: IntegrationSummary;
  readonly disabled: boolean;
  readonly onSelect: (serviceEnvironment: string) => void;
}) {
  const environments = integration.serviceEnvironments ?? [];
  const selected = selectedServiceEnvironment(integration);
  if (environments.length === 0) return null;
  return (
    <ToggleGroup
      aria-label={`${integration.name} environment. Each keeps its own sign-in.`}
      value={selected ? [selected.id] : []}
      disabled={disabled}
      onValueChange={(next) => {
        const value = next[0];
        if (value && value !== selected?.id) onSelect(value);
      }}
    >
      {environments.map((environment) => (
        <Toggle
          key={environment.id}
          value={environment.id}
          title={environment.description}
          aria-label={`${environment.displayName} (${environment.description})`}
        >
          {environment.displayName}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

type SettingsPoll = ScheduledIntegrationFlow & { readonly cancelRequested?: true };

type PollIntegrationFlow = (
  id: string,
  flow: SettingsPoll,
  cancelled: () => boolean,
) => Promise<void>;

type ActiveIntegrationFlow =
  | SettingsPoll
  | Exclude<IntegrationConnectResult, { readonly kind: "device_code" | "authorization_url" }>;

const PANEL_ERROR = "__panel";

// Read only from the sign-in polling timer, never while rendering.
const pollClock = () => Date.now();

function IntegrationFlowPoller({
  id,
  flow,
  poll,
}: {
  readonly id: string;
  readonly flow: SettingsPoll;
  readonly poll: PollIntegrationFlow;
}) {
  // A render while the response is in flight must not start a second one-use redemption.
  const pollCurrent = useEffectEvent(poll);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the integration sign-in polling timer and cancel it when this flow unmounts.
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(
      () => void pollCurrent(id, flow, () => cancelled),
      Math.max(0, flow.nextPollAtMilliseconds - Date.now()),
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [flow, id]);
  return null;
}

function assertNever(value: never): never {
  throw new Error(`Unsupported integration authorization flow: ${String(value)}`);
}

/** A device-code sign-in: the code to enter, large enough to read across a room, and the page to enter it on. */
export function DeviceCodePrompt({
  title,
  message,
  userCode,
  verificationUri,
  copiedAutomatically = false,
  footer,
}: {
  readonly title: string;
  readonly message: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly copiedAutomatically?: boolean;
  readonly footer?: ReactNode;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "device code",
      unavailableMessage: msg("Clipboard API is unavailable while copying the device code."),
      failureMessage: msg("Failed to copy the device code to the clipboard."),
    },
  });

  return (
    <div
      className="mt-3 rounded-xl border border-primary/30 bg-primary/5 p-4"
      role="status"
      aria-live="polite"
    >
      <p className="text-sm font-semibold">{title}</p>
      <p className="mt-1 text-xs text-muted-foreground">{message}</p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <code
          className="select-all rounded-lg border bg-background px-4 py-2 font-mono text-2xl font-semibold tracking-[0.2em]"
          aria-label={`Sign-in code ${userCode.split("").join(" ")}`}
        >
          {userCode}
        </code>
        <Button type="button" size="sm" variant="outline" onClick={() => copyToClipboard(userCode)}>
          {isCopied ? "Copied" : "Copy code"}
        </Button>
        <Button size="sm" render={<a href={verificationUri} target="_blank" rel="noreferrer" />}>
          <ExternalLinkIcon /> Open {hostOf(verificationUri)}
        </Button>
      </div>
      {copiedAutomatically && !isCopied ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Harness copied this code when sign-in started. Paste it on the page that opened in your
          browser.
        </p>
      ) : null}
      {footer}
    </div>
  );
}

function keyedSetupInstructions(instructions: ReadonlyArray<string>) {
  const occurrences = new Map<string, number>();
  return instructions.map((instruction) => {
    const occurrence = occurrences.get(instruction) ?? 0;
    occurrences.set(instruction, occurrence + 1);
    return { instruction, key: `${instruction}:${occurrence}` };
  });
}

function SignInPanel({
  integrationName,
  flow,
  busy,
  copiedAutomatically,
  onApiKeySubmit,
  onCancel,
}: {
  readonly integrationName: string;
  readonly flow: ActiveIntegrationFlow;
  readonly busy: boolean;
  readonly copiedAutomatically: boolean;
  readonly onApiKeySubmit: (flowId: string, value: string) => Promise<void>;
  readonly onCancel: () => void;
}) {
  const [credential, setCredential] = useState({ flowId: flow.flowId, value: "" });
  if (credential.flowId !== flow.flowId) {
    setCredential({ flowId: flow.flowId, value: "" });
  }
  const apiKey = credential.flowId === flow.flowId ? credential.value : "";
  const setApiKey = (value: string) => setCredential({ flowId: flow.flowId, value });
  const waiting = (
    <div className="mt-3 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
      <span>Waiting for you to finish in the browser. This updates on its own.</span>
      <Button type="button" size="xs" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );

  switch (flow.kind) {
    case "device_code":
      return (
        <DeviceCodePrompt
          key={flow.flowId}
          title={`Enter this code to sign in to ${integrationName}`}
          message={flow.message}
          userCode={flow.userCode}
          verificationUri={flow.verificationUriComplete ?? flow.verificationUri}
          copiedAutomatically={copiedAutomatically}
          footer={waiting}
        />
      );
    case "authorization_url":
      if (flow.cancelRequested) {
        return (
          <p className="mt-3 text-xs text-muted-foreground" role="status">
            <T>Cancelling sign-in…</T>
          </p>
        );
      }
      return (
        <div
          className="mt-3 rounded-xl border border-primary/30 bg-primary/5 p-4"
          role="status"
          aria-live="polite"
        >
          <p className="text-sm font-semibold">Finish signing in to {integrationName}</p>
          <p className="mt-1 text-xs text-muted-foreground">{flow.message}</p>
          <Button
            className="mt-3"
            size="sm"
            variant="outline"
            render={<a href={flow.authorizationUrl} target="_blank" rel="noreferrer" />}
          >
            <ExternalLinkIcon /> <T>Open the sign-in page</T>
          </Button>
          {waiting}
        </div>
      );
    case "api_key":
      return (
        <form
          className="mt-3 rounded-xl border border-primary/30 bg-primary/5 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (apiKey.length > 0) void onApiKeySubmit(flow.flowId, apiKey);
          }}
        >
          <p className="text-sm font-semibold">Connect {integrationName}</p>
          <p className="mt-1 text-xs text-muted-foreground">{flow.message}</p>
          {flow.setupInstructions ? (
            <ol className="mt-3 list-decimal space-y-1 pl-5 text-xs text-muted-foreground">
              {keyedSetupInstructions(flow.setupInstructions).map(({ instruction, key }) => (
                <li key={key}>{instruction}</li>
              ))}
            </ol>
          ) : null}
          {flow.setupUrl ? (
            <Button
              className="mt-3"
              size="sm"
              variant="outline"
              render={<a href={flow.setupUrl} target="_blank" rel="noreferrer" />}
            >
              <ExternalLinkIcon /> Open API key settings
            </Button>
          ) : null}
          <label className="mt-3 block text-xs font-medium" htmlFor={`${flow.flowId}-api-key`}>
            {flow.label}
          </label>
          <div className="mt-1.5 flex gap-2">
            <Input
              id={`${flow.flowId}-api-key`}
              nativeInput
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={16_384}
              placeholder={flow.placeholder ?? undefined}
              value={apiKey}
              onChange={(event) => setApiKey(event.currentTarget.value)}
              disabled={busy}
              aria-label={flow.label}
            />
            <Button type="submit" size="sm" disabled={busy || apiKey.length === 0}>
              Connect
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </form>
      );
    case "connected":
      return (
        <p className="mt-2 text-xs text-success-foreground" role="status">
          {flow.message}
        </p>
      );
    default:
      return assertNever(flow);
  }
}

const NEXT_ACTION_LABEL = {
  connect: "Connect",
  reconnect: "Sign in again",
  approve: "Sign in to approve",
} as const;

function AccessPanel({
  integration,
  busy,
  onCapabilityEnabled,
  signIn,
}: {
  readonly integration: IntegrationSummary;
  readonly busy: boolean;
  readonly onCapabilityEnabled: (capability: string, enabled: boolean) => void;
  readonly signIn?: ReactNode;
}) {
  const reads = integration.capabilities.filter(
    (capability) => !capabilityUsesWriteTool(integration, capability.id),
  );
  const changes = integration.capabilities.filter((capability) =>
    capabilityUsesWriteTool(integration, capability.id),
  );
  const controlsDisabled = busy || !integration.installed || !integration.enabled;
  const capabilityRow = (capability: IntegrationSummary["capabilities"][number]) => {
    // Before the first sign-in everything is approved together, so only flag later additions.
    const awaitingApproval =
      capability.enabled &&
      !capability.granted &&
      integration.requiresConnection &&
      integration.connectionState === "connected";
    return (
      <div
        key={capability.id}
        className="flex items-start justify-between gap-4 py-2.5 first:pt-0 last:pb-0"
      >
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-sm">
            {capability.displayName}
            {awaitingApproval && capability.access !== "authorization" ? (
              <Badge size="sm" variant="warning">
                Needs your approval at sign-in
              </Badge>
            ) : null}
            {capability.access === "authorization" &&
            integration.connectionState === "connected" ? (
              <Badge size="sm" variant={capability.granted ? "success" : "outline"}>
                {capability.granted ? "Allowed at sign-in" : "Not allowed at sign-in"}
              </Badge>
            ) : null}
          </p>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {capability.description}
          </p>
        </div>
        {capability.access === "authorization" ? (
          <span className="shrink-0 pt-0.5 text-xs text-muted-foreground">Chosen at sign-in</span>
        ) : (
          <Switch
            checked={capability.enabled}
            disabled={controlsDisabled}
            aria-label={`${capability.displayName} access enabled`}
            onCheckedChange={(enabled) => onCapabilityEnabled(capability.id, enabled)}
          />
        )}
      </div>
    );
  };

  return (
    <div className="mt-3 space-y-4 rounded-xl border bg-muted/20 p-4">
      {integration.capabilities.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          This plugin does not request service access.
        </p>
      ) : null}
      {reads.length > 0 ? (
        <section>
          <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Read
          </h4>
          <div className="divide-y divide-border/50">{reads.map(capabilityRow)}</div>
        </section>
      ) : null}
      {changes.length > 0 ? (
        <section>
          <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <LockKeyholeIcon className="size-3.5" aria-hidden="true" />
            Make changes
          </h4>
          <p className="mb-2 mt-1 text-xs text-muted-foreground">
            Off until you turn them on. When the service needs your consent, you approve it at
            sign-in. Each change still follows the chat's access mode.
          </p>
          <div className="divide-y divide-border/50">{changes.map(capabilityRow)}</div>
        </section>
      ) : null}
      <PluginContents integration={integration} />
      {signIn}
    </div>
  );
}

function PluginContents({ integration }: { readonly integration: IntegrationSummary }) {
  const counts = [
    integration.tools.length > 0
      ? `${integration.tools.length} ${integration.tools.length === 1 ? "tool" : "tools"}`
      : null,
    integration.skills.length > 0
      ? `${integration.skills.length} ${integration.skills.length === 1 ? "skill" : "skills"}`
      : null,
  ].filter(Boolean);
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ChevronDownIcon
          className="size-3.5 -rotate-90 transition-transform group-data-[panel-open]:rotate-0"
          aria-hidden="true"
        />
        What the agent gets{counts.length > 0 ? `: ${counts.join(", ")}` : ""} · version{" "}
        {integration.version}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ul className="mt-2 space-y-1.5">
          {integration.tools.map((tool) => (
            <li key={tool.name} className="flex items-start gap-2 text-xs">
              <WrenchIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0">
                <span className="font-medium">{tool.displayName}</span>
                {tool.effect === "write" ? (
                  <LockKeyholeIcon
                    className="ml-1 inline size-3 text-amber-600"
                    aria-label="Makes changes; follows the chat's access mode"
                  />
                ) : null}
                {tool.available ? null : (
                  <span className="text-muted-foreground"> (not active)</span>
                )}
                <span className="block text-muted-foreground">{tool.description}</span>
              </span>
            </li>
          ))}
          {integration.skills.map((skill) => (
            <li key={skill.name} className="flex items-start gap-2 text-xs">
              <BookOpenIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0">
                <span className="font-medium">{skill.name}</span>
                {skill.available ? null : (
                  <span className="text-muted-foreground"> (not active)</span>
                )}
                <span className="block text-muted-foreground">{skill.description}</span>
              </span>
            </li>
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function PluginRow({
  integration,
  busy,
  flow,
  status,
  error,
  copiedAutomatically,
  onEnabled,
  onConnect,
  onDisconnect,
  onCancelFlow,
  onApiKeySubmit,
  onCapabilityEnabled,
  onServiceEnvironment,
  connectionAttentionRequest,
}: {
  readonly integration: IntegrationSummary;
  readonly busy: boolean;
  readonly flow: ActiveIntegrationFlow | null;
  readonly status: PluginStatus;
  readonly error: string | null;
  readonly copiedAutomatically: boolean;
  readonly onEnabled: (enabled: boolean) => void;
  readonly onConnect: () => void;
  readonly onDisconnect: () => void;
  readonly onCancelFlow: () => void;
  readonly onApiKeySubmit: (flowId: string, value: string) => Promise<void>;
  readonly onCapabilityEnabled: (capability: string, enabled: boolean) => void;
  readonly onServiceEnvironment: (serviceEnvironment: string) => void;
  readonly connectionAttentionRequest?: number;
}) {
  const [accessOpen, setAccessOpen] = useState(false);
  const actionButtonRef = useRef<HTMLButtonElement>(null);
  const handledAttentionRequestRef = useRef<number | undefined>(undefined);
  const titleId = `${integration.id}-title`;
  const canDisconnect =
    integration.installed &&
    integration.requiresConnection &&
    (integration.connectionState === "connected" || integration.connectionState === "error");
  const isOff = !integration.installed || !integration.enabled;
  // Connect already turns an off plugin on, so a switch beside it would be a second way to do half the job.
  const showSwitch = !(isOff && status.action === "connect");
  const showAccess = !isOff || canDisconnect;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Move focus to the plugin's next step when turning it on leaves a sign-in to do.
  useEffect(() => {
    if (
      connectionAttentionRequest === undefined ||
      handledAttentionRequestRef.current === connectionAttentionRequest
    ) {
      return;
    }
    handledAttentionRequestRef.current = connectionAttentionRequest;
    actionButtonRef.current?.focus();
  }, [connectionAttentionRequest]);

  return (
    <article
      id={`plugin-${integration.id}`}
      tabIndex={-1}
      data-getting-started-target={
        integration.id === "microsoft-365" || integration.id === "google-workspace"
          ? "connections"
          : undefined
      }
      data-plugin-tone={status.tone}
      className="border-t border-border/60 px-4 py-4 outline-none first:border-t-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5"
      aria-labelledby={titleId}
    >
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/30">
          <PuzzleIcon className="size-4.5 text-muted-foreground" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
            <h3 id={titleId} className="text-sm font-semibold">
              {integration.name}
            </h3>
            <StatusBadge status={status} />
            <ServiceEnvironmentPicker
              integration={integration}
              disabled={busy || !integration.installed}
              onSelect={onServiceEnvironment}
            />
          </div>
          <p className="mt-1 line-clamp-2 max-w-2xl text-xs leading-relaxed text-muted-foreground">
            {integration.description}
          </p>
          {status.detail ? (
            <p
              className={
                status.tone === "problem"
                  ? "mt-1.5 text-xs text-destructive-foreground"
                  : "mt-1.5 text-xs text-foreground/80"
              }
            >
              {status.detail}
            </p>
          ) : null}
          {error ? (
            <p className="mt-1.5 text-xs text-destructive-foreground" role="alert">
              {error}
            </p>
          ) : null}
          {showAccess ? (
            <div className="-ml-2 mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
              <Button
                size="xs"
                variant="ghost"
                aria-expanded={accessOpen}
                aria-controls={accessOpen ? `${integration.id}-access` : undefined}
                onClick={() => setAccessOpen((open) => !open)}
              >
                {canDisconnect ? "Access & sign-in" : "Access"}: {accessSummary(integration)}
                <ChevronDownIcon
                  className={
                    accessOpen ? "transition-transform" : "-rotate-90 transition-transform"
                  }
                />
              </Button>
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {status.action ? (
            <Button
              ref={actionButtonRef}
              size="sm"
              variant={status.tone === "off" ? "outline" : "default"}
              disabled={busy}
              aria-label={`${NEXT_ACTION_LABEL[status.action]}: ${connectionTargetName(integration)}`}
              onClick={onConnect}
            >
              <PlugIcon /> {NEXT_ACTION_LABEL[status.action]}
            </Button>
          ) : null}
          {showSwitch ? (
            <Switch
              checked={integration.enabled}
              disabled={busy}
              aria-label={`${integration.name} enabled`}
              title={integration.enabled ? "Turn off" : "Turn on"}
              onCheckedChange={onEnabled}
            />
          ) : null}
        </div>
      </div>
      <div className="sm:pl-12">
        {flow ? (
          <SignInPanel
            integrationName={connectionTargetName(integration)}
            flow={flow}
            busy={busy}
            copiedAutomatically={copiedAutomatically}
            onApiKeySubmit={onApiKeySubmit}
            onCancel={onCancelFlow}
          />
        ) : null}
        {accessOpen && showAccess ? (
          <div id={`${integration.id}-access`}>
            <AccessPanel
              integration={integration}
              busy={busy}
              onCapabilityEnabled={onCapabilityEnabled}
              signIn={
                canDisconnect ? (
                  <section className="-mx-1 flex flex-wrap items-center gap-2 border-t border-border/50 pt-3">
                    <h4 className="mr-auto px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      Sign-in
                    </h4>
                    {/* Only a working sign-in offers another; one in progress must not be replaced. */}
                    {integration.enabled && status.tone === "ready" ? (
                      <Button size="xs" variant="ghost" disabled={busy} onClick={onConnect}>
                        <RefreshCwIcon /> Sign in again
                      </Button>
                    ) : null}
                    <Button
                      size="xs"
                      variant="ghost-destructive"
                      disabled={busy}
                      onClick={onDisconnect}
                    >
                      <UnplugIcon /> Disconnect {connectionTargetName(integration)}
                    </Button>
                  </section>
                ) : null
              }
            />
          </div>
        ) : null}
      </div>
    </article>
  );
}

const SUMMARY_ORDER: ReadonlyArray<{ readonly tone: PluginTone; readonly label: string }> = [
  { tone: "problem", label: "not working" },
  { tone: "attention", label: "need you" },
  { tone: "pending", label: "signing in" },
  { tone: "ready", label: "ready" },
  { tone: "off", label: "off" },
];

function PluginsSummary({
  rows,
}: {
  readonly rows: ReadonlyArray<{
    readonly integration: IntegrationSummary;
    readonly status: PluginStatus;
  }>;
}) {
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs" aria-label="Plugin status">
      {SUMMARY_ORDER.map(({ tone, label }) => {
        const count = rows.filter(({ status }) => status.tone === tone).length;
        if (count === 0) return null;
        return (
          <span key={tone} className="inline-flex items-center gap-1.5">
            <span className={`size-2 rounded-full ${STATUS_DOT[tone]}`} aria-hidden="true" />
            <span className="font-medium">{count}</span>
            <span className="text-muted-foreground">{label}</span>
          </span>
        );
      })}
    </div>
  );
}

export function PluginsSettingsPanel() {
  const environmentId = usePrimaryEnvironmentId();
  return <EnvironmentPluginsSettingsPanel key={environmentId} environmentId={environmentId} />;
}

interface ConnectionAttention {
  readonly id: string;
  readonly request: number;
}

function EnvironmentPluginsSettingsPanel({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const environmentIdRef = useRef(environmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Bind asynchronous plugin operations to the mounted environment and invalidate them on unmount.
  useEffect(() => {
    environmentIdRef.current = environmentId;
    return () => {
      environmentIdRef.current = null;
    };
  }, [environmentId]);
  const listCommand = useAtomCommand(serverEnvironment.listIntegrations, { reportFailure: false });
  const installCommand = useAtomCommand(serverEnvironment.installIntegration, {
    reportFailure: false,
  });
  const enabledCommand = useAtomCommand(serverEnvironment.setIntegrationEnabled, {
    reportFailure: false,
  });
  const capabilityEnabledCommand = useAtomCommand(
    serverEnvironment.setIntegrationCapabilityEnabled,
    {
      reportFailure: false,
    },
  );
  const serviceEnvironmentCommand = useAtomCommand(
    serverEnvironment.setIntegrationServiceEnvironment,
    { reportFailure: false },
  );
  const connectCommand = useAtomCommand(serverEnvironment.connectIntegration, {
    reportFailure: false,
  });
  const pollCommand = useAtomCommand(serverEnvironment.pollIntegration, { reportFailure: false });
  const disconnectCommand = useAtomCommand(serverEnvironment.disconnectIntegration, {
    reportFailure: false,
  });
  const [data, setData] = useState<IntegrationsListResult>({ integrations: [] });
  const [loading, setLoading] = useState(environmentId !== null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [flows, setFlows] = useState<ReadonlyMap<string, ActiveIntegrationFlow>>(() => new Map());
  const [startingIds, setStartingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [autoCopiedFlowIds, setAutoCopiedFlowIds] = useState<ReadonlySet<string>>(() => new Set());
  const [connectionAttention, setConnectionAttention] = useState<ConnectionAttention | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const connectionAttentionSequenceRef = useRef(0);
  const activeFlowsRef = useRef(
    new Map<string, { flowId: string; hosted: boolean; cancelRequested?: true }>(),
  );
  // Track refresh requests as well as applied results. A hosted poll can return a
  // summary from before a concurrent refresh or a service environment switch.
  const dataGenerationRef = useRef(0);
  const applyData = (update: Parameters<typeof setData>[0]) => {
    dataGenerationRef.current += 1;
    setData(update);
  };
  const setError = (id: string, message: string | null) =>
    setErrors((current) => {
      if (message !== null) return { ...current, [id]: message };
      if (!(id in current)) return current;
      const rest = { ...current };
      delete rest[id];
      return rest;
    });
  const cancelAbandonedFlow = (target: EnvironmentId, id: string, flowId: string) => {
    void pollCommand({ environmentId: target, input: { id, flowId, cancel: true } }).catch(
      () => undefined,
    );
  };
  const cancelOnLeave = useEffectEvent(cancelAbandonedFlow);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The server owns outstanding hosted flows until this panel cancels them or they expire.
  useEffect(() => {
    const active = activeFlowsRef.current;
    return () => {
      if (!environmentId) return;
      active.forEach((flow, id) => {
        if (flow.hosted) cancelOnLeave(environmentId, id, flow.flowId);
      });
      active.clear();
    };
  }, [environmentId]);

  const clearFlow = (id: string) => {
    const active = activeFlowsRef.current.get(id);
    if (!active) return;
    activeFlowsRef.current.delete(id);
    setFlows((current) => updateIntegrationFlowIfCurrent(current, id, active.flowId, null));
  };
  // The server invalidates hosted flows as part of a successful change. A rejected change
  // (especially a stale Disconnect) must not send a separate cancellation.
  const clearNativeFlow = (id: string) => {
    if (!activeFlowsRef.current.get(id)?.hosted) clearFlow(id);
  };
  const clearInvalidatedSignIn = (id: string) => {
    clearFlow(id);
    // The interrupted poll can report expiry while the server finishes the change.
    setError(id, null);
  };
  const cancelFlow = (id: string) => {
    const flow = flows.get(id);
    if (flow?.kind === "authorization_url" && isHostedSignIn(flow)) {
      // Stop a late redemption response immediately, before the timer cleanup runs.
      activeFlowsRef.current.set(id, { flowId: flow.flowId, hosted: true, cancelRequested: true });
      setFlows((current) =>
        updateIntegrationFlowIfCurrent(current, id, flow.flowId, {
          ...flow,
          cancelRequested: true,
          nextPollAtMilliseconds: 0,
        }),
      );
      return;
    }
    clearFlow(id);
  };
  const notifyConnectionsChanged = () =>
    window.dispatchEvent(new Event("getting-started:connections-changed"));

  const load = () => {
    if (!environmentId) return Promise.resolve();
    const targetEnvironmentId = environmentId;
    const generation = ++dataGenerationRef.current;
    return listCommand({ environmentId: targetEnvironmentId, input: {} })
      .then((response) => {
        const result = unwrap(response);
        if (environmentIdRef.current !== targetEnvironmentId) return;
        if (dataGenerationRef.current !== generation) return;
        applyData(result);
        notifyConnectionsChanged();
        setError(PANEL_ERROR, null);
      })
      .catch((cause) => {
        if (environmentIdRef.current !== targetEnvironmentId) return;
        setError(PANEL_ERROR, errorMessage(cause));
      })
      .finally(() => {
        if (environmentIdRef.current === targetEnvironmentId) setLoading(false);
      });
  };

  const loadInitial = useEffectEvent(load);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the remote integration inventory for the currently mounted environment.
  useEffect(() => {
    if (environmentId) void loadInitial();
  }, [environmentId]);

  const pollFlow: PollIntegrationFlow = async (id, flow, cancelled) => {
    if (!environmentId) return;
    const targetEnvironmentId = environmentId;
    const live = () => {
      const active = activeFlowsRef.current.get(id);
      return (
        !cancelled() &&
        environmentIdRef.current === targetEnvironmentId &&
        active?.flowId === flow.flowId &&
        active.cancelRequested === flow.cancelRequested
      );
    };
    if (!live()) return;
    const applyRow = (updated: IntegrationSummary) => {
      applyData((current) => ({
        integrations: current.integrations.map((row) => (row.id === id ? updated : row)),
      }));
      notifyConnectionsChanged();
    };
    const refreshRow = async () => {
      const read = () =>
        refreshHostedIntegration(flow, async () =>
          unwrap(
            await listCommand({ environmentId: targetEnvironmentId, input: {} }),
          ).integrations.find((row) => row.id === id),
        );
      let generation = dataGenerationRef.current;
      let refreshed = await read();
      if (!live()) return;
      // Another plugin can replace the whole list with a pre-redemption snapshot.
      // Re-read once, still respecting any later switch or replacement of this flow.
      if (refreshed && generation !== dataGenerationRef.current) {
        generation = dataGenerationRef.current;
        refreshed = await read();
        if (!live()) return;
      }
      const updated = generation === dataGenerationRef.current ? refreshed : undefined;
      if (updated) applyRow(updated);
      return updated;
    };
    const reconcile = async (message: string, cause?: unknown) => {
      const updated = await refreshRow();
      if (!live()) return;
      setError(id, signInFailureMessage(updated, cause, message));
      clearFlow(id);
    };
    if (flow.cancelRequested) {
      try {
        unwrap(
          await pollCommand({
            environmentId: targetEnvironmentId,
            input: { id, flowId: flow.flowId, cancel: true },
          }),
        );
      } catch (cause) {
        if (!live()) return;
        // A lost acknowledgement or a completed sign-in can leave no active flow to cancel.
        if (!isInactiveSignInError(cause) && integrationFlowIsActive(flow, pollClock())) {
          setError(id, m(msg("Could not confirm cancellation. Retrying…")));
          setFlows((current) =>
            updateIntegrationFlowIfCurrent(current, id, flow.flowId, {
              ...scheduleIntegrationFlow(withIntegrationPollDelay(flow, 5)),
              cancelRequested: true,
            }),
          );
          return;
        }
        await reconcile(
          m(
            msg(
              "Cancellation could not be confirmed. Check the connected account and access before trying again.",
            ),
          ),
        );
        return;
      }
      if (!live()) return;
      clearInvalidatedSignIn(id);
      await load();
      return;
    }
    const expired = "The sign-in expired. Start it again from this plugin.";
    if (!integrationFlowIsActive(flow, pollClock())) {
      await reconcile(expired);
      return;
    }
    try {
      const generation = dataGenerationRef.current;
      const result = unwrap(
        await pollCommand({
          environmentId: targetEnvironmentId,
          input: { id, flowId: flow.flowId },
        }),
      );
      if (!live()) return;
      // The poll confirms its own attempt, but a newer selection may already be visible.
      let latest: IntegrationSummary | undefined = result.integration;
      if (isHostedSignIn(flow) && generation !== dataGenerationRef.current) {
        latest = await refreshRow();
        if (!live()) return;
      } else {
        applyRow(latest);
      }
      setError(id, null);
      if (result.state !== "pending") {
        clearFlow(id);
        if (result.state === "failed" || result.state === "expired") {
          setError(
            id,
            result.message ?? "The sign-in did not finish. Start it again from this plugin.",
          );
        } else if (latest?.connectionState === "connected") {
          setAnnouncement(`${latest.name} is connected.`);
        }
      } else if (integrationFlowIsActive(flow, pollClock())) {
        setFlows((current) =>
          updateIntegrationFlowIfCurrent(
            current,
            id,
            flow.flowId,
            scheduleIntegrationFlow(withIntegrationPollDelay(flow, result.retryAfterSeconds)),
          ),
        );
      } else {
        await reconcile(expired);
      }
    } catch (cause) {
      if (!live()) return;
      if (integrationFlowCanRetryAfterPollError(flow, pollClock(), cause)) {
        if (flow.kind === "device_code") setError(id, errorMessage(cause));
        setFlows((current) =>
          updateIntegrationFlowIfCurrent(current, id, flow.flowId, scheduleIntegrationFlow(flow)),
        );
      } else {
        await reconcile(errorMessage(cause), cause);
      }
    }
  };

  /** Runs one operation for a plugin, marking it busy and reporting failure in its row. */
  const run = async (
    integration: IntegrationSummary,
    operation: (targetEnvironmentId: EnvironmentId, stillMounted: () => boolean) => Promise<void>,
  ) => {
    if (!environmentId) return;
    const targetEnvironmentId = environmentId;
    const stillMounted = () => environmentIdRef.current === targetEnvironmentId;
    setBusyIds((current) => new Set(current).add(integration.id));
    setError(integration.id, null);
    try {
      await operation(targetEnvironmentId, stillMounted);
    } catch (cause) {
      if (stillMounted()) setError(integration.id, errorMessage(cause));
    }
    if (stillMounted()) {
      setBusyIds((current) => {
        const next = new Set(current);
        next.delete(integration.id);
        return next;
      });
    }
  };

  const startSignIn = async (
    integration: IntegrationSummary,
    targetEnvironmentId: EnvironmentId,
    stillMounted: () => boolean,
  ) => {
    const flow = unwrap(
      await connectCommand({
        environmentId: targetEnvironmentId,
        input: { id: integration.id, ...serviceEnvironmentInput(integration) },
      }),
    );
    if (!stillMounted()) {
      if (isHostedSignIn(flow))
        cancelAbandonedFlow(targetEnvironmentId, integration.id, flow.flowId);
      return;
    }
    if (flow.kind === "connected") {
      clearFlow(integration.id);
      setConnectionAttention((current) => (current?.id === integration.id ? null : current));
      await load();
      return;
    }
    activeFlowsRef.current.set(integration.id, {
      flowId: flow.flowId,
      hosted: isHostedSignIn(flow),
    });
    setFlows((current) =>
      new Map(current).set(
        integration.id,
        integrationConnectResultNeedsPolling(flow) ? scheduleIntegrationFlow(flow) : flow,
      ),
    );
    // Copy the code before the browser takes focus, then go straight to the provider's page.
    if (flow.kind === "device_code" && (await copyDeviceCode(flow.userCode)) && stillMounted()) {
      // Only the latest automatic copy is still on the clipboard.
      setAutoCopiedFlowIds(new Set([flow.flowId]));
    }
    // Cancelled, or the page was left, while the code was being copied.
    if (!stillMounted() || activeFlowsRef.current.get(integration.id)?.flowId !== flow.flowId)
      return;
    openInBrowser(signInUrl(flow));
  };

  /** Turns the plugin on when needed, then starts its sign-in: one press, as in onboarding. */
  const connect = (integration: IntegrationSummary) => {
    setStartingIds((current) => new Set(current).add(integration.id));
    return run(integration, async (targetEnvironmentId, stillMounted) => {
      let latest = integration;
      if (!latest.installed || !latest.enabled) {
        const result = unwrap(
          await (latest.installed
            ? enabledCommand({
                environmentId: targetEnvironmentId,
                input: { id: integration.id, enabled: true },
              })
            : installCommand({
                environmentId: targetEnvironmentId,
                input: { id: integration.id },
              })),
        );
        if (!stillMounted()) return;
        applyData(result);
        notifyConnectionsChanged();
        latest = result.integrations.find(({ id }) => id === integration.id) ?? latest;
        if (latest.connectionState === "connected" && !integrationNeedsConnectionAction(latest)) {
          return;
        }
      }
      await startSignIn(latest, targetEnvironmentId, stillMounted);
    }).finally(() =>
      setStartingIds((current) => {
        const next = new Set(current);
        next.delete(integration.id);
        return next;
      }),
    );
  };

  const setEnabled = (integration: IntegrationSummary, enabled: boolean) => {
    if (!enabled) {
      clearNativeFlow(integration.id);
      setConnectionAttention((current) => (current?.id === integration.id ? null : current));
    }
    return run(integration, async (targetEnvironmentId, stillMounted) => {
      const result = unwrap(
        await (enabled && !integration.installed
          ? installCommand({ environmentId: targetEnvironmentId, input: { id: integration.id } })
          : enabledCommand({
              environmentId: targetEnvironmentId,
              input: { id: integration.id, enabled },
            })),
      );
      if (!stillMounted()) return;
      if (!enabled) clearInvalidatedSignIn(integration.id);
      applyData(result);
      notifyConnectionsChanged();
      const updated = result.integrations.find(({ id }) => id === integration.id);
      if (enabled && updated && integrationNeedsConnectionAction(updated)) {
        connectionAttentionSequenceRef.current += 1;
        setConnectionAttention({
          id: integration.id,
          request: connectionAttentionSequenceRef.current,
        });
        setAnnouncement(`${updated.name} is on. Next: connect your account.`);
      }
    });
  };

  const disconnect = (integration: IntegrationSummary) => {
    clearNativeFlow(integration.id);
    setConnectionAttention((current) => (current?.id === integration.id ? null : current));
    return run(integration, async (targetEnvironmentId, stillMounted) => {
      const result = unwrap(
        await disconnectCommand({
          environmentId: targetEnvironmentId,
          input: { id: integration.id, ...serviceEnvironmentInput(integration) },
        }),
      );
      if (!stillMounted()) return;
      clearInvalidatedSignIn(integration.id);
      applyData(result);
      notifyConnectionsChanged();
    });
  };

  const submitApiKey = (integration: IntegrationSummary, flowId: string, value: string) =>
    run(integration, async (targetEnvironmentId, stillMounted) => {
      const result = unwrap(
        await connectCommand({
          environmentId: targetEnvironmentId,
          input: {
            id: integration.id,
            submission: { kind: "api_key", flowId, value },
            ...serviceEnvironmentInput(integration),
          },
        }),
      );
      if (!stillMounted()) return;
      requireConfirmedApiKey(result, flowId);
      if (activeFlowsRef.current.get(integration.id)?.flowId === flowId) clearFlow(integration.id);
      setConnectionAttention((current) => (current?.id === integration.id ? null : current));
      await load();
    });

  // Turning on an ability only records the choice. When it needs the service's consent, the row
  // offers one "Sign in to approve" for every ability waiting, instead of a sign-in per switch.
  const setCapabilityEnabled = (
    integration: IntegrationSummary,
    capability: string,
    enabled: boolean,
  ) =>
    run(integration, async (targetEnvironmentId, stillMounted) => {
      const hosted = activeFlowsRef.current.get(integration.id)?.hosted;
      const result = unwrap(
        await capabilityEnabledCommand({
          environmentId: targetEnvironmentId,
          input: { id: integration.id, capability, enabled },
        }),
      );
      if (!stillMounted()) return;
      if (hosted) clearInvalidatedSignIn(integration.id);
      applyData(result);
      notifyConnectionsChanged();
    });

  const setServiceEnvironment = (integration: IntegrationSummary, serviceEnvironment: string) => {
    // Results from list requests already in flight describe the old selection.
    dataGenerationRef.current += 1;
    // A pending sign-in belongs to the environment it started in.
    clearNativeFlow(integration.id);
    return run(integration, async (targetEnvironmentId, stillMounted) => {
      try {
        const result = unwrap(
          await serviceEnvironmentCommand({
            environmentId: targetEnvironmentId,
            input: { id: integration.id, serviceEnvironment },
          }),
        );
        if (!stillMounted()) return;
        clearInvalidatedSignIn(integration.id);
        applyData(result);
        notifyConnectionsChanged();
      } catch (cause) {
        if (stillMounted()) await load();
        throw cause;
      }
    });
  };

  const rows = data.integrations
    .toSorted((left, right) =>
      left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
    )
    .map((integration) => {
      const flow = flows.get(integration.id) ?? null;
      const signIn: PluginSignInProgress = startingIds.has(integration.id)
        ? "starting"
        : flow === null || flow.kind === "connected"
          ? "none"
          : flow.kind === "api_key"
            ? "key"
            : "waiting";
      return { integration, flow, status: pluginStatus(integration, signIn) };
    });

  return (
    <SettingsPageContainer>
      <GettingStartedContextHint chapters={["connect", "connected-work"]} />
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>
      {[...flows].map(([id, flow]) =>
        flow.kind === "device_code" || flow.kind === "authorization_url" ? (
          <IntegrationFlowPoller key={`${id}:${flow.flowId}`} id={id} flow={flow} poll={pollFlow} />
        ) : null,
      )}
      <div className="space-y-3">
        <div className="space-y-1">
          <h1 className="text-lg font-semibold">Plugins</h1>
          <p className="text-xs text-muted-foreground">
            Plugins let the agent use campus services as you. Press Connect, finish signing in in
            your browser, and it's ready in every chat. Sign-ins are kept by Harness, never shown to
            the agent.
          </p>
        </div>
        <PluginsSummary rows={rows} />
      </div>
      {errors[PANEL_ERROR] ? (
        <div
          className="rounded-xl border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive-foreground"
          role="alert"
        >
          {errors[PANEL_ERROR]}
        </div>
      ) : null}
      <SettingsSection
        title="Included plugins"
        icon={<PlugIcon className="size-3.5" />}
        headerAction={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Refresh plugins"
            onClick={() => {
              setLoading(true);
              void load();
            }}
            disabled={loading}
          >
            <RefreshCwIcon className={loading ? "animate-spin" : ""} />
          </Button>
        }
      >
        {rows.length ? (
          rows.map(({ integration, flow, status }) => (
            <PluginRow
              key={integration.id}
              integration={integration}
              busy={busyIds.has(integration.id)}
              flow={flow}
              status={status}
              error={errors[integration.id] ?? null}
              copiedAutomatically={flow !== null && autoCopiedFlowIds.has(flow.flowId)}
              onEnabled={(enabled) => void setEnabled(integration, enabled)}
              onConnect={() => void connect(integration)}
              onDisconnect={() => void disconnect(integration)}
              onCancelFlow={() => cancelFlow(integration.id)}
              onApiKeySubmit={(flowId, value) => submitApiKey(integration, flowId, value)}
              onCapabilityEnabled={(capability, enabled) =>
                void setCapabilityEnabled(integration, capability, enabled)
              }
              onServiceEnvironment={(serviceEnvironment) =>
                void setServiceEnvironment(integration, serviceEnvironment)
              }
              {...(connectionAttention?.id === integration.id
                ? { connectionAttentionRequest: connectionAttention.request }
                : {})}
            />
          ))
        ) : (
          <p className="p-6 text-center text-xs text-muted-foreground">
            {loading
              ? "Loading plugins…"
              : errors[PANEL_ERROR]
                ? "Plugins couldn't be loaded. Refresh to try again."
                : "No plugins are included in this Harness build."}
          </p>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
