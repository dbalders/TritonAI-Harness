import { act, render as renderUi, fakeTimers, type Screen } from "../../../test/render";
import { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { useIntegrationConnection, type IntegrationConnection } from "./useIntegrationConnection";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  connect: vi.fn(),
  poll: vi.fn(),
  other: vi.fn(),
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    listIntegrations: "list",
    installIntegration: "install",
    setIntegrationEnabled: "enable",
    connectIntegration: "connect",
    pollIntegration: "poll",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (input: unknown) =>
    (command === "list"
      ? mocks.list
      : command === "connect"
        ? mocks.connect
        : command === "poll"
          ? mocks.poll
          : mocks.other)(input),
}));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ shell: { openExternal: async () => {} } }),
}));
vi.mock("../settings/pluginStatus", () => ({ integrationNeedsConnectionAction: () => false }));

const outlook = (connectionState: "not_connected" | "connected") => ({
  id: "microsoft-365",
  installed: true,
  enabled: true,
  requiresConnection: true,
  connectionState,
  accountLabel: null,
  capabilities: [],
  tools: [],
});

const hostedFlow = () => ({
  _tag: "Success",
  value: {
    kind: "authorization_url",
    hosted: true,
    flowId: "hosted.fixture",
    authorizationUrl: "https://broker.example/verify",
    message: "Sign in.",
    expiresAt: "2099-01-01T00:00:00Z",
    intervalSeconds: 1,
  },
});

