import type { IntegrationSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { accessSummary, integrationNeedsConnectionAction, pluginStatus } from "./pluginStatus";

type Capability = IntegrationSummary["capabilities"][number];

const capability = (id: string, overrides: Partial<Capability> = {}): Capability => ({
  id,
  displayName: id,
  description: `${id} access`,
  access: "default",
  enabled: true,
  granted: true,
  available: true,
  ...overrides,
});

const plugin = (overrides: Partial<IntegrationSummary> = {}): IntegrationSummary => ({
  id: "microsoft-365",
  name: "Microsoft 365",
  description: "Mail and calendars.",
  version: "1.0.0",
  apiVersion: "tritonai.harness/v2",
  installed: true,
  enabled: true,
  requiresConnection: true,
  connectionState: "connected",
  accountLabel: "person@ucsd.edu",
  statusMessage: null,
  capabilities: [capability("mail.read"), capability("mail.draft", { access: "opt-in" })],
  tools: [
    {
      name: "mail.search",
      displayName: "Search mail",
      description: "Search mail.",
      capabilities: ["mail.read"],
      effect: "read",
      available: true,
    },
    {
      name: "mail.draft.create",
      displayName: "Create draft",
      description: "Create a draft.",
      capabilities: ["mail.draft"],
      effect: "write",
      available: true,
    },
  ],
  skills: [],
  ...overrides,
});

const environments = [
  { id: "production", displayName: "Prod", description: "n8n.ucsd.edu", selected: false },
  { id: "development", displayName: "Dev", description: "n8n-dev.ucsd.edu", selected: true },
];

describe("pluginStatus", () => {
  it.each([
    {
      name: "an off plugin offers one press to turn on and sign in",
      input: plugin({ enabled: false, connectionState: "not_connected" }),
      expected: { tone: "off", action: "connect" },
    },
    {
      name: "an off plugin that kept its sign-in only needs its switch",
      input: plugin({ enabled: false }),
      expected: { tone: "off", action: null },
    },
    {
      name: "a plugin without a service needs only its switch",
      input: plugin({ installed: false, enabled: false, requiresConnection: false }),
      expected: { tone: "off", action: null },
    },
    {
      name: "not signed in names the selected environment",
      input: plugin({ connectionState: "not_connected", serviceEnvironments: environments }),
      expected: {
        tone: "attention",
        label: "Not signed in to Dev",
        detail: "n8n-dev.ucsd.edu",
        action: "connect",
      },
    },
    {
      name: "a sign-in this page lost track of can be started again",
      input: plugin({ connectionState: "connecting" }),
      expected: { tone: "attention", action: "connect" },
    },
    {
      name: "a broken sign-in shows the service's reason and offers to sign in again",
      input: plugin({ connectionState: "error", statusMessage: "The token was revoked." }),
      expected: { tone: "problem", detail: "The token was revoked.", action: "reconnect" },
    },
    {
      name: "a broken sign-in keeps its reason even with no ability turned on",
      input: plugin({
        connectionState: "error",
        statusMessage: "The token was revoked.",
        capabilities: [capability("mail.read", { enabled: false })],
      }),
      expected: { tone: "problem", detail: "The token was revoked.", action: "reconnect" },
    },
    {
      name: "a change ability turned on after sign-in waits for approval",
      input: plugin({
        capabilities: [
          capability("mail.read"),
          capability("mail.draft", { access: "opt-in", granted: false, available: false }),
        ],
      }),
      expected: {
        tone: "attention",
        label: "Waiting for your approval",
        detail: "Sign in again to allow: mail.draft.",
        action: "approve",
      },
    },
    {
      name: "an ability declined at the service's own sign-in is a choice, not a fault",
      input: plugin({
        capabilities: [
          capability("read", { access: "authorization" }),
          capability("write", { access: "authorization", granted: false, available: false }),
        ],
      }),
      expected: { tone: "ready", label: "Connected", action: null },
    },
    {
      name: "a granted ability that still gives no tools is a problem",
      input: plugin({ capabilities: [capability("mail.read", { available: false })] }),
      expected: { tone: "problem", detail: "Unavailable: mail.read.", action: "reconnect" },
    },
    {
      name: "connected shows the account",
      input: plugin(),
      expected: { tone: "ready", label: "Connected", detail: "person@ucsd.edu", action: null },
    },
    {
      name: "a failed sign-in keeps the service's reason",
      input: plugin({ connectionState: "not_connected", statusMessage: "Consent was denied." }),
      expected: { tone: "attention", detail: "Consent was denied.", action: "connect" },
    },
    {
      name: "a plugin that asks for no service access is ready",
      input: plugin({ requiresConnection: false, capabilities: [], accountLabel: null }),
      expected: { tone: "ready", label: "Ready", action: null },
    },
    {
      name: "declining every ability at the service's sign-in offers a new sign-in",
      input: plugin({
        capabilities: [
          capability("read", { access: "authorization", enabled: false, granted: false }),
          capability("write", { access: "authorization", enabled: false, granted: false }),
        ],
      }),
      expected: { tone: "attention", label: "Nothing allowed at sign-in", action: "reconnect" },
    },
    {
      name: "abilities still selected but declined at the service's sign-in offer a new sign-in",
      input: plugin({
        capabilities: [
          capability("read", { access: "authorization", granted: false, available: false }),
          capability("write", { access: "opt-in", enabled: false, granted: false }),
        ],
      }),
      expected: { tone: "attention", label: "Nothing allowed at sign-in", action: "reconnect" },
    },
    {
      name: "with nothing turned on there is nothing to sign in for",
      input: plugin({
        connectionState: "not_connected",
        capabilities: [capability("mail.read", { enabled: false })],
      }),
      expected: { tone: "attention", label: "No access turned on", action: null },
    },
  ])("$name", ({ input, expected }) => {
    expect(pluginStatus(input)).toMatchObject(expected);
  });

  it("reports sign-in progress ahead of the stored state", () => {
    const notSignedIn = plugin({ connectionState: "not_connected" });
    expect(pluginStatus(notSignedIn, "starting")).toMatchObject({ tone: "pending", action: null });
    expect(pluginStatus(notSignedIn, "waiting")).toMatchObject({
      label: "Finishing sign-in",
      action: null,
    });
    expect(pluginStatus(notSignedIn, "key")).toMatchObject({ label: "Waiting for your API key" });
  });

  it("agrees with onboarding on when a plugin still needs a connection step", () => {
    const awaiting = plugin({
      capabilities: [capability("mail.draft", { access: "opt-in", granted: false })],
    });
    expect(integrationNeedsConnectionAction(awaiting)).toBe(true);
    expect(pluginStatus(awaiting).action).toBe("approve");
    expect(integrationNeedsConnectionAction(plugin())).toBe(false);
  });
});

describe("accessSummary", () => {
  it.each([
    { capabilities: [capability("mail.read")], expected: "Read only" },
    {
      capabilities: [capability("mail.read"), capability("mail.draft", { access: "opt-in" })],
      expected: "Read + 1 change",
    },
    {
      capabilities: [capability("mail.draft", { access: "opt-in" })],
      expected: "1 change",
    },
    {
      capabilities: [capability("mail.read"), capability("mail.draft", { granted: false })],
      expected: "Read only",
    },
    { capabilities: [capability("mail.read", { enabled: false })], expected: "No access" },
    {
      capabilities: [
        capability("read", { access: "authorization", granted: false }),
        capability("mail.draft", { access: "authorization", granted: false }),
      ],
      connectionState: "not_connected" as const,
      expected: "Chosen at sign-in",
    },
    {
      capabilities: [capability("read", { access: "authorization", granted: false })],
      expected: "No access",
    },
  ])("$expected", ({ capabilities, connectionState, expected }) => {
    expect(
      accessSummary(plugin({ capabilities, ...(connectionState && { connectionState }) })),
    ).toBe(expected);
  });
});
