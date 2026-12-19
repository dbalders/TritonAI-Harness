import { assert, describe, it } from "@effect/vitest";
import { LIVE_STEP_KEYS, type LiveStepKey } from "@t3tools/contracts";
import * as Sdk from "@trycua/cua-driver";
import type {
  ActionResult,
  ActionTarget,
  AppInfo,
  ToolResult,
  WindowElement,
  WindowStateOutput,
} from "@trycua/cua-driver";

import {
  findApp,
  LIVE_MAC_KEYS,
  type LiveMacClient,
  makeLiveMacActor,
  makeLiveMacReads,
} from "./liveMacActor.ts";

const MAIL = { pid: 300, windowId: 71n };
const NOTES = { pid: 410, windowId: 82n };

const toolResult = (overrides: Partial<ToolResult> = {}): ToolResult => ({
  text: "",
  images: [],
  isError: false,
  degraded: false,
  rawJson: "{}",
  ...overrides,
});

const actionResult = (overrides: Partial<ActionResult> = {}): ActionResult => ({
  effect: Sdk.ActionEffect.Confirmed,
  route: Sdk.ActionRoute.Accessibility,
  ...overrides,
});

const element = (index: number, elementToken: string | undefined): WindowElement => ({
  elementIndex: BigInt(index),
  role: "AXButton",
  depth: 1,
  ...(elementToken === undefined ? {} : { elementToken }),
});

const read = (
  window: { readonly pid: number; readonly windowId: bigint },
  elements: ReadonlyArray<WindowElement> | undefined,
  overrides: Partial<WindowStateOutput> = {},
): WindowStateOutput => ({
  ...window,
  images: [],
  ...(elements === undefined ? {} : { elements: [...elements] }),
  ...overrides,
});

const app = (overrides: Partial<AppInfo> & { readonly name: string }): AppInfo => ({
  pid: 0,
  running: false,
  active: false,
  ...overrides,
});

const plainTarget = (target: ActionTarget | undefined) =>
  target === undefined ? undefined : { tag: target.tag, inner: { ...target.inner } };

type Call = { readonly method: string; readonly input: unknown };

/** Records every driver call in order. `answers` replaces what a method resolves with. */
const makeFake = (
  answers: {
    readonly click?: () => Promise<ActionResult>;
    readonly tool?: (name: string) => Promise<ToolResult>;
    readonly key?: () => Promise<ToolResult>;
    readonly scroll?: () => Promise<ToolResult>;
    readonly apps?: () => Promise<ReadonlyArray<AppInfo>>;
    readonly view?: () => Promise<WindowStateOutput>;
  } = {},
) => {
  const calls: Array<Call> = [];
  const client: LiveMacClient = {
    click: (input) => {
      calls.push({
        method: "click",
        input: {
          target: plainTarget(input.target),
          position: { tag: input.position.tag, inner: { ...input.position.inner } },
          deliveryMode: input.deliveryMode,
        },
      });
      return (answers.click ?? (async () => actionResult()))();
    },
    pressKey: (input) => {
      calls.push({ method: "pressKey", input: { ...input, target: plainTarget(input.target) } });
      return (answers.key ?? (async () => toolResult()))();
    },
    hotkey: (input) => {
      calls.push({ method: "hotkey", input: { ...input, target: plainTarget(input.target) } });
      return (answers.key ?? (async () => toolResult()))();
    },
    scroll: (input) => {
      calls.push({ method: "scroll", input: { ...input, target: plainTarget(input.target) } });
      return (answers.scroll ?? (async () => toolResult()))();
    },
    listApps: async (input) => {
      calls.push({ method: "listApps", input });
      return { apps: [...(await (answers.apps ?? (async () => []))())] };
    },
    getWindowState: (input) => {
      calls.push({ method: "getWindowState", input });
      return (
        answers.view ??
        (async () => read(input, undefined, { screenshotWidth: 1_200, screenshotHeight: 800 }))
      )();
    },
    callTool: (name, argumentsJson) => {
      calls.push({ method: `callTool:${name}`, input: JSON.parse(argumentsJson) });
      return (answers.tool ?? (async () => toolResult()))(name);
    },
  };
  const reads = makeLiveMacReads();
  return { calls, reads, actor: makeLiveMacActor(client, { sdk: Sdk, reads }) };
};