describe("useIntegrationConnection", () => {
  it.each(["switch", "unmount", "late start"] as const)(
    "retires the original hosted flow on %s without resuming it on return",
    async (action) => {
      await using fixture = await setupTest();
      const start = Promise.withResolvers<ReturnType<typeof hostedFlow>>();
      mocks.connect.mockReturnValueOnce(start.promise);
      await fixture.render("local");
      if (action !== "late start") start.resolve(hostedFlow());
      let pending: Promise<void> | undefined;
      await act(async () => {
        pending = fixture.latest?.connect();
      });
      if (action === "switch") await fixture.render("remote");
      else await act(async () => fixture.renderSubject(null));
      await act(async () => {
        start.resolve(hostedFlow());
        await pending;
      });
      await fixture.render("local");
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(mocks.poll).toHaveBeenCalledExactlyOnceWith({
        environmentId: "local",
        input: { id: "microsoft-365", flowId: "hosted.fixture", cancel: true },
      });
      expect(fixture.latest?.status).toBe("ready");
    },
  );

  it("keeps a single hosted poll alive when focus refreshes the tour", async () => {
    await using fixture = await setupTest();
    mocks.connect.mockResolvedValueOnce(hostedFlow());
    let finish: (value: unknown) => void = () => {};
    mocks.poll.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await fixture.render("local");
    await act(async () => {
      await fixture.latest?.connect();
    });
    await fixture.render("local", "focus");
    expect(fixture.latest?.status).toBe("waiting");
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await fixture.render("local", "focus-again");
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(fixture.latest?.status).toBe("waiting");
    expect(mocks.list).toHaveBeenCalledTimes(3);
    expect(mocks.poll).toHaveBeenCalledTimes(1);
    mocks.list.mockResolvedValueOnce({
      _tag: "Success",
      value: { integrations: [outlook("connected")] },
    });
    await act(async () =>
      finish({
        _tag: "Success",
        value: {
          state: "connected",
          retryAfterSeconds: null,
          message: null,
          integration: outlook("connected"),
        },
      }),
    );
    expect(fixture.latest?.status).toBe("connected");
    expect(fixture.latest?.error).toBeNull();
    await fixture.render("remote");
    expect(mocks.poll).toHaveBeenCalledTimes(1);
  });

  it("keeps usable access when a native poll reports expiry after a focus refresh", async () => {
    await using fixture = await setupTest();
    const poll = Promise.withResolvers<unknown>();
    mocks.poll.mockReturnValueOnce(poll.promise);
    await fixture.render("local");
    await act(async () => {
      await fixture.latest?.connect();
    });
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    mocks.list.mockResolvedValueOnce({
      _tag: "Success",
      value: { integrations: [outlook("connected")] },
    });
    await fixture.render("local", "focus");
    await act(async () =>
      poll.resolve({
        _tag: "Success",
        value: {
          state: "expired",
          message: "Code expired.",
          integration: outlook("not_connected"),
        },
      }),
    );
    expect(fixture.latest?.status).toBe("connected");
    expect(fixture.latest?.error).toBeNull();
    await fixture.render("local", "disconnected-elsewhere");
    expect(fixture.latest?.status).toBe("ready");
    expect(fixture.latest?.error).toBeNull();
  });

  it("reads the current environment after a delayed hosted success races a focus refresh", async () => {
    await using fixture = await setupTest();
    const account = (selected: string, connected: boolean) => ({
      ...outlook(connected ? "connected" : "not_connected"),
      accountLabel: selected,
      serviceEnvironments: ["prod", "dev"].map((id) => ({ id, selected: id === selected })),
    });
    const poll = Promise.withResolvers<unknown>();
    mocks.poll.mockReturnValueOnce(poll.promise);
    mocks.connect.mockResolvedValueOnce(hostedFlow());
    mocks.list.mockResolvedValueOnce({
      _tag: "Success",
      value: { integrations: [account("prod", false)] },
    });
    await fixture.render("local");
    await act(async () => {
      await fixture.latest?.connect();
    });
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    mocks.list.mockResolvedValue({
      _tag: "Success",
      value: { integrations: [account("dev", true)] },
    });
    await fixture.render("local", "focus");
    await act(async () =>
      poll.resolve({
        _tag: "Success",
        value: { state: "connected", integration: account("prod", true) },
      }),
    );
    expect(fixture.latest?.integration?.accountLabel).toBe("dev");
    expect(fixture.latest?.status).toBe("connected");
    expect(mocks.list).toHaveBeenCalledTimes(3);
  });

  it("refreshes inventory without confirming a different connection after a lost reply", async () => {
    await using fixture = await setupTest();
    const account = (selected: "prod" | "dev") => ({
      ...outlook(selected === "prod" ? "not_connected" : "connected"),
      serviceEnvironments: ["prod", "dev"].map((id) => ({ id, selected: id === selected })),
    });
    mocks.list.mockResolvedValueOnce({
      _tag: "Success",
      value: { integrations: [account("prod")] },
    });
    await fixture.render("local");
    mocks.connect.mockResolvedValueOnce(hostedFlow());
    mocks.poll.mockRejectedValueOnce(new Error("socket closed")).mockRejectedValueOnce({
      _tag: "IntegrationOperationError",
      code: "invalid_input",
    });
    mocks.list.mockResolvedValueOnce({
      _tag: "Success",
      value: { integrations: [account("dev")] },
    });
    await act(async () => {
      await fixture.latest?.connect();
    });
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(fixture.latest?.status).toBe("waiting");
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(mocks.connect).toHaveBeenCalledWith({
      environmentId: "local",
      input: { id: "microsoft-365", serviceEnvironment: "prod" },
    });
    expect(mocks.poll).toHaveBeenCalledTimes(2);
    expect(fixture.latest?.integration?.connectionState).toBe("connected");
    expect(fixture.latest?.status).toBe("failed");
    expect(fixture.latest?.error).toContain("This sign-in could not be confirmed.");
    mocks.list.mockResolvedValueOnce({
      _tag: "Success",
      value: { integrations: [account("dev")] },
    });
    await fixture.render("local", "focus");
    expect(fixture.latest?.status).toBe("failed");
  });

  it.each(["api_key", "device_code"])(
    "clears an earlier %s error when a fresh inventory confirms usable access",
    async (kind) => {
      await using fixture = await setupTest();
      await fixture.render("local");
      if (kind === "api_key") {
        mocks.connect.mockResolvedValueOnce({
          _tag: "Success",
          value: { kind, flowId: "key", label: "Key", placeholder: null, message: "Enter key" },
        });
      } else {
        mocks.poll.mockResolvedValueOnce({
          _tag: "Success",
          value: {
            state: "expired",
            message: "Code expired.",
            retryAfterSeconds: null,
            integration: outlook("not_connected"),
          },
        });
      }
      await act(async () => {
        await fixture.latest?.connect();
      });
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(fixture.latest?.status).toBe("failed");
      await fixture.render("local", "still-disconnected");
      expect(fixture.latest?.status).toBe("failed");
      mocks.list.mockResolvedValueOnce({
        _tag: "Success",
        value: { integrations: [outlook("connected")] },
      });
      await fixture.render("local", "connected-elsewhere");
      expect(fixture.latest?.status).toBe("connected");
      expect(fixture.latest?.error).toBeNull();
    },
  );

  it("keeps a finished sign-in when an older plugin list answers after it", async () => {
    await using _fixture = await setupTest();

    await _fixture.render("local");
    await act(async () => {
      await _fixture.latest?.connect();
    });
    await _fixture.render("remote");

    // Coming back starts a fresh list that is slower than the resumed sign-in check.
    let answerList: (value: unknown) => void = () => {};
    mocks.list.mockReturnValueOnce(new Promise((resolve) => (answerList = resolve)));
    await _fixture.render("local");
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(_fixture.latest?.status).toBe("connected");

    await act(async () =>
      answerList({ _tag: "Success", value: { integrations: [outlook("not_connected")] } }),
    );
    expect(_fixture.latest?.status).toBe("connected");
  });

  it("keeps a finished sign-in when an earlier attempt's poll answers late", async () => {
    await using _fixture = await setupTest();

    let answerFirstPoll: (value: unknown) => void = () => {};
    mocks.poll.mockReturnValueOnce(new Promise((resolve) => (answerFirstPoll = resolve)));
    await _fixture.render("local");
    await act(async () => {
      await _fixture.latest?.connect();
    });
    await act(async () => vi.advanceTimersByTimeAsync(5_000));

    // Start over, and the new sign-in completes.
    mocks.connect.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        kind: "device_code",
        flowId: "flow-2",
        verificationUri: "https://microsoft.com/devicelogin",
        verificationUriComplete: null,
        userCode: "WXYZ-9876",
        message: "Enter the code",
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        intervalSeconds: 5,
      },
    });
    await act(async () => {
      await _fixture.latest?.connect();
    });
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(_fixture.latest?.status).toBe("connected");

    await act(async () =>
      answerFirstPoll({
        _tag: "Success",
        value: {
          state: "failed",
          retryAfterSeconds: null,
          message: "The old code expired.",
          integration: outlook("not_connected"),
        },
      }),
    );
    expect(_fixture.latest?.status).toBe("connected");
    expect(_fixture.latest?.integration?.connectionState).toBe("connected");
  });
});

