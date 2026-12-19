import type {
  LiveAnswer,
  LiveAskInput,
  LiveSelectTargetInput,
  LiveStepInput,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  acceleratorLabel,
  choiceForKey,
  createLiveBarSession,
  escapeStep,
  liveServerAnswer,
  liveViewAnnouncement,
  MAX_STEP_CALLS,
  normalizeLiveCommand,
  wantsAction,
} from "./liveBar.logic";
import type { DesktopLiveLocateResult, DesktopLiveShown, DesktopLiveState } from "./liveBridge";

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ACTIVE: DesktopLiveState = {
  available: true,
  active: true,
  target: { app: "Mail" },
  shortcut: "Control+Alt+Space",
};

function setup(input: {
  locate?: (command: string) => Promise<DesktopLiveLocateResult>;
  selectTarget?: (input: LiveSelectTargetInput) => Promise<LiveAnswer>;
  ask?: (input: LiveAskInput) => Promise<LiveAnswer>;
  resolve?: (requestId: string, answer: LiveAnswer) => Promise<DesktopLiveLocateResult>;
  /** Present only on a desktop that can carry a task out. */
  act?: (command: string) => Promise<DesktopLiveLocateResult>;
  confirm?: (requestId: string, allow: boolean) => Promise<DesktopLiveLocateResult>;
  step?: (input: LiveStepInput) => Promise<LiveAnswer>;
}) {
  let emit: (state: DesktopLiveState) => void = () => {};
  const bridge = {
    getLiveState: vi.fn(async () => ACTIVE),
    onLiveState: vi.fn((listener: (state: DesktopLiveState) => void) => {
      emit = listener;
      return () => {};
    }),
    liveLocate: vi.fn(
      input.locate ?? (async () => ({ kind: "unavailable", reason: "x" }) as const),
    ),
    liveResolve: vi.fn(input.resolve ?? (async () => shown({ kind: "nothing", reason: "none" }))),
    liveChoose: vi.fn(async (number: number): Promise<DesktopLiveShown> => ({
      kind: "highlight",
      name: `Option ${number}`,
    })),
    liveClear: vi.fn(async () => {}),
    liveClose: vi.fn(async () => {}),
  };
  const selectTarget = vi.fn(
    input.selectTarget ??
      (async (): Promise<LiveAnswer> => ({ kind: "unavailable", reason: "offline" })),
  );
  const ask = vi.fn(
    input.ask ?? (async (): Promise<LiveAnswer> => ({ kind: "unavailable", reason: "offline" })),
  );
  const step = vi.fn(
    input.step ?? (async (): Promise<LiveAnswer> => ({ kind: "unavailable", reason: "offline" })),
  );
  const liveAct = vi.fn(input.act ?? (async () => shown({ kind: "nothing", reason: "none" })));
  const liveConfirm = vi.fn(
    input.confirm ?? (async () => shown({ kind: "nothing", reason: "none" })),
  );
  const session = createLiveBarSession({
    bridge: input.act ? { ...bridge, liveAct, liveConfirm } : bridge,
    selectTarget,
    ask,
    step,
  });
  return {
    bridge: { ...bridge, liveAct, liveConfirm },
    selectTarget,
    ask,
    step,
    session,
    emit: (state: DesktopLiveState) => emit(state),
  };
}

const CANDIDATES = [
  { key: "c1", description: "Reply All button, toolbar" },
  { key: "c2", description: "Reply button, toolbar" },
];
const shown = (shown: DesktopLiveShown): DesktopLiveLocateResult => ({
  kind: "shown",
  ms: 1,
  shown,
});
const needsModel = (
  requestId: string,
  question: "target" | "reply" = "target",
): DesktopLiveLocateResult => ({
  kind: "needs-model",
  question,
  requestId,
  app: "Mail",
  windowTitle: "Inbox",
  candidates: CANDIDATES,
});

