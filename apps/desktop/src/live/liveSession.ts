import {
  LIVE_MAX_STEP_HISTORY,
  type DesktopLiveLocateResult,
  type DesktopLiveShown,
  type DesktopLiveState,
  type DesktopLiveUnavailableReason,
  type LiveAnswer,
} from "@t3tools/contracts";
import {
  NONE,
  describeCandidates,
  selectFromAnswer,
  type Candidate,
} from "@t3tools/shared/liveTargetDecision";
import {
  ancestry,
  asksForExplanation,
  nameOf,
  readCommand,
  rebind,
  roleKind,
  selectByLabels,
  shortlist,
} from "@t3tools/shared/liveTargetMatch";
import type { Selection, Snapshot, SnapshotElement } from "@t3tools/shared/liveTargetModel";

import type { ComputerUseReader } from "../computerUse/DesktopComputerUse.ts";
import {
  LIVE_MAX_STEPS,
  LIVE_TASK_LIFETIME_MS,
  NO_CHANGE,
  changeBetween,
  describeStep,
  isBlockedAppName,
  isBlockedSurface,
  isSearchField,
  judgeStep,
  stepKey,
  typedText,
  type LiveStep,
} from "./liveAct.ts";
import type { LiveActor } from "./liveActor.ts";
import { chooseTargetWindow, toSnapshot, type LiveTarget } from "./liveCapture.ts";
import { toScreenFrames, type Rect } from "./liveFrames.ts";
import { isLinuxPreview, type LinuxPreview } from "./liveLinux.ts";

const LIVE_COMMAND_MAX_LENGTH = 500;
/** Bounds on one read of the target window, so a huge or slow app cannot hold Live up. */
const CAPTURE_MAX_ELEMENTS = 2_000;
const CAPTURE_WALK_TIMEOUT_MS = 1_000;
/**
 * The reader's own budget covers the walk. This covers a call that never comes back. The
 * Linux reader allows itself 4.5 seconds on a large web page, so this has to be longer.
 */
const DRIVER_CALL_TIMEOUT_MS = 6_000;
export const HIGHLIGHT_LIFETIME_MS = 20_000;
/** A written reply takes longer to read and follow than a ring takes to find. */
export const REPLY_LIFETIME_MS = 60_000;
/** The decision model chooses among the likeliest few. */
const TARGET_CHOICES = 40;
/** A written reply may draw on more of the window. The server accepts up to 150. */
const REPLY_CONTROLS = 120;
/** A highlight on a window that moved points at nothing. Checked at most twice a second. */
export const WINDOW_WATCH_INTERVAL_MS = 500;
const NAME_LENGTH = 80;
/** The server's limits on what it accepts. */
const APP_LENGTH = 200;
const WINDOW_TITLE_LENGTH = 1_000;
const HISTORY_LINE_LENGTH = 400;
/** The same step, taken this many times running with nothing to show for it, ends the task. */
const SAME_STEP_TRIES = 2;
/** How far up from a control the rules look for what it sits in. */
const ANCESTORS_JUDGED = 6;
const CONTAINERS_JUDGED = 2;
const PAGE_ROLES = /document|web ?area|frame|window|application|dialog/i;

/** A short code from an error, and never its message, which may quote the screen. */
const errorCode = (error: unknown) => {
  const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  return typeof code === "string" && /^[\w.-]{1,40}$/.test(code) ? code : "failed";
};
/**
 * For the model, about an app that shows no controls. Keys, scrolling, switching windows and
 * opening apps still work there, and Live cannot see what they did.
 */
const NO_CONTROLS_NOTE =
  "note: this app shows no controls to read, so only key, scroll, switch and open can do anything here, and what they do cannot be seen";
const TAKEN_UNCHANGED =
  "the app took it, and nothing in the list of controls changed. That is expected for a step that only zooms, scrolls a little or moves the cursor, and a sign of failure for a step that should open or change something";
const UNSEEN_CHANGE =
  "this app shows no controls to read, so what the step did cannot be seen; it was sent once";
/** The other open windows a step may switch to. The server accepts up to 20. */
const STEP_WINDOWS = 20;
/** An app needs a moment to show what a press or a key changed before it is read again. */
const STEP_SETTLE_MS = 450;
/** A press that loads a page, or a new window, takes longer. */
const LOAD_SETTLE_MS = 1_200;
/** How long a started app gets to show a window, and how often Live looks for it. */
const OPEN_WAIT_MS = 8_000;
const OPEN_POLL_MS = 400;

export type LiveAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason?: DesktopLiveUnavailableReason };

/** Live needs the embedded driver, which is opt-in. It never turns it on or asks for access. */
export const resolveLiveAvailability = (input: {
  readonly inThisBuild: boolean;
  /** The person's own switch in Settings > Labs. */
  readonly enabled: boolean;
  readonly platform: NodeJS.Platform;
  readonly computerUseEnabled: boolean;
  /** Undefined when the driver's state could not be read. */
  readonly driver:
    | {
        readonly available: boolean;
        readonly running: boolean;
        readonly accessibilityPermission: boolean | null;
        readonly screenRecordingPermission: boolean | null;
      }
    | undefined;
  /** Hyprland in a development build reads through the accessibility bus, not the driver. */
  readonly linux?: LinuxPreview | undefined;
}): LiveAvailability => {
  if (!input.inThisBuild) return { available: false, reason: "not-in-this-build" };
  const preview = isLinuxPreview(input.platform, input.linux);
  // A computer Live cannot work on says so before it says the switch is off.
  if (!preview && input.platform !== "darwin")
    return { available: false, reason: "unsupported-platform" };
  if (!input.enabled) return { available: false, reason: "turned-off" };
  if (preview)
    return input.linux?.accessibility === true ? { available: true } : { available: false };
  if (!input.computerUseEnabled) return { available: false, reason: "computer-use-off" };
  if (input.driver === undefined) return { available: false };
  if (!input.driver.available) return { available: false, reason: "not-in-this-build" };
  if (
    input.driver.accessibilityPermission === false ||
    input.driver.screenRecordingPermission === false
  )
    return { available: false, reason: "permissions" };
  return input.driver.running ? { available: true } : { available: false };
};

export type LiveMark = {
  readonly frame: Rect;
  readonly name: string;
  readonly where?: string;
  /** Present on numbered choices. A lone highlight has a pointer instead. */
  readonly number?: number;
};

/** What the overlay draws, in screen coordinates. */
export type LiveDrawing = {
  readonly window: Rect;
  readonly marks: ReadonlyArray<LiveMark>;
  /** A written reply, shown as a note over the window. It refers to marks by number. */
  readonly note?: string;
  /** Screen areas the note must stay off. Live's bar sits above the overlay. */
  readonly avoid?: ReadonlyArray<Rect>;
};