async function setupTest() {
  const stack = new AsyncDisposableStack();
  let latest: IntegrationConnection | null = null;
  function Probe({
    environmentId,
    refreshKey,
  }: {
    readonly environmentId: EnvironmentId;
    readonly refreshKey: string;
  }) {
    const connection = useIntegrationConnection("microsoft-365", environmentId, refreshKey);
    useEffect(() => {
      latest = connection;
    });
    return null;
  }

  let container: HTMLElement;
  let screen: Screen | undefined;

  async function renderSubject(node: import("react").ReactNode) {
    if (screen) await screen.rerender(node);
    else {
      screen = stack.use(
        await renderUi(node, {
          router: false /* These subjects use mocked navigation or no routing. */,
        }),
      );
      container = screen.container;
    }
  }
  const render = async (environmentId: string, refreshKey = "") => {
    await act(async () =>
      renderSubject(
        <Probe environmentId={EnvironmentId.make(environmentId)} refreshKey={refreshKey} />,
      ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
  };

  screen = undefined;
  stack.use(fakeTimers());
  vi.clearAllMocks();
  mocks.list.mockResolvedValue({
    _tag: "Success",
    value: { integrations: [outlook("not_connected")] },
  });
  mocks.connect.mockResolvedValue({
    _tag: "Success",
    value: {
      kind: "device_code",
      flowId: "flow-1",
      verificationUri: "https://microsoft.com/devicelogin",
      verificationUriComplete: null,
      userCode: "ABCD-1234",
      message: "Enter the code",
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      intervalSeconds: 5,
    },
  });
  mocks.poll.mockResolvedValue({
    _tag: "Success",
    value: {
      state: "connected",
      retryAfterSeconds: null,
      message: null,
      integration: outlook("connected"),
    },
  });

  stack.defer(async () => {
    vi.useRealTimers();
  });
  return {
    async [Symbol.asyncDispose]() {
      await stack.disposeAsync();
    },
    stack,
    get latest() {
      return latest;
    },
    set latest(value: typeof latest) {
      latest = value;
    },
    Probe,
    get container() {
      return container;
    },
    set container(value: typeof container) {
      container = value;
    },
    get screen() {
      return screen;
    },
    set screen(value: typeof screen) {
      screen = value;
    },
    renderSubject,
    render,
  };
}