const rejection = async (promise: Promise<unknown>): Promise<Error> => {
  const outcome = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  assert.instanceOf(outcome, Error);
  return outcome;
};

const mailWindow = { tag: "Window", inner: { pid: MAIL.pid, windowId: MAIL.windowId } };

describe("pressing a control on macOS", () => {
  it("clicks the control's token from the newest read, in the background", async () => {
    const { actor, calls, reads } = makeFake();
    reads.remember(read(MAIL, [element(0, "s0000000a:0"), element(4, "s0000000a:4")]));

    await actor.press({ ...MAIL, elementIndex: 4 });

    assert.deepEqual(calls, [
      {
        method: "click",
        input: {
          target: mailWindow,
          position: { tag: "Element", inner: { elementToken: "s0000000a:4" } },
          deliveryMode: Sdk.InputDeliveryMode.Background,
        },
      },
    ]);
  });

  it("uses the token of the read that replaced an earlier one", async () => {
    const { actor, calls, reads } = makeFake();
    reads.remember(read(MAIL, [element(4, "s0000000a:4")]));
    reads.remember(read(NOTES, [element(4, "s0000000b:4")]));
    reads.remember(read(MAIL, [element(4, "s0000000c:4")]));

    await actor.press({ ...MAIL, elementIndex: 4 });
    await actor.press({ ...NOTES, elementIndex: 4 });

    assert.deepEqual(
      calls.map((call) => (call.input as { position: { inner: unknown } }).position.inner),
      [{ elementToken: "s0000000c:4" }, { elementToken: "s0000000b:4" }],
    );
  });

  it("sends nothing for a control that is not in the newest read", async () => {
    const { actor, calls, reads } = makeFake();
    await rejection(actor.press({ ...MAIL, elementIndex: 4 }));

    reads.remember(read(MAIL, [element(4, "s0000000a:4")]));
    reads.remember(read(MAIL, [element(5, "s0000000b:5"), element(6, undefined)]));
    await rejection(actor.press({ ...MAIL, elementIndex: 4 }));
    await rejection(actor.press({ ...MAIL, elementIndex: 6 }));
    await rejection(actor.press({ ...NOTES, elementIndex: 5 }));

    assert.deepEqual(calls, []);
  });

  it("forgets a window's tokens when a read of it brings no full element list", async () => {
    const tokens = [element(4, "s0000000a:4")];
    const withoutElements = makeFake();
    withoutElements.reads.remember(read(MAIL, tokens));
    withoutElements.reads.remember(read(MAIL, undefined));
    await rejection(withoutElements.actor.press({ ...MAIL, elementIndex: 4 }));

    const diff = makeFake();
    diff.reads.remember(read(MAIL, tokens));
    diff.reads.remember(read(MAIL, [element(4, "s0000000b:4")], { since: "s0000000a" }));
    await rejection(diff.actor.press({ ...MAIL, elementIndex: 4 }));

    assert.deepEqual([...withoutElements.calls, ...diff.calls], []);
  });

  it("keeps only the most recently read windows", () => {
    const reads = makeLiveMacReads();
    for (let windowId = 1n; windowId <= 9n; windowId += 1n) {
      reads.remember(read({ pid: 1, windowId }, [element(0, `s0000000${windowId}:0`)]));
    }
    assert.equal(reads.tokenOf({ pid: 1, windowId: 1n, elementIndex: 0 }), undefined);
    assert.equal(reads.tokenOf({ pid: 1, windowId: 2n, elementIndex: 0 }), "s00000002:0");
    assert.equal(reads.tokenOf({ pid: 1, windowId: 9n, elementIndex: 0 }), "s00000009:0");
  });

  it("rejects when the driver refuses the click", async () => {
    const { actor, reads } = makeFake({
      click: async () =>
        actionResult({
          effect: Sdk.ActionEffect.Refused,
          error: { code: "background_unavailable", hint: "The menu would raise the window." },
        }),
    });
    reads.remember(read(MAIL, [element(4, "s0000000a:4")]));

    const error = await rejection(actor.press({ ...MAIL, elementIndex: 4 }));
    assert.equal(
      error.message,
      "Cua Driver could not press that control (background_unavailable): The menu would raise the window.",
    );
  });

  it("resolves when the click was delivered but could not be confirmed", async () => {
    const { actor, reads } = makeFake({
      click: async () => actionResult({ effect: Sdk.ActionEffect.Unverifiable }),
    });
    reads.remember(read(MAIL, [element(4, "s0000000a:4")]));
    await actor.press({ ...MAIL, elementIndex: 4 });
  });
});

