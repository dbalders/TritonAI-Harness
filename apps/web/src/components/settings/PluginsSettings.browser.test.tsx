import type { IntegrationSummary } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PluginsSettingsPanel } from "./PluginsSettings";

const mocks = vi.hoisted(() => ({
  commands: new Map<string, ReturnType<typeof vi.fn>>(),
  openExternal: vi.fn(),
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: new Proxy({}, { get: (_target, name) => String(name) }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => {
    let mock = mocks.commands.get(command);
    if (!mock) {
      mock = vi.fn();
      mocks.commands.set(command, mock);
    }
    return mock;
  },
}));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "local" }));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ shell: { openExternal: mocks.openExternal } }),
}));
vi.mock("../onboarding/GettingStartedContextHint", () => ({
  GettingStartedContextHint: () => null,
}));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingsSection: ({ title, children }: { title: string; children: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
}));

type Capability = IntegrationSummary["capabilities"][number];

const microsoft = (overrides: Partial<IntegrationSummary> = {}): IntegrationSummary => ({
  id: "microsoft-365",
  name: "Microsoft 365",
  description: "Mail and calendars.",
  version: "1.5.0",
  apiVersion: "tritonai.harness/v2",
  installed: true,
  enabled: true,
  requiresConnection: true,
  connectionState: "connected",
  accountLabel: "person@ucsd.edu",
  statusMessage: null,
  capabilities: [
    {
      id: "mail.read",
      displayName: "Read mail",
      description: "Read mail.",
      access: "default",
      enabled: true,
      granted: true,
      available: true,
    },
    {
      id: "mail.draft",
      displayName: "Create mail drafts",
      description: "Create drafts.",
      access: "opt-in",
      enabled: false,
      granted: false,
      available: false,
    },
  ],
  tools: [
    {
      name: "mail.draft.create",
      displayName: "Create draft",
      description: "Create a draft.",
      capabilities: ["mail.draft"],
      effect: "write",
      available: false,
    },
  ],
  skills: [],
  ...overrides,
});

const success = (value: unknown) => ({ _tag: "Success", value });

function setup(integration: IntegrationSummary) {
  mocks.commands.clear();
  mocks.openExternal.mockReset().mockResolvedValue(undefined);
  const command = (name: string) => {
    const mock = vi.fn();
    mocks.commands.set(name, mock);
    return mock;
  };
  const list = command("listIntegrations").mockResolvedValue(
    success({ integrations: [integration] }),
  );
  return {
    list,
    enable: command("setIntegrationEnabled"),
    capability: command("setIntegrationCapabilityEnabled"),
    connect: command("connectIntegration"),
    poll: command("pollIntegration"),
  };
}

