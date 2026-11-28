import { GettingStartedContextHint } from "../onboarding/GettingStartedContextHint";
import type {
  IntegrationConnectResult,
  EnvironmentId,
  IntegrationSummary,
  IntegrationsListResult,
} from "@t3tools/contracts";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  InfoIcon,
  LockKeyholeIcon,
  ShieldCheckIcon,
  PlugIcon,
  PuzzleIcon,
  RefreshCwIcon,
  BookOpenIcon,
  UnplugIcon,
  WrenchIcon,
} from "lucide-react";
import { msg } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import {
  integrationConnectResultNeedsPolling,
  integrationFlowCanRetryAfterPollError,
  integrationFlowIsActive,
  scheduleIntegrationFlow,
  type ScheduledIntegrationFlow,
  updateIntegrationFlowIfCurrent,
  withIntegrationPollDelay,
} from "./integrationPolling";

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

function connectionLabel(integration: IntegrationSummary): string {
  if (!integration.enabled) return "Plugin off";
  if (integration.connectionState === "not_connected") return "Not connected";
  return integration.connectionState.replace("_", " ");
}

function connectionVariant(integration: IntegrationSummary) {
  if (!integration.enabled) return "outline" as const;
  if (integration.connectionState === "connected") return "success" as const;
  if (integration.connectionState === "error") return "destructive" as const;
  if (integration.connectionState === "connecting") return "warning" as const;
  return "outline" as const;
}

function selectedServiceEnvironment(integration: IntegrationSummary) {
  return integration.serviceEnvironments?.find(({ selected }) => selected) ?? null;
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

function connectionDetail(integration: IntegrationSummary): string {
  if (integration.accountLabel) return integration.accountLabel;
  const environment = selectedServiceEnvironment(integration);
  return environment
    ? `Connect to ${environment.displayName} (${environment.description}).`
    : "Connect the service used by this plugin.";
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
    <div className="flex flex-col gap-3 border-b border-border/50 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="text-sm font-medium" id={`${integration.id}-service-environment`}>
          Environment
        </p>
        <p className="text-xs text-muted-foreground">
          Each environment keeps its own sign-in, so you can switch at any time.
        </p>
      </div>
      <ToggleGroup
        aria-labelledby={`${integration.id}-service-environment`}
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
    </div>
  );
}

export function integrationNeedsConnectionAction(integration: IntegrationSummary): boolean {
  const needsAuthorization = integration.capabilities.some(
    ({ enabled, granted, access }) => enabled && !granted && access !== "authorization",
  );
  return (
    integration.installed &&
    integration.enabled &&
    integration.requiresConnection &&
    integration.capabilities.some(({ enabled }) => enabled) &&
    (integration.connectionState === "not_connected" ||
      integration.connectionState === "error" ||
      needsAuthorization)
  );
}

function shouldExpandIntegrationCard(input: {
  readonly needsConnectionAction: boolean;
  readonly hasFlow: boolean;
  readonly connectionAttentionRequest?: number;
}): boolean {
  return (
    input.needsConnectionAction || input.hasFlow || input.connectionAttentionRequest !== undefined
  );
}

function shouldFocusConnectionAction(input: {
  readonly expanded: boolean;
  readonly connectionAttentionRequest?: number;
  readonly handledAttentionRequest?: number;
}): boolean {
  return (
    input.expanded &&
    input.connectionAttentionRequest !== undefined &&
    input.handledAttentionRequest !== input.connectionAttentionRequest
  );
}

interface ConnectionAttentionState {
  readonly attention: { readonly id: string; readonly request: number } | null;
  readonly announcement: string;
}

function clearOwnedConnectionAttention(
  current: ConnectionAttentionState,
  integrationId: string,
): ConnectionAttentionState {
  if (current.attention?.id !== integrationId) return current;
  return { attention: null, announcement: "" };
}

function reconcileConnectionAttentionForIntegration(
  current: ConnectionAttentionState,
  integrationId: string,
  integration: IntegrationSummary | undefined,
): ConnectionAttentionState {
  return integration && integrationNeedsConnectionAction(integration)
    ? current
    : clearOwnedConnectionAttention(current, integrationId);
}

function IntegrationConnectionActionCallout({
  integrationName,
}: {
  readonly integrationName: string;
}) {
  return (
    <p className="mt-1 text-xs font-semibold" role="status" aria-live="polite">
      Action required: Connect {integrationName}
    </p>
  );
}

function integrationConnectAriaLabel(integrationName: string): string {
  return `Connect ${integrationName}`;
}

function capabilityUsesWriteTool(integration: IntegrationSummary, capabilityId: string): boolean {
  return integration.tools.some(
    (tool) => tool.effect === "write" && tool.capabilities.includes(capabilityId),
  );
}

const WRITE_TOOL_ACCESS_LABEL = "Write · follows task access";
const WRITE_TOOL_ACCESS_ARIA_LABEL = "Write operation; follows task access mode";