describe("typing into a field on macOS", () => {
  it("sets the field's value and presses nothing without submit", async () => {
    const { actor, calls, reads } = makeFake();
    reads.remember(read(MAIL, [element(2, "s0000000a:2")]));

    await actor.type({ ...MAIL, elementIndex: 2 }, "tide pools", { submit: false });

    assert.deepEqual(calls, [
      {
        method: "callTool:set_value",
        input: { element_token: "s0000000a:2", value: "tide pools" },
      },
    ]);
  });

  it("presses Return in the field after setting it when asked to submit", async () => {
    const { actor, calls, reads } = makeFake();
    reads.remember(read(MAIL, [element(2, "s0000000a:2")]));

    await actor.type({ ...MAIL, elementIndex: 2 }, "tide pools", { submit: true });

    assert.deepEqual(calls, [
      {
        method: "callTool:set_value",
        input: { element_token: "s0000000a:2", value: "tide pools" },
      },
      { method: "callTool:press_key", input: { element_token: "s0000000a:2", key: "return" } },
    ]);
  });

  it("does not press Return when the value was not written", async () => {
    const { actor, calls, reads } = makeFake({
      tool: async () =>
        toolResult({ isError: true, errorCode: "write_not_applied", text: "Value did not move." }),
    });
    reads.remember(read(MAIL, [element(2, "s0000000a:2")]));

    const error = await rejection(
      actor.type({ ...MAIL, elementIndex: 2 }, "tide pools", { submit: true }),
    );

    assert.equal(
      error.message,
      "Cua Driver could not fill in that field (write_not_applied): Value did not move.",
    );
    assert.deepEqual(
      calls.map((call) => call.method),
      ["callTool:set_value"],
    );
  });

  it("sends nothing for a field that is not in the newest read", async () => {
    const { actor, calls } = makeFake();
    await rejection(actor.type({ ...MAIL, elementIndex: 2 }, "tide pools", { submit: true }));
    assert.deepEqual(calls, []);
  });
});

describe("pressing a key on macOS", () => {
  const key = (name: string) => ({ method: "pressKey", input: { key: name, target: mailWindow } });
  const chord = (...keys: ReadonlyArray<string>) => ({
    method: "hotkey",
    input: { keys, target: mailWindow },
  });
  const expected: Record<LiveStepKey, Call> = {
    enter: key("return"),
    escape: key("escape"),
    tab: key("tab"),
    "shift+tab": chord("shift", "tab"),
    space: key("space"),
    backspace: key("backspace"),
    up: key("up"),
    down: key("down"),
    left: key("left"),
    right: key("right"),
    pageup: key("pageup"),
    pagedown: key("pagedown"),
    home: key("home"),
    end: key("end"),
    back: chord("cmd", "["),
    forward: chord("cmd", "]"),
    find: chord("cmd", "f"),
    reload: chord("cmd", "r"),
    selectall: chord("cmd", "a"),
    undo: chord("cmd", "z"),
    zoomin: chord("cmd", "="),
    zoomout: chord("cmd", "-"),
  };

  it("maps every step key to one driver call aimed at the window", async () => {
    assert.deepEqual(Object.keys(LIVE_MAC_KEYS).toSorted(), [...LIVE_STEP_KEYS].toSorted());
    for (const name of LIVE_STEP_KEYS) {
      const { actor, calls } = makeFake();
      await actor.key(MAIL, name);
      assert.deepEqual(calls, [expected[name]], name);
    }
  });

  it("presses nothing for a key outside the list", async () => {
    const { actor, calls } = makeFake();
    for (const name of ["cmd+q", "constructor", "delete"]) {
      await rejection(actor.key(MAIL, name as LiveStepKey));
    }
    assert.deepEqual(calls, []);
  });

  it("rejects when the driver reports the key was refused", async () => {
    const { actor } = makeFake({
      key: async () =>
        toolResult({
          action: actionResult({
            effect: Sdk.ActionEffect.Refused,
            error: { code: "window_not_key" },
            summary: "Another window holds the keyboard.",
          }),
        }),
    });
    const error = await rejection(actor.key(MAIL, "find"));
    assert.equal(
      error.message,
      "Cua Driver could not press find (window_not_key): Another window holds the keyboard.",
    );
  });
});

