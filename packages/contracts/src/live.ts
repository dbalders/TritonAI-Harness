import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";

/** The choice that means no listed control fits. A candidate may not use it as its key. */
const LIVE_NO_CHOICE = "none";
const LIVE_MAX_CANDIDATES = 64;
/** A question about the window may list more of its controls than a choice among a few. */
const LIVE_MAX_ASK_CONTROLS = 150;
/** Most controls one reply may point at. */
export const LIVE_MAX_REPLY_STEPS = 4;
export const LIVE_REPLY_MAX_LENGTH = 600;
/** Other open windows one step may switch to. */
const LIVE_MAX_STEP_WINDOWS = 20;
/** Earlier steps of the same task that one step is told about. */
export const LIVE_MAX_STEP_HISTORY = 24;
export const LIVE_STEP_SAY_MAX_LENGTH = 200;
export const LIVE_STEP_TEXT_MAX_LENGTH = 500;

/**
 * What one step of a task may do. `press` uses a control, `type` puts text in a field, `key`
 * presses one named key, `switch` brings another open window forward, `open` starts an app.
 * `done` and `stuck` end the task.
 */
export const LIVE_STEP_ACTIONS = [
  "press",
  "type",
  "key",
  "scroll",
  "switch",
  "open",
  "done",
  "stuck",
] as const;
export const LiveStepAction = Schema.Literals(LIVE_STEP_ACTIONS);
export type LiveStepAction = typeof LiveStepAction.Type;

/**
 * The keys a `key` step may press, named by what they do. The desktop turns each into the
 * platform's own key or combination. Nothing here closes, deletes or copies.
 */
export const LIVE_STEP_KEYS = [
  "enter",
  "escape",
  "tab",
  "shift+tab",
  "space",
  "backspace",
  "up",
  "down",
  "left",
  "right",
  "pageup",
  "pagedown",
  "home",
  "end",
  "back",
  "forward",
  "find",
  "reload",
  "selectall",
  "undo",
  "zoomin",
  "zoomout",
] as const;
export type LiveStepKey = (typeof LIVE_STEP_KEYS)[number];

export const LiveCandidate = Schema.Struct({
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
});
export type LiveCandidate = typeof LiveCandidate.Type;

const uniqueKeys = Schema.makeFilter(
  (controls: ReadonlyArray<LiveCandidate>) =>
    new Set(controls.map(({ key }) => key)).size === controls.length ||
    "Control keys must be unique.",
);

export const LiveSelectTargetInput = Schema.Struct({
  command: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  app: TrimmedString.check(Schema.isMaxLength(200)),
  windowTitle: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(1_000))),
  candidates: Schema.Array(LiveCandidate).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(LIVE_MAX_CANDIDATES),
    uniqueKeys,
    Schema.makeFilter(
      (candidates) =>
        candidates.every(({ key }) => key !== LIVE_NO_CHOICE) ||
        `"${LIVE_NO_CHOICE}" is reserved and cannot be a candidate key.`,
    ),
  ),
});
export type LiveSelectTargetInput = typeof LiveSelectTargetInput.Type;

/** A question about the window in front, with the controls Live read there. */
export const LiveAskInput = Schema.Struct({
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  app: TrimmedString.check(Schema.isMaxLength(200)),
  windowTitle: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(1_000))),
  controls: Schema.Array(LiveCandidate).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(LIVE_MAX_ASK_CONTROLS),
    uniqueKeys,
  ),
});
export type LiveAskInput = typeof LiveAskInput.Type;

/**
 * One step of a task Live is carrying out for the person: what they asked for, the window
 * in front with its controls, the other open windows, and what has been done so far.
 */
export const LiveStepInput = Schema.Struct({
  task: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  app: TrimmedString.check(Schema.isMaxLength(200)),
  windowTitle: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(1_000))),
  /** May be empty: an app that shows no controls can still be switched away from. */
  controls: Schema.Array(LiveCandidate).check(
    Schema.isMaxLength(LIVE_MAX_ASK_CONTROLS),
    uniqueKeys,
  ),
  windows: Schema.Array(LiveCandidate).check(Schema.isMaxLength(LIVE_MAX_STEP_WINDOWS), uniqueKeys),
  /** One line per earlier step, oldest first, written by the desktop. */
  history: Schema.Array(Schema.String.check(Schema.isMaxLength(400))).check(
    Schema.isMaxLength(LIVE_MAX_STEP_HISTORY),
  ),
});
export type LiveStepInput = typeof LiveStepInput.Type;

/**
 * `choice` is a candidate key or `"none"`. A `reply` is a few sentences for the person;
 * `steps` are the keys of the controls it points at, in the order it numbers them.
 */
export const LiveAnswer = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("choice"),
    choice: Schema.String,
    probabilities: Schema.Record(Schema.String, Schema.Number),
  }),
  Schema.Struct({
    kind: Schema.Literal("reply"),
    text: Schema.String.check(Schema.isMaxLength(LIVE_REPLY_MAX_LENGTH)),
    steps: Schema.Array(Schema.String).check(Schema.isMaxLength(LIVE_MAX_REPLY_STEPS)),
  }),
  /**
   * The next step of a task. `target` is a control key for `press` and `type`, and a window
   * key for `switch`; it is absent when the model named one that was not offered. `text` is
   * the text to type, the key's name, `up` or `down` for `scroll`, or the app's name for `open`.
   */
  Schema.Struct({
    kind: Schema.Literal("step"),
    action: LiveStepAction,
    /** What Live is about to do or has concluded, in the person's language. */
    say: Schema.String.check(Schema.isMaxLength(LIVE_STEP_SAY_MAX_LENGTH)),
    target: Schema.optionalKey(Schema.String),
    text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(LIVE_STEP_TEXT_MAX_LENGTH))),
    /** `type` only: press Enter after the text. */
    submit: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ kind: Schema.Literal("refusal") }),
  Schema.Struct({ kind: Schema.Literal("unavailable"), reason: Schema.String }),
]);
export type LiveAnswer = typeof LiveAnswer.Type;

export const LiveSelectTargetResult = Schema.Struct({
  answer: LiveAnswer,
  ms: Schema.Number,
  model: Schema.String,
});
export type LiveSelectTargetResult = typeof LiveSelectTargetResult.Type;

/** `answer` is a `reply` or `unavailable`. */
export const LiveAskResult = Schema.Struct({
  answer: LiveAnswer,
  ms: Schema.Number,
  model: Schema.String,
});
export type LiveAskResult = typeof LiveAskResult.Type;

/** `answer` is a `step` or `unavailable`. */
export const LiveStepResult = Schema.Struct({
  answer: LiveAnswer,
  ms: Schema.Number,
  model: Schema.String,
});
export type LiveStepResult = typeof LiveStepResult.Type;
