import { assert, describe, it } from "@effect/vitest";
import type { DesktopLiveLocateResult, DesktopLiveState, LiveAnswer } from "@t3tools/contracts";
import type {
  GetWindowStateInput,
  ListWindowsInput,
  WindowElement,
  WindowInfo,
} from "@trycua/cua-driver";
import { vi } from "vite-plus/test";

import { LIVE_MAX_STEPS, LIVE_TASK_LIFETIME_MS } from "./liveAct.ts";
import type { LiveActor } from "./liveActor.ts";
import {
  HIGHLIGHT_LIFETIME_MS,
  REPLY_LIFETIME_MS,
  WINDOW_WATCH_INTERVAL_MS,
  makeLiveSession,
  resolveLiveAvailability,
  type LiveAvailability,
  type LiveCopy,
  type LiveDrawing,
} from "./liveSession.ts";

const OWN_PID = 4_242;
const BOUNDS = { x: 100, y: 50, width: 800, height: 600 };

const MAIL: WindowInfo = {
  windowId: 7n,
  pid: 300,
  appName: "Mail",
  title: "Inbox",
  bounds: BOUNDS,
  isOnScreen: true,
  zIndex: 5n,
  layer: 0,
};
const HARNESS: WindowInfo = { ...MAIL, windowId: 1n, pid: OWN_PID, appName: "Harness", zIndex: 9n };

/** Frames are in the desktop's space, as macOS accessibility reports them. */
const control = (
  index: number,
  label: string,
  frame: { x: number; y: number; w: number; h: number } | undefined,
  extra: Partial<WindowElement> = {},
): WindowElement => ({
  elementIndex: BigInt(index),
  role: "AXButton",
  depth: 2,
  parentIndex: 0n,
  label,
  actions: ["AXPress"],
  ...(frame === undefined ? {} : { frame }),
  ...extra,
});

const TOOLBAR: WindowElement = {
  elementIndex: 0n,
  role: "AXToolbar",
  depth: 1,
  label: "Toolbar",
  frame: { x: 100, y: 50, w: 800, h: 40 },
};
const STATUS: WindowElement = {
  elementIndex: 90n,
  role: "AXGroup",
  depth: 1,
  frame: { x: 100, y: 630, w: 800, h: 20 },
};
const REPLY_ALL = control(1, "Reply All", { x: 300, y: 58, w: 70, h: 24 });
const ARCHIVE = control(2, "Archive", { x: 400, y: 58, w: 60, h: 24 });
const JUNK = control(3, "Move to Junk", { x: 470, y: 58, w: 90, h: 24 });
const DELETE = control(4, "Delete", { x: 570, y: 58, w: 60, h: 24 });

// Sentences are the app's to word. The session only chooses which one, so the tests name them.
const copy: LiveCopy = {
  notFound: (app) => `not-found:${app}`,
  noControls: (app) => `no-controls:${app}`,
  notVisible: (name) => `not-visible:${name}`,
  windowGone: (app) => `window-gone:${app}`,
  windowChanged: () => "window-changed",
  cannotRead: (app) => `cannot-read:${app}`,
  noTarget: () => "no-target",
  notAvailable: () => "not-available",
  replaced: () => "replaced",
  noSuchChoice: () => "no-such-choice",
  badCommand: () => "bad-command",
  unnamedApp: () => "this app",
  taskDone: () => "task-done",
  taskStuck: () => "task-stuck",
  tooManySteps: (steps) => `too-many-steps:${steps}`,
  tookTooLong: () => "took-too-long",
  noEffect: () => "no-effect",
  wontRun: () => "wont-run",
  cannotContinue: () => "cannot-continue",
  notAllowed: () => "not-allowed",
  wontTouchSecret: () => "wont-touch-secret",
  humanCheck: () => "human-check",
  blockedApp: (app) => `blocked-app:${app}`,
  blockedOpen: () => "blocked-open",
  otherAppInFront: (app) => `other-app-in-front:${app}`,
  confirmPress: (name, app) => `confirm-press:${name}:${app}`,
  confirmSubmit: (text, name) => `confirm-submit:${text}:${name}`,
  confirmKey: (key, app) => `confirm-key:${key}:${app}`,
};