describe("Live bar session", () => {
  it.each([
    {
      located: {
        kind: "shown",
        ms: 3,
        shown: { kind: "highlight", name: "Reply All", where: "toolbar" },
      },
      view: { kind: "highlight", name: "Reply All", where: "toolbar" },
    },
    {
      located: {
        kind: "shown",
        ms: 3,
        shown: { kind: "choices", options: [{ number: 1, name: "Reply" }] },
      },
      view: { kind: "choices", options: [{ number: 1, name: "Reply" }] },
    },
    {
      located: { kind: "unavailable", reason: "Mail has no open window." },
      view: { kind: "nothing", reason: "Mail has no open window." },
    },
  ] satisfies { located: DesktopLiveLocateResult; view: unknown }[])(
    "shows what the desktop found without asking the server ($located.kind)",
    async ({ located, view }) => {
      const { session, selectTarget, bridge } = setup({ locate: async () => located });
      await session.submit("  where is reply all  ");
      expect(bridge.liveLocate).toHaveBeenCalledWith("where is reply all");
      expect(selectTarget).not.toHaveBeenCalled();
      expect(session.getSnapshot().view).toEqual(view);
    },
  );

  it("relays the server's answer for an unmatched command and shows the result", async () => {
    const answer: LiveAnswer = { kind: "choice", choice: "c1", probabilities: { c1: 0.9 } };
    const { session, selectTarget, bridge } = setup({
      locate: async () => needsModel("r1"),
      selectTarget: async () => answer,
      resolve: async () => shown({ kind: "highlight", name: "Reply All" }),
    });
    await session.submit("reply to everyone");
    expect(selectTarget).toHaveBeenCalledWith({
      command: "reply to everyone",
      app: "Mail",
      windowTitle: "Inbox",
      candidates: CANDIDATES,
    });
    expect(bridge.liveResolve).toHaveBeenCalledWith("r1", answer);
    expect(session.getSnapshot().view).toEqual({
      kind: "highlight",
      name: "Reply All",
      where: null,
    });
  });

  const PRINT_REPLY: LiveAnswer = {
    kind: "reply",
    text: "Open File (1), then choose Print (2).",
    steps: ["c1", "c2"],
  };
  const PRINT_SHOWN: DesktopLiveShown = {
    kind: "reply",
    text: "Open File (1), then choose Print (2).",
    steps: [
      { number: 1, name: "File", where: "menu bar" },
      { number: 2, name: "Print" },
    ],
  };

  it("asks for a written reply when the decision model chose no control", async () => {
    const none: LiveAnswer = { kind: "choice", choice: "none", probabilities: { none: 0.8 } };
    const asked = deferred<void>();
    const reply = deferred<LiveAnswer>();
    const { session, selectTarget, ask, bridge } = setup({
      locate: async () => needsModel("r1"),
      selectTarget: async () => none,
      ask: () => {
        asked.resolve();
        return reply.promise;
      },
      resolve: async (requestId) =>
        requestId === "r1" ? needsModel("r2", "reply") : shown(PRINT_SHOWN),
    });
    const submitted = session.submit("how do I print this");
    await asked.promise;
    expect(session.getSnapshot().view).toEqual({
      kind: "looking",
      command: "how do I print this",
      thinking: true,
    });
    expect(ask).toHaveBeenCalledWith({
      question: "how do I print this",
      app: "Mail",
      windowTitle: "Inbox",
      controls: CANDIDATES,
    });

    reply.resolve(PRINT_REPLY);
    await submitted;
    expect(bridge.liveLocate).toHaveBeenCalledOnce();
    expect(selectTarget).toHaveBeenCalledOnce();
    expect(bridge.liveResolve.mock.calls).toEqual([
      ["r1", none],
      ["r2", PRINT_REPLY],
    ]);
    const view = session.getSnapshot().view;
    expect(view).toEqual({ kind: "reply", text: PRINT_SHOWN.text, steps: PRINT_SHOWN.steps });
    expect(liveViewAnnouncement(view)).toBe("Open File (1), then choose Print (2).");
    expect(choiceForKey(view, "1")).toBeNull();
  });

  it("asks for a written reply at once when the desktop says the command is a question", async () => {
    const { session, selectTarget, ask, bridge } = setup({
      locate: async () => needsModel("r1", "reply"),
      ask: async () => PRINT_REPLY,
      resolve: async () =>
        shown({ kind: "reply", text: "This window has no print control.", steps: [] }),
    });
    await session.submit("what does this button do");
    expect(selectTarget).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledOnce();
    expect(bridge.liveResolve).toHaveBeenCalledWith("r1", PRINT_REPLY);
    expect(session.getSnapshot().view).toEqual({
      kind: "reply",
      text: "This window has no print control.",
      steps: [],
    });
  });

  it("drops a written reply for a command that a newer one replaced", async () => {
    const asked = deferred<void>();
    const slow = deferred<LiveAnswer>();
    const { session, bridge } = setup({
      locate: async (command) =>
        command === "how do I print this"
          ? needsModel("r1", "reply")
          : shown({ kind: "highlight", name: "Send" }),
      ask: () => {
        asked.resolve();
        return slow.promise;
      },
    });
    const first = session.submit("how do I print this");
    await asked.promise;
    await session.submit("send");

    slow.resolve(PRINT_REPLY);
    await first;
    expect(bridge.liveResolve).not.toHaveBeenCalled();
    expect(session.getSnapshot().view).toEqual({ kind: "highlight", name: "Send", where: null });
  });

  it("stops with a failure when the desktop asks for a third model answer", async () => {
    const { session, selectTarget, ask, bridge } = setup({
      locate: async () => needsModel("r1"),
      resolve: async (requestId) => needsModel(`${requestId}+`, "reply"),
    });
    await session.submit("how do I print this");
    expect(selectTarget).toHaveBeenCalledOnce();
    expect(ask).toHaveBeenCalledOnce();
    expect(bridge.liveResolve).toHaveBeenCalledTimes(2);
    expect(session.getSnapshot().view.kind).toBe("failed");
  });

  it("ignores a late answer for a command that a newer one replaced", async () => {
    const slow = deferred<LiveAnswer>();
    const { session, bridge } = setup({
      locate: async (command) =>
        command === "first"
          ? needsModel("r1")
          : { kind: "shown", ms: 1, shown: { kind: "highlight", name: "Second" } },
      selectTarget: () => slow.promise,
    });
    const first = session.submit("first");
    expect(session.getSnapshot().view).toEqual({
      kind: "looking",
      command: "first",
      thinking: false,
    });
    await session.submit("second");
    expect(session.getSnapshot().view).toEqual({ kind: "highlight", name: "Second", where: null });

    slow.resolve({ kind: "choice", choice: "c1", probabilities: {} });
    await first;
    expect(bridge.liveResolve).not.toHaveBeenCalled();
    expect(session.getSnapshot().view).toEqual({ kind: "highlight", name: "Second", where: null });
  });

  it("shows a failure when the bridge rejects, and makes no request for an empty command", async () => {
    const { session, bridge } = setup({ locate: async () => Promise.reject(new Error("gone")) });
    await session.submit("   ");
    expect(bridge.liveLocate).not.toHaveBeenCalled();
    await session.submit("reply");
    expect(session.getSnapshot().view.kind).toBe("failed");
  });

  it("clears on the first Esc and closes on the second", async () => {
    const { session, bridge } = setup({
      locate: async () => ({ kind: "shown", ms: 1, shown: { kind: "highlight", name: "Send" } }),
    });
    await session.submit("send");
    expect(session.escape("send")).toBe("clear");
    expect(bridge.liveClear).toHaveBeenCalledOnce();
    expect(session.getSnapshot().view).toEqual({ kind: "empty" });
    expect(session.escape("")).toBe("close");
    expect(bridge.liveClose).toHaveBeenCalledOnce();
  });

  it("chooses only a listed number, and drops a choice result after Esc", async () => {
    const choice = deferred<DesktopLiveShown>();
    const { session, bridge } = setup({
      locate: async () => ({
        kind: "shown",
        ms: 1,
        shown: {
          kind: "choices",
          options: [
            { number: 1, name: "Reply" },
            { number: 2, name: "Reply All" },
          ],
        },
      }),
    });
    await session.submit("reply");
    expect(choiceForKey(session.getSnapshot().view, "3")).toBeNull();
    expect(choiceForKey(session.getSnapshot().view, "2")).toBe(2);
    await session.choose(3);
    expect(bridge.liveChoose).not.toHaveBeenCalled();

    bridge.liveChoose.mockImplementationOnce(() => choice.promise);
    const choosing = session.choose(2);
    session.escape("");
    choice.resolve({ kind: "highlight", name: "Reply All" });
    await choosing;
    expect(session.getSnapshot().view).toEqual({ kind: "empty" });
  });

  it("starts empty when Live opens again and drops work from the previous opening", async () => {
    const slow = deferred<DesktopLiveLocateResult>();
    const { session, emit } = setup({ locate: () => slow.promise });
    const dispose = session.connect();
    emit(ACTIVE);
    const pending = session.submit("send");
    emit({ ...ACTIVE, active: false });
    emit(ACTIVE);
    slow.resolve({ kind: "shown", ms: 1, shown: { kind: "highlight", name: "Send" } });
    await pending;
    expect(session.getSnapshot()).toEqual({ state: ACTIVE, view: { kind: "empty" } });
    dispose();
  });

  it("drops a shown highlight when the desktop removes it on its own", async () => {
    const { session, emit } = setup({
      locate: async () => ({ kind: "shown", ms: 1, shown: { kind: "highlight", name: "Send" } }),
    });
    const dispose = session.connect();
    emit(ACTIVE);
    await session.submit("send");
    emit({ ...ACTIVE, highlighted: true });
    expect(session.getSnapshot().view.kind).toBe("highlight");
    emit({ ...ACTIVE, highlighted: false });
    expect(session.getSnapshot().view).toEqual({ kind: "empty" });
    dispose();
  });

  it("drops a shown reply when the desktop removes its note", async () => {
    const { session, emit } = setup({
      locate: async () => shown({ kind: "reply", text: "Use Print (1).", steps: [] }),
    });
    const dispose = session.connect();
    emit(ACTIVE);
    await session.submit("how do I print this");
    emit({ ...ACTIVE, highlighted: true });
    expect(session.getSnapshot().view.kind).toBe("reply");
    emit({ ...ACTIVE, highlighted: false });
    expect(session.getSnapshot().view).toEqual({ kind: "empty" });
    dispose();
  });
});