function capabilityCanBeToggled(capability: IntegrationSummary["capabilities"][number]): boolean {
  return capability.access !== "authorization";
}

function capabilityAccessStateLabel(
  integration: IntegrationSummary,
  capability: IntegrationSummary["capabilities"][number],
): string {
  if (capability.available) return "Active";
  if (capability.access === "authorization" && !capability.granted) return "Not authorized";
  if (capability.enabled && !capability.granted && integration.requiresConnection) {
    return "Authorization required";
  }
  return capability.enabled ? "Unavailable" : "Off";
}

type PollIntegrationFlow = (
  id: string,
  flow: ScheduledIntegrationFlow,
  cancelled: () => boolean,
) => Promise<void>;

type ActiveIntegrationFlow =
  | ScheduledIntegrationFlow
  | Exclude<IntegrationConnectResult, { readonly kind: "device_code" | "authorization_url" }>;

const PANEL_ERROR = "__panel";

function IntegrationFlowPoller({
  id,
  flow,
  poll,
}: {
  readonly id: string;
  readonly flow: ScheduledIntegrationFlow;
  readonly poll: PollIntegrationFlow;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the integration sign-in polling timer and cancel it when this flow unmounts.
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(
      () => void poll(id, flow, () => cancelled),
      Math.max(0, flow.nextPollAtMilliseconds - Date.now()),
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [flow, id, poll]);
  return null;
}

function PluginDetailSection({
  title,
  count,
  icon,
  children,
}: {
  readonly title: string;
  readonly count?: number;
  readonly icon: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="mt-6">
      <h4 className="flex items-center gap-2 border-b border-border/60 pb-2 text-sm font-semibold">
        {icon}
        {title}
        {count === undefined ? null : (
          <span className="font-normal text-muted-foreground">{count}</span>
        )}
      </h4>
      {children}
    </section>
  );
}

function assertNever(value: never): never {
  throw new Error(`Unsupported integration authorization flow: ${String(value)}`);
}

function DeviceCodeAuthorization({
  integrationName,
  flow,
}: {
  readonly integrationName: string;
  readonly flow: Extract<IntegrationConnectResult, { readonly kind: "device_code" }>;
}) {
  return (
    <DeviceCodePrompt
      title={`Finish signing in to ${integrationName}`}
      message={flow.message}
      userCode={flow.userCode}
      verificationUri={flow.verificationUriComplete ?? flow.verificationUri}
    />
  );
}

/** A device-code sign-in: the code to enter and a link to the provider's sign-in page. */
export function DeviceCodePrompt({
  title,
  message,
  userCode,
  verificationUri,
}: {
  readonly title: string;
  readonly message: string;
  readonly userCode: string;
  readonly verificationUri: string;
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
      className="mt-2 rounded-xl border border-primary/30 bg-primary/5 p-4"
      role="status"
      aria-live="polite"
    >
      <p className="text-sm font-semibold">{title}</p>
      <p className="mt-1 text-xs text-muted-foreground">{message}</p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <code className="select-all rounded bg-background px-3 py-1.5 text-sm font-semibold tracking-widest">
          {userCode}
        </code>
        <Button type="button" size="sm" variant="outline" onClick={() => copyToClipboard(userCode)}>
          {isCopied ? "Copied!" : "Copy code"}
        </Button>
        <Button size="sm" render={<a href={verificationUri} target="_blank" rel="noreferrer" />}>
          Open sign-in
        </Button>
      </div>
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

function IntegrationAuthorizationFlow({
  integrationName,
  flow,
  busy,
  onApiKeySubmit,
}: {
  readonly integrationName: string;
  readonly flow: IntegrationConnectResult;
  readonly busy: boolean;
  readonly onApiKeySubmit: (flowId: string, value: string) => Promise<void>;
}) {
  const [credential, setCredential] = useState({ flowId: flow.flowId, value: "" });
  if (credential.flowId !== flow.flowId) {
    setCredential({ flowId: flow.flowId, value: "" });
  }
  const apiKey = credential.flowId === flow.flowId ? credential.value : "";
  const setApiKey = (value: string) => setCredential({ flowId: flow.flowId, value });

  switch (flow.kind) {
    case "device_code":
      return (
        <DeviceCodeAuthorization key={flow.flowId} integrationName={integrationName} flow={flow} />
      );
    case "authorization_url":
      return (
        <div
          className="mt-2 rounded-xl border border-primary/30 bg-primary/5 p-4"
          role="status"
          aria-live="polite"
        >
          <p className="text-sm font-semibold">Finish signing in to {integrationName}</p>
          <p className="mt-1 text-xs text-muted-foreground">{flow.message}</p>
          <Button
            className="mt-3"
            size="sm"
            render={<a href={flow.authorizationUrl} target="_blank" rel="noreferrer" />}
          >
            Open sign-in
          </Button>
        </div>
      );
    case "api_key":
      return (
        <form
          className="mt-2 rounded-xl border border-primary/30 bg-primary/5 p-4"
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
              Open API key settings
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
          </div>
        </form>
      );
    case "connected":
      return (
        <p className="mt-2 text-xs text-success" role="status">
          {flow.message}
        </p>
      );
    default:
      return assertNever(flow);
  }
}

function IntegrationCard({
  integration,
  busy,
  flow,
  onAction,
  onApiKeySubmit,
  onCapabilityEnabled,
  onServiceEnvironment,
  connectionAttentionRequest,
}: {
  readonly integration: IntegrationSummary;
  readonly busy: boolean;
  readonly flow: IntegrationConnectResult | null;
  readonly onAction: (
    action: "enable" | "disable" | "connect" | "disconnect",
    integration: IntegrationSummary,
  ) => Promise<void>;
  readonly onApiKeySubmit: (
    integration: IntegrationSummary,
    flowId: string,
    value: string,
  ) => Promise<void>;
  readonly onCapabilityEnabled: (
    integration: IntegrationSummary,
    capability: string,
    enabled: boolean,
  ) => Promise<void>;
  readonly onServiceEnvironment: (
    integration: IntegrationSummary,
    serviceEnvironment: string,
  ) => Promise<void>;
  readonly connectionAttentionRequest?: number;
}) {
  const connected = integration.connectionState === "connected";
  const hasUnavailableEnabledSkill =
    integration.enabled &&
    integration.capabilities.some((capability) => capability.enabled && !capability.available);
  const visibleStatusMessage =
    integration.statusMessage &&
    (integration.requiresConnection ||
      integration.connectionState === "error" ||
      hasUnavailableEnabledSkill)
      ? integration.statusMessage
      : null;
  const statusIsError = integration.connectionState === "error" || hasUnavailableEnabledSkill;
  const needsConnectionAction = integrationNeedsConnectionAction(integration);
  const [expanded, setExpanded] = useState(() =>
    shouldExpandIntegrationCard({ needsConnectionAction, hasFlow: flow !== null }),
  );
  const connectButtonRef = useRef<HTMLButtonElement>(null);
  const handledAttentionRequestRef = useRef<number | undefined>(undefined);

  const expansionRequest = {
    flowId: flow?.flowId,
    needsConnectionAction,
    connectionAttentionRequest,
  };
  const [lastExpansionRequest, setLastExpansionRequest] = useState(expansionRequest);
  if (
    lastExpansionRequest.flowId !== expansionRequest.flowId ||
    lastExpansionRequest.needsConnectionAction !== needsConnectionAction ||
    lastExpansionRequest.connectionAttentionRequest !== connectionAttentionRequest
  ) {
    setLastExpansionRequest(expansionRequest);
    if (
      shouldExpandIntegrationCard({
        needsConnectionAction,
        hasFlow: flow !== null,
        ...(connectionAttentionRequest !== undefined ? { connectionAttentionRequest } : {}),
      })
    ) {
      setExpanded(true);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Focus the plugin connection button when an external connection-attention request arrives.
  useEffect(() => {
    if (
      !shouldFocusConnectionAction({
        expanded,
        ...(connectionAttentionRequest !== undefined ? { connectionAttentionRequest } : {}),
        ...(handledAttentionRequestRef.current !== undefined
          ? { handledAttentionRequest: handledAttentionRequestRef.current }
          : {}),
      })
    ) {
      return;
    }
    handledAttentionRequestRef.current = connectionAttentionRequest;
    connectButtonRef.current?.focus();
  }, [connectionAttentionRequest, expanded]);

  return (
    <Collapsible open={expanded} onOpenChange={setExpanded}>
      <article
        data-getting-started-target={
          integration.id === "microsoft-365" || integration.id === "google-workspace"
            ? "connections"
            : undefined
        }
        className="border-t border-border/60 p-5 first:border-t-0 sm:p-6"
        aria-labelledby={`${integration.id}-title`}
      >
        <div className="flex items-start gap-3">
          <CollapsibleTrigger className="group flex min-w-0 flex-1 items-start gap-4 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
            <span className="flex size-12 shrink-0 items-center justify-center rounded-xl border bg-muted/30 transition-colors group-hover:bg-muted/50">
              <PuzzleIcon className="size-6 text-muted-foreground" aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
              <h3 id={`${integration.id}-title`} className="text-base font-semibold">
                {integration.name}
              </h3>
              <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted-foreground">
                {integration.description}
              </p>
              {visibleStatusMessage ? (
                <p
                  className={
                    statusIsError
                      ? "mt-2 text-xs text-destructive"
                      : "mt-2 text-xs text-muted-foreground"
                  }
                  role={statusIsError ? "alert" : "status"}
                >
                  {visibleStatusMessage}
                </p>
              ) : null}
            </span>
            <ChevronDownIcon
              className={`mt-1 size-4 shrink-0 text-muted-foreground/60 transition-transform duration-200 ${expanded ? "" : "-rotate-90"}`}
              aria-hidden="true"
            />
            <span className="sr-only">
              {expanded ? "Collapse plugin details" : "Expand plugin details"}
            </span>
          </CollapsibleTrigger>
          <label className="inline-flex shrink-0 items-center gap-2 pt-0.5 text-xs font-medium">
            <Switch
              checked={integration.enabled}
              disabled={busy}
              aria-label={`${integration.name} enabled`}
              onCheckedChange={(checked) =>
                void onAction(checked ? "enable" : "disable", integration)
              }
            />
            Enabled
          </label>
        </div>

        <CollapsiblePanel>
          {integration.requiresConnection ? (
            <PluginDetailSection
              title="Apps"
              count={1}
              icon={<PlugIcon className="size-4 text-muted-foreground" />}
            >
              <ServiceEnvironmentPicker
                integration={integration}
                disabled={busy || !integration.installed}
                onSelect={(serviceEnvironment) =>
                  void onServiceEnvironment(integration, serviceEnvironment)
                }
              />
              <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-background">
                    <PlugIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{integration.name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {connectionDetail(integration)}
                    </p>
                    {needsConnectionAction ? (
                      <IntegrationConnectionActionCallout integrationName={integration.name} />
                    ) : null}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {connected ? (
                    <>
                      {needsConnectionAction ? (
                        <Button
                          ref={connectButtonRef}
                          size="sm"
                          disabled={busy || flow !== null}
                          aria-label={integrationConnectAriaLabel(integration.name)}
                          onClick={() => void onAction("connect", integration)}
                        >
                          <PlugIcon /> Connect
                        </Button>
                      ) : null}
                      <Menu>
                        <MenuTrigger
                          render={<Button size="sm" variant="outline" disabled={busy} />}
                        >
                          <span className="size-2 rounded-full bg-emerald-500" aria-hidden="true" />
                          Connected
                          <ChevronDownIcon />
                        </MenuTrigger>
                        <MenuPopup align="end">
                          <MenuItem onClick={() => void onAction("disconnect", integration)}>
                            <UnplugIcon /> Disconnect
                          </MenuItem>
                        </MenuPopup>
                      </Menu>
                    </>
                  ) : integration.installed && integration.connectionState === "error" ? (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void onAction("disconnect", integration)}
                      >
                        <UnplugIcon /> Disconnect
                      </Button>
                      {integration.enabled ? (
                        <Button
                          ref={connectButtonRef}
                          size="sm"
                          disabled={busy || flow !== null}
                          aria-label={integrationConnectAriaLabel(integration.name)}
                          onClick={() => void onAction("connect", integration)}
                        >
                          <PlugIcon /> Connect
                        </Button>
                      ) : null}
                    </>
                  ) : integration.installed && integration.enabled ? (
                    <Button
                      ref={connectButtonRef}
                      size="sm"
                      disabled={busy || flow !== null}
                      aria-label={integrationConnectAriaLabel(integration.name)}
                      onClick={() => void onAction("connect", integration)}
                    >
                      <PlugIcon /> Connect
                    </Button>
                  ) : (
                    <Badge size="sm" variant={connectionVariant(integration)}>
                      {connectionLabel(integration)}
                    </Badge>
                  )}
                </div>
              </div>
            </PluginDetailSection>
          ) : integration.serviceEnvironments?.length ? (
            // Plugins without a sign-in can still offer environments; keep the picker reachable.
            <PluginDetailSection
              title="Environment"
              count={integration.serviceEnvironments.length}
              icon={<PlugIcon className="size-4 text-muted-foreground" />}
            >
              <ServiceEnvironmentPicker
                integration={integration}
                disabled={busy || !integration.installed}
                onSelect={(serviceEnvironment) =>
                  void onServiceEnvironment(integration, serviceEnvironment)
                }
              />
            </PluginDetailSection>
          ) : null}

          {flow ? (
            <IntegrationAuthorizationFlow
              integrationName={connectionTargetName(integration)}
              flow={flow}
              busy={busy}
              onApiKeySubmit={(flowId, value) => onApiKeySubmit(integration, flowId, value)}
            />
          ) : null}

          <PluginDetailSection
            title="Access"
            count={integration.capabilities.length}
            icon={<ShieldCheckIcon className="size-4 text-muted-foreground" />}
          >
            {integration.capabilities.length > 0 ? (
              <div className="divide-y divide-border/50">
                {integration.capabilities.map((capability) => {
                  const writeAbility = capabilityUsesWriteTool(integration, capability.id);
                  const stateLabel = capabilityAccessStateLabel(integration, capability);
                  return (
                    <div
                      key={capability.id}
                      className="grid gap-3 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-sm font-medium">{capability.displayName}</p>
                          <Badge size="sm" variant={capability.available ? "success" : "outline"}>
                            {stateLabel}
                          </Badge>
                          {writeAbility ? (
                            <Badge size="sm" variant="warning">
                              <LockKeyholeIcon className="size-3" aria-hidden="true" />
                              {WRITE_TOOL_ACCESS_LABEL}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                          {capability.description}
                        </p>
                      </div>
                      {capabilityCanBeToggled(capability) ? (
                        <label className="inline-flex items-center justify-between gap-3 text-xs font-semibold sm:justify-end">
                          <span>Access</span>
                          <Switch
                            checked={capability.enabled}
                            disabled={busy || !integration.installed || !integration.enabled}
                            aria-label={`${capability.displayName} access enabled`}
                            onCheckedChange={(enabled) =>
                              void onCapabilityEnabled(integration, capability.id, enabled)
                            }
                          />
                        </label>
                      ) : (
                        <span className="text-xs font-medium text-muted-foreground">
                          Chosen during sign-in
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="py-4 text-xs text-muted-foreground">
                This plugin does not request service access.
              </p>
            )}
          </PluginDetailSection>

          <PluginDetailSection
            title="Tools"
            count={integration.tools.length}
            icon={<WrenchIcon className="size-4 text-muted-foreground" />}
          >
            {integration.tools.length > 0 ? (
              <div className="divide-y divide-border/50">
                {integration.tools.map((tool) => (
                  <div key={tool.name} className="flex items-start justify-between gap-4 py-3">
                    <div className="min-w-0">
                      <p className="flex items-center gap-2 text-sm font-medium">
                        <WrenchIcon className="size-3.5 text-muted-foreground" />
                        {tool.displayName}
                        {tool.effect === "write" ? (
                          <LockKeyholeIcon
                            className="size-3.5 text-amber-600"
                            aria-label={WRITE_TOOL_ACCESS_ARIA_LABEL}
                          />
                        ) : null}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">{tool.description}</p>
                    </div>
                    <Badge size="sm" variant={tool.available ? "success" : "outline"}>
                      {tool.available ? "Available" : "Inactive"}
                    </Badge>
                  </div>
                ))}
              </div>
            ) : (
              <p className="py-4 text-xs text-muted-foreground">
                This plugin does not add backend tools.
              </p>
            )}
          </PluginDetailSection>

          <PluginDetailSection
            title="Skills"
            count={integration.skills.length}
            icon={<BookOpenIcon className="size-4 text-muted-foreground" />}
          >
            {integration.skills.length > 0 ? (
              <div className="divide-y divide-border/50">
                {integration.skills.map((skill) => (
                  <div key={skill.name} className="flex items-center justify-between gap-4 py-3">
                    <div className="min-w-0">
                      <p className="flex items-center gap-2 text-sm font-medium">
                        <BookOpenIcon className="size-3.5 text-muted-foreground" />
                        {skill.name}
                        {skill.available ? (
                          <CheckCircle2Icon
                            className="size-3.5 text-emerald-600"
                            aria-label="Available"
                          />
                        ) : null}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">{skill.description}</p>
                    </div>
                    <Badge size="sm" variant={skill.available ? "success" : "outline"}>
                      {skill.available ? "Available" : "Inactive"}
                    </Badge>
                  </div>
                ))}
              </div>
            ) : (
              <p className="py-4 text-xs text-muted-foreground">
                This plugin does not add Codex skills.
              </p>
            )}
          </PluginDetailSection>

          <PluginDetailSection
            title="Information"
            icon={<InfoIcon className="size-4 text-muted-foreground" />}
          >
            <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-6 gap-y-3 py-4 text-sm">
              <dt className="text-muted-foreground">Access model</dt>
              <dd>Capability controlled</dd>
              <dt className="text-muted-foreground">Version</dt>
              <dd>{integration.version}</dd>
              <dt className="text-muted-foreground">Package API</dt>
              <dd>{integration.apiVersion}</dd>
              <dt className="text-muted-foreground">Connection</dt>
              <dd>{integration.requiresConnection ? "Bundled service" : "None required"}</dd>
            </dl>
          </PluginDetailSection>
        </CollapsiblePanel>
      </article>
    </Collapsible>
  );
}

export function PluginsSettingsPanel() {
  const environmentId = usePrimaryEnvironmentId();
  return <EnvironmentPluginsSettingsPanel key={environmentId} environmentId={environmentId} />;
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
  const [connectionAttentionState, setConnectionAttentionState] =
    useState<ConnectionAttentionState>({ attention: null, announcement: "" });
  const connectionAttention = connectionAttentionState.attention;
  const connectionAnnouncement = connectionAttentionState.announcement;
  const connectionAttentionSequenceRef = useRef(0);
  const activeFlowIdsRef = useRef(new Map<string, string>());
  // Every applied server result advances this, so a list request that started earlier can never
  // overwrite a newer result, such as the response to an environment switch.
  const dataGenerationRef = useRef(0);
  const applyData = (update: Parameters<typeof setData>[0]) => {
    dataGenerationRef.current += 1;
    setData(update);
  };

  const load = () => {
    if (!environmentId) return Promise.resolve();
    const targetEnvironmentId = environmentId;
    const generation = dataGenerationRef.current;
    return listCommand({ environmentId: targetEnvironmentId, input: {} })
      .then((response) => {
        const result = unwrap(response);
        if (environmentIdRef.current !== targetEnvironmentId) return;
        if (dataGenerationRef.current !== generation) return;
        applyData(result);
        window.dispatchEvent(new Event("getting-started:connections-changed"));
        setErrors((current) => {
          const rest = { ...current };
          delete rest[PANEL_ERROR];
          return rest;
        });
      })
      .catch((cause) => {
        if (environmentIdRef.current !== targetEnvironmentId) return;
        setErrors((current) => ({ ...current, [PANEL_ERROR]: errorMessage(cause) }));
      })
      .finally(() => {
        if (environmentIdRef.current === targetEnvironmentId) setLoading(false);
      });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the remote integration inventory for the currently mounted environment.
  useEffect(() => {
    void load();
  }, [load]);

  const pollFlow: PollIntegrationFlow = async (id, flow, cancelled) => {
    if (!environmentId) return;
    const targetEnvironmentId = environmentId;
    if (!integrationFlowIsActive(flow, Date.now())) {
      if (activeFlowIdsRef.current.get(id) === flow.flowId) {
        activeFlowIdsRef.current.delete(id);
        setErrors((current) => ({
          ...current,
          [id]: "Plugin sign-in expired. Start again.",
        }));
        setFlows((current) => updateIntegrationFlowIfCurrent(current, id, flow.flowId, null));
      }
      return;
    }
    try {
      const result = unwrap(
        await pollCommand({
          environmentId: targetEnvironmentId,
          input: { id, flowId: flow.flowId },
        }),
      );
      if (
        cancelled() ||
        environmentIdRef.current !== targetEnvironmentId ||
        activeFlowIdsRef.current.get(id) !== flow.flowId
      )
        return;
      applyData((current) => ({
        integrations: current.integrations.map((item) =>
          item.id === id ? result.integration : item,
        ),
      }));
      window.dispatchEvent(new Event("getting-started:connections-changed"));
      if (result.integration.connectionState === "connected") {
        setConnectionAttentionState((current) => clearOwnedConnectionAttention(current, id));
      }
      setErrors((current) => {
        const rest = { ...current };
        delete rest[id];
        return rest;
      });
      if (result.state !== "pending") {
        activeFlowIdsRef.current.delete(id);
        if (result.state === "failed" || result.state === "expired") {
          setErrors((current) => ({
            ...current,
            [id]: result.message ?? "Plugin sign-in did not complete. Start again.",
          }));
        }
        setFlows((current) => updateIntegrationFlowIfCurrent(current, id, flow.flowId, null));
      } else if (integrationFlowIsActive(flow, Date.now())) {
        setFlows((current) =>
          updateIntegrationFlowIfCurrent(
            current,
            id,
            flow.flowId,
            scheduleIntegrationFlow(withIntegrationPollDelay(flow, result.retryAfterSeconds)),
          ),
        );
      } else {
        activeFlowIdsRef.current.delete(id);
        setErrors((current) => ({
          ...current,
          [id]: "Plugin sign-in expired. Start again.",
        }));
        setFlows((current) => updateIntegrationFlowIfCurrent(current, id, flow.flowId, null));
      }
    } catch (cause) {
      if (
        cancelled() ||
        environmentIdRef.current !== targetEnvironmentId ||
        activeFlowIdsRef.current.get(id) !== flow.flowId
      )
        return;
      setErrors((current) => ({ ...current, [id]: errorMessage(cause) }));
      if (integrationFlowCanRetryAfterPollError(flow, Date.now())) {
        setFlows((current) =>
          updateIntegrationFlowIfCurrent(current, id, flow.flowId, scheduleIntegrationFlow(flow)),
        );
      } else {
        activeFlowIdsRef.current.delete(id);
        setFlows((current) => updateIntegrationFlowIfCurrent(current, id, flow.flowId, null));
      }
    }
  };

  const action = async (
    kind: "enable" | "disable" | "connect" | "disconnect",
    integration: IntegrationSummary,
  ) => {
    if (!environmentId) return;
    const targetEnvironmentId = environmentId;
    setBusyIds((current) => new Set(current).add(integration.id));
    setErrors((current) => {
      const rest = { ...current };
      delete rest[integration.id];
      return rest;
    });
    if (kind === "disable" || kind === "disconnect") {
      activeFlowIdsRef.current.delete(integration.id);
      setFlows((current) => {
        const next = new Map(current);
        next.delete(integration.id);
        return next;
      });
      setConnectionAttentionState((current) =>
        clearOwnedConnectionAttention(current, integration.id),
      );
    }
    return await (async () => {
      try {
        if (kind === "connect") {
          const flow = unwrap(
            await connectCommand({
              environmentId: targetEnvironmentId,
              input: { id: integration.id, ...serviceEnvironmentInput(integration) },
            }),
          );
          if (environmentIdRef.current !== targetEnvironmentId) return;
          activeFlowIdsRef.current.set(integration.id, flow.flowId);
          if (flow.kind === "connected") {
            activeFlowIdsRef.current.delete(integration.id);
            setFlows((current) => {
              const next = new Map(current);
              next.delete(integration.id);
              return next;
            });
            setConnectionAttentionState((current) =>
              clearOwnedConnectionAttention(current, integration.id),
            );
            await load();
          } else {
            setFlows((current) =>
              new Map(current).set(
                integration.id,
                integrationConnectResultNeedsPolling(flow) ? scheduleIntegrationFlow(flow) : flow,
              ),
            );
          }
        } else {
          const command =
            kind === "enable" && !integration.installed
              ? installCommand({
                  environmentId: targetEnvironmentId,
                  input: { id: integration.id },
                })
              : kind === "enable" || kind === "disable"
                ? enabledCommand({
                    environmentId: targetEnvironmentId,
                    input: { id: integration.id, enabled: kind === "enable" },
                  })
                : disconnectCommand({
                    environmentId: targetEnvironmentId,
                    input: { id: integration.id, ...serviceEnvironmentInput(integration) },
                  });
          const result = unwrap(await command);
          if (environmentIdRef.current !== targetEnvironmentId) return;
          applyData(result);
          window.dispatchEvent(new Event("getting-started:connections-changed"));
          // First-time installation is also represented by the "enable" action kind above.
          if (kind === "enable") {
            const updated = result.integrations.find(({ id }) => id === integration.id);
            if (updated && integrationNeedsConnectionAction(updated)) {
              connectionAttentionSequenceRef.current += 1;
              setConnectionAttentionState({
                attention: {
                  id: integration.id,
                  request: connectionAttentionSequenceRef.current,
                },
                announcement: `Action required: Connect ${updated.name}`,
              });
            } else {
              setConnectionAttentionState((current) =>
                clearOwnedConnectionAttention(current, integration.id),
              );
            }
          }
        }
      } catch (cause) {
        if (environmentIdRef.current !== targetEnvironmentId) return;
        setErrors((current) => ({ ...current, [integration.id]: errorMessage(cause) }));
      }
    })().finally(async () => {
      if (environmentIdRef.current === targetEnvironmentId) {
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(integration.id);
          return next;
        });
      }
    });
  };

  const submitApiKey = async (integration: IntegrationSummary, flowId: string, value: string) => {
    if (!environmentId) return;
    const targetEnvironmentId = environmentId;
    setBusyIds((current) => new Set(current).add(integration.id));
    setErrors((current) => {
      const rest = { ...current };
      delete rest[integration.id];
      return rest;
    });
    return await (async () => {
      try {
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
        if (environmentIdRef.current !== targetEnvironmentId) return;
        requireConfirmedApiKey(result, flowId);
        activeFlowIdsRef.current.delete(integration.id);
        setFlows((current) => {
          if (current.get(integration.id)?.flowId !== flowId) return current;
          const next = new Map(current);
          next.delete(integration.id);
          return next;
        });
        setConnectionAttentionState((current) =>
          clearOwnedConnectionAttention(current, integration.id),
        );
        await load();
      } catch (cause) {
        if (environmentIdRef.current !== targetEnvironmentId) return;
        setErrors((current) => ({ ...current, [integration.id]: errorMessage(cause) }));
      }
    })().finally(async () => {
      if (environmentIdRef.current === targetEnvironmentId) {
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(integration.id);
          return next;
        });
      }
    });
  };

  const setCapabilityEnabled = async (
    integration: IntegrationSummary,
    capability: string,
    enabled: boolean,
  ) => {
    if (!environmentId) return;
    const targetEnvironmentId = environmentId;
    setBusyIds((current) => new Set(current).add(integration.id));
    setErrors((current) => {
      const rest = { ...current };
      delete rest[integration.id];
      return rest;
    });
    return await (async () => {
      try {
        const result = unwrap(
          await capabilityEnabledCommand({
            environmentId: targetEnvironmentId,
            input: { id: integration.id, capability, enabled },
          }),
        );
        if (environmentIdRef.current !== targetEnvironmentId) return;
        applyData(result);
        window.dispatchEvent(new Event("getting-started:connections-changed"));
        const updated = result.integrations.find(({ id }) => id === integration.id);
        const updatedCapability = updated?.capabilities.find(({ id }) => id === capability);
        setConnectionAttentionState((current) =>
          reconcileConnectionAttentionForIntegration(current, integration.id, updated),
        );
        if (
          enabled &&
          updated?.requiresConnection &&
          updatedCapability?.enabled &&
          !updatedCapability.granted
        ) {
          const flow = unwrap(
            await connectCommand({
              environmentId: targetEnvironmentId,
              input: { id: integration.id, ...serviceEnvironmentInput(integration) },
            }),
          );
          if (environmentIdRef.current !== targetEnvironmentId) return;
          activeFlowIdsRef.current.set(integration.id, flow.flowId);
          if (flow.kind === "connected") {
            activeFlowIdsRef.current.delete(integration.id);
            setConnectionAttentionState((current) =>
              clearOwnedConnectionAttention(current, integration.id),
            );
            await load();
          } else {
            setFlows((current) =>
              new Map(current).set(
                integration.id,
                integrationConnectResultNeedsPolling(flow) ? scheduleIntegrationFlow(flow) : flow,
              ),
            );
          }
        }
      } catch (cause) {
        if (environmentIdRef.current !== targetEnvironmentId) return;
        setErrors((current) => ({ ...current, [integration.id]: errorMessage(cause) }));
      }
    })().finally(async () => {
      if (environmentIdRef.current === targetEnvironmentId) {
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(integration.id);
          return next;
        });
      }
    });
  };

  const setServiceEnvironment = async (
    integration: IntegrationSummary,
    serviceEnvironment: string,
  ) => {
    if (!environmentId) return;
    const targetEnvironmentId = environmentId;
    setBusyIds((current) => new Set(current).add(integration.id));
    setErrors((current) => {
      const rest = { ...current };
      delete rest[integration.id];
      return rest;
    });
    // Results from list requests already in flight describe the old selection.
    dataGenerationRef.current += 1;
    // A pending sign-in belongs to the environment it started in.
    activeFlowIdsRef.current.delete(integration.id);
    setFlows((current) => {
      const next = new Map(current);
      next.delete(integration.id);
      return next;
    });
    return await (async () => {
      try {
        const result = unwrap(
          await serviceEnvironmentCommand({
            environmentId: targetEnvironmentId,
            input: { id: integration.id, serviceEnvironment },
          }),
        );
        if (environmentIdRef.current !== targetEnvironmentId) return;
        applyData(result);
        window.dispatchEvent(new Event("getting-started:connections-changed"));
        const updated = result.integrations.find(({ id }) => id === integration.id);
        setConnectionAttentionState((current) =>
          reconcileConnectionAttentionForIntegration(current, integration.id, updated),
        );
      } catch (cause) {
        if (environmentIdRef.current !== targetEnvironmentId) return;
        setErrors((current) => ({ ...current, [integration.id]: errorMessage(cause) }));
        await load();
      }
    })().finally(() => {
      if (environmentIdRef.current === targetEnvironmentId) {
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(integration.id);
          return next;
        });
      }
    });
  };

  return (
    <SettingsPageContainer>
      <GettingStartedContextHint chapters={["connect", "connected-work"]} />
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {connectionAnnouncement}
      </p>
      {[...flows].map(([id, flow]) =>
        flow.kind === "device_code" || flow.kind === "authorization_url" ? (
          <IntegrationFlowPoller key={`${id}:${flow.flowId}`} id={id} flow={flow} poll={pollFlow} />
        ) : null,
      )}
      <div className="space-y-1">
        <h1 className="text-lg font-semibold">Plugins</h1>
        <p className="text-xs text-muted-foreground">
          Turn plugins on or off, then choose the abilities they can use under Access.
          Connected-service credentials remain on this server. Changes reconcile before the next
          idle turn; disabling access revokes its tools immediately.
        </p>
      </div>
      {Object.keys(errors).length > 0 ? (
        <div
          className="rounded-xl border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive"
          role="alert"
        >
          {Object.entries(errors).map(([owner, message]) => (
            <p key={owner}>{message}</p>
          ))}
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
        {data.integrations.length ? (
          data.integrations
            .toSorted((left, right) =>
              left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
            )
            .map((integration) => (
              <IntegrationCard
                key={integration.id}
                integration={integration}
                busy={busyIds.has(integration.id)}
                flow={flows.get(integration.id) ?? null}
                onAction={action}
                onApiKeySubmit={submitApiKey}
                onCapabilityEnabled={setCapabilityEnabled}
                onServiceEnvironment={setServiceEnvironment}
                {...(connectionAttention?.id === integration.id
                  ? { connectionAttentionRequest: connectionAttention.request }
                  : {})}
              />
            ))
        ) : (
          <p className="p-6 text-center text-xs text-muted-foreground">
            No plugins are included in this Harness build.
          </p>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