describe("scrolling a window on macOS", () => {
  it("scrolls one page at the middle of the window's screenshot, in the background", async () => {
    for (const [direction, driverDirection] of [
      ["up", Sdk.ScrollDirection.Up],
      ["down", Sdk.ScrollDirection.Down],
    ] as const) {
      const { actor, calls } = makeFake();
      await actor.scroll(MAIL, direction);
      assert.deepEqual(calls, [
        {
          method: "getWindowState",
          input: { ...MAIL, includeAccessibilityTree: false, includeScreenshot: true },
        },
        {
          method: "scroll",
          input: {
            x: 600,
            y: 400,
            direction: driverDirection,
            target: mailWindow,
            by: Sdk.ScrollBy.Page,
            amount: 1n,
            deliveryMode: Sdk.InputDeliveryMode.Background,
          },
        },
      ]);
    }
  });

  it("does not scroll a window whose size the driver did not report", async () => {
    const { actor, calls } = makeFake({ view: async () => read(MAIL, undefined) });
    await rejection(actor.scroll(MAIL, "down"));
    assert.deepEqual(
      calls.map((call) => call.method),
      ["getWindowState"],
    );
  });
});

describe("switching windows on macOS", () => {
  it("brings the window to the front", async () => {
    const { actor, calls } = makeFake();
    await actor.focusWindow(MAIL);
    assert.deepEqual(calls, [
      { method: "callTool:bring_to_front", input: { pid: 300, window_id: 71 } },
    ]);
  });

  it("rejects a window id the driver's tools cannot carry", async () => {
    const { actor, calls } = makeFake();
    await rejection(actor.focusWindow({ pid: 300, windowId: 2n ** 60n }));
    assert.deepEqual(calls, []);
  });
});

