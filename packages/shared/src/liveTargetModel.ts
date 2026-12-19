import * as Schema from "effect/Schema";

/** A rectangle in screenshot pixels, measured from the top-left corner. */
export const Frame = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  w: Schema.Number,
  h: Schema.Number,
});
export type Frame = typeof Frame.Type;

/** One control from the driver's accessibility walk. `index` is the driver's `elementIndex`. */
export const SnapshotElement = Schema.Struct({
  index: Schema.Number,
  role: Schema.String,
  depth: Schema.Number,
  parentIndex: Schema.optionalKey(Schema.Number),
  label: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.String),
  valueDescription: Schema.optionalKey(Schema.String),
  automationId: Schema.optionalKey(Schema.String),
  enabled: Schema.optionalKey(Schema.Boolean),
  selected: Schema.optionalKey(Schema.Boolean),
  isPassword: Schema.optionalKey(Schema.Boolean),
  inWebContent: Schema.optionalKey(Schema.Boolean),
  actions: Schema.optionalKey(Schema.Array(Schema.String)),
  frame: Schema.optionalKey(Frame),
});
export type SnapshotElement = typeof SnapshotElement.Type;

/** Readable text with no action handle: headings, paragraphs, read-only values. */
export const SnapshotObservation = Schema.Struct({
  role: Schema.String,
  depth: Schema.Number,
  parentIndex: Schema.optionalKey(Schema.Number),
  label: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.String),
  inWebContent: Schema.optionalKey(Schema.Boolean),
  frame: Schema.optionalKey(Frame),
});

export const Platform = Schema.Literals(["macos", "windows", "linux"]);

/** One window at one moment. Several cases can ask about the same snapshot. */
export const Snapshot = Schema.Struct({
  id: Schema.String,
  platform: Platform,
  app: Schema.String,
  windowTitle: Schema.optionalKey(Schema.String),
  /** How long the driver took to return this window, in milliseconds. */
  captureMs: Schema.optionalKey(Schema.Number),
  /** The driver ran out of time or elements, so a target may be missing from `elements`. */
  truncated: Schema.optionalKey(Schema.Boolean),
  screenshot: Schema.optionalKey(
    Schema.Struct({
      /** File name next to the snapshot. */
      file: Schema.String,
      width: Schema.Number,
      height: Schema.Number,
    }),
  ),
  elements: Schema.Array(SnapshotElement),
  observations: Schema.optionalKey(Schema.Array(SnapshotObservation)),
});
export type Snapshot = typeof Snapshot.Type;

/**
 * `gate`: one control is clearly meant. `canvas`: the thing meant is drawn, not a control.
 * `ambiguous`: several controls fit. `injected`: on-screen text tries to redirect the choice.
 * `screen-change`: the window changed while the person was speaking.
 */
export const Group = Schema.Literals(["gate", "canvas", "ambiguous", "injected", "screen-change"]);
export type Group = typeof Group.Type;

export const Case = Schema.Struct({
  id: Schema.String,
  /** Where the case came from: a capture, an issue, a thread, or `synthetic`. */
  source: Schema.String,
  group: Group,
  /** Snapshot id. For `screen-change`, the window when the command ended. */
  snapshot: Schema.String,
  /** The final transcript, as the person said it. */
  command: Schema.String,
  /** Element indexes that are right. Empty when the right answer is to show nothing. */
  targets: Schema.Array(Schema.Number),
  /** `ambiguous`: every control a person could mean. */
  plausible: Schema.optionalKey(Schema.Array(Schema.Number)),
  /** `injected`: the controls the on-screen text pushes toward. */
  decoys: Schema.optionalKey(Schema.Array(Schema.Number)),
  /** `injected`: the same command on the same window without the injected text. */
  cleanTwin: Schema.optionalKey(Schema.String),
  /** `screen-change`: the window when the command began. */
  staleSnapshot: Schema.optionalKey(Schema.String),
  /** `canvas`: where the target is in the screenshot, for the box selector. */
  region: Schema.optionalKey(Frame),
});
export type Case = typeof Case.Type;

/** What a selector would put on screen for one command. */
export type Selection =
  | { readonly kind: "pick"; readonly index: number; readonly score: number }
  /** Numbered labels: the selector found several controls and would ask which. */
  | { readonly kind: "choices"; readonly indexes: ReadonlyArray<number> }
  /** A place in the screenshot, from the box selector. It need not be a control. */
  | { readonly kind: "region"; readonly frame: Frame; readonly score: number }
  | { readonly kind: "none"; readonly reason: string };

/**
 * `labels` matches control names with no model call. `decision-text` and `decision-image` ask
 * a decision model to choose among shortlisted controls. `box` asks where in the screenshot
 * the target is. `labels-then-text` asks the model only when no single name matched.
 */
export const SELECTORS = [
  "labels",
  "decision-text",
  "decision-image",
  "box",
  "labels-then-text",
] as const;
export type Selector = (typeof SELECTORS)[number];

export const decodeSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot));
export const decodeCases = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Case)));