/** Every sentence Live returns to the bar. The bar shows them as they are. */
export type LiveCopy = {
  readonly notFound: (app: string) => string;
  readonly noControls: (app: string) => string;
  readonly notVisible: (name: string) => string;
  readonly windowGone: (app: string) => string;
  readonly windowChanged: () => string;
  readonly cannotRead: (app: string) => string;
  readonly noTarget: () => string;
  readonly notAvailable: () => string;
  readonly replaced: () => string;
  readonly noSuchChoice: () => string;
  readonly badCommand: () => string;
  /** What to call a window whose app has no name. */
  readonly unnamedApp: () => string;
  /** A task ended and the model gave no last word on it. */
  readonly taskDone: () => string;
  readonly taskStuck: () => string;
  readonly tooManySteps: (steps: number) => string;
  readonly tookTooLong: () => string;
  /** The same step was taken twice and the window showed no change either time. */
  readonly noEffect: () => string;
  /** The step would have typed a command, or an address that runs or opens something. */
  readonly wontRun: () => string;
  /** The model's answer was not a step Live can take. */
  readonly cannotContinue: () => string;
  /** The person said no to a step Live asked about. */
  readonly notAllowed: () => string;
  readonly wontTouchSecret: () => string;
  /** The step would answer a check that a person is there, such as a CAPTCHA. */
  readonly humanCheck: () => string;
  /** Live does not act in this app: a terminal, a password manager, a security prompt. */
  readonly blockedApp: (app: string) => string;
  /** The task asked Live to start an app of one of those kinds. */
  readonly blockedOpen: () => string;
  /** A step brought another app's window to the front, which Live did not ask for. */
  readonly otherAppInFront: (app: string) => string;
  /** Questions that ask the person before a step that may lose or send something. */
  readonly confirmPress: (name: string, app: string) => string;
  readonly confirmSubmit: (text: string, name: string) => string;
  readonly confirmKey: (key: string, app: string) => string;
};

export type LiveSessionDependencies = {
  readonly platform: Snapshot["platform"];
  readonly ownPid: number;
  readonly shortcut: string;
  readonly availability: () => Promise<LiveAvailability>;
  /** Undefined while the driver is not running. */
  readonly driver: () => Promise<ComputerUseReader | undefined>;
  /** The hands Live acts with. Undefined where it can only point: a task is then guided. */
  readonly actor: () => Promise<LiveActor | undefined>;
  /** Screenshot pixels per unit of window bounds on the display that holds `window`. */
  readonly scaleFactor: (window: Rect) => number;
  /** From the driver's desktop space to the space the overlay draws in. */
  readonly toScreen: (rect: Rect) => Rect;
  readonly overlay: {
    readonly show: (drawing: LiveDrawing) => void;
    readonly clear: () => void;
  };
  readonly bar: {
    /** `near` is the target window, when there is one. */
    readonly show: (near: Rect | undefined) => void;
    readonly hide: () => void;
    /** Takes the keyboard back after another window came forward, so Esc still stops a task. */
    readonly focus: () => void;
  };
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
  /** Runs `run` once after `afterMs`. Returns its cancel. */
  readonly schedule: (run: () => void, afterMs: number) => () => void;
  readonly copy: LiveCopy;
  readonly onState: (state: DesktopLiveState) => void;
  readonly log: (message: string, detail?: Record<string, unknown>) => void;
};

/** One read of the target window, with each control's place on screen where it has one. */
type Capture = {
  readonly target: LiveTarget;
  readonly snapshot: Snapshot;
  readonly app: string;
  /** By element index. A control scrolled out of view, or with no frame, is absent. */
  readonly frames: ReadonlyMap<number, Rect>;
};

type CaptureResult =
  | { readonly kind: "captured"; readonly capture: Capture }
  | { readonly kind: "failed"; readonly reason: string };

const clip = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text;

// oxlint-disable-next-line t3code/no-em-dash-copy -- Matches how other apps write their titles.
const TITLE_SEPARATORS = [" - ", " – ", " — ", " | "];
/**
 * A browser names its window and its page after the document, so a control's place would
 * read "Page - Browser › Page". The bar already shows the window's title.
 */
const repeatsTitle = (name: string, title: string) =>
  name === title || TITLE_SEPARATORS.some((mark) => title.startsWith(name + mark));

const escapePattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Where the reply first names a control: in quotes if it does that, else as a whole word. */
const mentionEnd = (text: string, name: string) => {
  const plain = escapePattern(name);
  const quoted = new RegExp(`["'\u201C]${plain}["'\u201D]`, "iu").exec(text);
  if (quoted !== null) return quoted.index + quoted[0].length;
  const bare = new RegExp(`(?<![\\p{L}\\p{N}])${plain}(?![\\p{L}\\p{N}])`, "u").exec(text);
  return bare === null ? undefined : bare.index + bare[0].length;
};

/**
 * The model marks a step where it names the control, and now and then names one without a
 * mark. That first mention gets the step's number, so the words still lead to the ring.
 */
const numberMentions = (
  text: string,
  steps: ReadonlyArray<{ readonly number: number; readonly name: string }>,
) =>
  steps.reduce((written, { number, name }) => {
    if (name.length < 2 || written.includes(`(${number})`)) return written;
    const end = mentionEnd(written, name);
    return end === undefined
      ? written
      : `${written.slice(0, end)} (${number})${written.slice(end)}`;
  }, text);

const sameBounds = (left: Rect, right: Rect) =>
  left.x === right.x &&
  left.y === right.y &&
  left.width === right.width &&
  left.height === right.height;

const nothing = (reason: string): DesktopLiveShown => ({ kind: "nothing", reason });

/** One task Live is carrying out, from the command to its last step. */
type Task = {
  readonly command: string;
  readonly startedAt: number;
  steps: number;
  /** One English line per step taken, for the model. */
  readonly history: Array<string>;
  /** What Live said at each step, for the person. */
  readonly log: Array<string>;
  /** The step before typed into a search field, so Enter only runs that search. */
  afterSearch: boolean;
  /** The step that last changed nothing, and how many times running it has been taken. */
  idle?: { readonly did: string; readonly times: number } | undefined;
};

type OtherWindow = { readonly key: string; readonly window: LiveTarget };

/**
 * One Live session: which window it points into, what it last read there, and what is on
 * screen. It reads through the driver and draws through the overlay. Asked to do something,
 * it acts through the actor, one step at a time, and `liveAct.ts` decides what it may do.
 */