describe("opening an app on macOS", () => {
  const installed = [
    app({ name: "Calculator", bundleId: "com.apple.calculator" }),
    app({ name: "Google Chrome", bundleId: "com.google.Chrome", running: true, pid: 812 }),
    app({ name: "Google Chrome Canary", bundleId: "com.google.Chrome.canary" }),
    app({ name: "Sticky Notes" }),
    app({ name: "Terminal", bundleId: "com.apple.Terminal" }),
  ];

  it("launches the listed app by bundle id, shows it and answers with its name", async () => {
    const { actor, calls } = makeFake({
      apps: async () => installed,
      tool: async (name) =>
        toolResult(name === "launch_app" ? { structuredJson: '{"pid":977,"windows":[]}' } : {}),
    });

    assert.equal(await actor.openApp("calculator"), "Calculator");
    assert.deepEqual(calls, [
      { method: "listApps", input: {} },
      { method: "callTool:launch_app", input: { bundle_id: "com.apple.calculator" } },
      { method: "callTool:bring_to_front", input: { pid: 977 } },
    ]);
  });

  it("shows a running app by the pid the driver listed", async () => {
    const { actor, calls } = makeFake({ apps: async () => installed });
    assert.equal(await actor.openApp("Chrome"), "Google Chrome");
    assert.deepEqual(calls.slice(1), [
      { method: "callTool:launch_app", input: { bundle_id: "com.google.Chrome" } },
      { method: "callTool:bring_to_front", input: { pid: 812 } },
    ]);
  });

  it("launches by the listed name when the app has no bundle id", async () => {
    const { actor, calls } = makeFake({
      apps: async () => installed,
      tool: async () => toolResult({ structuredJson: '{"pid":55}' }),
    });
    assert.equal(await actor.openApp("sticky notes.app"), "Sticky Notes");
    assert.deepEqual(calls[1], { method: "callTool:launch_app", input: { name: "Sticky Notes" } });
  });

  it("answers undefined and launches nothing when no installed app matches", async () => {
    const { actor, calls } = makeFake({ apps: async () => installed });
    for (const name of ["Keynote", "term", "", "  ", "rm -rf ~; open -a Calculator"]) {
      assert.equal(await actor.openApp(name), undefined, name);
    }
    assert.deepEqual([...new Set(calls.map((call) => call.method))], ["listApps"]);
  });

  it("rejects when the app cannot be launched, and shows nothing", async () => {
    const { actor, calls } = makeFake({
      apps: async () => installed,
      tool: async () => toolResult({ isError: true, text: "Launch Services said no." }),
    });
    const error = await rejection(actor.openApp("Calculator"));
    assert.equal(error.message, "Cua Driver could not open Calculator: Launch Services said no.");
    assert.equal(calls.length, 2);
  });

  it("launches nothing when the name turns out to mean an app Live keeps out of", async () => {
    const { actor, calls } = makeFake({
      apps: async () => [
        ...installed,
        app({ name: "Script Editor", bundleId: "com.apple.ScriptEditor2" }),
        app({ name: "Passwords", bundleId: "com.apple.Passwords" }),
      ],
    });
    for (const name of ["Terminal", "terminal", "Script Editor", "script", "Passwords"]) {
      assert.equal(await actor.openApp(name), undefined, name);
    }
    assert.deepEqual([...new Set(calls.map((call) => call.method))], ["listApps"]);
  });

  it("rejects when the driver does not say which process it started", async () => {
    const { actor, calls } = makeFake({ apps: async () => installed });
    await rejection(actor.openApp("Calculator"));
    assert.deepEqual(
      calls.map((call) => call.method),
      ["listApps", "callTool:launch_app"],
    );
  });

  it("prefers the whole name, then the shortest name holding the words in order", () => {
    assert.equal(findApp(installed, "google chrome canary")?.name, "Google Chrome Canary");
    assert.equal(findApp(installed, "chrome")?.name, "Google Chrome");
    assert.equal(findApp(installed, "notes")?.name, "Sticky Notes");
    assert.equal(findApp(installed, "chrome google"), undefined);
    assert.equal(findApp(installed, "calc"), undefined);
  });
});

describe("a driver call that fails", () => {
  const down = () => Promise.reject(new Error("socket closed"));

  it("rejects the actor call it was made for", async () => {
    const { actor, reads } = makeFake({
      click: down,
      tool: down,
      key: down,
      scroll: down,
      apps: down,
    });
    reads.remember(read(MAIL, [element(4, "s0000000a:4")]));

    const failures = await Promise.all(
      [
        actor.press({ ...MAIL, elementIndex: 4 }),
        actor.type({ ...MAIL, elementIndex: 4 }, "text", { submit: false }),
        actor.key(MAIL, "enter"),
        actor.key(MAIL, "find"),
        actor.scroll(MAIL, "down"),
        actor.focusWindow(MAIL),
        actor.openApp("Calculator"),
      ].map(rejection),
    );

    assert.deepEqual(
      failures.map((error) => error.message),
      Array.from({ length: failures.length }, () => "socket closed"),
    );
  });

  it("rejects a scroll when the window cannot be sized", async () => {
    const { actor, calls } = makeFake({ view: down });
    assert.equal((await rejection(actor.scroll(MAIL, "up"))).message, "socket closed");
    assert.equal(calls.length, 1);
  });
});
