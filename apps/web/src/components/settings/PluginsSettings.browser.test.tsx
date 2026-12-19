import type { IntegrationSummary } from "@t3tools/contracts";
import { getTranslationsSnapshot, GTProvider } from "gt-react";
import type { ReactNode } from "react";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { initializeI18n } from "../../i18n/initializeI18n";
import { getActiveLocale, setActiveLocale } from "../../i18n/messages";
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
  SettingsSection: ({
    title,
    children,
    headerAction,
  }: {
    title: string;
    children: ReactNode;
    headerAction?: ReactNode;
  }) => (
    <section aria-label={title}>
      {headerAction}
      {children}
    </section>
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
    setEnabled: command("setIntegrationEnabled"),
    capability: command("setIntegrationCapabilityEnabled"),
    connect: command("connectIntegration"),
    poll: command("pollIntegration"),
    disconnect: command("disconnectIntegration"),
    switchEnvironment: command("setIntegrationServiceEnvironment"),
  };
}

describe("PluginsSettingsPanel", () => {
  it("turns an off plugin on, starts sign-in, and opens the code page with one press", async () => {
    const off = microsoft({ enabled: false, connectionState: "not_connected", accountLabel: null });
    const commands = setup(off);
    commands.setEnabled.mockImplementation(async () => {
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
    expect(commands.setEnabled).toHaveBeenCalledWith({
      environmentId: "local",
      input: { id: "microsoft-365", enabled: true },
    });
    expect(commands.connect).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("ABCD-1234");
    expect(mocks.openExternal).toHaveBeenCalledWith("https://login.microsoft.com/device");
    await expect.element(screen.getByText("Finishing sign-in")).toBeVisible();
    await screen.rerender(<div />);
    expect(commands.poll).not.toHaveBeenCalled();
  });

  it("checks for a saved connection when a lost reply puts the next retry at expiry", async () => {
    const commands = setup(microsoft({ connectionState: "not_connected", accountLabel: null }));
    await using screen = await render(<PluginsSettingsPanel />);
    const connect = screen.getByRole("button", { name: "Connect: Microsoft 365" });
    await expect.element(connect).toBeVisible();
    using _clock = fakeTimers();
    commands.connect.mockResolvedValue(
      success({
        kind: "authorization_url",
        hosted: true,
        flowId: "hosted.expiring",
        authorizationUrl: "https://broker.example/verify",
        message: "Sign in through your browser.",
        expiresAt: new Date(Date.now() + 1_500).toISOString(),
        intervalSeconds: 1,
      }),
    );
    commands.poll.mockRejectedValueOnce(new Error("Socket closed."));
    const button = connect.element();
    if (!(button instanceof HTMLButtonElement)) throw new Error("Expected a Connect button.");
    await act(async () => button.click());
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(commands.poll).toHaveBeenCalledTimes(1);
    commands.list.mockResolvedValue(success({ integrations: [microsoft()] }));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(commands.poll).toHaveBeenCalledTimes(1);
    expect(screen.container.textContent).toContain("person@ucsd.edu");
    expect(screen.container.textContent).not.toContain("Microsoft 365 is connected.");
    expect(screen.getByRole("alert").element().textContent).toContain("The sign-in expired.");
  });

  it("refreshes reauthorized access without inferring approval from an existing account", async () => {
    const commands = setup(microsoft());
    commands.connect.mockResolvedValue(
      success({
        kind: "authorization_url",
        hosted: true,
        flowId: "hosted.reauthorize",
        authorizationUrl: "https://broker.example/verify",
        message: "Sign in.",
        expiresAt: "2099-01-01T00:00:00Z",
        intervalSeconds: 1,
      }),
    );
    commands.poll.mockRejectedValueOnce(new Error("Socket closed.")).mockRejectedValueOnce({
      _tag: "IntegrationOperationError",
      code: "invalid_input",
    });
    await using screen = await render(<PluginsSettingsPanel />);
    await userEvent.click(screen.getByRole("button", { name: /^Access & sign-in/ }));
    const button = screen.getByRole("button", { name: "Sign in again" }).element();
    if (!(button instanceof HTMLButtonElement)) throw new Error("Expected a sign-in button.");
    using _clock = fakeTimers();
    await act(async () => button.click());
    const disconnect = screen.getByRole("button", { name: "Disconnect Microsoft 365" }).element();
    if (!(disconnect instanceof HTMLButtonElement))
      throw new Error("Expected a Disconnect button.");
    commands.disconnect.mockRejectedValueOnce(new Error("The selected environment changed."));
    await act(async () => disconnect.click());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(commands.poll).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Cancel" }).query()).not.toBeNull();
    commands.list.mockResolvedValue(
      success({ integrations: [microsoft({ accountLabel: "updated@example.org" })] }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(commands.poll).toHaveBeenCalledTimes(2);
    expect(screen.container.textContent).toContain("updated@example.org");
    expect(screen.container.textContent).not.toContain("Microsoft 365 is connected.");
    expect(screen.getByRole("alert").element().textContent).toBe(
      "This sign-in could not be confirmed. Check the connected account and access before trying again.",
    );
  });

  it.each([
    ["disconnect", "button", "Disconnect Microsoft 365 Prod"],
    ["setEnabled", "switch", "Microsoft 365 enabled"],
    ["switchEnvironment", "button", "Dev (Test)"],
    ["capability", "switch", "Create mail drafts access enabled"],
  ] as const)("clears an interrupted poll error after %s succeeds", async (command, role, name) => {
    const integration = microsoft({
      serviceEnvironments: [
        { id: "prod", displayName: "Prod", description: "Production", selected: true },
        { id: "dev", displayName: "Dev", description: "Test", selected: false },
      ],
    });
    const commands = setup(integration);
    commands.connect.mockResolvedValue(
      success({
        kind: "authorization_url",
        hosted: true,
        flowId: "hosted.interrupted",
        authorizationUrl: "https://broker.example/verify",
        message: "Sign in.",
        expiresAt: "2099-01-01T00:00:00Z",
        intervalSeconds: 1,
      }),
    );
    const poll = Promise.withResolvers<unknown>();
    const mutation = Promise.withResolvers<unknown>();
    commands.poll.mockReturnValue(poll.promise);
    commands[command].mockReturnValue(mutation.promise);
    await using screen = await render(<PluginsSettingsPanel />);
    await userEvent.click(screen.getByRole("button", { name: /^Access & sign-in/ }));
    const signIn = screen.getByRole("button", { name: "Sign in again" }).element();
    using _clock = fakeTimers();
    await act(async () => (signIn as HTMLElement).click());
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(commands.poll).toHaveBeenCalledTimes(1);
    const action = screen.getByRole(role, { name }).element();
    await act(async () => (action as HTMLElement).click());
    expect(commands[command]).toHaveBeenCalledTimes(1);

    // The registry interrupts the broker poll before the queued mutation can finish.
    await act(async () =>
      poll.resolve(
        success({ state: "expired", integration, message: "Sign-in is no longer active." }),
      ),
    );
    const updated =
      command === "setEnabled"
        ? microsoft({ enabled: false })
        : command === "capability"
          ? integration
          : microsoft({ connectionState: "not_connected", accountLabel: null });
    await act(async () => mutation.resolve(success({ integrations: [updated] })));
    expect(screen.getByRole("alert").query()).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel" }).query()).toBeNull();
  });

  it.each(["poll", "cancel"])(
    "recovers the new account when another plugin changes during %s recovery",
    async (action) => {
      const original = microsoft({ connectionState: "not_connected", accountLabel: null });
      const other = microsoft({ id: "calendar", name: "Calendar" });
      const commands = setup(original);
      commands.list.mockResolvedValue(success({ integrations: [original, other] }));
      commands.connect.mockResolvedValue(
        success({
          kind: "authorization_url",
          hosted: true,
          flowId: "hosted.refresh",
          authorizationUrl: "https://broker.example/verify",
          message: "Sign in.",
          expiresAt: "2099-01-01T00:00:00Z",
          intervalSeconds: 1,
        }),
      );
      commands.poll.mockRejectedValueOnce(new Error("Lost reply.")).mockRejectedValueOnce({
        _tag: "IntegrationOperationError",
        code: "invalid_input",
      });
      await using screen = await render(<PluginsSettingsPanel />);
      await expect
        .element(screen.getByRole("button", { name: "Connect: Microsoft 365" }))
        .toBeVisible();
      using _clock = fakeTimers();
      const connect = screen.getByRole("button", { name: "Connect: Microsoft 365" }).element();
      await act(async () => (connect as HTMLElement).click());
      const inventory = Promise.withResolvers<unknown>();
      commands.list.mockReturnValueOnce(inventory.promise);
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      if (action === "cancel") {
        const cancel = screen.getByRole("button", { name: "Cancel" }).element();
        await act(async () => (cancel as HTMLElement).click());
      }
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(commands.list).toHaveBeenCalledTimes(2);
      const disabled = { ...other, enabled: false };
      commands.setEnabled.mockResolvedValue(success({ integrations: [original, disabled] }));
      const toggle = screen.getByRole("switch", { name: "Calendar enabled" }).element();
      await act(async () => (toggle as HTMLElement).click());
      const recovered = microsoft({ accountLabel: "updated@example.org" });
      commands.list.mockResolvedValue(success({ integrations: [recovered, disabled] }));
      await act(async () => inventory.resolve(success({ integrations: [recovered, other] })));
      expect(screen.container.textContent).toContain("updated@example.org");
      expect(screen.getByRole("alert").element().textContent).toContain(
        action === "cancel"
          ? "Cancellation could not be confirmed."
          : "This sign-in could not be confirmed.",
      );
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(screen.container.textContent).not.toContain("Microsoft 365 is connected.");
    },
  );

  it("reports uncertain cancellation when the grant won the race with Cancel", async () => {
    const commands = setup(microsoft({ connectionState: "not_connected", accountLabel: null }));
    commands.connect.mockResolvedValue(
      success({
        kind: "authorization_url",
        hosted: true,
        flowId: "hosted.delayed",
        authorizationUrl: "https://broker.example/verify",
        message: "Sign in.",
        expiresAt: "2099-01-01T00:00:00Z",
        intervalSeconds: 1,
      }),
    );
    const poll = Promise.withResolvers<unknown>();
    commands.poll.mockReturnValueOnce(poll.promise).mockRejectedValueOnce({
      _tag: "IntegrationOperationError",
      code: "invalid_input",
    });
    await using screen = await render(<PluginsSettingsPanel />);
    await expect
      .element(screen.getByRole("button", { name: "Connect: Microsoft 365" }))
      .toBeVisible();
    using _clock = fakeTimers();
    const connect = screen.getByRole("button", { name: "Connect: Microsoft 365" }).element();
    await act(async () => (connect as HTMLElement).click());
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    commands.list.mockResolvedValue(success({ integrations: [microsoft()] }));
    const cancel = screen.getByRole("button", { name: "Cancel" }).element();
    await act(async () => (cancel as HTMLElement).click());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await act(async () => poll.resolve(success({ state: "connected", integration: microsoft() })));
    expect(screen.container.textContent).toContain("person@ucsd.edu");
    expect(screen.container.textContent).toContain("Cancellation could not be confirmed.");
    expect(screen.container.textContent).not.toContain("Microsoft 365 is connected.");
    expect(screen.getByRole("button", { name: "Cancel" }).query()).toBeNull();
  });

  it.each(["fresh", "offline"])("keeps newer access after one hosted poll (%s)", async (state) => {
    const commands = setup(microsoft({ connectionState: "not_connected", accountLabel: null }));
    commands.connect.mockResolvedValue(
      success({
        kind: "authorization_url",
        hosted: true,
        flowId: "hosted.once",
        authorizationUrl: "https://broker.example/verify",
        message: "Sign in through your browser.",
        expiresAt: "2099-01-01T00:00:00Z",
        intervalSeconds: 1,
      }),
    );
    let complete: (value: unknown) => void = () => {};
    commands.poll.mockReturnValue(new Promise((resolve) => (complete = resolve)));
    await using screen = await render(<PluginsSettingsPanel />);
    await expect
      .element(screen.getByRole("button", { name: "Connect: Microsoft 365" }))
      .toBeVisible();
    using _clock = fakeTimers();
    const button = screen.getByRole("button", { name: "Connect: Microsoft 365" }).element();
    if (!(button instanceof HTMLButtonElement)) throw new Error("Expected a Connect button.");
    await act(async () => button.click());
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(commands.poll).toHaveBeenCalledTimes(1);

    const duplicate = vi
      .fn()
      .mockResolvedValue(
        success({ state: "expired", integration: microsoft(), message: "Already redeemed." }),
      );
    mocks.commands.set("pollIntegration", duplicate);
    const dev = microsoft({
      accountLabel: "dev@ucsd.edu",
      serviceEnvironments: [
        { id: "prod", displayName: "Prod", description: "Production", selected: false },
        { id: "dev", displayName: "Dev", description: "Test", selected: true },
      ],
    });
    commands.list.mockResolvedValueOnce(success({ integrations: [dev] }));
    if (state === "fresh") {
      commands.list.mockResolvedValueOnce(
        success({ integrations: [{ ...dev, accountLabel: "new@ucsd.edu" }] }),
      );
    } else {
      commands.list.mockRejectedValueOnce(new Error("Offline"));
    }
    const refresh = screen.getByRole("button", { name: "Refresh plugins" }).element();
    if (!(refresh instanceof HTMLButtonElement)) throw new Error("Expected a refresh button.");
    await act(async () => refresh.click());
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(commands.poll).toHaveBeenCalledTimes(1);
    expect(duplicate).not.toHaveBeenCalled();
    await act(async () => complete(success({ state: "connected", integration: microsoft() })));
    if (state === "fresh")
      expect(screen.container.textContent).toContain("Microsoft 365 is connected.");
    expect(screen.container.textContent).toContain(
      state === "fresh" ? "new@ucsd.edu" : "dev@ucsd.edu",
    );
    expect(screen.container.textContent).not.toContain("person@ucsd.edu");
    expect(screen.container.textContent).not.toContain("Already redeemed.");
    expect(commands.list).toHaveBeenCalledTimes(3);
  });

  it("cancels a hosted sign-in in the environment that opened the browser", async () => {
    const commands = setup(microsoft({ connectionState: "not_connected", accountLabel: null }));
    const authorizationUrl = "https://broker.example/v1/plugin-auth/verify?requestId=fixture#proof";
    commands.connect.mockResolvedValue(
      success({
        kind: "authorization_url",
        hosted: true,
        flowId: "hosted.fixture",
        authorizationUrl,
        message: "Sign in through your browser.",
        expiresAt: "2099-01-01T00:00:00Z",
        intervalSeconds: 600,
      }),
    );
    commands.poll
      .mockRejectedValueOnce(new Error("Socket closed."))
      .mockResolvedValue(success({ state: "expired" }));
    const previousLocale = getActiveLocale();
    initializeI18n(() => {});
    onTestFinished(() => {
      initializeI18n(() => {});
      setActiveLocale(previousLocale);
    });
    const translations = await getTranslationsSnapshot("es");
    setActiveLocale("es");
    await using screen = await render(
      <GTProvider locale="es" translations={translations}>
        <PluginsSettingsPanel />
      </GTProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Connect: Microsoft 365" }));
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
    await expect.element(screen.getByText("Abrir la página de inicio de sesión")).toBeVisible();
    expect(mocks.openExternal).toHaveBeenCalledWith(authorizationUrl);
    const cancel = screen.getByRole("button", { name: "Cancel" }).element();
    if (!(cancel instanceof HTMLButtonElement)) throw new Error("Expected a Cancel button.");
    using _clock = fakeTimers();
    await act(async () => cancel.click());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole("alert").element().textContent).toContain(
      "No se pudo confirmar la cancelación. Reintentando…",
    );
    expect(screen.container.textContent).toContain("Cancelando el inicio de sesión…");
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    const request = {
      environmentId: "local",
      input: { id: "microsoft-365", flowId: "hosted.fixture", cancel: true },
    };
    expect(commands.poll.mock.calls).toEqual([[request], [request]]);
    await expect
      .element(screen.getByRole("button", { name: "Connect: Microsoft 365" }))
      .toBeVisible();
  });

  it("retires an open hosted flow when Settings unmounts", async () => {
    const commands = setup(microsoft({ connectionState: "not_connected", accountLabel: null }));
    commands.connect.mockResolvedValue(
      success({
        kind: "authorization_url",
        hosted: true,
        flowId: "hosted.unmount",
        authorizationUrl: "https://broker.example/verify",
        message: "Sign in.",
        expiresAt: "2099-01-01T00:00:00Z",
        intervalSeconds: 600,
      }),
    );
    commands.poll.mockResolvedValue(success({ state: "expired" }));
    await using screen = await render(<PluginsSettingsPanel />);
    await userEvent.click(screen.getByRole("button", { name: "Connect: Microsoft 365" }));
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
    await screen.rerender(<div />);
    expect(commands.poll).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { id: "microsoft-365", flowId: "hosted.unmount", cancel: true },
    });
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