export function makeLiveSession(dependencies: LiveSessionDependencies) {
  const { copy } = dependencies;
  let active = false;
  let availability: LiveAvailability = { available: false };
  let target: LiveTarget | undefined;
  /** Rises with every command, clear and close. A read that finishes late checks it. */
  let generation = 0;
  let requests = 0;
  let pending:
    | {
        readonly requestId: string;
        readonly question: "target" | "reply" | "step";
        /** Likeliest first. A target question offers only the first few. */
        readonly candidates: ReadonlyArray<Candidate>;
        readonly capture: Capture;
        /** A step may switch to one of these. */
        readonly windows: ReadonlyArray<OtherWindow>;
      }
    | undefined;
  let task: Task | undefined;
  /** A step the person has been asked about and has not answered. */
  let confirming:
    | {
        readonly requestId: string;
        readonly step: LiveStep;
        readonly asked: NonNullable<typeof pending>;
      }
    | undefined;
  let choices:
    | {
        readonly capture: Capture;
        readonly entries: ReadonlyArray<{ readonly number: number; readonly index: number }>;
      }
    | undefined;
  let highlight: { readonly cancel: () => void } | undefined;
  let toggling: Promise<void> = Promise.resolve();

  const appName = (window: { readonly app: string; readonly title: string }) =>
    window.app.trim() || window.title.trim() || copy.unnamedApp();

  const currentState = (): DesktopLiveState => ({
    available: availability.available,
    ...(availability.available || availability.reason === undefined
      ? {}
      : { reason: availability.reason }),
    active,
    ...(target === undefined
      ? {}
      : {
          target: {
            app: clip(appName(target), APP_LENGTH),
            ...(target.title.trim().length === 0
              ? {}
              : { windowTitle: clip(target.title.trim(), WINDOW_TITLE_LENGTH) }),
          },
        }),
    shortcut: dependencies.shortcut,
    highlighted: highlight !== undefined,
    ...(task === undefined ? {} : { acting: true }),
  });
  const publish = () => dependencies.onState(currentState());

  const withDeadline = <A>(call: Promise<A>): Promise<A> =>
    new Promise((resolve, reject) => {
      const cancel = dependencies.schedule(
        () => reject(new Error("The driver did not answer in time.")),
        DRIVER_CALL_TIMEOUT_MS,
      );
      call.then(
        (value) => {
          cancel();
          resolve(value);
        },
        (error: unknown) => {
          cancel();
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });

  /** The target window as it is now, or undefined once it has closed or left the screen. */
  const findTarget = async (driver: ComputerUseReader, window: LiveTarget) => {
    const { windows } = await withDeadline(
      driver.listWindows({ pid: window.pid, onScreenOnly: true }),
    );
    return windows.find((candidate) => candidate.windowId === window.windowId);
  };

  /** As `findTarget`, but also undefined once another app's window is in front of it. */
  const findFrontTarget = async (driver: ComputerUseReader, window: LiveTarget) => {
    const { windows } = await withDeadline(driver.listWindows({ onScreenOnly: true }));
    const front = chooseTargetWindow(windows, dependencies.ownPid);
    return front?.windowId === window.windowId
      ? windows.find((candidate) => candidate.windowId === window.windowId)
      : undefined;
  };

  const removeHighlight = () => {
    choices = undefined;
    if (highlight === undefined) return;
    highlight.cancel();
    highlight = undefined;
    dependencies.overlay.clear();
    publish();
  };

  const showHighlight = (
    capture: Capture,
    marks: ReadonlyArray<LiveMark>,
    note?: string | undefined,
  ) => {
    highlight?.cancel();
    let cancelWatch: () => void = () => undefined;
    let ended = false;
    const cancelExpiry = dependencies.schedule(
      removeHighlight,
      note === undefined ? HIGHLIGHT_LIFETIME_MS : REPLY_LIFETIME_MS,
    );
    const mine = {
      cancel: () => {
        ended = true;
        cancelExpiry();
        cancelWatch();
      },
    };
    const watch = () => {
      cancelWatch = dependencies.schedule(() => {
        void (async () => {
          const driver = await dependencies.driver();
          // A ring left over another app's window points at nothing the person can see.
          const current =
            driver === undefined ? undefined : await findFrontTarget(driver, capture.target);
          return current !== undefined && sameBounds(current.bounds, capture.target.bounds);
        })()
          .catch(() => false)
          .then((stillThere) => {
            if (ended || highlight !== mine) return;
            if (stillThere) watch();
            else removeHighlight();
          });
      }, WINDOW_WATCH_INTERVAL_MS);
    };
    highlight = mine;
    dependencies.overlay.show({
      window: dependencies.toScreen(capture.target.bounds),
      marks,
      ...(note === undefined ? {} : { note }),
    });
    watch();
    publish();
  };

  const describe = (capture: Capture, index: number) => {
    const element = capture.snapshot.elements.find((candidate) => candidate.index === index);
    if (element === undefined) return undefined;
    const title = capture.target.title.trim();
    const where = ancestry(capture.snapshot, element)
      .filter((name) => !repeatsTitle(name, title))
      .map((name) => clip(name, NAME_LENGTH))
      .reverse()
      .join(" › ");
    return {
      name: clip(nameOf(element), NAME_LENGTH),
      ...(where.length === 0 ? {} : { where }),
      frame: capture.frames.get(index),
    };
  };

  const drawPick = (capture: Capture, index: number): DesktopLiveShown => {
    const found = describe(capture, index);
    if (found === undefined) {
      removeHighlight();
      return nothing(copy.notFound(capture.app));
    }
    const { frame, ...place } = found;
    if (frame === undefined) {
      removeHighlight();
      return nothing(copy.notVisible(place.name));
    }
    choices = undefined;
    showHighlight(capture, [{ frame, ...place }]);
    return { kind: "highlight", ...place };
  };

  /**
   * `likeliestFirst`: the choices are in the model's order. When its likeliest control is
   * out of view, a less likely one that happens to be visible must not be ringed in its place.
   */
  const draw = (
    capture: Capture,
    selection: Selection,
    options: { readonly likeliestFirst?: boolean } = {},
  ): DesktopLiveShown => {
    if (selection.kind === "pick") return drawPick(capture, selection.index);
    if (selection.kind !== "choices") {
      removeHighlight();
      return nothing(copy.notFound(capture.app));
    }
    const likeliest = selection.indexes[0];
    if (options.likeliestFirst === true && likeliest !== undefined) {
      const found = describe(capture, likeliest);
      if (found !== undefined && found.frame === undefined) {
        removeHighlight();
        return nothing(copy.notVisible(found.name));
      }
    }
    const visible = selection.indexes.flatMap((index) => {
      const found = describe(capture, index);
      return found?.frame === undefined ? [] : [{ index, ...found, frame: found.frame }];
    });
    const only = visible[0];
    if (only === undefined) {
      removeHighlight();
      const first = selection.indexes[0];
      const name = first === undefined ? undefined : describe(capture, first)?.name;
      return nothing(name === undefined ? copy.notFound(capture.app) : copy.notVisible(name));
    }
    // The others that fit are out of view, so there is one thing to point at.
    if (visible.length === 1) return drawPick(capture, only.index);
    const numbered = visible.map(({ index, frame, ...place }, position) => ({
      index,
      mark: { frame, ...place, number: position + 1 },
      option: { number: position + 1, ...place },
    }));
    showHighlight(
      capture,
      numbered.map(({ mark }) => mark),
    );
    choices = {
      capture,
      entries: numbered.map(({ index, option }) => ({ number: option.number, index })),
    };
    return { kind: "choices", options: numbered.map(({ option }) => option) };
  };

  /** The target window as it is after a wait for a model, with the capture's frames or none. */
  const afterWait = async (
    capture: Capture,
  ): Promise<
    | { readonly kind: "same" }
    | { readonly kind: "moved"; readonly capture: Capture }
    | { readonly kind: "stopped"; readonly reason: string }
  > => {
    const mine = generation;
    const current = await (async () => {
      const driver = await dependencies.driver();
      return driver === undefined ? undefined : await findTarget(driver, capture.target);
    })().catch(() => undefined);
    if (mine !== generation) return { kind: "stopped", reason: copy.replaced() };
    if (current === undefined) return { kind: "stopped", reason: copy.windowGone(capture.app) };
    if (sameBounds(current.bounds, capture.target.bounds)) return { kind: "same" };
    return {
      kind: "moved",
      capture: {
        ...capture,
        target: { ...capture.target, bounds: current.bounds },
        frames: new Map(),
      },
    };
  };

  /**
   * Puts a written reply over the window and numbers the controls it refers to. A step keeps
   * the number the reply gave it, so a control that is out of view leaves a gap, not a shift.
   */
  const drawReply = async (
    read: Capture,
    candidates: ReadonlyArray<Candidate>,
    answer: Extract<LiveAnswer, { readonly kind: "reply" }>,
  ): Promise<DesktopLiveShown> => {
    const written = answer.text.trim();
    if (written.length === 0) return nothing(copy.notFound(read.app));
    // The model took a few seconds. The words still hold for a window that moved; the frames do not.
    const waited = await afterWait(read);
    if (waited.kind === "stopped") return nothing(waited.reason);
    const capture = waited.kind === "moved" ? waited.capture : read;
    const seen = new Set<number>();
    const steps = answer.steps.flatMap((key, position) => {
      const index = candidates.find((candidate) => candidate.key === key)?.index;
      const found = index === undefined || seen.has(index) ? undefined : describe(capture, index);
      if (index === undefined || found === undefined) return [];
      seen.add(index);
      return [{ number: position + 1, ...found }];
    });
    const text = numberMentions(written, steps);
    // Counts only: neither the reply nor what it points at goes to the log.
    dependencies.log("the model replied", {
      offered: candidates.length,
      characters: text.length,
      steps: steps.length,
      inView: steps.filter((step) => step.frame !== undefined).length,
      windowMoved: waited.kind === "moved",
    });
    choices = undefined;
    showHighlight(
      capture,
      steps.flatMap(({ frame, ...step }) => (frame === undefined ? [] : [{ frame, ...step }])),
      text,
    );
    return {
      kind: "reply",
      text,
      steps: steps.map(({ frame: _frame, ...step }) => step),
    };
  };

  const captureTarget = async (window: LiveTarget): Promise<CaptureResult> => {
    const app = appName(window);
    const driver = await dependencies.driver();
    if (driver === undefined) return { kind: "failed", reason: copy.notAvailable() };
    const current = await findTarget(driver, window);
    if (current === undefined) return { kind: "failed", reason: copy.windowGone(app) };
    const fresh: LiveTarget = { ...window, title: current.title, bounds: current.bounds };
    const started = dependencies.now();
    const state = await withDeadline(
      driver.getWindowState({
        pid: fresh.pid,
        windowId: fresh.windowId,
        treeFormat: "elements",
        includeAccessibilityTree: true,
        includeScreenshot: false,
        maxElements: CAPTURE_MAX_ELEMENTS,
        timeoutMs: CAPTURE_WALK_TIMEOUT_MS,
      }),
    );
    const captureMs = dependencies.now() - started;
    const snapshot = toSnapshot({
      id: `live-${generation}`,
      platform: dependencies.platform,
      target: fresh,
      state,
      captureMs,
    });
    const framed = snapshot.elements.flatMap((element) =>
      element.frame === undefined ? [] : [{ index: element.index, frame: element.frame }],
    );
    const placed = toScreenFrames(
      framed.map(({ frame }) => frame),
      fresh.bounds,
      state.screenshotScale ?? dependencies.scaleFactor(fresh.bounds),
    );
    const frames = new Map<number, Rect>();
    framed.forEach(({ index }, position) => {
      const rect = placed.frames[position];
      if (rect !== undefined) frames.set(index, dependencies.toScreen(rect));
    });
    // Counts and timings only: nothing from the screen goes to the log.
    dependencies.log("read the target window", {
      elements: snapshot.elements.length,
      framed: framed.length,
      frameSpace: placed.space,
      frameFit: Math.round(placed.fit * 100) / 100,
      truncated: state.truncated === true,
      captureMs: Math.round(captureMs),
    });
    return { kind: "captured", capture: { target: fresh, snapshot, app, frames } };
  };

  /** Also stops a task: whatever it was waiting for now answers to a newer generation. */
  const dropWork = () => {
    generation++;
    pending = undefined;
    confirming = undefined;
    if (task === undefined) return;
    task = undefined;
    publish();
  };

  /** Remembers what was offered and hands the question to the bar, which asks the server. */
  const needsModel = (
    question: "target" | "reply",
    candidates: ReadonlyArray<Candidate>,
    capture: Capture,
  ): DesktopLiveLocateResult => {
    const requestId = `live-${++requests}`;
    pending = { requestId, question, candidates, capture, windows: [] };
    const title = capture.snapshot.windowTitle?.trim() ?? "";
    const offered = question === "target" ? candidates.slice(0, TARGET_CHOICES) : candidates;
    return {
      kind: "needs-model",
      question,
      requestId,
      app: clip(capture.app, APP_LENGTH),
      ...(title.length === 0 ? {} : { windowTitle: clip(title, WINDOW_TITLE_LENGTH) }),
      candidates: offered.map(({ key, description }) => ({ key, description })),
    };
  };

  const surfaceOf = (window: LiveTarget) => ({
    pid: window.pid,
    app: appName(window),
    title: window.title,
  });

  const windowLabel = (window: LiveTarget) => {
    const title = window.title.trim();
    const app = appName(window);
    return title.length === 0 || title === app ? app : `${clip(title, NAME_LENGTH)} (${app})`;
  };

  /** A window as it is now, with its present title, or undefined once it has gone. */
  const currentWindow = async (
    window: LiveTarget,
    onScreenOnly = true,
  ): Promise<LiveTarget | undefined> => {
    const found = await (async () => {
      const driver = await dependencies.driver();
      if (driver === undefined) return undefined;
      const { windows } = await withDeadline(driver.listWindows({ pid: window.pid, onScreenOnly }));
      return windows.find((entry) => entry.windowId === window.windowId);
    })().catch(() => undefined);
    return found === undefined
      ? undefined
      : { ...window, app: found.appName, title: found.title, bounds: found.bounds };
  };

  /** The window in front that is not this app, as it is now. */
  const frontWindow = async () => {
    const driver = await dependencies.driver();
    if (driver === undefined) return undefined;
    const { windows } = await withDeadline(driver.listWindows({ onScreenOnly: true }));
    return chooseTargetWindow(windows, dependencies.ownPid);
  };

  /** The other windows a step may switch to: ordinary ones Live is allowed to act in. */
  const otherWindows = async (current: LiveTarget): Promise<ReadonlyArray<OtherWindow>> => {
    const driver = await dependencies.driver();
    if (driver === undefined) return [];
    const { windows } = await withDeadline(driver.listWindows({}));
    return windows
      .flatMap((window) => {
        const { pid } = window;
        if (pid === undefined || window.windowId === current.windowId) return [];
        if (window.kind !== undefined || (window.layer ?? 0) !== 0) return [];
        if (window.bounds.width <= 0 || window.bounds.height <= 0) return [];
        const other: LiveTarget = {
          pid,
          windowId: window.windowId,
          app: window.appName,
          title: window.title,
          bounds: window.bounds,
        };
        if (other.title.trim().length === 0 && other.app.trim().length === 0) return [];
        if (isBlockedSurface(surfaceOf(other), dependencies.ownPid)) return [];
        return [{ other, shown: window.isOnScreen, order: window.zIndex ?? 0n }];
      })
      .toSorted(
        (left, right) =>
          Number(right.shown) - Number(left.shown) ||
          (right.order > left.order ? 1 : right.order < left.order ? -1 : 0),
      )
      .slice(0, STEP_WINDOWS)
      .map(({ other }, position) => ({ key: `w${position + 1}`, window: other }));
  };

  const replacedTask = (): DesktopLiveLocateResult => ({
    kind: "shown",
    shown: nothing(copy.replaced()),
    ms: 0,
  });

  /** Ends the task and says how it went. Whatever was ringed goes with it. */
  const finish = (running: Task, text: string, finished: boolean): DesktopLiveLocateResult => {
    task = undefined;
    pending = undefined;
    confirming = undefined;
    removeHighlight();
    publish();
    // Counts only: what was said and done stays out of the log.
    dependencies.log("a task ended", { steps: running.steps, finished });
    return {
      kind: "shown",
      shown: { kind: "done", text, log: [...running.log], finished },
      ms: Math.round(dependencies.now() - running.startedAt),
    };
  };

  const readWindow = (window: LiveTarget) =>
    captureTarget(window).catch((error: unknown): CaptureResult => {
      dependencies.log("could not read the target window", { error: String(error) });
      return { kind: "failed", reason: copy.cannotRead(appName(window)) };
    });

  /** Hands the next step of the task to the bar, which asks the server. */
  const askStep = async (running: Task, capture: Capture): Promise<DesktopLiveLocateResult> => {
    const mine = generation;
    if (running.steps >= LIVE_MAX_STEPS)
      return finish(running, copy.tooManySteps(running.steps), false);
    if (dependencies.now() - running.startedAt > LIVE_TASK_LIFETIME_MS)
      return finish(running, copy.tookTooLong(), false);
    const candidates = describeCandidates(
      capture.snapshot,
      shortlist(readCommand(running.command), capture.snapshot, {
        size: REPLY_CONTROLS,
        inView: (element) => capture.frames.has(element.index),
      }),
    );
    const windows = await otherWindows(capture.target).catch(() => []);
    if (mine !== generation) return replacedTask();
    const requestId = `live-${++requests}`;
    pending = { requestId, question: "step", candidates, capture, windows };
    const title = capture.snapshot.windowTitle?.trim() ?? "";
    return {
      kind: "needs-model",
      question: "step",
      requestId,
      app: clip(capture.app, APP_LENGTH),
      ...(title.length === 0 ? {} : { windowTitle: clip(title, WINDOW_TITLE_LENGTH) }),
      candidates: candidates.map(({ key, description }) => ({ key, description })),
      task: running.command,
      windows: windows.map(({ key, window }) => ({
        key,
        description: clip(`window "${window.title.trim()}" of ${appName(window)}`, 300),
      })),
      history: running.history.slice(-LIVE_MAX_STEP_HISTORY),
      log: [...running.log],
    };
  };

  /**
   * After a step: reads what it changed, notes that for the model, and asks for the next
   * step. `follow`: a press may open a dialog or close its window, so the task moves to
   * the app's window that is now in front. Another app in front ends the task: only a
   * switch or an open, which the rules have checked, may take a task to another app.
   */
  const continueTask = async (
    running: Task,
    mine: number,
    did: string,
    options: {
      readonly before?: Capture | undefined;
      readonly settleMs: number;
      readonly follow: boolean;
      readonly moved?: boolean;
      /** The app took the step. Left out: it did. */
      readonly took?: boolean;
      /** A list that looks the same counts toward stopping a step that keeps doing nothing. */
      readonly idle: boolean;
    },
  ): Promise<DesktopLiveLocateResult> => {
    await dependencies.wait(options.settleMs);
    if (mine !== generation) return replacedTask();
    let before = options.before;
    if (options.follow) {
      const front = await frontWindow().catch(() => undefined);
      if (mine !== generation) return replacedTask();
      if (front !== undefined && front.windowId !== target?.windowId) {
        if (isBlockedSurface(surfaceOf(front), dependencies.ownPid))
          return finish(running, copy.blockedApp(appName(front)), false);
        if (front.pid !== target?.pid)
          return finish(running, copy.otherAppInFront(appName(front)), false);
        target = front;
        before = undefined;
        dependencies.bar.focus();
        publish();
      }
    }
    const window = target;
    if (window === undefined) return finish(running, copy.noTarget(), false);
    let result = await readWindow(window);
    if (mine !== generation) return replacedTask();
    if (result.kind === "failed") {
      // An app that is still loading may not answer the first read.
      await dependencies.wait(LOAD_SETTLE_MS);
      result = await readWindow(window);
      if (mine !== generation) return replacedTask();
    }
    if (result.kind === "failed") return finish(running, result.reason, false);
    const earlier =
      before === undefined || before.target.windowId !== result.capture.target.windowId
        ? undefined
        : before.snapshot;
    const changed = (read: Capture) => {
      const unread = read.snapshot.elements.length === 0;
      if (earlier === undefined)
        return (
          `the window in front is now ${windowLabel(read.target)}` +
          (unread ? ", which shows no controls to read" : "")
        );
      const change = changeBetween(earlier, read.snapshot, { moved: options.moved === true });
      return change === NO_CHANGE && unread && earlier.elements.length === 0
        ? UNSEEN_CHANGE
        : change;
    };
    let { capture } = result;
    let change = changed(capture);
    if (change === NO_CHANGE) {
      // A slow app may not have shown the change yet. The model is told only what was seen.
      await dependencies.wait(LOAD_SETTLE_MS);
      const second = await readWindow(window);
      if (mine !== generation) return replacedTask();
      if (second.kind === "captured") {
        capture = second.capture;
        change = changed(capture);
      }
    }
    if (target !== undefined && target.title !== capture.target.title) {
      target = capture.target;
      publish();
    }
    if (isBlockedSurface(surfaceOf(capture.target), dependencies.ownPid))
      return finish(running, copy.blockedApp(capture.app), false);
    // A step the app took can leave every control as it was: zooming does, in most apps.
    const seen = change === NO_CHANGE && options.took !== false ? TAKEN_UNCHANGED : change;
    running.history.push(clip(`${did}: ${seen}`, HISTORY_LINE_LENGTH));
    if (change !== NO_CHANGE || !options.idle) running.idle = undefined;
    else {
      // The model is told not to repeat a step that did nothing. This holds when it does.
      running.idle = { did, times: running.idle?.did === did ? running.idle.times + 1 : 1 };
      if (running.idle.times >= SAME_STEP_TRIES) return finish(running, copy.noEffect(), false);
    }
    return askStep(running, capture);
  };

  /** A window that was not open before, once the app Live started shows one. */
  const waitForWindow = async (known: ReadonlySet<bigint>, app: string, mine: number) => {
    for (let attempt = 0; attempt < OPEN_WAIT_MS / OPEN_POLL_MS; attempt++) {
      await dependencies.wait(OPEN_POLL_MS);
      if (mine !== generation) return undefined;
      const driver = await dependencies.driver().catch(() => undefined);
      if (driver === undefined) return undefined;
      const windows = await withDeadline(driver.listWindows({ onScreenOnly: true }))
        .then((listed) => listed.windows)
        .catch(() => []);
      const opened = chooseTargetWindow(
        windows.filter((window) => !known.has(window.windowId)),
        dependencies.ownPid,
      );
      if (opened !== undefined) return opened;
      // The app was already running and only came forward.
      if (attempt < 3) continue;
      const running = chooseTargetWindow(
        windows.filter((window) => window.appName.toLowerCase() === app.toLowerCase()),
        dependencies.ownPid,
      );
      if (running !== undefined) return running;
    }
    return undefined;
  };

  const confirmQuestion = (step: LiveStep, name: string | undefined, app: string): string => {
    if (step.action === "press") return copy.confirmPress(clip(name ?? "", NAME_LENGTH), app);
    if (step.action === "type")
      return copy.confirmSubmit(clip(step.text ?? "", NAME_LENGTH), clip(name ?? "", NAME_LENGTH));
    return copy.confirmKey(step.text ?? "", app);
  };

  /** The named things a control sits in, nearest first, up to its page or window. */
  const containersOf = (snapshot: Snapshot, element: SnapshotElement) => {
    const byIndex = new Map(snapshot.elements.map((entry) => [entry.index, entry]));
    const names: Array<string> = [];
    let parent = element.parentIndex === undefined ? undefined : byIndex.get(element.parentIndex);
    for (let hops = 0; parent !== undefined && hops < snapshot.elements.length; hops++) {
      // A page and a window carry the page's title, which says nothing about the control.
      if (PAGE_ROLES.test(parent.role)) break;
      const name = nameOf(parent);
      if (name.length > 0) names.push(name);
      if (names.length === CONTAINERS_JUDGED) break;
      parent = parent.parentIndex === undefined ? undefined : byIndex.get(parent.parentIndex);
    }
    return names;
  };

  /** What a control sits in, for the rules: the frame around a check names it. */
  const around = (capture: Capture, element: SnapshotElement | undefined) => ({
    ancestors: element === undefined ? [] : ancestry(capture.snapshot, element, ANCESTORS_JUDGED),
    containers: element === undefined ? [] : containersOf(capture.snapshot, element),
    windowTitle: capture.snapshot.windowTitle ?? capture.target.title,
  });

  const refusal = (why: "secret" | "human" | "unsafe") =>
    why === "human"
      ? copy.humanCheck()
      : why === "unsafe"
        ? copy.wontRun()
        : copy.wontTouchSecret();

  /** Checks one step against the rules and takes it. `allowed`: the person said yes to it. */
  const takeStep = async (
    asked: NonNullable<typeof pending>,
    step: LiveStep,
    allowed: boolean,
  ): Promise<DesktopLiveLocateResult> => {
    const running = task;
    const mine = generation;
    if (running === undefined) return replacedTask();
    const say = step.say.trim();
    if (step.action === "done") return finish(running, say || copy.taskDone(), true);
    if (step.action === "stuck") return finish(running, say || copy.taskStuck(), false);
    // An answer that took too long is not carried out: the screen may have moved on.
    if (dependencies.now() - running.startedAt > LIVE_TASK_LIFETIME_MS)
      return finish(running, copy.tookTooLong(), false);
    const hands = await dependencies.actor().catch(() => undefined);
    if (mine !== generation) return replacedTask();
    if (hands === undefined) return finish(running, copy.notAvailable(), false);
    const { capture } = asked;
    const window = { pid: capture.target.pid, windowId: capture.target.windowId };
    const onControl = step.action === "press" || step.action === "type";
    const offered = onControl
      ? asked.candidates.find((candidate) => candidate.key === step.target)
      : undefined;
    const element =
      offered === undefined
        ? undefined
        : capture.snapshot.elements.find((entry) => entry.index === offered.index);
    const other =
      step.action === "switch"
        ? asked.windows.find((entry) => entry.key === step.target)?.window
        : undefined;
    const did = describeStep(step, {
      control: element === undefined ? undefined : nameOf(element),
      window: other === undefined ? undefined : windowLabel(other),
    });
    /** A step that could not be taken still counts, and the model hears why. */
    const skip = (why: string, read: Capture = capture) => {
      running.steps++;
      running.history.push(clip(`${did}: ${why}`, HISTORY_LINE_LENGTH));
      return askStep(running, read);
    };
    // A window can turn into one Live keeps out of: a settings pane, a sign-in prompt.
    if (isBlockedSurface(surfaceOf(capture.target), dependencies.ownPid))
      return finish(running, copy.blockedApp(capture.app), false);
    const verdict = judgeStep(step, {
      element,
      afterSearch: running.afterSearch,
      ...around(capture, element),
    });
    if (verdict.kind === "refuse" && verdict.why !== "unreadable" && verdict.why !== "field")
      return finish(running, refusal(verdict.why), false);
    if (verdict.kind === "refuse" && verdict.why === "field")
      return skip("a field is typed into, not pressed, so nothing was done");
    if (verdict.kind === "refuse")
      return skip("that step named nothing in the lists it was given, so nothing was done");
    if (step.action === "switch" && other === undefined)
      return skip("no open window has that key, so nothing was done");
    if (verdict.kind === "confirm" && !allowed) {
      const requestId = `live-${++requests}`;
      confirming = { requestId, step, asked };
      return {
        kind: "needs-confirm",
        requestId,
        action: confirmQuestion(
          step,
          element === undefined ? undefined : nameOf(element),
          capture.app,
        ),
        log: [...running.log],
      };
    }
    running.steps++;
    /** Kept for the person once the step is really being taken, and not before. */
    const spoken = () => {
      if (say.length > 0) running.log.push(say);
    };
    const searched = step.action === "type" && element !== undefined && isSearchField(element);
    running.afterSearch = false;
    /** What Live says, on screen, for a step that has no control to ring. */
    const showSay = () => {
      choices = undefined;
      if (say.length === 0) removeHighlight();
      else showHighlight(capture, [], say);
    };
    const attempt = async (act: () => Promise<unknown>) => {
      try {
        await act();
        return true;
      } catch (error) {
        // The action and a code only: a driver's own words may name what is on screen.
        dependencies.log("a step did not go through", {
          action: step.action,
          code: errorCode(error),
        });
        return false;
      }
    };
    const outcome = (worked: boolean) => (worked ? did : `${did}, but the app did not take it`);

    if (step.action === "press" || step.action === "type") {
      // Read again, so the step lands on the control as it is now and not as it was.
      const again = await readWindow(capture.target);
      if (mine !== generation) return replacedTask();
      if (again.kind === "failed") return finish(running, again.reason, false);
      const fresh = again.capture;
      const found = element === undefined ? undefined : rebind(element, fresh.snapshot);
      if (found === undefined) {
        running.steps--;
        return skip("that control is no longer in the window", fresh);
      }
      if (isBlockedSurface(surfaceOf(fresh.target), dependencies.ownPid))
        return finish(running, copy.blockedApp(fresh.app), false);
      const recheck = judgeStep(step, {
        element: found,
        afterSearch: false,
        ...around(fresh, found),
      });
      if (recheck.kind === "refuse") {
        if (recheck.why !== "unreadable" && recheck.why !== "field")
          return finish(running, refusal(recheck.why), false);
        running.steps--;
        return skip("that control is no longer what it was", fresh);
      }
      const frame = fresh.frames.get(found.index);
      choices = undefined;
      if (frame === undefined) removeHighlight();
      else showHighlight(fresh, [{ frame, name: say || clip(nameOf(found), NAME_LENGTH) }]);
      const at = { ...window, elementIndex: found.index };
      spoken();
      const worked = await attempt(() =>
        step.action === "press"
          ? hands.press(at)
          : hands.type(at, typedText(step.text ?? ""), { submit: step.submit === true }),
      );
      if (mine !== generation) return replacedTask();
      running.afterSearch = worked && searched && step.submit !== true;
      const loads = step.submit === true || roleKind(found.role) === "link";
      return continueTask(running, mine, outcome(worked), {
        before: fresh,
        settleMs: loads ? LOAD_SETTLE_MS : STEP_SETTLE_MS,
        follow: true,
        took: worked,
        idle: !worked,
      });
    }

    if (step.action === "key" || step.action === "scroll") {
      // Keys go to a window, not a control: it must still be there and still be allowed.
      const now = await currentWindow(capture.target);
      if (mine !== generation) return replacedTask();
      if (now === undefined) return finish(running, copy.windowGone(capture.app), false);
      if (isBlockedSurface(surfaceOf(now), dependencies.ownPid))
        return finish(running, copy.blockedApp(appName(now)), false);
      showSay();
      spoken();
      const key = stepKey(step);
      const worked = await attempt(() =>
        key === undefined
          ? hands.scroll(window, step.text === "up" ? "up" : "down")
          : hands.key(window, key),
      );
      if (mine !== generation) return replacedTask();
      const loads = key === "enter" || key === "back" || key === "forward" || key === "reload";
      return continueTask(running, mine, outcome(worked), {
        before: capture,
        settleMs: loads ? LOAD_SETTLE_MS : STEP_SETTLE_MS,
        follow: true,
        moved: true,
        took: worked,
        // A scroll that moves nothing is at the end of the page. A key's effect may not show.
        idle: !worked || key === undefined,
      });
    }

    if (step.action === "switch" && other !== undefined) {
      const now = await currentWindow(other, false);
      if (mine !== generation) return replacedTask();
      if (now === undefined || isBlockedSurface(surfaceOf(now), dependencies.ownPid)) {
        running.steps--;
        return skip("that window is no longer one that can be switched to");
      }
      removeHighlight();
      spoken();
      const worked = await attempt(() =>
        hands.focusWindow({ pid: other.pid, windowId: other.windowId }),
      );
      if (mine !== generation) return replacedTask();
      if (worked) target = other;
      dependencies.bar.focus();
      publish();
      return continueTask(running, mine, outcome(worked), {
        settleMs: STEP_SETTLE_MS,
        follow: false,
        took: worked,
        idle: !worked,
      });
    }

    // What is left is `open`.
    const name = (step.text ?? "").trim();
    if (isBlockedAppName(name)) return finish(running, copy.blockedOpen(), false);
    showSay();
    const known = new Set(
      await (async () => {
        const driver = await dependencies.driver();
        if (driver === undefined) return [];
        const { windows } = await withDeadline(driver.listWindows({}));
        return windows.map((open) => open.windowId);
      })().catch(() => []),
    );
    if (mine !== generation) return replacedTask();
    let started: string | undefined;
    const worked = await attempt(async () => {
      started = await hands.openApp(name, { stillWanted: () => mine === generation });
    });
    if (mine !== generation) return replacedTask();
    if (!worked) {
      spoken();
      return continueTask(running, mine, outcome(false), {
        before: capture,
        settleMs: STEP_SETTLE_MS,
        follow: true,
        took: false,
        idle: true,
      });
    }
    if (started === undefined) {
      running.steps--;
      return skip("no installed app has that name");
    }
    spoken();
    const opened = await waitForWindow(known, started, mine);
    if (mine !== generation) return replacedTask();
    if (opened === undefined)
      return continueTask(running, mine, `${did}, but no window of it has appeared yet`, {
        before: capture,
        settleMs: STEP_SETTLE_MS,
        follow: true,
        took: false,
        idle: true,
      });
    if (isBlockedSurface(surfaceOf(opened), dependencies.ownPid))
      return finish(running, copy.blockedApp(appName(opened)), false);
    target = opened;
    dependencies.bar.focus();
    publish();
    return continueTask(running, mine, did, {
      settleMs: LOAD_SETTLE_MS,
      follow: false,
      idle: false,
    });
  };

  /** A step that throws must not leave the task running with nothing left to end it. */
  const takeStepSafely = (
    asked: NonNullable<typeof pending>,
    step: LiveStep,
    allowed: boolean,
  ): Promise<DesktopLiveLocateResult> => {
    const running = task;
    return takeStep(asked, step, allowed).catch((error: unknown) => {
      dependencies.log("a step failed", { action: step.action, code: errorCode(error) });
      return running !== undefined && task === running
        ? finish(running, copy.cannotContinue(), false)
        : replacedTask();
    });
  };

  const close = () => {
    dropWork();
    removeHighlight();
    if (!active) return;
    active = false;
    target = undefined;
    dependencies.bar.hide();
    publish();
  };

  const open = async () => {
    dropWork();
    const mine = generation;
    active = true;
    target = undefined;
    availability = await dependencies.availability();
    if (mine !== generation) return;
    if (availability.available) {
      // Remembered before the bar shows, so the bar can never be the window in front.
      target = await (async () => {
        const driver = await dependencies.driver();
        if (driver === undefined) return undefined;
        const { windows } = await withDeadline(driver.listWindows({ onScreenOnly: true }));
        return chooseTargetWindow(windows, dependencies.ownPid);
      })().catch((error: unknown) => {
        dependencies.log("could not list windows", { error: String(error) });
        return undefined;
      });
      if (mine !== generation) return;
    }
    dependencies.bar.show(target === undefined ? undefined : dependencies.toScreen(target.bounds));
    publish();
  };

  const session = {
    /** The global shortcut: on when off, off when on. Presses run one after another. */
    toggle(): Promise<void> {
      toggling = toggling.then(() => (active ? close() : open())).catch(() => undefined);
      return toggling;
    },

    async state(): Promise<DesktopLiveState> {
      if (!active) availability = await dependencies.availability();
      return currentState();
    },

    async locate(command: string): Promise<DesktopLiveLocateResult> {
      const unavailable = (reason: string): DesktopLiveLocateResult => ({
        kind: "unavailable",
        reason,
      });
      if (!active || !availability.available) return unavailable(copy.notAvailable());
      const said = command.trim();
      if (said.length === 0 || said.length > LIVE_COMMAND_MAX_LENGTH)
        return unavailable(copy.badCommand());
      if (target === undefined) return unavailable(copy.noTarget());
      const window = target;
      dropWork();
      removeHighlight();
      const mine = generation;
      const started = dependencies.now();
      const result = await captureTarget(window).catch((error: unknown): CaptureResult => {
        dependencies.log("could not read the target window", { error: String(error) });
        return { kind: "failed", reason: copy.cannotRead(appName(window)) };
      });
      if (mine !== generation) return unavailable(copy.replaced());
      if (result.kind === "failed") return unavailable(result.reason);
      const { capture } = result;
      if (target !== undefined && target.title !== capture.target.title) {
        target = capture.target;
        publish();
      }
      const shown = (value: DesktopLiveShown): DesktopLiveLocateResult => ({
        kind: "shown",
        shown: value,
        ms: Math.round(dependencies.now() - started),
      });
      const spoken = readCommand(said);
      // A ring answers "where is it". It does not answer "what does it do".
      const explain = asksForExplanation(spoken);
      if (!explain) {
        const selection = selectByLabels(spoken, capture.snapshot);
        if (selection.kind === "pick" || selection.kind === "choices")
          return shown(draw(capture, selection));
      }
      const candidates = describeCandidates(
        capture.snapshot,
        shortlist(spoken, capture.snapshot, {
          size: REPLY_CONTROLS,
          inView: (element) => capture.frames.has(element.index),
        }),
      );
      if (candidates.length === 0) return shown(nothing(copy.noControls(capture.app)));
      return needsModel(explain ? "reply" : "target", candidates, capture);
    },

    /**
     * Takes the model's answer to the newest request. When the decision model finds no one
     * control, the result asks for a written reply about the same read of the window.
     */
    async resolve(requestId: string, answer: LiveAnswer): Promise<DesktopLiveLocateResult> {
      const started = dependencies.now();
      const shown = (value: DesktopLiveShown): DesktopLiveLocateResult => ({
        kind: "shown",
        shown: value,
        ms: Math.round(dependencies.now() - started),
      });
      // Only the newest request can put something on screen, and only once.
      if (pending === undefined || pending.requestId !== requestId)
        return shown(nothing(copy.replaced()));
      const asked = pending;
      const { question, capture } = asked;
      const candidates =
        question === "target" ? asked.candidates.slice(0, TARGET_CHOICES) : asked.candidates;
      const everyCandidate = asked.candidates;
      pending = undefined;
      if (question === "step") {
        const running = task;
        if (running === undefined) return shown(nothing(copy.replaced()));
        if (answer.kind === "unavailable") return finish(running, answer.reason, false);
        if (answer.kind !== "step") return finish(running, copy.cannotContinue(), false);
        return takeStepSafely(asked, answer, false);
      }
      if (answer.kind === "unavailable") return shown(nothing(answer.reason));
      if (question === "reply") {
        return shown(
          answer.kind === "reply"
            ? await drawReply(capture, candidates, answer)
            : nothing(copy.notFound(capture.app)),
        );
      }
      // Checked here as well as on the server: this is the last step before drawing.
      if (
        answer.kind === "reply" ||
        answer.kind === "step" ||
        (answer.kind === "choice" &&
          answer.choice !== NONE &&
          !candidates.some((candidate) => candidate.key === answer.choice))
      )
        return shown(nothing(copy.notFound(capture.app)));
      const selection = selectFromAnswer(answer, candidates);
      // Keys and numbers only: what each key stands for stays out of the log.
      if (answer.kind === "choice")
        dependencies.log("the model answered", {
          offered: candidates.length,
          shows: selection.kind,
          likeliest: Object.entries(answer.probabilities)
            .sort(([, left], [, right]) => right - left)
            .slice(0, 3)
            .map(([key, probability]) => `${key} ${probability.toFixed(2)}`)
            .join(", "),
        });
      if (selection.kind !== "pick" && selection.kind !== "choices") {
        // No one control answers it. Words might, unless the model refused the request itself.
        return answer.kind === "refusal"
          ? shown(nothing(copy.notFound(capture.app)))
          : needsModel("reply", everyCandidate, capture);
      }
      // The model took a moment. A window that moved meanwhile has stale frames.
      const waited = await afterWait(capture);
      if (waited.kind === "stopped") return shown(nothing(waited.reason));
      if (waited.kind === "moved") return shown(nothing(copy.windowChanged()));
      return shown(draw(capture, selection, { likeliestFirst: true }));
    },

    /** Picks one of the numbered controls. The watch keeps their frames honest meanwhile. */
    async choose(number: number): Promise<DesktopLiveShown> {
      const entry = choices?.entries.find((candidate) => candidate.number === number);
      if (choices === undefined || entry === undefined) return nothing(copy.noSuchChoice());
      const { capture } = choices;
      dropWork();
      return drawPick(capture, entry.index);
    },

    /**
     * Starts carrying out a task in the target window. It answers like `locate`: each
     * `needs-model` it returns asks for the next step, and `resolve` takes that step.
     */
    async act(command: string): Promise<DesktopLiveLocateResult> {
      const unavailable = (reason: string): DesktopLiveLocateResult => ({
        kind: "unavailable",
        reason,
      });
      if (!active || !availability.available) return unavailable(copy.notAvailable());
      const said = command.trim();
      if (said.length === 0 || said.length > LIVE_COMMAND_MAX_LENGTH)
        return unavailable(copy.badCommand());
      if (target === undefined) return unavailable(copy.noTarget());
      // Where Live has no hands it can still point, which is better than nothing.
      if ((await dependencies.actor().catch(() => undefined)) === undefined)
        return session.locate(command);
      const window = target;
      if (window === undefined) return unavailable(copy.noTarget());
      dropWork();
      removeHighlight();
      if (isBlockedSurface(surfaceOf(window), dependencies.ownPid))
        return { kind: "shown", shown: nothing(copy.blockedApp(appName(window))), ms: 0 };
      const mine = generation;
      const running: Task = {
        command: said,
        startedAt: dependencies.now(),
        steps: 0,
        history: [],
        log: [],
        afterSearch: false,
      };
      task = running;
      publish();
      const result = await readWindow(window);
      if (mine !== generation) return unavailable(copy.replaced());
      if (result.kind === "failed") {
        task = undefined;
        publish();
        return unavailable(result.reason);
      }
      if (target !== undefined && target.title !== result.capture.target.title) {
        target = result.capture.target;
        publish();
      }
      if (isBlockedSurface(surfaceOf(result.capture.target), dependencies.ownPid))
        return finish(running, copy.blockedApp(result.capture.app), false);
      if (result.capture.snapshot.elements.length === 0) running.history.push(NO_CONTROLS_NOTE);
      return askStep(running, result.capture);
    },

    /** The person's answer to a step Live asked about before taking it. */
    async confirm(requestId: string, allow: boolean): Promise<DesktopLiveLocateResult> {
      const running = task;
      if (confirming === undefined || confirming.requestId !== requestId || running === undefined)
        return replacedTask();
      const { step, asked } = confirming;
      confirming = undefined;
      if (!allow) return finish(running, copy.notAllowed(), false);
      return takeStepSafely(asked, step, true);
    },

    /** Removes the highlight, stops a task, and forgets any unanswered request. Live stays on. */
    clear(): void {
      dropWork();
      removeHighlight();
    },

    close,
  };
  return session;
}

export type LiveSession = ReturnType<typeof makeLiveSession>;