describe("PluginsSettingsPanel", () => {
  it("turns an off plugin on, starts sign-in, and opens the code page with one press", async () => {
    const off = microsoft({ enabled: false, connectionState: "not_connected", accountLabel: null });
    const commands = setup(off);
    commands.enable.mockImplementation(async () => {
      const on = success({ integrations: [{ ...off, enabled: true }] });
      commands.list.mockResolvedValue(on);
      return on;
    });
    commands.connect.mockResolvedValue(
      success({
        kind: "device_code",
        flowId: "flow-1",
        verificationUri: "https://login.microsoft.com/device",
        verificationUriComplete: null,
        userCode: "ABCD-1234",
        message: "Enter the code.",
        expiresAt: "2099-01-01T00:00:00Z",
        intervalSeconds: 600,
      }),
    );
    await using screen = await render(<PluginsSettingsPanel />);
    using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();

    await userEvent.click(screen.getByRole("button", { name: "Connect: Microsoft 365" }));

    await expect.element(screen.getByText("ABCD-1234")).toBeVisible();
    expect(commands.enable).toHaveBeenCalledWith({
      environmentId: "local",
      input: { id: "microsoft-365", enabled: true },
    });
    expect(commands.connect).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("ABCD-1234");
    expect(mocks.openExternal).toHaveBeenCalledWith("https://login.microsoft.com/device");
    await expect.element(screen.getByText("Finishing sign-in")).toBeVisible();
  });

  it("cancels a hosted sign-in in the environment that opened the browser", async () => {
    const commands = setup(microsoft({ connectionState: "not_connected", accountLabel: null }));
    const authorizationUrl = "https://broker.example/v1/plugin-auth/verify?requestId=fixture#proof";
    commands.connect.mockResolvedValue(
      success({
        kind: "authorization_url",
        flowId: "hosted.fixture",
        authorizationUrl,
        message: "Sign in through your browser.",
        expiresAt: "2099-01-01T00:00:00Z",
        intervalSeconds: 600,
      }),
    );
    commands.poll.mockResolvedValue(success({ state: "expired" }));
    await using screen = await render(<PluginsSettingsPanel />);
    await userEvent.click(screen.getByRole("button", { name: "Connect: Microsoft 365" }));
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(mocks.openExternal).toHaveBeenCalledWith(authorizationUrl);
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(commands.poll).toHaveBeenCalledWith({
      environmentId: "local",
      input: { id: "microsoft-365", flowId: "hosted.fixture", cancel: true },
    });
    await expect
      .element(screen.getByRole("button", { name: "Connect: Microsoft 365" }))
      .toBeVisible();
  });

  it("does not offer another sign-in while one is in progress", async () => {
    const commands = setup(microsoft());
    commands.connect.mockResolvedValue(
      success({
        kind: "device_code",
        flowId: "flow-1",
        verificationUri: "https://login.microsoft.com/device",
        verificationUriComplete: null,
        userCode: "ABCD-1234",
        message: "Enter the code.",
        expiresAt: "2099-01-01T00:00:00Z",
        intervalSeconds: 600,
      }),
    );
    await using screen = await render(<PluginsSettingsPanel />);

    await userEvent.click(screen.getByRole("button", { name: /^Access & sign-in/ }));
    await userEvent.click(screen.getByRole("button", { name: "Sign in again" }));

    await expect.element(screen.getByText("ABCD-1234")).toBeVisible();
    expect(screen.getByRole("button", { name: "Sign in again" }).query()).toBeNull();
  });

  it("keeps Disconnect reachable on an off plugin that kept its sign-in", async () => {
    setup(microsoft({ enabled: false }));
    await using screen = await render(<PluginsSettingsPanel />);

    await userEvent.click(screen.getByRole("button", { name: /^Access & sign-in/ }));

    await expect
      .element(screen.getByRole("button", { name: "Disconnect Microsoft 365" }))
      .toBeVisible();
  });

  it("records a change ability without starting a sign-in, then offers one approval", async () => {
    const commands = setup(microsoft());
    const awaiting = microsoft({
      capabilities: microsoft().capabilities.map((capability): Capability =>
        capability.id === "mail.draft" ? { ...capability, enabled: true } : capability,
      ),
    });
    commands.capability.mockImplementation(async () => {
      commands.list.mockResolvedValue(success({ integrations: [awaiting] }));
      return success({ integrations: [awaiting] });
    });
    await using screen = await render(<PluginsSettingsPanel />);

    await userEvent.click(screen.getByRole("button", { name: /^Access/ }));
    // The narrow test frame leaves the switch outside the viewport; use the keyboard instead.
    (
      screen
        .getByRole("switch", { name: "Create mail drafts access enabled" })
        .element() as HTMLElement
    ).focus();
    await userEvent.keyboard(" ");

    await vi.waitFor(() =>
      expect(commands.capability).toHaveBeenCalledWith({
        environmentId: "local",
        input: { id: "microsoft-365", capability: "mail.draft", enabled: true },
      }),
    );
    await expect
      .element(screen.getByRole("button", { name: "Sign in to approve: Microsoft 365" }))
      .toBeVisible();
    expect(commands.connect).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });
});