function harness(
  options: {
    readonly elements?: ReadonlyArray<WindowElement>;
    readonly availability?: LiveAvailability;
    readonly windows?: ReadonlyArray<WindowInfo>;
    /** False: this computer has no actor, so Live can only point. */
    readonly hands?: boolean;
    /** True: every call to the actor fails, as when the app does not take it. */
    readonly actorFails?: boolean;
  } = {},
) {
  let windows = options.windows ?? [HARNESS, MAIL];
  let elements = options.elements ?? [TOOLBAR, STATUS, REPLY_ALL, ARCHIVE, JUNK, DELETE];
  /** Windows that hold other controls than the rest. */
  const elementsOf = new Map<bigint, ReadonlyArray<WindowElement>>();
  let clock = 0;
  const reads: Array<GetWindowStateInput> = [];
  const drawn: Array<LiveDrawing> = [];
  const states: Array<DesktopLiveState> = [];
  const bar: Array<"hide" | "focus" | { readonly near: unknown }> = [];
  /** Every call the actor took, in order, as one line each. */
  const acted: Array<string> = [];
  const logged: Array<{ message: string; fields: unknown }> = [];
  let driverBroken = false;
  /** What the session answered each time the actor asked whether to go on starting an app. */
  const wanted: Array<boolean> = [];
  let appWindow: WindowInfo | undefined;
  let onActed: (line: string) => void = () => undefined;
  const act = (line: string) => {
    acted.push(line);
    onActed(line);
    if (options.actorFails === true) throw new Error("The app did not take it.");
  };
  const actor: LiveActor = {
    press: async (element) => act(`press ${element.elementIndex}`),
    type: async (element, text, { submit }) =>
      act(`type ${element.elementIndex} ${JSON.stringify(text)}${submit ? " enter" : ""}`),
    key: async (_window, key) => act(`key ${key}`),
    scroll: async (_window, direction) => act(`scroll ${direction}`),
    focusWindow: async (window) => act(`focus ${window.windowId}`),
    openApp: async (name, launch) => {
      wanted.push(launch?.stillWanted?.() ?? false);
      act(`open ${name}`);
      if (appWindow === undefined) return undefined;
      windows = [...windows, appWindow];
      return appWindow.appName;
    },
  };
  const timers: Array<{ readonly run: () => void; readonly afterMs: number; live: boolean }> = [];
  let cleared = Promise.withResolvers<void>();
  let clears = 0;
  const driver = {
    listWindows: (input: ListWindowsInput) =>
      Promise.resolve({
        windows: windows.filter((window) => input.pid === undefined || window.pid === input.pid),
      }),
    getWindowState: (input: GetWindowStateInput) => {
      reads.push(input);
      const listed = windows.find((window) => window.windowId === input.windowId);
      return Promise.resolve({
        pid: input.pid,
        windowId: input.windowId,
        appName: listed?.appName ?? "Mail",
        windowTitle: listed?.title ?? "Inbox",
        images: [],
        elements: [...(elementsOf.get(input.windowId) ?? elements)],
      });
    },
  };
  const session = makeLiveSession({
    platform: "macos",
    ownPid: OWN_PID,
    shortcut: "Control+Alt+Space",
    availability: () => Promise.resolve(options.availability ?? { available: true }),
    driver: () =>
      driverBroken ? Promise.reject(new Error("The reader went away.")) : Promise.resolve(driver),
    actor: () => Promise.resolve(options.hands === false ? undefined : actor),
    scaleFactor: () => 2,
    toScreen: (rect) => rect,
    overlay: {
      show: (drawing) => drawn.push(drawing),
      clear: () => {
        clears++;
        cleared.resolve();
        cleared = Promise.withResolvers<void>();
      },
    },
    bar: {
      show: (near) => bar.push({ near }),
      hide: () => bar.push("hide"),
      focus: () => bar.push("focus"),
    },
    now: () => clock,
    wait: () => Promise.resolve(),
    schedule: (run, afterMs) => {
      const timer = { run, afterMs, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    copy,
    onState: (state) => states.push(state),
    log: (message, fields) => logged.push({ message, fields }),
  });
  return {
    session,
    logged,
    wanted,
    reads,
    drawn,
    states,
    bar,
    acted,
    /** The window an app shows when the actor is asked to open it. */
    installs: (window: WindowInfo) => {
      appWindow = window;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    setElements: (next: ReadonlyArray<WindowElement>) => {
      elements = next;
    },
    /** The controls one window holds, when they differ from every other window's. */
    setWindowElements: (windowId: bigint, next: ReadonlyArray<WindowElement>) => {
      elementsOf.set(windowId, next);
    },
    /** Runs as the actor takes each call, as what the app does in answer to it. */
    whenActed: (run: (line: string) => void) => {
      onActed = run;
    },
    /** From now on the window reader cannot be reached at all. */
    breakDriver: () => {
      driverBroken = true;
    },
    clears: () => clears,
    nextClear: () => cleared.promise,
    setWindows: (next: ReadonlyArray<WindowInfo>) => {
      windows = next;
    },
    /** Runs the one timer still waiting with this delay, as its time coming due. */
    fire: (afterMs: number) => {
      const due = timers.filter((timer) => timer.live && timer.afterMs === afterMs);
      assert.strictEqual(due.length, 1);
      const timer = due[0];
      if (timer === undefined) return;
      timer.live = false;
      timer.run();
    },
  };
}

const opened = async (options: Parameters<typeof harness>[0] = {}) => {
  const test = harness(options);
  await test.session.toggle();
  return test;
};

describe("turning Live on and off", () => {
  it("remembers the window in front that is not this app, then shows the bar by it", async () => {
    const { bar, states } = await opened();
    assert.deepEqual(bar, [{ near: BOUNDS }]);
    assert.deepEqual(states.at(-1), {
      available: true,
      active: true,
      target: { app: "Mail", windowTitle: "Inbox" },
      shortcut: "Control+Alt+Space",
      highlighted: false,
    });
  });

  it("turns off on the next press and takes its highlight with it", async () => {
    const { session, bar, states, clears } = await opened();
    await session.locate("reply all");
    await session.toggle();
    assert.strictEqual(bar.at(-1), "hide");
    assert.strictEqual(clears(), 1);
    assert.deepEqual(states.at(-1), {
      available: true,
      active: false,
      shortcut: "Control+Alt+Space",
      highlighted: false,
    });
  });

  it("shows the bar with the reason when Live cannot be used, and reads nothing", async () => {
    const { session, bar, states, reads } = await opened({
      availability: { available: false, reason: "computer-use-off" },
    });
    assert.deepEqual(bar, [{ near: undefined }]);
    assert.deepEqual(states.at(-1), {
      available: false,
      reason: "computer-use-off",
      active: true,
      shortcut: "Control+Alt+Space",
      highlighted: false,
    });
    assert.deepEqual(await session.locate("reply all"), {
      kind: "unavailable",
      reason: "not-available",
    });
    assert.strictEqual(reads.length, 0);
  });

  it("says so when no other app's window is on screen", async () => {
    const { session } = await opened({ windows: [HARNESS] });
    assert.deepEqual(await session.locate("reply all"), {
      kind: "unavailable",
      reason: "no-target",
    });
  });
});

describe("locating a control by name", () => {
  it("leaves the window's own title out of where a control sits", async () => {
    const page: WindowElement = { ...TOOLBAR, role: "AXWebArea", label: "Tide times - Wikipedia" };
    const views: WindowElement = { ...STATUS, elementIndex: 5n, parentIndex: 0n, label: "Views" };
    const { session } = await opened({
      windows: [HARNESS, { ...MAIL, title: "Tide times - Wikipedia - Safari" }],
      elements: [
        page,
        views,
        control(6, "Edit", { x: 300, y: 58, w: 70, h: 24 }, { parentIndex: 5n }),
        control(7, "Search", { x: 400, y: 58, w: 70, h: 24 }),
      ],
    });
    assert.deepEqual(await session.locate("edit"), {
      kind: "shown",
      shown: { kind: "highlight", name: "Edit", where: "Views" },
      ms: 0,
    });
    assert.deepEqual(await session.locate("search"), {
      kind: "shown",
      shown: { kind: "highlight", name: "Search" },
      ms: 0,
    });
  });

  it("rings the one control whose name matches, with where it sits", async () => {
    const { session, drawn, reads, states } = await opened();
    assert.deepEqual(await session.locate("where is the reply all button"), {
      kind: "shown",
      shown: { kind: "highlight", name: "Reply All", where: "Toolbar" },
      ms: 0,
    });
    assert.deepEqual(drawn, [
      {
        window: BOUNDS,
        marks: [
          { frame: { x: 300, y: 58, width: 70, height: 24 }, name: "Reply All", where: "Toolbar" },
        ],
      },
    ]);
    assert.strictEqual(states.at(-1)?.highlighted, true);
    // One bounded read of the tree, and never a picture of the window.
    assert.deepEqual(reads, [
      {
        pid: 300,
        windowId: 7n,
        treeFormat: "elements",
        includeAccessibilityTree: true,
        includeScreenshot: false,
        maxElements: 2_000,
        timeoutMs: 1_000,
      },
    ]);
  });

  it("numbers the controls when several fit, and rings the one that is picked", async () => {
    const { session, drawn } = await opened({
      elements: [
        TOOLBAR,
        STATUS,
        control(1, "Send", { x: 300, y: 58, w: 60, h: 24 }),
        control(2, "Send", { x: 700, y: 600, w: 60, h: 24 }, { parentIndex: 90n }),
      ],
    });
    const located = await session.locate("send");
    assert.deepEqual(located, {
      kind: "shown",
      shown: {
        kind: "choices",
        options: [
          { number: 1, name: "Send", where: "Toolbar" },
          { number: 2, name: "Send" },
        ],
      },
      ms: 0,
    });
    assert.deepEqual(
      drawn.at(-1)?.marks.map((mark) => mark.number),
      [1, 2],
    );
    assert.deepEqual(await session.choose(5), { kind: "nothing", reason: "no-such-choice" });
    assert.deepEqual(await session.choose(2), { kind: "highlight", name: "Send" });
    assert.deepEqual(drawn.at(-1)?.marks, [
      { frame: { x: 700, y: 600, width: 60, height: 24 }, name: "Send" },
    ]);
    // The numbers are gone once one is picked.
    assert.deepEqual(await session.choose(1), { kind: "nothing", reason: "no-such-choice" });
  });

  it("draws no ring for a control that lies outside the window", async () => {
    const { session, drawn } = await opened({
      elements: [TOOLBAR, STATUS, control(1, "Reply All", { x: 300, y: 2_000, w: 70, h: 24 })],
    });
    assert.deepEqual(await session.locate("reply all"), {
      kind: "shown",
      shown: { kind: "nothing", reason: "not-visible:Reply All" },
      ms: 0,
    });
    assert.deepEqual(drawn, []);
  });

  it("says there is nothing to point at in a window with no controls", async () => {
    const { session } = await opened({ elements: [STATUS] });
    assert.deepEqual(await session.locate("reply all"), {
      kind: "shown",
      shown: { kind: "nothing", reason: "no-controls:Mail" },
      ms: 0,
    });
  });

  it("refuses an empty command and one that is too long", async () => {
    const { session, reads } = await opened();
    const refused = { kind: "unavailable", reason: "bad-command" } as const;
    assert.deepEqual(await session.locate("   "), refused);
    assert.deepEqual(await session.locate("x".repeat(501)), refused);
    assert.strictEqual(reads.length, 0);
  });

  it("says the window is gone once it has closed", async () => {
    const { session, setWindows } = await opened();
    setWindows([HARNESS]);
    assert.deepEqual(await session.locate("reply all"), {
      kind: "unavailable",
      reason: "window-gone:Mail",
    });
  });
});

describe("asking the model when no single name matches", () => {
  const ask = async (test: Awaited<ReturnType<typeof opened>>) => {
    const located = await test.session.locate("get rid of this message");
    assert.strictEqual(located.kind, "needs-model");
    if (located.kind !== "needs-model") throw new Error("expected a model request");
    return located;
  };
  const choice = (key: string, probability = 0.95) =>
    ({ kind: "choice", choice: key, probabilities: { [key]: probability } }) as const;
  /** What the answer put on screen. */
  const resolved = async (
    test: Awaited<ReturnType<typeof opened>>,
    requestId: string,
    answer: LiveAnswer,
  ) => {
    const result = await test.session.resolve(requestId, answer);
    assert.strictEqual(result.kind, "shown");
    if (result.kind !== "shown") throw new Error("expected something shown");
    return result.shown;
  };

  it("hands over the shortlisted controls and rings the one the model chooses", async () => {
    const test = await opened();
    const located = await ask(test);
    assert.strictEqual(located.app, "Mail");
    assert.strictEqual(located.windowTitle, "Inbox");
    assert.deepEqual(
      located.candidates.map(({ key }) => key),
      ["c1", "c2", "c3", "c4"],
    );
    assert.deepEqual(test.drawn, []);
    const wanted = located.candidates.find(({ description }) => description.includes("Delete"));
    assert.strictEqual(wanted?.description, 'button "Delete", in Toolbar');
    assert.deepEqual(await resolved(test, located.requestId, choice(wanted?.key ?? "")), {
      kind: "highlight",
      name: "Delete",
      where: "Toolbar",
    });
    assert.deepEqual(test.drawn.at(-1)?.marks[0]?.frame, { x: 570, y: 58, width: 60, height: 24 });
  });

  it("drops an answer to a request that is no longer the newest", async () => {
    const test = await opened();
    const first = await ask(test);
    const second = await ask(test);
    assert.notStrictEqual(first.requestId, second.requestId);
    assert.deepEqual(await resolved(test, first.requestId, choice("c1")), {
      kind: "nothing",
      reason: "replaced",
    });
    assert.deepEqual(test.drawn, []);
    // The newest still works, and only once.
    assert.strictEqual((await resolved(test, second.requestId, choice("c1"))).kind, "highlight");
    assert.deepEqual(await resolved(test, second.requestId, choice("c2")), {
      kind: "nothing",
      reason: "replaced",
    });
  });

  it("drops an answer once the highlight has been cleared", async () => {
    const test = await opened();
    const located = await ask(test);
    test.session.clear();
    assert.deepEqual(await resolved(test, located.requestId, choice("c1")), {
      kind: "nothing",
      reason: "replaced",
    });
  });

  it("offers the controls in view ahead of the ones scrolled away", async () => {
    const hidden = control(1, "Flag", { x: 300, y: 2_000, w: 70, h: 24 });
    const located = await ask(await opened({ elements: [TOOLBAR, hidden, ARCHIVE, DELETE] }));
    assert.deepEqual(
      located.candidates.map(({ description }) => description),
      ['button "Archive", in Toolbar', 'button "Delete", in Toolbar', 'button "Flag", in Toolbar'],
    );
  });

  it("never rings a less likely control because the likeliest is out of view", async () => {
    const hidden = control(5, "Delete Forever", { x: 300, y: 2_000, w: 70, h: 24 });
    const test = await opened({ elements: [TOOLBAR, DELETE, hidden] });
    const located = await ask(test);
    const keyOf = (name: string) =>
      located.candidates.find(({ description }) => description.includes(`"${name}"`))?.key ?? "";
    const split = {
      kind: "choice",
      choice: keyOf("Delete Forever"),
      probabilities: { [keyOf("Delete Forever")]: 0.5, [keyOf("Delete")]: 0.45 },
    } as const;
    assert.deepEqual(await resolved(test, located.requestId, split), {
      kind: "nothing",
      reason: "not-visible:Delete Forever",
    });
    assert.deepEqual(test.drawn, []);
  });

  it("draws nothing for a key that was not offered", async () => {
    const test = await opened();
    const located = await ask(test);
    assert.deepEqual(await resolved(test, located.requestId, choice("c99")), {
      kind: "nothing",
      reason: "not-found:Mail",
    });
    assert.deepEqual(test.drawn, []);
  });

  it.each([
    ["refuses", { kind: "refusal" }, "not-found:Mail"],
    [
      "cannot be reached",
      { kind: "unavailable", reason: "The campus model did not answer." },
      "The campus model did not answer.",
    ],
    [
      "answers in words nobody asked for",
      { kind: "reply", text: "Hello.", steps: [] },
      "not-found:Mail",
    ],
  ] as const)("shows nothing when the model %s", async (_name, answer, reason) => {
    const test = await opened();
    const located = await ask(test);
    assert.deepEqual(await resolved(test, located.requestId, answer), {
      kind: "nothing",
      reason,
    });
    assert.deepEqual(test.drawn, []);
  });

  it.each([
    ["chooses none", { kind: "choice", choice: "none", probabilities: { none: 1 } }],
    ["is not sure", { kind: "choice", choice: "c1", probabilities: { c1: 0.3 } }],
  ] as const)("asks for a written reply when the model %s", async (_name, answer) => {
    const test = await opened();
    const located = await ask(test);
    assert.strictEqual(located.question, "target");
    const next = await test.session.resolve(located.requestId, answer);
    assert.strictEqual(next.kind, "needs-model");
    if (next.kind !== "needs-model") return;
    assert.strictEqual(next.question, "reply");
    assert.notStrictEqual(next.requestId, located.requestId);
    assert.deepEqual(next.candidates, located.candidates);
    assert.deepEqual(test.drawn, []);
    // The first request is spent. The second one is the newest.
    assert.deepEqual(await resolved(test, located.requestId, answer), {
      kind: "nothing",
      reason: "replaced",
    });
  });

  it("draws nothing when the window moved while the model was choosing", async () => {
    const test = await opened();
    const located = await ask(test);
    test.setWindows([HARNESS, { ...MAIL, bounds: { ...BOUNDS, x: BOUNDS.x + 40 } }]);
    assert.deepEqual(await resolved(test, located.requestId, choice("c1")), {
      kind: "nothing",
      reason: "window-changed",
    });
    assert.deepEqual(test.drawn, []);
  });
});

describe("answering in words when a ring is not an answer", () => {
  type Opened = Awaited<ReturnType<typeof opened>>;
  const asked = async (test: Opened, command = "what does the archive button do") => {
    const located = await test.session.locate(command);
    assert.strictEqual(located.kind, "needs-model");
    if (located.kind !== "needs-model") throw new Error("expected a model request");
    return located;
  };
  const keyOf = (located: Awaited<ReturnType<typeof asked>>, name: string) =>
    located.candidates.find(({ description }) => description.includes(`"${name}"`))?.key ?? "";
  const reply = (text: string, steps: ReadonlyArray<string> = []) =>
    ({ kind: "reply", text, steps }) as const;
  const TEXT = "Archive (1) files the message. Delete (2) removes it.";

  it("asks for words at once for a question, even when a control's name matches", async () => {
    const test = await opened();
    const located = await asked(test);
    assert.strictEqual(located.question, "reply");
    assert.strictEqual(located.candidates.length, 4);
    assert.deepEqual(test.drawn, []);
  });

  it("puts the reply over the window and numbers the controls it names", async () => {
    const test = await opened();
    const located = await asked(test);
    const answer = reply(TEXT, [keyOf(located, "Archive"), keyOf(located, "Delete")]);
    assert.deepEqual(await test.session.resolve(located.requestId, answer), {
      kind: "shown",
      ms: 0,
      shown: {
        kind: "reply",
        text: TEXT,
        steps: [
          { number: 1, name: "Archive", where: "Toolbar" },
          { number: 2, name: "Delete", where: "Toolbar" },
        ],
      },
    });
    const drawing = test.drawn.at(-1);
    assert.strictEqual(drawing?.note, TEXT);
    assert.deepEqual(
      drawing?.marks.map((mark) => [mark.number, mark.name, mark.frame.x]),
      [
        [1, "Archive", 400],
        [2, "Delete", 570],
      ],
    );
    assert.strictEqual(test.states.at(-1)?.highlighted, true);
    // The numbers belong to the reply. They are not choices.
    assert.deepEqual(await test.session.choose(1), { kind: "nothing", reason: "no-such-choice" });
  });

  it("numbers a step the reply names without its number", async () => {
    const test = await opened();
    const located = await asked(test);
    const steps = [
      keyOf(located, "Archive"),
      keyOf(located, "Delete"),
      keyOf(located, "Reply All"),
    ];
    const shown = await test.session.resolve(
      located.requestId,
      reply(
        'Archived mail is kept. Click "archive", then Delete (2). Deleted mail is gone.',
        steps,
      ),
    );
    const text =
      'Archived mail is kept. Click "archive" (1), then Delete (2). Deleted mail is gone.';
    assert.strictEqual(
      shown.kind === "shown" && shown.shown.kind === "reply" && shown.shown.text,
      text,
    );
    assert.strictEqual(test.drawn.at(-1)?.note, text);
    // A step the reply never names keeps its ring and gets no number in the words.
    assert.deepEqual(
      test.drawn.at(-1)?.marks.map((mark) => mark.number),
      [1, 2, 3],
    );
  });

  it("keeps each step's number when another step cannot be drawn", async () => {
    const hidden = control(1, "Flag", { x: 300, y: 2_000, w: 70, h: 24 });
    const test = await opened({ elements: [TOOLBAR, hidden, ARCHIVE] });
    const located = await asked(test);
    const steps = [
      keyOf(located, "Flag"),
      "c99",
      keyOf(located, "Archive"),
      keyOf(located, "Flag"),
    ];
    const shown = await test.session.resolve(
      located.requestId,
      reply("Flag (1), then (3).", steps),
    );
    assert.deepEqual(shown.kind === "shown" ? shown.shown : undefined, {
      kind: "reply",
      text: "Flag (1), then (3).",
      steps: [
        { number: 1, name: "Flag", where: "Toolbar" },
        { number: 3, name: "Archive", where: "Toolbar" },
      ],
    });
    assert.deepEqual(
      test.drawn.at(-1)?.marks.map((mark) => [mark.number, mark.name]),
      [[3, "Archive"]],
    );
  });

  it("shows the words alone when the reply points at nothing", async () => {
    const test = await opened();
    const located = await asked(test, "why is this window so empty");
    const shown = await test.session.resolve(
      located.requestId,
      reply("  I can't see that from here.  "),
    );
    assert.deepEqual(shown.kind === "shown" ? shown.shown : undefined, {
      kind: "reply",
      text: "I can't see that from here.",
      steps: [],
    });
    assert.deepEqual(test.drawn.at(-1), {
      window: BOUNDS,
      marks: [],
      note: "I can't see that from here.",
    });
    assert.strictEqual(test.states.at(-1)?.highlighted, true);
  });

  it("keeps the words and drops the rings when the window moved meanwhile", async () => {
    const test = await opened();
    const located = await asked(test);
    const moved = { ...BOUNDS, x: BOUNDS.x + 40 };
    test.setWindows([HARNESS, { ...MAIL, bounds: moved }]);
    const shown = await test.session.resolve(
      located.requestId,
      reply(TEXT, [keyOf(located, "Archive")]),
    );
    assert.deepEqual(shown.kind === "shown" ? shown.shown : undefined, {
      kind: "reply",
      text: TEXT,
      steps: [{ number: 1, name: "Archive", where: "Toolbar" }],
    });
    assert.deepEqual(test.drawn.at(-1), { window: moved, marks: [], note: TEXT });
    // The note stays while the window stays where it now is.
    test.fire(WINDOW_WATCH_INTERVAL_MS);
    await vi.waitFor(() => test.fire(WINDOW_WATCH_INTERVAL_MS));
    assert.strictEqual(test.clears(), 0);
  });

  it("says the window is gone when it closed meanwhile", async () => {
    const test = await opened();
    const located = await asked(test);
    test.setWindows([HARNESS]);
    const shown = await test.session.resolve(located.requestId, reply(TEXT));
    assert.deepEqual(shown.kind === "shown" ? shown.shown : undefined, {
      kind: "nothing",
      reason: "window-gone:Mail",
    });
    assert.deepEqual(test.drawn, []);
  });

  it.each([
    ["has no words", reply("   ", ["c1"]), "not-found:Mail"],
    [
      "is a choice instead",
      { kind: "choice", choice: "c1", probabilities: { c1: 1 } },
      "not-found:Mail",
    ],
    ["could not be had", { kind: "unavailable", reason: "No campus key." }, "No campus key."],
  ] as const)("shows nothing when the reply %s", async (_name, answer, reason) => {
    const test = await opened();
    const located = await asked(test);
    const shown = await test.session.resolve(located.requestId, answer);
    assert.deepEqual(shown.kind === "shown" ? shown.shown : undefined, { kind: "nothing", reason });
    assert.deepEqual(test.drawn, []);
  });

  it("drops a reply to a question that a newer command replaced", async () => {
    const test = await opened();
    const located = await asked(test);
    await test.session.locate("reply all");
    const drawnBefore = test.drawn.length;
    const shown = await test.session.resolve(located.requestId, reply(TEXT));
    assert.deepEqual(shown.kind === "shown" ? shown.shown : undefined, {
      kind: "nothing",
      reason: "replaced",
    });
    assert.strictEqual(test.drawn.length, drawnBefore);
  });

  it("leaves a reply up longer than a ring, then takes it down", async () => {
    const test = await opened();
    const located = await asked(test);
    await test.session.resolve(located.requestId, reply(TEXT, [keyOf(located, "Archive")]));
    test.fire(REPLY_LIFETIME_MS);
    assert.strictEqual(test.clears(), 1);
    assert.strictEqual(test.states.at(-1)?.highlighted, false);
  });
});

describe("taking a highlight down", () => {
  it("removes it after its lifetime", async () => {
    const { session, fire, clears, states } = await opened();
    await session.locate("reply all");
    fire(HIGHLIGHT_LIFETIME_MS);
    assert.strictEqual(clears(), 1);
    assert.strictEqual(states.at(-1)?.highlighted, false);
  });

  it("removes it when the window moves", async () => {
    const { session, fire, nextClear, setWindows, states } = await opened();
    await session.locate("reply all");
    setWindows([HARNESS, { ...MAIL, bounds: { ...BOUNDS, y: BOUNDS.y + 10 } }]);
    const cleared = nextClear();
    fire(WINDOW_WATCH_INTERVAL_MS);
    await cleared;
    assert.strictEqual(states.at(-1)?.highlighted, false);
  });

  it("removes it when the window closes", async () => {
    const { session, fire, nextClear, setWindows, clears } = await opened();
    await session.locate("reply all");
    setWindows([HARNESS]);
    const cleared = nextClear();
    fire(WINDOW_WATCH_INTERVAL_MS);
    await cleared;
    assert.strictEqual(clears(), 1);
  });

  it("removes it when another app's window comes in front", async () => {
    const { session, fire, nextClear, setWindows, states } = await opened();
    await session.locate("reply all");
    setWindows([HARNESS, MAIL, { ...MAIL, windowId: 8n, pid: 301, appName: "Notes", zIndex: 6n }]);
    const cleared = nextClear();
    fire(WINDOW_WATCH_INTERVAL_MS);
    await cleared;
    assert.strictEqual(states.at(-1)?.highlighted, false);
  });

  it("keeps it while only Harness's own windows are in front", async () => {
    const { session, fire, clears, setWindows } = await opened();
    await session.locate("reply all");
    setWindows([{ ...HARNESS, zIndex: 20n }, MAIL]);
    fire(WINDOW_WATCH_INTERVAL_MS);
    // The watch sets its next timer only when the highlight stays.
    await vi.waitFor(() => fire(WINDOW_WATCH_INTERVAL_MS));
    assert.strictEqual(clears(), 0);
  });

  it("removes it on clear and keeps Live on", async () => {
    const { session, clears, states } = await opened();
    await session.locate("reply all");
    session.clear();
    assert.strictEqual(clears(), 1);
    assert.strictEqual(states.at(-1)?.active, true);
    assert.strictEqual(states.at(-1)?.highlighted, false);
  });
});

const NOTES: WindowInfo = {
  ...MAIL,
  windowId: 8n,
  pid: 301,
  appName: "Notes",
  title: "Shopping",
  zIndex: 3n,
};
const TERMINAL: WindowInfo = {
  ...MAIL,
  windowId: 11n,
  pid: 302,
  appName: "Ghostty",
  title: "~",
  zIndex: 2n,
};
const VAULT: WindowInfo = {
  ...MAIL,
  windowId: 12n,
  pid: 303,
  appName: "1Password",
  title: "Personal",
  zIndex: 1n,
};
const CALCULATOR: WindowInfo = {
  ...MAIL,
  windowId: 20n,
  pid: 500,
  appName: "Calculator",
  title: "Calculator",
  zIndex: 30n,
};
const SEARCH = control(
  5,
  "Search",
  { x: 640, y: 58, w: 160, h: 24 },
  { role: "AXSearchField", actions: [] },
);
const MESSAGE = control(
  6,
  "Message",
  { x: 120, y: 300, w: 600, h: 200 },
  { role: "AXTextField", actions: [] },
);
const WITH_FIELDS = [TOOLBAR, STATUS, REPLY_ALL, ARCHIVE, JUNK, DELETE, SEARCH, MESSAGE];

describe("carrying out a task one step at a time", () => {
  type Opened = Awaited<ReturnType<typeof opened>>;
  type Asked = Extract<DesktopLiveLocateResult, { readonly kind: "needs-model" }>;
  /** For a step the app did not take. */
  const UNCHANGED = "nothing in the list of controls changed";
  /** For a step the app took and that left every control as it was. */
  const TAKEN =
    "the app took it, and nothing in the list of controls changed. That is expected for a step that only zooms, scrolls a little or moves the cursor, and a sign of failure for a step that should open or change something";
  const UNUSABLE = "that step named nothing in the lists it was given, so nothing was done";
  const REPLACED = {
    kind: "shown",
    shown: { kind: "nothing", reason: "replaced" },
    ms: 0,
  } as const;

  const asksStep = (result: DesktopLiveLocateResult): Asked => {
    assert.strictEqual(result.kind, "needs-model");
    if (result.kind !== "needs-model") throw new Error("expected a request for the next step");
    assert.strictEqual(result.question, "step");
    return result;
  };
  const begun = async (test: Opened, command = "tidy up this message") =>
    asksStep(await test.session.act(command));
  /** The key the model would use for the control or the window with this name. */
  const keyOf = (asked: Asked, name: string) => {
    const found = [...asked.candidates, ...(asked.windows ?? [])].find(({ description }) =>
      description.includes(`"${name}"`),
    );
    if (found === undefined) throw new Error(`nothing named ${name} was offered`);
    return found.key;
  };
  const step = (
    action: Extract<LiveAnswer, { readonly kind: "step" }>["action"],
    rest: {
      readonly say?: string;
      readonly target?: string;
      readonly text?: string;
      readonly submit?: boolean;
    } = {},
  ): LiveAnswer => ({ kind: "step", action, say: "", ...rest });
  /** Takes one step that is expected to lead to the next question. */
  const stepped = async (test: Opened, asked: Asked, answer: LiveAnswer) =>
    asksStep(await test.session.resolve(asked.requestId, answer));
  const confirms = (result: DesktopLiveLocateResult) => {
    assert.strictEqual(result.kind, "needs-confirm");
    if (result.kind !== "needs-confirm") throw new Error("expected a question for the person");
    return result;
  };
  /** How a task that has ended answers. */
  const ended = (
    text: string,
    finished: boolean,
    log: ReadonlyArray<string> = [],
    ms = 0,
  ): DesktopLiveLocateResult => ({
    kind: "shown",
    shown: { kind: "done", text, log, finished },
    ms,
  });
  const IDLE = {
    available: true,
    active: true,
    target: { app: "Mail", windowTitle: "Inbox" },
    shortcut: "Control+Alt+Space",
    highlighted: false,
  };

  describe("starting", () => {
    it("asks for the first step with the task, the window's controls and nothing done yet", async () => {
      const test = await opened();
      assert.deepEqual(await test.session.act("  archive this message "), {
        kind: "needs-model",
        question: "step",
        requestId: "live-1",
        app: "Mail",
        windowTitle: "Inbox",
        candidates: [
          { key: "c1", description: 'button "Archive", in Toolbar' },
          { key: "c2", description: 'button "Delete", in Toolbar' },
          { key: "c3", description: 'button "Reply All", in Toolbar' },
          { key: "c4", description: 'button "Move to Junk", in Toolbar' },
        ],
        task: "archive this message",
        windows: [],
        history: [],
        log: [],
      });
      assert.deepEqual(test.states.at(-1), { ...IDLE, acting: true });
      assert.strictEqual(test.reads.length, 1);
      assert.deepEqual(test.acted, []);
      assert.deepEqual(test.drawn, []);
    });

    it("offers the other open windows, never its own, a terminal or a password manager", async () => {
      const other = (windowId: bigint, appName: string, title: string, zIndex: bigint) => ({
        ...MAIL,
        windowId,
        pid: 300 + Number(windowId),
        appName,
        title,
        zIndex,
      });
      const test = await opened({
        windows: [
          HARNESS,
          { ...HARNESS, windowId: 2n, title: "Settings", zIndex: 1n },
          MAIL,
          NOTES,
          TERMINAL,
          VAULT,
          other(13n, "Safari", "Tide pools", 4n),
          // Open on another desktop: listed after the ones in view.
          { ...other(14n, "Preview", "map.png", 8n), isOnScreen: false },
          other(15n, "System Settings", "Privacy & Security", 2n),
          other(16n, "SecurityAgent", "", 2n),
          { ...other(17n, "Dock", "Dock", 2n), layer: 20 },
          { ...other(18n, "Clock", "Clock", 2n), bounds: { ...BOUNDS, width: 0 } },
          other(19n, " ", "", 2n),
        ],
      });
      const asked = await begun(test);
      assert.deepEqual(asked.windows, [
        { key: "w1", description: 'window "Tide pools" of Safari' },
        { key: "w2", description: 'window "Shopping" of Notes' },
        { key: "w3", description: 'window "map.png" of Preview' },
      ]);
    });

    it("refuses an empty task and one that is too long, and reads nothing", async () => {
      const test = await opened();
      const refused = { kind: "unavailable", reason: "bad-command" } as const;
      assert.deepEqual(await test.session.act("   "), refused);
      assert.deepEqual(await test.session.act("x".repeat(501)), refused);
      assert.strictEqual(test.reads.length, 0);
      assert.strictEqual(test.states.at(-1)?.acting, undefined);
    });

    it("does nothing while Live is off, or has no window to act in", async () => {
      const off = harness();
      assert.deepEqual(await off.session.act("archive this"), {
        kind: "unavailable",
        reason: "not-available",
      });
      const alone = await opened({ windows: [HARNESS] });
      assert.deepEqual(await alone.session.act("archive this"), {
        kind: "unavailable",
        reason: "no-target",
      });
      assert.deepEqual([...off.acted, ...alone.acted], []);
    });

    it("says the window is gone when it closed, and is then no longer acting", async () => {
      const test = await opened();
      test.setWindows([HARNESS]);
      assert.deepEqual(await test.session.act("archive this"), {
        kind: "unavailable",
        reason: "window-gone:Mail",
      });
      assert.strictEqual(test.states.at(-1)?.acting, undefined);
    });

    it("will not act in a terminal, and can still point things out there", async () => {
      const test = await opened({ windows: [HARNESS, { ...TERMINAL, zIndex: 5n }] });
      assert.deepEqual(await test.session.act("run the tests"), {
        kind: "shown",
        shown: { kind: "nothing", reason: "blocked-app:Ghostty" },
        ms: 0,
      });
      assert.strictEqual(test.reads.length, 0);
      assert.deepEqual(test.acted, []);
      assert.strictEqual(test.states.at(-1)?.acting, undefined);
      assert.deepEqual(await test.session.locate("reply all"), {
        kind: "shown",
        shown: { kind: "highlight", name: "Reply All", where: "Toolbar" },
        ms: 0,
      });
    });

    it("only points, exactly as a question would, on a computer where it has no hands", async () => {
      const pointing = await opened({ hands: false });
      const asking = await opened();
      const first = await pointing.session.act("get rid of this message");
      assert.strictEqual(first.kind === "needs-model" && first.question, "target");
      assert.deepEqual(first, await asking.session.locate("get rid of this message"));
      for (const command of ["reply all", "what does the archive button do", "   "])
        assert.deepEqual(await pointing.session.act(command), await asking.session.locate(command));
      assert.strictEqual(
        pointing.states.some((state) => state.acting === true),
        false,
      );
    });
  });

  describe("pressing a control", () => {
    it("reads the window again, presses the control where it now is, and rings it", async () => {
      const test = await opened();
      const asked = await begun(test);
      let readsWhenPressed = 0;
      test.whenActed(() => {
        readsWhenPressed = test.reads.length;
      });
      // A new read numbers the controls afresh.
      test.setElements([TOOLBAR, STATUS, REPLY_ALL, { ...ARCHIVE, elementIndex: 12n }, DELETE]);
      const next = await stepped(
        test,
        asked,
        step("press", { target: keyOf(asked, "Archive"), say: "Archiving the message" }),
      );
      assert.deepEqual(test.acted, ["press 12"]);
      assert.strictEqual(readsWhenPressed, 2);
      assert.deepEqual(test.drawn, [
        {
          window: BOUNDS,
          marks: [
            { frame: { x: 400, y: 58, width: 60, height: 24 }, name: "Archiving the message" },
          ],
        },
      ]);
      assert.deepEqual(next.history, [`pressed "Archive": ${TAKEN}`]);
      assert.deepEqual(next.log, ["Archiving the message"]);
      assert.strictEqual(next.task, "tidy up this message");
      assert.notStrictEqual(next.requestId, asked.requestId);
      assert.deepEqual(test.states.at(-1), { ...IDLE, highlighted: true, acting: true });
    });

    it("tells the model what the press changed in the window", async () => {
      const test = await opened();
      const asked = await begun(test);
      const undo = control(7, "Undo", { x: 400, y: 58, w: 60, h: 24 });
      test.whenActed(() => test.setElements([TOOLBAR, STATUS, REPLY_ALL, JUNK, DELETE, undo]));
      const next = await stepped(test, asked, step("press", { target: keyOf(asked, "Archive") }));
      assert.deepEqual(next.history, [
        'pressed "Archive": 1 control appeared or changed (such as "Undo"); 1 went away or changed',
      ]);
      // The next step is chosen among the controls as they are now.
      assert.deepEqual(next.candidates.map(({ description }) => description).toSorted(), [
        'button "Delete", in Toolbar',
        'button "Move to Junk", in Toolbar',
        'button "Reply All", in Toolbar',
        'button "Undo", in Toolbar',
      ]);
      // Read to begin, read again before the press, and read once after it.
      assert.strictEqual(test.reads.length, 3);
    });

    it("rings the control under its own name when the step says nothing", async () => {
      const test = await opened();
      const asked = await begun(test);
      const next = await stepped(test, asked, step("press", { target: keyOf(asked, "Archive") }));
      assert.deepEqual(test.drawn.at(-1)?.marks, [
        { frame: { x: 400, y: 58, width: 60, height: 24 }, name: "Archive" },
      ]);
      assert.deepEqual(next.log, []);
    });

    it("presses a control that is out of view without drawing a ring", async () => {
      const test = await opened({
        elements: [TOOLBAR, STATUS, control(2, "Archive", { x: 400, y: 2_000, w: 60, h: 24 })],
      });
      const asked = await begun(test);
      await stepped(test, asked, step("press", { target: keyOf(asked, "Archive"), say: "Filing" }));
      assert.deepEqual(test.acted, ["press 2"]);
      assert.deepEqual(test.drawn, []);
    });

    it("presses the one of two controls with the same name that was meant", async () => {
      const test = await opened({
        elements: [
          TOOLBAR,
          STATUS,
          control(1, "Open", { x: 300, y: 58, w: 60, h: 24 }),
          control(2, "Open", { x: 700, y: 600, w: 60, h: 24 }, { parentIndex: 90n }),
        ],
      });
      const asked = await begun(test);
      const lower = asked.candidates.find(({ description }) => description === 'button "Open"');
      await stepped(test, asked, step("press", { target: lower?.key ?? "" }));
      assert.deepEqual(test.acted, ["press 2"]);
    });

    it("does not press a control that has gone by the time the window is read again", async () => {
      const test = await opened();
      const asked = await begun(test);
      test.setElements([TOOLBAR, STATUS, REPLY_ALL, JUNK, DELETE]);
      const next = await stepped(
        test,
        asked,
        step("press", { target: keyOf(asked, "Archive"), say: "Archiving the message" }),
      );
      assert.deepEqual(test.acted, []);
      assert.deepEqual(test.drawn, []);
      assert.deepEqual(next.history, [
        'pressed "Archive": that control is no longer in the window',
      ]);
      assert.strictEqual(
        next.candidates.some(({ description }) => description.includes("Archive")),
        false,
      );
    });

    it("goes on when the app does not take the press, and says so to the model", async () => {
      const test = await opened({ actorFails: true });
      const asked = await begun(test);
      const next = await stepped(test, asked, step("press", { target: keyOf(asked, "Archive") }));
      assert.deepEqual(test.acted, ["press 2"]);
      assert.deepEqual(next.history, [
        `pressed "Archive", but the app did not take it: ${UNCHANGED}`,
      ]);
      assert.strictEqual(test.states.at(-1)?.acting, true);
      // The error's own words may quote the screen, so only a code is logged.
      assert.deepEqual(
        test.logged.find(({ message }) => message === "a step did not go through")?.fields,
        { action: "press", code: "failed" },
      );
    });
  });

  describe("ending", () => {
    it("ends when the model says it is done, and takes the ring down", async () => {
      const test = await opened();
      const asked = await begun(test);
      const next = await stepped(
        test,
        asked,
        step("press", { target: keyOf(asked, "Archive"), say: "Archiving the message" }),
      );
      assert.strictEqual(test.clears(), 0);
      assert.deepEqual(
        await test.session.resolve(next.requestId, step("done", { say: " Archived it. " })),
        ended("Archived it.", true, ["Archiving the message"]),
      );
      assert.strictEqual(test.clears(), 1);
      assert.deepEqual(test.states.at(-1), IDLE);
      // The task is over, so its last request cannot be answered twice.
      assert.deepEqual(await test.session.resolve(next.requestId, step("done")), REPLACED);
      assert.deepEqual(test.acted, ["press 2"]);
    });

    it.each([
      ["is done and says nothing", step("done"), "task-done", true],
      ["is done and says only spaces", step("done", { say: "   " }), "task-done", true],
      [
        "is stuck and says why",
        step("stuck", { say: "There is no archive." }),
        "There is no archive.",
        false,
      ],
      ["is stuck and says nothing", step("stuck"), "task-stuck", false],
    ] as const)("ends when the model %s", async (_name, answer, text, finished) => {
      const test = await opened();
      const asked = await begun(test);
      assert.deepEqual(await test.session.resolve(asked.requestId, answer), ended(text, finished));
      assert.deepEqual(test.states.at(-1), IDLE);
      assert.deepEqual(test.acted, []);
    });

    it.each([
      ["a choice", { kind: "choice", choice: "c1", probabilities: { c1: 1 } }, "cannot-continue"],
      [
        "a written reply",
        { kind: "reply", text: "Press Archive.", steps: ["c1"] },
        "cannot-continue",
      ],
      ["a refusal", { kind: "refusal" }, "cannot-continue"],
      [
        "no answer",
        { kind: "unavailable", reason: "The campus model did not answer." },
        "The campus model did not answer.",
      ],
    ] as const)(
      "ends without acting when the model gives %s for a step",
      async (_name, answer, text) => {
        const test = await opened();
        const asked = await begun(test);
        assert.deepEqual(await test.session.resolve(asked.requestId, answer), ended(text, false));
        assert.deepEqual(test.states.at(-1), IDLE);
        assert.deepEqual(test.acted, []);
      },
    );

    it.each([
      ["which control is meant", "get rid of this message", "target"],
      ["a question in words", "what does the archive button do", "reply"],
    ] as const)("shows nothing when a step answers %s", async (_name, command, question) => {
      const test = await opened();
      const located = await test.session.locate(command);
      assert.strictEqual(located.kind === "needs-model" && located.question, question);
      if (located.kind !== "needs-model") return;
      assert.deepEqual(
        await test.session.resolve(located.requestId, step("press", { target: "c1", say: "Hi" })),
        { kind: "shown", shown: { kind: "nothing", reason: "not-found:Mail" }, ms: 0 },
      );
      assert.deepEqual(test.acted, []);
      assert.deepEqual(test.drawn, []);
    });

    it(`stops after ${LIVE_MAX_STEPS} steps`, async () => {
      const test = await opened();
      let asked = await begun(test);
      // Down and up in turn: the same step twice with nothing to show ends a task sooner.
      for (let taken = 1; taken < LIVE_MAX_STEPS; taken++)
        asked = await stepped(
          test,
          asked,
          step("scroll", { text: taken % 2 === 0 ? "up" : "down" }),
        );
      assert.strictEqual(asked.history?.length, LIVE_MAX_STEPS - 1);
      assert.deepEqual(
        await test.session.resolve(asked.requestId, step("scroll", { text: "up" })),
        ended("too-many-steps:12", false),
      );
      assert.strictEqual(test.acted.length, LIVE_MAX_STEPS);
      assert.deepEqual(test.states.at(-1), IDLE);
    });

    it("stops when the same step has changed nothing twice running", async () => {
      const test = await opened();
      const asked = await begun(test, "scroll down");
      const next = await stepped(test, asked, step("scroll", { text: "down", say: "Scrolling" }));
      assert.deepEqual(
        await test.session.resolve(
          next.requestId,
          step("scroll", { text: "down", say: "Scrolling again" }),
        ),
        ended("no-effect", false, ["Scrolling", "Scrolling again"]),
      );
      assert.strictEqual(test.acted.length, 2);
      assert.deepEqual(test.states.at(-1), IDLE);
    });

    it("goes on when a press the app took is made again, as zooming three times needs", async () => {
      const test = await opened();
      let asked = await begun(test, "archive three times");
      for (let taken = 0; taken < 3; taken++)
        asked = await stepped(test, asked, step("press", { target: keyOf(asked, "Archive") }));
      assert.deepEqual(test.acted, ["press 2", "press 2", "press 2"]);
      assert.strictEqual(asked.history?.at(-1), `pressed "Archive": ${TAKEN}`);
    });

    it("stops when the app has refused the same press twice running", async () => {
      const test = await opened({ actorFails: true });
      const asked = await begun(test);
      const next = await stepped(test, asked, step("press", { target: keyOf(asked, "Archive") }));
      assert.deepEqual(
        await test.session.resolve(
          next.requestId,
          step("press", { target: keyOf(next, "Archive") }),
        ),
        ended("no-effect", false),
      );
    });

    it("does not take a key pressed twice for a step that did nothing", async () => {
      const test = await opened({ elements: WITH_FIELDS });
      let asked = await begun(test, "move to the third field");
      for (let taken = 0; taken < 3; taken++)
        asked = await stepped(test, asked, step("key", { text: "tab" }));
      assert.deepEqual(test.acted, ["key tab", "key tab", "key tab"]);
      assert.strictEqual(asked.history?.length, 3);
    });

    it("ends the task, and frees the bar, when the reader fails under a step", async () => {
      const test = await opened();
      const asked = await begun(test);
      test.breakDriver();
      assert.deepEqual(
        await test.session.resolve(
          asked.requestId,
          step("press", { target: keyOf(asked, "Archive") }),
        ),
        ended("cannot-read:Mail", false),
      );
      assert.deepEqual(test.acted, []);
      assert.strictEqual(test.states.at(-1)?.acting, undefined);
    });

    it("sends no key when the reader fails, and ends the task", async () => {
      const test = await opened();
      const asked = await begun(test);
      test.breakDriver();
      const result = await test.session.resolve(asked.requestId, step("key", { text: "down" }));
      assert.strictEqual(result.kind === "shown" && result.shown.kind, "done");
      assert.deepEqual(test.acted, []);
      assert.strictEqual(test.states.at(-1)?.acting, undefined);
    });

    it("tells the actor whether an app is still wanted when it comes to start it", async () => {
      const test = await opened();
      const asked = await begun(test, "open the calculator");
      await stepped(test, asked, step("open", { text: "Calculator" }));
      assert.deepEqual(test.wanted, [true]);
    });

    describe("a window that stops being one Live may act in", () => {
      const SETTINGS: WindowInfo = { ...MAIL, appName: "System Settings", title: "General" };
      const PRIVACY: WindowInfo = { ...SETTINGS, title: "Privacy & Security" };

      it("ends the task when a press turns the window into one", async () => {
        const test = await opened({ windows: [HARNESS, SETTINGS] });
        const asked = await begun(test, "turn on dark mode");
        test.whenActed(() => test.setWindows([HARNESS, PRIVACY]));
        assert.deepEqual(
          await test.session.resolve(
            asked.requestId,
            step("press", { target: keyOf(asked, "Archive") }),
          ),
          ended("blocked-app:System Settings", false),
        );
        assert.deepEqual(test.acted, ["press 2"]);
      });

      it("presses nothing when it became one while the model was answering", async () => {
        const test = await opened({ windows: [HARNESS, SETTINGS] });
        const asked = await begun(test, "turn on dark mode");
        test.setWindows([HARNESS, PRIVACY]);
        assert.deepEqual(
          await test.session.resolve(
            asked.requestId,
            step("press", { target: keyOf(asked, "Archive") }),
          ),
          ended("blocked-app:System Settings", false),
        );
        assert.deepEqual(test.acted, []);
      });

      it("sends no key to it either", async () => {
        const test = await opened({ windows: [HARNESS, SETTINGS] });
        const asked = await begun(test, "go down");
        test.setWindows([HARNESS, PRIVACY]);
        assert.deepEqual(
          await test.session.resolve(asked.requestId, step("key", { text: "down" })),
          ended("blocked-app:System Settings", false),
        );
        assert.deepEqual(test.acted, []);
      });

      it("sends no key to a window that has closed", async () => {
        const test = await opened();
        const asked = await begun(test, "go down");
        test.setWindows([HARNESS]);
        assert.deepEqual(
          await test.session.resolve(asked.requestId, step("scroll", { text: "down" })),
          ended("window-gone:Mail", false),
        );
        assert.deepEqual(test.acted, []);
      });

      it("does not switch to a window that turned into a terminal's", async () => {
        const test = await opened({ windows: [HARNESS, MAIL, NOTES] });
        const asked = await begun(test, "go to my notes");
        test.setWindows([HARNESS, MAIL, { ...NOTES, appName: "Notes (terminal)" }]);
        const next = await stepped(
          test,
          asked,
          step("switch", { target: keyOf(asked, "Shopping") }),
        );
        assert.deepEqual(test.acted, []);
        assert.match(next.history?.at(-1) ?? "", /no longer one that can be switched to$/);
      });
    });

    describe("text and fields that would run something", () => {
      it("ends the task before typing an address that runs script", async () => {
        const test = await opened({ elements: WITH_FIELDS });
        const asked = await begun(test, "search for tide pools");
        assert.deepEqual(
          await test.session.resolve(
            asked.requestId,
            step("type", {
              target: keyOf(asked, "Search"),
              text: "javascript:document.forms[0].submit()",
              submit: true,
            }),
          ),
          ended("wont-run", false),
        );
        assert.deepEqual(test.acted, []);
      });

      it("never types into a field that sits in a terminal panel", async () => {
        const panel = control(30, "Terminal", undefined, { role: "AXGroup" });
        const input = control(
          31,
          "Input",
          { x: 100, y: 500, w: 400, h: 24 },
          { role: "AXTextArea", parentIndex: 30n },
        );
        const test = await opened({ elements: [...WITH_FIELDS, panel, input] });
        const asked = await begun(test, "list the files");
        assert.deepEqual(
          await test.session.resolve(
            asked.requestId,
            step("type", { target: keyOf(asked, "Input"), text: "ls" }),
          ),
          ended("wont-run", false),
        );
        assert.deepEqual(test.acted, []);
      });

      it("types into a field on a page that is only called a console", async () => {
        const page = control(30, "Cloud console", undefined, { role: "AXWebArea" });
        const name = control(
          31,
          "Project name",
          { x: 100, y: 500, w: 400, h: 24 },
          { role: "AXTextField", parentIndex: 30n },
        );
        const test = await opened({ elements: [...WITH_FIELDS, page, name] });
        const asked = await begun(test, "name the project tide");
        await stepped(
          test,
          asked,
          step("type", { target: keyOf(asked, "Project name"), text: "tide" }),
        );
        assert.deepEqual(test.acted, ['type 31 "tide"']);
      });

      it("skips a press on a field and tells the model why", async () => {
        const test = await opened({ elements: WITH_FIELDS });
        const asked = await begun(test, "search for tide pools");
        const next = await stepped(test, asked, step("press", { target: keyOf(asked, "Search") }));
        assert.deepEqual(test.acted, []);
        assert.deepEqual(next.history, [
          'pressed "Search": a field is typed into, not pressed, so nothing was done',
        ]);
      });

      it("ends the task on a button inside a frame that checks for a person", async () => {
        const frame = control(20, "reCAPTCHA challenge expires in two minutes", undefined, {
          role: "AXGroup",
        });
        const verify = control(
          21,
          "Verify",
          { x: 300, y: 400, w: 80, h: 24 },
          { parentIndex: 20n },
        );
        const test = await opened({ elements: [...WITH_FIELDS, frame, verify] });
        const asked = await begun(test, "sign me up");
        assert.deepEqual(
          await test.session.resolve(
            asked.requestId,
            step("press", { target: keyOf(asked, "Verify") }),
          ),
          ended("human-check", false),
        );
        assert.deepEqual(test.acted, []);
      });
    });

    describe("in an app that shows no controls", () => {
      const NOTE =
        "note: this app shows no controls to read, so only key, scroll, switch and open can do anything here, and what they do cannot be seen";
      const UNSEEN =
        "this app shows no controls to read, so what the step did cannot be seen; it was sent once";

      it("still begins a task, and tells the model what can work there", async () => {
        const test = await opened({ elements: [] });
        const asked = await begun(test, "go back");
        assert.deepEqual(asked.candidates, []);
        assert.deepEqual(asked.history, [NOTE]);
      });

      it("sends a key once and says the result cannot be seen", async () => {
        const test = await opened({ elements: [] });
        const asked = await begun(test, "go back");
        const before = test.reads.length;
        const next = await stepped(test, asked, step("key", { text: "back" }));
        assert.deepEqual(test.acted, ["key back"]);
        assert.deepEqual(next.history, [NOTE, `pressed the back key: ${UNSEEN}`]);
        // No second look: there is nothing to wait for in a window that shows nothing.
        assert.strictEqual(test.reads.length, before + 1);
      });

      it("does not take an unseen result for a step that did nothing", async () => {
        const test = await opened({ elements: [] });
        let asked = await begun(test, "scroll down three times");
        for (let taken = 0; taken < 3; taken++)
          asked = await stepped(test, asked, step("scroll", { text: "down" }));
        assert.strictEqual(test.acted.length, 3);
      });

      it("still reports a window title that changed", async () => {
        const test = await opened({ elements: [] });
        const asked = await begun(test, "go back");
        test.whenActed(() => test.setWindows([HARNESS, { ...MAIL, title: "Drafts" }]));
        const next = await stepped(test, asked, step("key", { text: "back" }));
        assert.strictEqual(
          next.history?.at(-1),
          'pressed the back key: the window title became "Drafts"',
        );
      });

      it("says so when a switch lands in one", async () => {
        const test = await opened({ windows: [HARNESS, MAIL, NOTES] });
        test.setWindowElements(NOTES.windowId, []);
        const asked = await begun(test, "go to my notes");
        const next = await stepped(
          test,
          asked,
          step("switch", { target: keyOf(asked, "Shopping") }),
        );
        assert.match(next.history?.at(-1) ?? "", /, which shows no controls to read$/);
      });
    });

    it("goes on when the same step is taken again after it changed something", async () => {
      const test = await opened();
      const asked = await begun(test, "scroll down");
      const first = await stepped(test, asked, step("scroll", { text: "down" }));
      test.whenActed(() => test.setElements([]));
      const second = await stepped(test, first, step("scroll", { text: "down" }));
      test.whenActed(() => undefined);
      const third = await stepped(test, second, step("scroll", { text: "down" }));
      assert.strictEqual(third.history?.length, 3);
      assert.strictEqual(test.acted.length, 3);
    });

    it("counts a step it could not take toward that limit", async () => {
      const test = await opened();
      let asked = await begun(test);
      for (let taken = 1; taken < LIVE_MAX_STEPS; taken++)
        asked = await stepped(test, asked, step("press", { target: "c99" }));
      assert.deepEqual(
        await test.session.resolve(asked.requestId, step("press", { target: "c99" })),
        ended("too-many-steps:12", false),
      );
      assert.deepEqual(test.acted, []);
    });

    it("stops once the task has taken longer than its time", async () => {
      const test = await opened();
      const asked = await begun(test);
      test.advance(LIVE_TASK_LIFETIME_MS);
      const next = await stepped(test, asked, step("scroll", { text: "down" }));
      test.advance(1);
      assert.deepEqual(
        await test.session.resolve(next.requestId, step("scroll", { text: "down" })),
        ended("took-too-long", false, [], LIVE_TASK_LIFETIME_MS + 1),
      );
      assert.deepEqual(test.states.at(-1), IDLE);
    });

    it("does not carry out an answer that arrives after the time is up", async () => {
      const test = await opened();
      const asked = await begun(test);
      test.advance(LIVE_TASK_LIFETIME_MS + 1);
      assert.deepEqual(
        await test.session.resolve(
          asked.requestId,
          step("press", { target: keyOf(asked, "Archive"), say: "Archiving the message" }),
        ),
        ended("took-too-long", false, [], LIVE_TASK_LIFETIME_MS + 1),
      );
      assert.deepEqual(test.acted, []);
      assert.deepEqual(test.drawn, []);
    });

    it("keeps the words of a step it could not take out of what it tells the person", async () => {
      const test = await opened();
      const asked = await begun(test);
      test.setElements([]);
      const next = await stepped(
        test,
        asked,
        step("press", { target: keyOf(asked, "Archive"), say: "Archiving the message" }),
      );
      assert.deepEqual(test.acted, []);
      assert.deepEqual(next.log, []);
    });

    it("keeps the words of an app it could not find out of what it tells the person", async () => {
      const test = await opened();
      const asked = await begun(test, "open the calculator");
      const next = await stepped(
        test,
        asked,
        step("open", { text: "Calculator", say: "Opening the calculator" }),
      );
      assert.deepEqual(next.log, []);
    });
  });

  describe("asking the person first", () => {
    const askedToDelete = async (test: Opened) => {
      const asked = await begun(test);
      const question = confirms(
        await test.session.resolve(
          asked.requestId,
          step("press", { target: keyOf(asked, "Delete"), say: "Deleting the message" }),
        ),
      );
      return { asked, question };
    };

    it("asks before pressing a control that may lose something, and presses nothing yet", async () => {
      const test = await opened();
      const { asked, question } = await askedToDelete(test);
      assert.deepEqual(question, {
        kind: "needs-confirm",
        requestId: "live-2",
        action: "confirm-press:Delete:Mail",
        log: [],
      });
      assert.deepEqual(test.acted, []);
      assert.deepEqual(test.drawn, []);
      assert.strictEqual(test.states.at(-1)?.acting, true);
      // The model's answer is spent: it cannot be sent again to get past the question.
      assert.deepEqual(
        await test.session.resolve(asked.requestId, step("press", { target: "c1" })),
        REPLACED,
      );
      assert.deepEqual(test.acted, []);
    });

    it("ends the task and presses nothing when the person says no", async () => {
      const test = await opened();
      const { question } = await askedToDelete(test);
      assert.deepEqual(
        await test.session.confirm(question.requestId, false),
        ended("not-allowed", false),
      );
      assert.deepEqual(test.acted, []);
      assert.deepEqual(test.states.at(-1), IDLE);
      assert.deepEqual(await test.session.confirm(question.requestId, true), REPLACED);
      assert.deepEqual(test.acted, []);
    });

    it("presses once the person says yes, and only once", async () => {
      const test = await opened();
      const { question } = await askedToDelete(test);
      const next = asksStep(await test.session.confirm(question.requestId, true));
      assert.deepEqual(test.acted, ["press 4"]);
      assert.deepEqual(next.history, [`pressed "Delete": ${TAKEN}`]);
      assert.deepEqual(next.log, ["Deleting the message"]);
      assert.deepEqual(await test.session.confirm(question.requestId, true), REPLACED);
      assert.deepEqual(test.acted, ["press 4"]);
    });

    it("presses nothing for an answer to a question it did not ask", async () => {
      const test = await opened();
      const { question } = await askedToDelete(test);
      assert.deepEqual(await test.session.confirm("live-99", true), REPLACED);
      assert.deepEqual(await test.session.confirm("", true), REPLACED);
      assert.deepEqual(test.acted, []);
      // The real question is still open.
      asksStep(await test.session.confirm(question.requestId, true));
      assert.deepEqual(test.acted, ["press 4"]);
    });

    it("answers a yes with nothing to do when no question is open", async () => {
      const test = await opened();
      assert.deepEqual(await test.session.confirm("live-1", true), REPLACED);
      const asked = await begun(test);
      assert.deepEqual(await test.session.confirm(asked.requestId, true), REPLACED);
      assert.deepEqual(test.acted, []);
    });
  });

  describe("typing", () => {
    it("types into a search field and presses Enter without asking", async () => {
      const test = await opened({ elements: WITH_FIELDS });
      const asked = await begun(test, "search for tide pools");
      const next = await stepped(
        test,
        asked,
        step("type", { target: keyOf(asked, "Search"), text: "tide pools", submit: true }),
      );
      assert.deepEqual(test.acted, ['type 5 "tide pools" enter']);
      assert.deepEqual(next.history, [
        `typed "tide pools" into "Search" and pressed Enter: ${TAKEN}`,
      ]);
    });

    it("types into an ordinary field without asking when Enter is not pressed", async () => {
      const test = await opened({ elements: WITH_FIELDS });
      const asked = await begun(test, "write a reply");
      await stepped(
        test,
        asked,
        step("type", { target: keyOf(asked, "Message"), text: "See you at noon", say: "Writing" }),
      );
      assert.deepEqual(test.acted, ['type 6 "See you at noon"']);
      assert.deepEqual(test.drawn.at(-1)?.marks, [
        { frame: { x: 120, y: 300, width: 600, height: 200 }, name: "Writing" },
      ]);
    });

    it("asks before pressing Enter in a field that is not for searching", async () => {
      const test = await opened({ elements: WITH_FIELDS });
      const asked = await begun(test, "write a reply");
      const question = confirms(
        await test.session.resolve(
          asked.requestId,
          step("type", { target: keyOf(asked, "Message"), text: "See you at noon", submit: true }),
        ),
      );
      assert.strictEqual(question.action, "confirm-submit:See you at noon:Message");
      assert.deepEqual(test.acted, []);
      asksStep(await test.session.confirm(question.requestId, true));
      assert.deepEqual(test.acted, ['type 6 "See you at noon" enter']);
    });

    it("types text with a line break in it as one line", async () => {
      const test = await opened({ elements: WITH_FIELDS });
      const asked = await begun(test, "write a reply");
      await stepped(
        test,
        asked,
        step("type", { target: keyOf(asked, "Message"), text: "first\nsecond\r\nthird\tfourth" }),
      );
      assert.deepEqual(test.acted, ['type 6 "first second third fourth"']);
    });

    it("clears a field when the text is empty", async () => {
      const test = await opened({ elements: WITH_FIELDS });
      const asked = await begun(test, "clear the search");
      await stepped(test, asked, step("type", { target: keyOf(asked, "Search"), text: "" }));
      assert.deepEqual(test.acted, ['type 5 ""']);
    });

    it("types nothing into a control that is not a field", async () => {
      const test = await opened({ elements: WITH_FIELDS });
      const asked = await begun(test);
      const next = await stepped(
        test,
        asked,
        step("type", { target: keyOf(asked, "Archive"), text: "hello" }),
      );
      assert.deepEqual(test.acted, []);
      assert.deepEqual(next.history, [`typed "hello" into "Archive": ${UNUSABLE}`]);
    });
  });

  describe("password fields", () => {
    const FRAME = { x: 120, y: 300, w: 300, h: 24 };

    it("never offers a password field to the model", async () => {
      const test = await opened({
        elements: [
          ...WITH_FIELDS,
          control(7, "Passphrase", FRAME, { role: "AXSecureTextField" }),
          control(8, "Access code", FRAME, { role: "AXTextField", isPassword: true }),
        ],
      });
      const asked = await begun(test, "sign me in with my passphrase");
      assert.deepEqual(
        asked.candidates.filter(({ description }) =>
          /passphrase|access code|secure/i.test(description),
        ),
        [],
      );
      assert.strictEqual(asked.candidates.length, 6);
    });

    it("ends the task before typing into a field named for a password", async () => {
      const test = await opened({
        elements: [...WITH_FIELDS, control(7, "Password", FRAME, { role: "AXTextField" })],
      });
      const asked = await begun(test, "sign me in");
      assert.deepEqual(
        await test.session.resolve(
          asked.requestId,
          step("type", { target: keyOf(asked, "Password"), text: "hunter2", say: "Signing in" }),
        ),
        ended("wont-touch-secret", false),
      );
      assert.deepEqual(test.acted, []);
      assert.deepEqual(test.drawn, []);
      assert.deepEqual(test.states.at(-1), IDLE);
    });

    it("ends the task when a field has become a password field by the time it is read again", async () => {
      const field = control(7, "Account", FRAME, { role: "AXTextField" });
      const test = await opened({ elements: [...WITH_FIELDS, field] });
      const asked = await begun(test, "sign me in");
      test.setElements([...WITH_FIELDS, { ...field, isPassword: true }]);
      const result = await test.session.resolve(
        asked.requestId,
        step("type", { target: keyOf(asked, "Account"), text: "hunter2" }),
      );
      assert.strictEqual(result.kind === "shown" && result.shown.kind, "done");
      assert.strictEqual(
        result.kind === "shown" && result.shown.kind === "done" && result.shown.text,
        "wont-touch-secret",
      );
      assert.deepEqual(test.acted, []);
    });
  });

  describe("a check that a person is there", () => {
    const ROBOT = control(
      7,
      "I'm not a robot",
      { x: 120, y: 300, w: 200, h: 24 },
      { role: "AXCheckBox" },
    );

    it("ends the task without pressing it", async () => {
      const test = await opened({ elements: [...WITH_FIELDS, ROBOT] });
      const asked = await begun(test, "sign me up");
      assert.deepEqual(
        await test.session.resolve(
          asked.requestId,
          step("press", { target: keyOf(asked, "I'm not a robot"), say: "Ticking the box" }),
        ),
        ended("human-check", false),
      );
      assert.deepEqual(test.acted, []);
      assert.deepEqual(test.drawn, []);
      assert.deepEqual(test.states.at(-1), IDLE);
    });

    it("does not press a control that has turned into one by the time it is read again", async () => {
      const button = control(7, "Next", { x: 120, y: 300, w: 200, h: 24 });
      const test = await opened({ elements: [...WITH_FIELDS, button] });
      const asked = await begun(test, "sign me up");
      test.setElements([...WITH_FIELDS, { ...button, label: "Security check" }]);
      const next = await stepped(test, asked, step("press", { target: keyOf(asked, "Next") }));
      // Under a new name it is another control, so the step no longer names anything.
      assert.deepEqual(test.acted, []);
      assert.deepEqual(next.history, ['pressed "Next": that control is no longer in the window']);
    });
  });

  describe("keys and scrolling", () => {
    it("asks before Enter, which acts on whatever holds the keyboard", async () => {
      const test = await opened();
      const asked = await begun(test);
      const question = confirms(
        await test.session.resolve(asked.requestId, step("key", { text: "enter" })),
      );
      assert.strictEqual(question.action, "confirm-key:enter:Mail");
      assert.deepEqual(test.acted, []);
      asksStep(await test.session.confirm(question.requestId, true));
      assert.deepEqual(test.acted, ["key enter"]);
    });

    it("presses Enter without asking straight after typing into a search field", async () => {
      const test = await opened({ elements: WITH_FIELDS });
      const asked = await begun(test, "search for tide pools");
      const typed = await stepped(
        test,
        asked,
        step("type", { target: keyOf(asked, "Search"), text: "tide pools" }),
      );
      const next = await stepped(test, typed, step("key", { text: "enter" }));
      assert.deepEqual(test.acted, ['type 5 "tide pools"', "key enter"]);
      assert.strictEqual(next.history?.at(-1), `pressed the enter key: ${TAKEN}`);
    });

    it("asks before Enter again once another step has come between", async () => {
      const test = await opened({ elements: WITH_FIELDS });
      const asked = await begun(test, "search for tide pools");
      const typed = await stepped(
        test,
        asked,
        step("type", { target: keyOf(asked, "Search"), text: "tide pools" }),
      );
      const scrolled = await stepped(test, typed, step("scroll", { text: "down" }));
      confirms(await test.session.resolve(scrolled.requestId, step("key", { text: "enter" })));
      assert.deepEqual(test.acted, ['type 5 "tide pools"', "scroll down"]);
    });

    it("asks before Enter after typing into a field that is not for searching", async () => {
      const test = await opened({ elements: WITH_FIELDS });
      const asked = await begun(test, "write a reply");
      const typed = await stepped(
        test,
        asked,
        step("type", { target: keyOf(asked, "Message"), text: "See you at noon" }),
      );
      confirms(await test.session.resolve(typed.requestId, step("key", { text: "enter" })));
    });

    it("presses a key that only moves about at once, and shows what it says", async () => {
      const test = await opened();
      const asked = await begun(test);
      const next = await stepped(
        test,
        asked,
        step("key", { text: "pagedown", say: "Moving down the page" }),
      );
      assert.deepEqual(test.acted, ["key pagedown"]);
      assert.deepEqual(test.drawn, [{ window: BOUNDS, marks: [], note: "Moving down the page" }]);
      assert.deepEqual(next.history, [`pressed the pagedown key: ${TAKEN}`]);
      assert.deepEqual(next.log, ["Moving down the page"]);
    });

    it.each([
      ["down", "scroll down"],
      ["up", "scroll up"],
      ["sideways", "scroll down"],
    ] as const)("scrolls %s at once", async (text, line) => {
      const test = await opened();
      const asked = await begun(test);
      await stepped(test, asked, step("scroll", { text }));
      assert.deepEqual(test.acted, [line]);
    });

    it("tells the model the controls moved after a scroll", async () => {
      const test = await opened();
      const asked = await begun(test);
      const up = (element: WindowElement): WindowElement =>
        element.frame === undefined
          ? element
          : { ...element, frame: { ...element.frame, y: element.frame.y + 200 } };
      test.whenActed(() => test.setElements([TOOLBAR, STATUS, up(REPLY_ALL), up(ARCHIVE)]));
      const next = await stepped(test, asked, step("scroll", { text: "down" }));
      assert.deepEqual(next.history, [
        'scrolled down: 2 controls appeared or changed (such as "Reply All", "Archive"); 4 went away or changed',
      ]);
    });

    it("presses no key that is not one Live may press", async () => {
      const test = await opened();
      const asked = await begun(test);
      const next = await stepped(test, asked, step("key", { text: "ctrl+w" }));
      assert.deepEqual(test.acted, []);
      assert.deepEqual(next.history, [`pressed the ctrl+w key: ${UNUSABLE}`]);
    });
  });

  describe("a step that names nothing it was offered", () => {
    it("presses nothing for a control key that was not offered", async () => {
      const test = await opened();
      const asked = await begun(test);
      const next = await stepped(test, asked, step("press", { target: "c99", say: "Pressing it" }));
      assert.deepEqual(test.acted, []);
      assert.deepEqual(test.drawn, []);
      assert.deepEqual(next.history, [`pressed "a control": ${UNUSABLE}`]);
      // Only the first read: nothing was looked up for a step that could not be taken.
      assert.strictEqual(test.reads.length, 1);
    });

    it("takes a window key for no control, and a control key for no window", async () => {
      const test = await opened({ windows: [HARNESS, MAIL, NOTES] });
      const asked = await begun(test);
      const pressed = await stepped(
        test,
        asked,
        step("press", { target: keyOf(asked, "Shopping") }),
      );
      const switched = await stepped(
        test,
        pressed,
        step("switch", { target: keyOf(pressed, "Archive") }),
      );
      assert.deepEqual(test.acted, []);
      assert.deepEqual(switched.history, [
        `pressed "a control": ${UNUSABLE}`,
        'switched to the window "unknown": no open window has that key, so nothing was done',
      ]);
    });

    it("switches nowhere when the step names no window at all", async () => {
      const test = await opened({ windows: [HARNESS, MAIL, NOTES] });
      const asked = await begun(test);
      const next = await stepped(test, asked, step("switch"));
      assert.deepEqual(test.acted, []);
      assert.deepEqual(next.history, [`switched to the window "unknown": ${UNUSABLE}`]);
      assert.deepEqual(test.states.at(-1)?.target, { app: "Mail", windowTitle: "Inbox" });
    });
  });

  describe("moving to another window", () => {
    it("brings the window forward, makes it the target and takes the keyboard back", async () => {
      const test = await opened({ windows: [HARNESS, MAIL, NOTES] });
      const list = control(1, "New Note", { x: 300, y: 58, w: 70, h: 24 });
      test.setWindowElements(NOTES.windowId, [TOOLBAR, list]);
      test.whenActed(() => test.setWindows([HARNESS, MAIL, { ...NOTES, zIndex: 6n }]));
      const asked = await begun(test, "add milk to my shopping list");
      const next = await stepped(
        test,
        asked,
        step("switch", { target: keyOf(asked, "Shopping"), say: "Going to Notes" }),
      );
      assert.deepEqual(test.acted, ["focus 8"]);
      assert.deepEqual(test.bar, [{ near: BOUNDS }, "focus"]);
      assert.deepEqual(test.states.at(-1), {
        ...IDLE,
        target: { app: "Notes", windowTitle: "Shopping" },
        acting: true,
      });
      assert.strictEqual(next.app, "Notes");
      assert.strictEqual(next.windowTitle, "Shopping");
      assert.deepEqual(next.candidates, [
        { key: "c1", description: 'button "New Note", in Toolbar' },
      ]);
      assert.deepEqual(next.windows, [{ key: "w1", description: 'window "Inbox" of Mail' }]);
      assert.deepEqual(next.history, [
        'switched to the window "Shopping (Notes)": the window in front is now Shopping (Notes)',
      ]);
      assert.deepEqual(next.log, ["Going to Notes"]);
      // The next step lands in the window it switched to.
      await stepped(test, next, step("press", { target: keyOf(next, "New Note") }));
      assert.deepEqual(test.acted, ["focus 8", "press 1"]);
      assert.strictEqual(test.reads.at(-1)?.windowId, NOTES.windowId);
    });

    it("stays where it is when the window does not come forward", async () => {
      const test = await opened({ windows: [HARNESS, MAIL, NOTES], actorFails: true });
      const asked = await begun(test);
      const next = await stepped(test, asked, step("switch", { target: keyOf(asked, "Shopping") }));
      assert.strictEqual(next.app, "Mail");
      assert.deepEqual(next.history, [
        'switched to the window "Shopping (Notes)", but the app did not take it: the window in front is now Inbox (Mail)',
      ]);
      assert.deepEqual(test.states.at(-1)?.target, { app: "Mail", windowTitle: "Inbox" });
    });

    it("follows a press to the window it brought in front", async () => {
      const test = await opened();
      const dialog = { ...MAIL, windowId: 9n, title: "Save changes?", zIndex: 6n };
      test.whenActed(() => test.setWindows([HARNESS, MAIL, dialog]));
      const asked = await begun(test);
      const next = await stepped(test, asked, step("press", { target: keyOf(asked, "Archive") }));
      assert.strictEqual(next.windowTitle, "Save changes?");
      assert.deepEqual(next.history, [
        'pressed "Archive": the window in front is now Save changes? (Mail)',
      ]);
      assert.deepEqual(test.states.at(-1)?.target, { app: "Mail", windowTitle: "Save changes?" });
      assert.strictEqual(test.bar.at(-1), "focus");
      assert.strictEqual(test.reads.at(-1)?.windowId, 9n);
    });

    it("ends the task when a press brings another app's window in front", async () => {
      const test = await opened();
      test.whenActed(() => test.setWindows([HARNESS, MAIL, { ...NOTES, zIndex: 6n }]));
      const asked = await begun(test);
      assert.deepEqual(
        await test.session.resolve(
          asked.requestId,
          step("press", { target: keyOf(asked, "Archive"), say: "Archiving the message" }),
        ),
        ended("other-app-in-front:Notes", false, ["Archiving the message"]),
      );
      assert.deepEqual(test.acted, ["press 2"]);
      assert.deepEqual(test.states.at(-1), IDLE);
      // Nothing in the other app's window was read.
      assert.strictEqual(
        test.reads.every((read) => read.windowId === MAIL.windowId),
        true,
      );
    });

    it.each([
      ["a password manager", { ...VAULT, zIndex: 6n }, "blocked-app:1Password"],
      ["a terminal", { ...TERMINAL, zIndex: 6n }, "blocked-app:Ghostty"],
      [
        "the system asking for a password",
        { ...VAULT, appName: "SecurityAgent", title: "", zIndex: 6n },
        "blocked-app:SecurityAgent",
      ],
    ] as const)("ends the task when a press brings %s in front", async (_name, front, text) => {
      const test = await opened();
      test.whenActed(() => test.setWindows([HARNESS, MAIL, front]));
      const asked = await begun(test);
      assert.deepEqual(
        await test.session.resolve(
          asked.requestId,
          step("press", { target: keyOf(asked, "Archive") }),
        ),
        ended(text, false),
      );
      assert.deepEqual(test.acted, ["press 2"]);
      assert.deepEqual(test.states.at(-1), IDLE);
      // Nothing in that window was read.
      assert.strictEqual(
        test.reads.every((read) => read.windowId === MAIL.windowId),
        true,
      );
    });

    it("stays in its window when only this app's own windows come in front", async () => {
      const test = await opened();
      test.whenActed(() => test.setWindows([{ ...HARNESS, zIndex: 20n }, MAIL]));
      const asked = await begun(test);
      const next = await stepped(test, asked, step("press", { target: keyOf(asked, "Archive") }));
      assert.strictEqual(next.app, "Mail");
      assert.deepEqual(test.bar, [{ near: BOUNDS }]);
    });
  });

  describe("starting an app", () => {
    it("starts an installed app and makes its new window the target", async () => {
      const test = await opened();
      test.installs(CALCULATOR);
      test.setWindowElements(CALCULATOR.windowId, [
        control(1, "Seven", { x: 300, y: 300, w: 40, h: 40 }),
      ]);
      const asked = await begun(test, "open the calculator");
      const next = await stepped(
        test,
        asked,
        step("open", { text: " Calculator ", say: "Opening Calculator" }),
      );
      assert.deepEqual(test.acted, ["open Calculator"]);
      assert.strictEqual(next.app, "Calculator");
      assert.deepEqual(next.candidates, [{ key: "c1", description: 'button "Seven"' }]);
      assert.deepEqual(next.history, [
        'opened the app " Calculator ": the window in front is now Calculator',
      ]);
      assert.deepEqual(test.states.at(-1), {
        ...IDLE,
        target: { app: "Calculator", windowTitle: "Calculator" },
        highlighted: true,
        acting: true,
      });
      assert.strictEqual(test.bar.at(-1), "focus");
      assert.deepEqual(test.drawn.at(-1), {
        window: BOUNDS,
        marks: [],
        note: "Opening Calculator",
      });
    });

    it("finds an app that was already open by its name", async () => {
      const running = { ...CALCULATOR, zIndex: 2n };
      const test = await opened({ windows: [HARNESS, MAIL, running] });
      test.installs(running);
      const asked = await begun(test, "open the calculator");
      const next = await stepped(test, asked, step("open", { text: "calculator" }));
      assert.strictEqual(next.app, "Calculator");
      assert.deepEqual(test.states.at(-1)?.target, {
        app: "Calculator",
        windowTitle: "Calculator",
      });
    });

    it("tells the model when no installed app has that name", async () => {
      const test = await opened();
      const asked = await begun(test, "open the calculator");
      const next = await stepped(test, asked, step("open", { text: "Calculator" }));
      assert.deepEqual(test.acted, ["open Calculator"]);
      assert.deepEqual(next.history, [
        'opened the app "Calculator": no installed app has that name',
      ]);
      assert.strictEqual(next.app, "Mail");
    });

    it("tells the model when the app has shown no window", async () => {
      const test = await opened();
      test.installs({ ...CALCULATOR, isOnScreen: false });
      const asked = await begun(test, "open the calculator");
      const next = await stepped(test, asked, step("open", { text: "Calculator" }));
      assert.deepEqual(next.history, [
        `opened the app "Calculator", but no window of it has appeared yet: ${UNCHANGED}`,
      ]);
      assert.strictEqual(next.app, "Mail");
    });

    it("goes on when the app could not be started", async () => {
      const test = await opened({ actorFails: true });
      test.installs(CALCULATOR);
      const asked = await begun(test, "open the calculator");
      const next = await stepped(test, asked, step("open", { text: "Calculator" }));
      assert.deepEqual(next.history, [
        `opened the app "Calculator", but the app did not take it: ${UNCHANGED}`,
      ]);
    });

    it.each([["Terminal"], ["kitty"], ["1Password"], ["TritonAI Harness"]] as const)(
      "ends the task without starting %s",
      async (name) => {
        const test = await opened();
        test.installs({ ...CALCULATOR, appName: name });
        const asked = await begun(test, `open ${name}`);
        assert.deepEqual(
          await test.session.resolve(asked.requestId, step("open", { text: name })),
          ended("blocked-open", false),
        );
        assert.deepEqual(test.acted, []);
      },
    );

    it("ends the task when the app it started turns out to be a terminal", async () => {
      const test = await opened();
      test.installs({ ...CALCULATOR, appName: "Ghostty", title: "~" });
      const asked = await begun(test, "open my shell");
      assert.deepEqual(
        await test.session.resolve(asked.requestId, step("open", { text: "Shell" })),
        ended("blocked-app:Ghostty", false),
      );
      assert.deepEqual(test.acted, ["open Shell"]);
      assert.strictEqual(test.reads.length, 1);
    });

    it("opens nothing for a step that names no app", async () => {
      const test = await opened();
      test.installs(CALCULATOR);
      const asked = await begun(test);
      const next = await stepped(test, asked, step("open", { text: "  " }));
      assert.deepEqual(test.acted, []);
      assert.deepEqual(next.history, [`opened the app "  ": ${UNUSABLE}`]);
    });
  });

  describe("stopping", () => {
    const press = (asked: Asked) => step("press", { target: keyOf(asked, "Archive") });

    it("stops on clear: a late answer is dropped and nothing is pressed", async () => {
      const test = await opened();
      const asked = await begun(test);
      test.session.clear();
      assert.deepEqual(test.states.at(-1), IDLE);
      assert.deepEqual(await test.session.resolve(asked.requestId, press(asked)), REPLACED);
      assert.deepEqual(test.acted, []);
      assert.strictEqual(test.reads.length, 1);
    });

    it("stops when Live is closed", async () => {
      const test = await opened();
      const asked = await begun(test);
      await test.session.toggle();
      assert.strictEqual(test.states.at(-1)?.acting, undefined);
      assert.strictEqual(test.states.at(-1)?.active, false);
      assert.deepEqual(await test.session.resolve(asked.requestId, press(asked)), REPLACED);
      assert.deepEqual(test.acted, []);
    });

    it("stops when the person asks where something is instead", async () => {
      const test = await opened();
      const asked = await begun(test);
      await test.session.locate("reply all");
      assert.deepEqual(test.states.at(-1), { ...IDLE, highlighted: true });
      assert.deepEqual(await test.session.resolve(asked.requestId, press(asked)), REPLACED);
      assert.deepEqual(test.acted, []);
    });

    it("drops the old task when a new one starts", async () => {
      const test = await opened();
      const first = await begun(test);
      const second = await begun(test, "delete this message");
      assert.notStrictEqual(first.requestId, second.requestId);
      assert.deepEqual(await test.session.resolve(first.requestId, press(first)), REPLACED);
      assert.deepEqual(test.acted, []);
      const next = await stepped(test, second, press(second));
      assert.strictEqual(next.task, "delete this message");
      assert.deepEqual(next.history?.length, 1);
    });

    it("drops a question for the person as well", async () => {
      const test = await opened();
      const asked = await begun(test);
      const question = confirms(
        await test.session.resolve(
          asked.requestId,
          step("press", { target: keyOf(asked, "Delete") }),
        ),
      );
      test.session.clear();
      assert.deepEqual(await test.session.confirm(question.requestId, true), REPLACED);
      assert.deepEqual(test.acted, []);
    });

    it("stops part way through a step, and looks at nothing more", async () => {
      const test = await opened();
      const asked = await begun(test);
      test.whenActed(() => test.session.clear());
      assert.deepEqual(await test.session.resolve(asked.requestId, press(asked)), REPLACED);
      assert.deepEqual(test.acted, ["press 2"]);
      // Read to begin and read again before the press. Not read after it.
      assert.strictEqual(test.reads.length, 2);
      assert.deepEqual(test.states.at(-1), IDLE);
      assert.strictEqual(test.clears(), 1);
    });
  });
});

describe("whether Live can be used", () => {
  const ready = {
    available: true,
    running: true,
    accessibilityPermission: true,
    screenRecordingPermission: true,
  };
  const input = {
    inThisBuild: true,
    enabled: true,
    platform: "darwin",
    computerUseEnabled: true,
    driver: ready,
  } as const;

  it.each([
    ["everything is in place", {}, { available: true }],
    [
      "the build is stable",
      { inThisBuild: false },
      { available: false, reason: "not-in-this-build" },
    ],
    [
      "the computer is not a Mac",
      { platform: "linux" },
      { available: false, reason: "unsupported-platform" },
    ],
    ["Live is off in Labs", { enabled: false }, { available: false, reason: "turned-off" }],
    [
      "Live is off in Labs and so is computer use",
      { enabled: false, computerUseEnabled: false },
      { available: false, reason: "turned-off" },
    ],
    [
      "Live is off in Labs on a computer it cannot run on",
      { enabled: false, platform: "win32" },
      { available: false, reason: "unsupported-platform" },
    ],
    [
      "computer use is off",
      { computerUseEnabled: false },
      { available: false, reason: "computer-use-off" },
    ],
    [
      "the driver is not bundled",
      { driver: { ...ready, available: false, running: false } },
      { available: false, reason: "not-in-this-build" },
    ],
    [
      "Accessibility is not granted",
      { driver: { ...ready, running: false, accessibilityPermission: false } },
      { available: false, reason: "permissions" },
    ],
    [
      "Screen Recording is not granted",
      { driver: { ...ready, running: false, screenRecordingPermission: false } },
      { available: false, reason: "permissions" },
    ],
    ["the driver did not start", { driver: { ...ready, running: false } }, { available: false }],
    ["the driver cannot be read", { driver: undefined }, { available: false }],
  ] as const)("when %s", (_name, change, expected) => {
    assert.deepEqual(resolveLiveAvailability({ ...input, ...change }), expected);
  });

  // The Linux preview reads through the accessibility bus, so computer use and the driver
  // do not come into it.
  const hyprland = {
    inThisBuild: true,
    enabled: true,
    platform: "linux",
    computerUseEnabled: false,
    driver: undefined,
    linux: { development: true, hyprland: true, accessibility: true },
  } as const;

  it.each([
    ["a development build on Hyprland with the accessibility bus", {}, { available: true }],
    [
      "the accessibility bus cannot be reached",
      { linux: { ...hyprland.linux, accessibility: false } },
      { available: false },
    ],
    ["Live is off in Labs", { enabled: false }, { available: false, reason: "turned-off" }],
    [
      "Live is off in Labs and the desktop is not Hyprland",
      { enabled: false, linux: { ...hyprland.linux, hyprland: false } },
      { available: false, reason: "unsupported-platform" },
    ],
    [
      "the build is Nightly",
      { linux: { ...hyprland.linux, development: false } },
      { available: false, reason: "unsupported-platform" },
    ],
    [
      "the desktop is not Hyprland",
      { linux: { ...hyprland.linux, hyprland: false } },
      { available: false, reason: "unsupported-platform" },
    ],
    [
      "nothing is known about the desktop",
      { linux: undefined },
      { available: false, reason: "unsupported-platform" },
    ],
    [
      "the build is stable",
      { inThisBuild: false },
      { available: false, reason: "not-in-this-build" },
    ],
    [
      "the computer is a Mac, where the preview changes nothing",
      { platform: "darwin" },
      { available: false, reason: "computer-use-off" },
    ],
  ] as const)("on Linux, when %s", (_name, change, expected) => {
    assert.deepEqual(resolveLiveAvailability({ ...hyprland, ...change }), expected);
  });
});
