import type {
  LiveAnswer,
  LiveAskInput,
  LiveSelectTargetInput,
  LiveStepInput,
} from "@t3tools/contracts";
import { readCommand, wantsGuidance } from "@t3tools/shared/liveTargetMatch";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";
import type {
  DesktopLiveBridge,
  DesktopLiveChoice,
  DesktopLiveLocateResult,
  DesktopLiveShown,
  DesktopLiveState,
} from "./liveBridge";

export const LIVE_COMMAND_MAX_LENGTH = 500;

export type LiveBarView =
  | { readonly kind: "empty" }
  /** `thinking` is true while a written reply is being fetched, which takes a few seconds. */
  | { readonly kind: "looking"; readonly command: string; readonly thinking: boolean }
  | { readonly kind: "highlight"; readonly name: string; readonly where: string | null }
  | { readonly kind: "choices"; readonly options: readonly DesktopLiveChoice[] }
  /** `steps` are the controls the text numbers. They are shown, never chosen. */
  | { readonly kind: "reply"; readonly text: string; readonly steps: readonly DesktopLiveChoice[] }
  /** Live is carrying out a task. `doing` is the step now under way, in Live's own words. */
  | { readonly kind: "acting"; readonly log: readonly string[]; readonly doing: string | null }
  /** A step of the task waits for the person to allow it. `action` says what it would do. */
  | {
      readonly kind: "confirm";
      readonly requestId: string;
      readonly action: string;
      readonly log: readonly string[];
    }
  /** The task has ended. `finished` is false when Live gave up before it was done. */
  | {
      readonly kind: "done";
      readonly text: string;
      readonly log: readonly string[];
      readonly finished: boolean;
    }
  | { readonly kind: "nothing"; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string };

export type LiveBarSnapshot = {
  readonly state: DesktopLiveState | null;
  readonly view: LiveBarView;
};

type LiveBarBridge = Pick<
  DesktopLiveBridge,
  | "getLiveState"
  | "onLiveState"
  | "liveLocate"
  | "liveResolve"
  | "liveChoose"
  | "liveClear"
  | "liveClose"
  | "liveAct"
  | "liveConfirm"
>;

export type LiveBarDeps = {
  readonly bridge: LiveBarBridge;
  /** Asks the local server to choose. Settles to an answer; transport failures become `unavailable`. */
  readonly selectTarget: (input: LiveSelectTargetInput) => Promise<LiveAnswer>;
  /** Asks the local server for a written reply, with the same promise as `selectTarget`. */
  readonly ask: (input: LiveAskInput) => Promise<LiveAnswer>;
  /** Asks the local server for the next step of a task, with the same promise as `selectTarget`. */
  readonly step: (input: LiveStepInput) => Promise<LiveAnswer>;
};

type ServerAnswer =
  | { readonly _tag: "Success"; readonly value: { readonly answer: LiveAnswer } }
  | { readonly _tag: "Failure" };

/**
 * A failed call, or no server yet (`null`), still becomes an answer, so the desktop always
 * hears back for its newest request.
 */
export async function liveServerAnswer(request: Promise<ServerAnswer> | null): Promise<LiveAnswer> {
  if (request === null) {
    return {
      kind: "unavailable",
      reason: m(msg("Harness isn't connected to its server yet. Try again in a moment.")),
    };
  }
  const result = await request;
  return result._tag === "Success"
    ? result.value.answer
    : { kind: "unavailable", reason: m(msg("Couldn't reach the Harness server. Try again.")) };
}

/** One command may ask for one control and then for a written reply, and no more. */
const MAX_MODEL_CALLS = 2;
/** The desktop ends a task at 12 steps. This only stops a desktop that never ends one. */
export const MAX_STEP_CALLS = 30;

/** One submitted command and the model calls it has used, kept across a confirmation. */
type LiveTask = {
  readonly request: number;
  readonly command: string;
  /** True when the desktop was asked to carry the command out, so a failure has to stop it. */
  readonly acts: boolean;
  modelCalls: number;
  stepCalls: number;
};

