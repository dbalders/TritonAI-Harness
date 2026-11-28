import type { IntegrationSummary } from "@t3tools/contracts";

type Capability = IntegrationSummary["capabilities"][number];

export type PluginTone = "off" | "ready" | "attention" | "problem" | "pending";

/** The one thing a plugin's row offers next. `null` means the row needs nothing from the person. */
export type PluginNextAction = "connect" | "reconnect" | "approve" | null;

export interface PluginStatus {
  readonly tone: PluginTone;
  readonly label: string;
  /** A second line worth reading at a glance: the account, or what went wrong. */
  readonly detail: string | null;
  readonly action: PluginNextAction;
}

export function selectedServiceEnvironment(integration: IntegrationSummary) {
  return integration.serviceEnvironments?.find(({ selected }) => selected) ?? null;
}

/** Enabled abilities still waiting for the person to approve them at the service's sign-in. */
function capabilitiesAwaitingApproval(integration: IntegrationSummary): Capability[] {
  return integration.capabilities.filter(
    ({ enabled, granted, access }) => enabled && !granted && access !== "authorization",
  );
}

export function integrationNeedsConnectionAction(integration: IntegrationSummary): boolean {
  return (
    integration.installed &&
    integration.enabled &&
    integration.requiresConnection &&
    integration.capabilities.some(({ enabled }) => enabled) &&
    (integration.connectionState === "not_connected" ||
      integration.connectionState === "error" ||
      capabilitiesAwaitingApproval(integration).length > 0)
  );
}

export function capabilityUsesWriteTool(
  integration: IntegrationSummary,
  capabilityId: string,
): boolean {
  return integration.tools.some(
    (tool) => tool.effect === "write" && tool.capabilities.includes(capabilityId),
  );
}

/** Abilities the person turned on that still give the agent nothing, excluding ones they declined at sign-in. */
function brokenCapabilities(integration: IntegrationSummary): Capability[] {
  return integration.capabilities.filter(
    (capability) =>
      capability.enabled &&
      !capability.available &&
      (capability.access !== "authorization" || capability.granted),
  );
}

function listNames(capabilities: ReadonlyArray<Capability>): string {
  return capabilities.map(({ displayName }) => displayName).join(", ");
}

function declinedAtSignIn(integration: IntegrationSummary, capability: Capability): boolean {
  return (
    capability.access === "authorization" &&
    !capability.granted &&
    integration.requiresConnection &&
    integration.connectionState === "connected"
  );
}

function capabilityInEffect(integration: IntegrationSummary, capability: Capability): boolean {
  return capability.enabled && !declinedAtSignIn(integration, capability);
}

export type PluginSignInProgress = "none" | "starting" | "waiting" | "key";

export function pluginStatus(
  integration: IntegrationSummary,
  signIn: PluginSignInProgress = "none",
): PluginStatus {
  const environment = selectedServiceEnvironment(integration);
  const onEnvironment = environment ? ` to ${environment.displayName}` : "";
  if (signIn === "starting") {
    return { tone: "pending", label: "Starting sign-in", detail: null, action: null };
  }
  if (signIn === "key") {
    return { tone: "pending", label: "Waiting for your API key", detail: null, action: null };
  }
  if (signIn === "waiting") {
    return { tone: "pending", label: "Finishing sign-in", detail: null, action: null };
  }
  if (!integration.installed || !integration.enabled) {
    return {
      tone: "off",
      label: "Off",
      detail: null,
      // One press turns it on and starts sign-in, the same as onboarding.
      action:
        integration.requiresConnection && integration.connectionState !== "connected"
          ? "connect"
          : null,
    };
  }
  if (
    integration.capabilities.length > 0 &&
    integration.connectionState !== "error" &&
    !integration.capabilities.some((capability) => capabilityInEffect(integration, capability))
  ) {
    // Abilities chosen at the service's sign-in have no switch here; only a new sign-in changes them.
    const chosenAtSignIn =
      integration.requiresConnection &&
      integration.capabilities.some(({ access }) => access === "authorization");
    return chosenAtSignIn
      ? {
          tone: "attention",
          label: "Nothing allowed at sign-in",
          detail: "Sign in again and allow the access you want the agent to use.",
          action: "reconnect",
        }
      : {
          tone: "attention",
          label: "No access turned on",
          detail: "Turn on at least one ability under Access.",
          action: null,
        };
  }
  if (integration.requiresConnection) {
    switch (integration.connectionState) {
      case "connecting":
        // A sign-in started earlier (or in another window) that this page can no longer follow.
        return {
          tone: "attention",
          label: "Sign-in not finished",
          detail: integration.statusMessage,
          action: "connect",
        };
      case "error":
        return {
          tone: "problem",
          label: environment
            ? `Sign-in to ${environment.displayName} stopped working`
            : "Sign-in stopped working",
          detail: integration.statusMessage ?? "Sign in again to keep using it.",
          action: "reconnect",
        };
      case "not_connected":
        return {
          tone: "attention",
          label: `Not signed in${onEnvironment}`,
          // A failed sign-in leaves its reason here.
          detail: integration.statusMessage ?? environment?.description ?? null,
          action: "connect",
        };
      case "connected":
        break;
    }
    const awaiting = capabilitiesAwaitingApproval(integration);
    if (awaiting.length > 0) {
      return {
        tone: "attention",
        label: "Waiting for your approval",
        detail: `Sign in again to allow: ${listNames(awaiting)}.`,
        action: "approve",
      };
    }
  }
  const broken = brokenCapabilities(integration);
  if (broken.length > 0) {
    return {
      tone: "problem",
      label: "Some access isn't working",
      detail: integration.statusMessage ?? `Unavailable: ${listNames(broken)}.`,
      action: integration.requiresConnection ? "reconnect" : null,
    };
  }
  return {
    tone: "ready",
    label: integration.requiresConnection ? `Connected${onEnvironment}` : "Ready",
    detail: integration.accountLabel ?? integration.statusMessage,
    action: null,
  };
}

/** "Read only", "Read + 2 changes", "1 change", "Chosen at sign-in", or "No access". */
export function accessSummary(integration: IntegrationSummary): string {
  let reads = 0;
  let writes = 0;
  for (const capability of integration.capabilities) {
    if (!capability.enabled) continue;
    // Declined at the service's sign-in, or still waiting for approval: not in effect yet.
    if (capability.access === "authorization" && !capability.granted) continue;
    if (
      !capability.granted &&
      integration.requiresConnection &&
      integration.connectionState === "connected"
    ) {
      continue;
    }
    if (capabilityUsesWriteTool(integration, capability.id)) writes += 1;
    else reads += 1;
  }
  if (reads === 0 && writes === 0) {
    return integration.capabilities.some(
      (capability) =>
        capability.access === "authorization" && capabilityInEffect(integration, capability),
    )
      ? "Chosen at sign-in"
      : "No access";
  }
  if (writes === 0) return "Read only";
  const changes = `${writes} ${writes === 1 ? "change" : "changes"}`;
  return reads === 0 ? changes : `Read + ${changes}`;
}