const WINDOWS = [{ key: "w1", description: "Calculator" }];
const needsStep = (
  requestId: string,
  log: readonly string[] = [],
  history: readonly string[] = [],
): DesktopLiveLocateResult => ({
  kind: "needs-model",
  question: "step",
  requestId,
  app: "Mail",
  windowTitle: "Inbox",
  candidates: CANDIDATES,
  task: "reply to everyone and say thanks",
  windows: WINDOWS,
  history,
  log,
});
const stepAnswer = (
  action: Extract<LiveAnswer, { kind: "step" }>["action"],
  say: string,
  rest: { target?: string; text?: string } = {},
): LiveAnswer => ({ kind: "step", action, say, ...rest });
const done = (text: string, log: readonly string[], finished = true): DesktopLiveLocateResult =>
  shown({ kind: "done", text, log, finished });

describe("Live bar session, acting", () => {
  it("guides for a question and acts on a request", () => {
    expect(wantsAction("where is reply all")).toBe(false);
    expect(wantsAction("how do I print this")).toBe(false);
    expect(wantsAction("reply to everyone")).toBe(true);
    expect(wantsAction("can you open settings")).toBe(true);
  });

  it("sends a question to liveLocate even when the desktop can act", async () => {
    const { session, bridge } = setup({
      act: async () => done("Done.", []),
      locate: async () => shown({ kind: "highlight", name: "Print" }),
    });
    await session.submit("how do I print this");
    expect(bridge.liveLocate).toHaveBeenCalledWith("how do I print this");
    expect(bridge.liveAct).not.toHaveBeenCalled();
    expect(session.getSnapshot().view).toEqual({ kind: "highlight", name: "Print", where: null });
  });

  it("sends a request to liveAct and shows that Live is working", async () => {
    const acted = deferred<DesktopLiveLocateResult>();
    const { session, bridge } = setup({ act: () => acted.promise });
    const submitted = session.submit("  open the calculator ");
    expect(bridge.liveAct).toHaveBeenCalledWith("open the calculator");
    expect(bridge.liveLocate).not.toHaveBeenCalled();
    const view = session.getSnapshot().view;
    expect(view).toEqual({ kind: "acting", log: [], doing: null });
    expect(liveViewAnnouncement(view)).toBe("Working…");
    acted.resolve(done("Calculator is open.", ["Opening Calculator"]));
    await submitted;
    expect(session.getSnapshot().view).toEqual({
      kind: "done",
      text: "Calculator is open.",
      log: ["Opening Calculator"],
      finished: true,
    });
  });

  it("falls back to liveLocate for a request when the desktop has no liveAct", async () => {
    const { session, bridge } = setup({
      locate: async () => shown({ kind: "highlight", name: "Reply All" }),
    });
    await session.submit("reply to everyone");
    expect(bridge.liveLocate).toHaveBeenCalledWith("reply to everyone");
    expect(bridge.liveAct).not.toHaveBeenCalled();
    expect(session.getSnapshot().view.kind).toBe("highlight");
  });

  it("carries a three-step task through, relaying each step and following the log", async () => {
    const steps = [
      stepAnswer("press", "Pressing Reply All", { target: "c1" }),
      stepAnswer("type", "Typing your message", { target: "c2", text: "Thanks" }),
      stepAnswer("done", "I replied to everyone with your thanks."),
    ];
    const seen: unknown[] = [];
    const relayed = deferred<void>();
    const carriedOut = deferred<DesktopLiveLocateResult>();
    const { session, bridge, step } = setup({
      act: async () => needsStep("s1"),
      step: async () => steps[step.mock.calls.length - 1]!,
      resolve: async (requestId) => {
        seen.push(session.getSnapshot().view);
        if (requestId === "s1") {
          relayed.resolve();
          return carriedOut.promise;
        }
        return requestId === "s2"
          ? needsStep(
              "s3",
              ["Pressing Reply All", "Typing your message"],
              ["pressed c1", "typed into c2"],
            )
          : done("I replied to everyone with your thanks.", [
              "Pressing Reply All",
              "Typing your message",
            ]);
      },
    });
    const submitted = session.submit("reply to everyone and say thanks");
    await relayed.promise;
    // While the desktop carries the step out, the bar says what Live is doing.
    const working = session.getSnapshot().view;
    expect(working).toEqual({ kind: "acting", log: [], doing: "Pressing Reply All" });
    expect(liveViewAnnouncement(working)).toBe("Pressing Reply All");
    carriedOut.resolve(needsStep("s2", ["Pressing Reply All"], ["pressed c1"]));
    await submitted;

    expect(step.mock.calls.map(([input]) => input)).toEqual([
      {
        task: "reply to everyone and say thanks",
        app: "Mail",
        windowTitle: "Inbox",
        controls: CANDIDATES,
        windows: WINDOWS,
        history: [],
      },
      expect.objectContaining({ history: ["pressed c1"] }),
      expect.objectContaining({ history: ["pressed c1", "typed into c2"] }),
    ]);
    expect(bridge.liveResolve.mock.calls).toEqual([
      ["s1", steps[0]],
      ["s2", steps[1]],
      ["s3", steps[2]],
    ]);
    // A step that ends the task is not announced as something Live is doing.
    expect(seen).toEqual([
      { kind: "acting", log: [], doing: "Pressing Reply All" },
      { kind: "acting", log: ["Pressing Reply All"], doing: "Typing your message" },
      { kind: "acting", log: ["Pressing Reply All", "Typing your message"], doing: null },
    ]);
    const view = session.getSnapshot().view;
    expect(view).toEqual({
      kind: "done",
      text: "I replied to everyone with your thanks.",
      log: ["Pressing Reply All", "Typing your message"],
      finished: true,
    });
    expect(liveViewAnnouncement(view)).toBe("I replied to everyone with your thanks.");
    expect(bridge.liveClear).not.toHaveBeenCalled();
  });

  it("uses the command as the task and sends empty lists when the desktop leaves them out", async () => {
    const { session, step } = setup({
      act: async () => ({
        kind: "needs-model",
        question: "step",
        requestId: "s1",
        app: "Finder",
        candidates: [],
      }),
      resolve: async () => done("Nothing to do.", [], false),
    });
    await session.submit("open the calculator");
    expect(step).toHaveBeenCalledWith({
      task: "open the calculator",
      app: "Finder",
      controls: [],
      windows: [],
      history: [],
    });
    expect(session.getSnapshot().view).toEqual({
      kind: "done",
      text: "Nothing to do.",
      log: [],
      finished: false,
    });
  });

  const SEND = {
    kind: "needs-confirm",
    requestId: "q1",
    action: "Live wants to press Send.",
    log: ["Typing your message"],
  } as const satisfies DesktopLiveLocateResult;

  it("asks before a step the desktop holds back, and goes on when the person allows it", async () => {
    const { session, bridge, step } = setup({
      act: async () => needsStep("s1"),
      step: async () => stepAnswer("press", "Pressing Send", { target: "c1" }),
      resolve: async (requestId) => (requestId === "s1" ? SEND : done("Sent.", ["Pressing Send"])),
      confirm: async () => needsStep("s2", ["Typing your message", "Pressing Send"]),
    });
    await session.submit("send this email");
    const asking = session.getSnapshot().view;
    expect(asking).toEqual({
      kind: "confirm",
      requestId: "q1",
      action: "Live wants to press Send.",
      log: ["Typing your message"],
    });
    expect(liveViewAnnouncement(asking)).toBe(
      "Live wants to press Send. Press Enter to allow, or Esc to decline.",
    );
    expect(escapeStep(asking, "send this email")).toBe("deny");
    expect(bridge.liveConfirm).not.toHaveBeenCalled();

    // Enter on the same command while Live waits is not a second task.
    await session.submit("send this email");
    expect(bridge.liveAct).toHaveBeenCalledOnce();
    expect(session.getSnapshot().view).toBe(asking);

    await session.confirm(true);
    expect(bridge.liveConfirm.mock.calls).toEqual([["q1", true]]);
    expect(step).toHaveBeenCalledTimes(2);
    expect(bridge.liveResolve).toHaveBeenLastCalledWith("s2", expect.anything());
    expect(session.getSnapshot().view).toEqual({
      kind: "done",
      text: "Sent.",
      log: ["Pressing Send"],
      finished: true,
    });
    // The answer was given once; a second one has nothing to answer.
    await session.confirm(true);
    expect(bridge.liveConfirm).toHaveBeenCalledOnce();
  });

  it("answers no on Esc without stopping Live, and shows what the desktop says next", async () => {
    const denied = deferred<DesktopLiveLocateResult>();
    const { session, bridge } = setup({
      act: async () => SEND,
      confirm: () => denied.promise,
    });
    await session.submit("send this email");
    expect(session.escape("send this email")).toBe("deny");
    expect(bridge.liveConfirm.mock.calls).toEqual([["q1", false]]);
    expect(bridge.liveClear).not.toHaveBeenCalled();
    expect(session.getSnapshot().view).toEqual({
      kind: "acting",
      log: ["Typing your message"],
      doing: null,
    });
    denied.resolve(done("I did not send the email.", ["Typing your message"], false));
    await vi.waitFor(() => expect(session.getSnapshot().view.kind).toBe("done"));
    expect(session.getSnapshot().view).toMatchObject({ finished: false });
  });

  it("drops the desktop's answer to a confirmation when Esc stopped the task first", async () => {
    const allowed = deferred<DesktopLiveLocateResult>();
    const { session, bridge, step } = setup({
      act: async () => SEND,
      confirm: () => allowed.promise,
    });
    await session.submit("send this email");
    const confirming = session.confirm(true);
    expect(session.escape("send this email")).toBe("clear");
    expect(bridge.liveClear).toHaveBeenCalledOnce();
    allowed.resolve(needsStep("s2"));
    await confirming;
    expect(step).not.toHaveBeenCalled();
    expect(session.getSnapshot().view).toEqual({ kind: "empty" });
  });

  it("relays a failed server call in the middle of a task and shows how the desktop ended it", async () => {
    const offline: LiveAnswer = await liveServerAnswer(Promise.resolve({ _tag: "Failure" }));
    expect(offline).toEqual({
      kind: "unavailable",
      reason: "Couldn't reach the Harness server. Try again.",
    });
    expect(await liveServerAnswer(null)).toEqual({
      kind: "unavailable",
      reason: "Harness isn't connected to its server yet. Try again in a moment.",
    });
    const answers = [stepAnswer("press", "Pressing Reply All", { target: "c1" }), offline];
    const { session, bridge, step } = setup({
      act: async () => needsStep("s1"),
      step: async () => answers[step.mock.calls.length - 1]!,
      resolve: async (requestId, answer) =>
        requestId === "s1"
          ? needsStep("s2", ["Pressing Reply All"])
          : done(
              answer.kind === "unavailable" ? answer.reason : "?",
              ["Pressing Reply All"],
              false,
            ),
    });
    await session.submit("reply to everyone");
    expect(bridge.liveResolve.mock.calls).toEqual([
      ["s1", answers[0]],
      ["s2", offline],
    ]);
    expect(session.getSnapshot().view).toEqual({
      kind: "done",
      text: "Couldn't reach the Harness server. Try again.",
      log: ["Pressing Reply All"],
      finished: false,
    });
  });

  it("stops on Esc in the middle of a task and drops the step that arrives late", async () => {
    const asked = deferred<void>();
    const late = deferred<LiveAnswer>();
    const { session, bridge } = setup({
      act: async () => needsStep("s1"),
      step: () => {
        asked.resolve();
        return late.promise;
      },
    });
    const submitted = session.submit("reply to everyone");
    await asked.promise;
    expect(escapeStep(session.getSnapshot().view, "reply to everyone")).toBe("clear");
    expect(session.escape("reply to everyone")).toBe("clear");
    expect(bridge.liveClear).toHaveBeenCalledOnce();
    expect(session.getSnapshot().view).toEqual({ kind: "empty" });

    late.resolve(stepAnswer("press", "Pressing Reply All", { target: "c1" }));
    await submitted;
    expect(bridge.liveResolve).not.toHaveBeenCalled();
    expect(session.getSnapshot().view).toEqual({ kind: "empty" });
  });

  it("stops a task that never ends after thirty steps and tells the desktop to stop too", async () => {
    const { session, bridge, step } = setup({
      act: async () => needsStep("s0"),
      step: async () => stepAnswer("scroll", "Scrolling down", { text: "down" }),
      resolve: async (requestId) => needsStep(`${requestId}+`),
    });
    await session.submit("scroll to the end");
    expect(MAX_STEP_CALLS).toBe(30);
    expect(step).toHaveBeenCalledTimes(30);
    expect(bridge.liveResolve).toHaveBeenCalledTimes(30);
    expect(session.getSnapshot().view).toEqual({
      kind: "failed",
      reason: "Live stopped responding. Press Enter to try again.",
    });
    expect(bridge.liveClear).toHaveBeenCalledOnce();
  });

  it("keeps the two-call limit for a control or a reply asked for during a task", async () => {
    const { session, selectTarget, ask, step } = setup({
      act: async () => needsModel("r1"),
      resolve: async (requestId) => needsModel(`${requestId}+`, "reply"),
    });
    await session.submit("reply to everyone");
    expect(selectTarget).toHaveBeenCalledOnce();
    expect(ask).toHaveBeenCalledOnce();
    expect(step).not.toHaveBeenCalled();
    expect(session.getSnapshot().view.kind).toBe("failed");
  });

  it("stops the task under way before it starts a different command", async () => {
    const order: string[] = [];
    const { session, bridge } = setup({
      act: async (command) => {
        order.push(`act ${command}`);
        return command === "send this email" ? SEND : done("Calculator is open.", []);
      },
    });
    bridge.liveClear.mockImplementation(async () => {
      order.push("clear");
    });
    await session.submit("send this email");
    await session.submit("open the calculator");
    expect(order).toEqual(["act send this email", "clear", "act open the calculator"]);
    expect(bridge.liveConfirm).not.toHaveBeenCalled();
    expect(session.getSnapshot().view.kind).toBe("done");
  });

  it("shows a failure and stops the desktop's task when the bridge rejects mid-task", async () => {
    const { session, bridge } = setup({
      act: async () => needsStep("s1"),
      step: async () => stepAnswer("press", "Pressing Reply All", { target: "c1" }),
      resolve: async () => Promise.reject(new Error("gone")),
    });
    await session.submit("reply to everyone");
    expect(session.getSnapshot().view.kind).toBe("failed");
    expect(bridge.liveClear).toHaveBeenCalledOnce();
  });

  it("keeps a finished task on show when the desktop reports it is no longer acting", async () => {
    const { session, emit } = setup({ act: async () => done("Calculator is open.", ["Opening"]) });
    const dispose = session.connect();
    emit({ ...ACTIVE, acting: true, highlighted: true });
    await session.submit("open the calculator");
    emit({ ...ACTIVE, acting: false, highlighted: false });
    expect(session.getSnapshot().view).toMatchObject({ kind: "done", text: "Calculator is open." });
    expect(session.escape("open the calculator")).toBe("clear");
    expect(session.getSnapshot().view).toEqual({ kind: "empty" });
    dispose();
  });

  it("keeps the log on show when the desktop takes its ring away between steps", async () => {
    const asked = deferred<void>();
    const { session, emit } = setup({
      act: async () => needsStep("s1", ["Pressing Reply All"]),
      step: () => {
        asked.resolve();
        return new Promise<LiveAnswer>(() => {});
      },
    });
    const dispose = session.connect();
    emit(ACTIVE);
    void session.submit("reply to everyone");
    await asked.promise;
    emit({ ...ACTIVE, acting: true, highlighted: false });
    expect(session.getSnapshot().view).toEqual({
      kind: "acting",
      log: ["Pressing Reply All"],
      doing: null,
    });
    dispose();
  });
});

describe("acceleratorLabel", () => {
  it("shows the desktop's accelerator as keys", () => {
    expect(acceleratorLabel("Control+Alt+Space", true)).toBe("⌃⌥Space");
    expect(acceleratorLabel("CommandOrControl+Shift+L", false)).toBe("Ctrl+Shift+L");
  });
});

describe("normalizeLiveCommand", () => {
  it("trims and caps the command at the contract's 500 characters", () => {
    expect(normalizeLiveCommand(" \n ")).toBeNull();
    expect(normalizeLiveCommand(`  ${"a".repeat(600)}`)).toHaveLength(500);
  });
});