const EMPTY: LiveBarView = { kind: "empty" };

/** The command as the desktop and server accept it, or null when there is nothing to look for. */
export function normalizeLiveCommand(text: string): string | null {
  const command = text.trim().slice(0, LIVE_COMMAND_MAX_LENGTH).trim();
  return command.length > 0 ? command : null;
}

function viewForShown(shown: DesktopLiveShown): LiveBarView {
  switch (shown.kind) {
    case "highlight":
      return { kind: "highlight", name: shown.name, where: shown.where ?? null };
    case "choices":
      return shown.options.length > 0
        ? { kind: "choices", options: shown.options }
        : { kind: "nothing", reason: m(msg("Nothing on screen matches that.")) };
    case "reply":
      return { kind: "reply", text: shown.text, steps: shown.steps };
    case "done":
      return { kind: "done", text: shown.text, log: shown.log, finished: shown.finished };
    case "nothing":
      return { kind: "nothing", reason: shown.reason };
  }
}

/** True for a request to do something, which Live carries out. A question gets guidance. */
export function wantsAction(command: string): boolean {
  return !wantsGuidance(readCommand(command));
}

/** What Live says it is about to do, when the answer is a step that does something. */
function sayOfStep(answer: LiveAnswer): string | null {
  if (answer.kind !== "step" || answer.action === "done" || answer.action === "stuck") return null;
  const say = answer.say.trim();
  return say.length > 0 ? say : null;
}

/** The lines to show for a task under way, oldest first. The last one is the newest. */
export function liveLogLines(view: Extract<LiveBarView, { kind: "acting" }>): readonly string[] {
  return view.doing === null ? view.log : [...view.log, view.doing];
}

/** The pressed key as a listed choice number, or null. Only single digits are offered. */
export function choiceForKey(view: LiveBarView, key: string): number | null {
  if (view.kind !== "choices" || !/^[1-9]$/.test(key)) return null;
  const number = Number(key);
  return view.options.some((option) => option.number === number) ? number : null;
}

export type LiveEscapeStep = "clear" | "close" | "deny";

/**
 * The first Esc clears what is shown or typed, which also stops a task; the next one closes
 * Live. While a step waits to be allowed, Esc answers no.
 */
export function escapeStep(view: LiveBarView, draft: string): LiveEscapeStep {
  if (view.kind === "confirm") return "deny";
  return view.kind !== "empty" || draft.trim().length > 0 ? "clear" : "close";
}

const MAC_MODIFIERS: Record<string, string> = {
  control: "⌃",
  ctrl: "⌃",
  alt: "⌥",
  option: "⌥",
  shift: "⇧",
  command: "⌘",
  cmd: "⌘",
  commandorcontrol: "⌘",
  cmdorctrl: "⌘",
  meta: "⌘",
  super: "⌘",
};

/** An Electron accelerator ("Control+Alt+Space") as a key label: "⌃⌥Space" on a Mac. */
export function acceleratorLabel(accelerator: string, mac: boolean): string {
  const parts = accelerator.split("+").filter((part) => part.length > 0);
  if (!mac) {
    return parts
      .map((part) => (/^(?:commandorcontrol|cmdorctrl)$/i.test(part) ? "Ctrl" : part))
      .join("+");
  }
  return parts.map((part) => MAC_MODIFIERS[part.toLowerCase()] ?? part).join("");
}

export function liveUnavailableMessage(
  state: Pick<DesktopLiveState, "reason">,
  shortcut: string,
  resolve: MessageResolver = m,
): string {
  switch (state.reason) {
    case "turned-off":
      return resolve(msg("Live is off. Turn it on in Settings > Labs."));
    case "computer-use-off":
      return resolve(
        msg("Turn on computer use in Settings > General, then press {shortcut} again.", {
          shortcut,
        }),
      );
    case "permissions":
      return resolve(
        msg(
          "Live needs Accessibility and Screen Recording access. Allow both in Settings > General, then press {shortcut} again.",
          { shortcut },
        ),
      );
    case "not-in-this-build":
      return resolve(msg("This build doesn't include Live. Use a development or Nightly build."));
    case "unsupported-platform":
      return resolve(msg("Live works on macOS for now."));
    default:
      return resolve(msg("Live isn't available right now."));
  }
}

/** One sentence for screen readers that says what the bar now shows. */
export function liveViewAnnouncement(view: LiveBarView, resolve: MessageResolver = m): string {
  switch (view.kind) {
    case "empty":
      return "";
    case "looking":
      return view.thinking ? resolve(msg("Thinking…")) : resolve(msg("Looking…"));
    case "highlight":
      return view.where
        ? resolve(msg("Found {name}, {where}.", { name: view.name, where: view.where }))
        : resolve(msg("Found {name}.", { name: view.name }));
    case "choices":
      return resolve(
        msg(
          "{count, plural, one {{count} match} other {{count} matches}}. Press a number to choose.",
          { count: view.options.length },
        ),
      );
    case "reply":
    case "done":
      return view.text;
    case "acting":
      return liveLogLines(view).at(-1) ?? resolve(msg("Working…"));
    case "confirm":
      return resolve(
        msg("{action} Press Enter to allow, or Esc to decline.", { action: view.action }),
      );
    case "nothing":
    case "failed":
      return view.reason;
  }
}

function bridgeFailure(): LiveBarView {
  return { kind: "failed", reason: m(msg("Live stopped responding. Press Enter to try again.")) };
}

/**
 * The bar's state outside React. Every command, choice and clear starts a new generation, and
 * an answer that arrives for an older generation is dropped, so a new command replaces one
 * that has not finished.
 */
export function createLiveBarSession(deps: LiveBarDeps) {
  let snapshot: LiveBarSnapshot = { state: null, view: EMPTY };
  let generation = 0;
  const listeners = new Set<() => void>();

  const publish = (next: Partial<LiveBarSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) listener();
  };
  const begin = () => ++generation;
  const showIfCurrent = (request: number, view: LiveBarView) => {
    if (request === generation) publish({ view });
  };

  const applyState = (state: DesktopLiveState) => {
    const reopened = state.active && snapshot.state?.active !== true;
    if (reopened || !state.active) {
      begin();
      return publish({ state, view: EMPTY });
    }
    // The desktop removes what it drew on its own (timeout, or the window moved or closed).
    const kind = snapshot.view.kind;
    const removed =
      state.highlighted === false &&
      (kind === "highlight" || kind === "choices" || kind === "reply");
    publish(removed ? { state, view: EMPTY } : { state });
  };

  let task: LiveTask | null = null;

  const stopResponding = (current: LiveTask) => {
    if (current.request !== generation) return;
    publish({ view: bridgeFailure() });
    // The desktop still holds the task this bar has stopped following.
    if (current.acts) void deps.bridge.liveClear().catch(() => undefined);
  };

  /** Follows one command from the desktop's first answer until it shows something or asks. */
  const follow = async (current: LiveTask, first: () => Promise<DesktopLiveLocateResult>) => {
    let result = await first();
    for (;;) {
      if (current.request !== generation) return;
      if (result.kind === "shown") return publish({ view: viewForShown(result.shown) });
      if (result.kind === "unavailable") {
        return publish({ view: { kind: "nothing", reason: result.reason } });
      }
      if (result.kind === "needs-confirm") {
        const { requestId, action, log } = result;
        return publish({ view: { kind: "confirm", requestId, action, log } });
      }
      const step = result.question === "step";
      if (step ? current.stepCalls === MAX_STEP_CALLS : current.modelCalls === MAX_MODEL_CALLS) {
        return stopResponding(current);
      }
      const context = {
        app: result.app,
        ...(result.windowTitle === undefined ? {} : { windowTitle: result.windowTitle }),
      };
      const { command } = current;
      let answer: LiveAnswer;
      if (step) {
        current.stepCalls += 1;
        const log = result.log ?? [];
        publish({ view: { kind: "acting", log, doing: null } });
        answer = await deps.step({
          task: result.task ?? command,
          ...context,
          controls: result.candidates,
          windows: result.windows ?? [],
          history: result.history ?? [],
        });
        if (current.request !== generation) return;
        const doing = sayOfStep(answer);
        if (doing !== null) publish({ view: { kind: "acting", log, doing } });
      } else if (result.question === "reply") {
        current.modelCalls += 1;
        publish({ view: { kind: "looking", command, thinking: true } });
        answer = await deps.ask({ question: command, ...context, controls: result.candidates });
      } else {
        current.modelCalls += 1;
        answer = await deps.selectTarget({ command, ...context, candidates: result.candidates });
      }
      if (current.request !== generation) return;
      // The desktop drops an answer for a request that is no longer its newest.
      result = await deps.bridge.liveResolve(result.requestId, answer);
    }
  };

  const run = (current: LiveTask, first: () => Promise<DesktopLiveLocateResult>) =>
    follow(current, first).catch(() => stopResponding(current));

  const confirm = async (allow: boolean): Promise<void> => {
    const view = snapshot.view;
    const current = task;
    if (view.kind !== "confirm" || current === null || current.request !== generation) return;
    publish({ view: { kind: "acting", log: view.log, doing: null } });
    await run(
      current,
      () =>
        deps.bridge.liveConfirm?.(view.requestId, allow) ??
        Promise.reject(new Error("This desktop cannot answer a confirmation.")),
    );
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Follows the desktop's Live state; a fresh activation starts with an empty bar. */
    connect() {
      let disposed = false;
      const unsubscribe = deps.bridge.onLiveState((state) => {
        if (!disposed) applyState(state);
      });
      void deps.bridge
        .getLiveState()
        .then((state) => {
          if (!disposed && snapshot.state === null) applyState(state);
        })
        .catch(() => undefined);
      return () => {
        disposed = true;
        unsubscribe();
      };
    },
    async submit(text: string): Promise<void> {
      const command = normalizeLiveCommand(text);
      if (command === null) return;
      const busy = snapshot.view.kind === "acting" || snapshot.view.kind === "confirm";
      // A second Enter on the command Live is carrying out must not start it over.
      if (busy && task?.command === command) return;
      const acts = deps.bridge.liveAct !== undefined && wantsAction(command);
      const current: LiveTask = { request: begin(), command, acts, modelCalls: 0, stepCalls: 0 };
      task = current;
      publish({
        view: acts
          ? { kind: "acting", log: [], doing: null }
          : { kind: "looking", command, thinking: false },
      });
      if (busy) {
        // The task under way is stopped first, so none of its steps lands after this command.
        await deps.bridge.liveClear().catch(() => undefined);
        if (current.request !== generation) return;
      }
      await run(
        current,
        () =>
          (acts ? deps.bridge.liveAct?.(command) : undefined) ?? deps.bridge.liveLocate(command),
      );
    },
    /** Answers the step that waits to be allowed. Does nothing when no step is waiting. */
    confirm,
    async choose(number: number): Promise<void> {
      if (choiceForKey(snapshot.view, String(number)) === null) return;
      const request = begin();
      await deps.bridge
        .liveChoose(number)
        .then((shown) => showIfCurrent(request, viewForShown(shown)))
        .catch(() => showIfCurrent(request, bridgeFailure()));
    },
    /** Runs one Esc step and reports which it was, so the caller can empty its field on "clear". */
    escape(draft: string): LiveEscapeStep {
      const step = escapeStep(snapshot.view, draft);
      if (step === "deny") {
        void confirm(false);
        return step;
      }
      begin();
      if (step === "clear") {
        publish({ view: EMPTY });
        void deps.bridge.liveClear().catch(() => undefined);
      } else {
        void deps.bridge.liveClose().catch(() => undefined);
      }
      return step;
    },
  };
}

export type LiveBarSession = ReturnType<typeof createLiveBarSession>;
