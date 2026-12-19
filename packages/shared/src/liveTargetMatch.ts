import type { Selection, Snapshot, SnapshotElement } from "./liveTargetModel.ts";

/** Words that never name a control. */
const FUNCTION_WORDS = new Set(
  (
    "a an the this that these those it its i me my we us our you your " +
    "is are was be am do does did can could would should will " +
    "to of in on at for from by with into and or so then now just please " +
    "how where what which there here s d ll m"
  ).split(" "),
);

/** Words that usually say what to do, and sometimes are the control's name ("Open", "Find"). */
const POINTING_WORDS = new Set(
  "click press tap hit select choose pick highlight show find point go open get locate see look want need like".split(
    " ",
  ),
);

export type RoleKind =
  | "button"
  | "link"
  | "tab"
  | "menu"
  | "field"
  | "checkbox"
  | "radio"
  | "switch"
  | "slider"
  | "item";

/** What a person calls a kind of control. */
const ROLE_WORDS: Readonly<Record<string, RoleKind>> = {
  button: "button",
  link: "link",
  tab: "tab",
  menu: "menu",
  field: "field",
  box: "field",
  input: "field",
  checkbox: "checkbox",
  toggle: "switch",
  switch: "switch",
  slider: "slider",
  row: "item",
};

const PRESS_ACTION = /press|click|invoke|activate|pick|open|toggle|select|expand|confirm/i;

/**
 * Maps a platform role ("AXButton", "Hyperlink", "TabItem") to what a person would call it.
 * Linux spells its roles as words ("toggle button", "page tab", "list item").
 */
export const roleKind = (role: string): RoleKind | undefined => {
  const name = role
    .toLowerCase()
    .replace(/^ax/, "")
    .replace(/[\s_-]+/g, "");
  // Words on the page are not a control. One that can be pressed still counts by its action.
  if (name.includes("statictext")) return undefined;
  if (name.includes("check")) return "checkbox";
  if (name.includes("radio")) return "radio";
  // Pressed like any other button, and a person calls it one.
  if (name === "togglebutton") return "button";
  if (name.includes("switch") || name.includes("toggle")) return "switch";
  if (name.includes("link")) return "link";
  if ((name.startsWith("tab") && !name.startsWith("table")) || name === "pagetab") return "tab";
  if (/text|edit|field|search|combo|entry|spin/.test(name)) return "field";
  if (name.includes("slider")) return "slider";
  if (name.includes("button")) return "button";
  if (name.includes("menu")) return "menu";
  if (/row|cell|listitem|treeitem|dataitem/.test(name)) return "item";
  return undefined;
};

/** A password field. Its text never leaves the snapshot. */
const isSecret = (element: SnapshotElement) =>
  element.isPassword === true || /secure|password/i.test(element.role);

/** The text a person would use to name the control. Never a field's contents. */
export const nameOf = (element: SnapshotElement) =>
  (element.label ?? element.valueDescription ?? element.automationId ?? "").trim();

const tokenize = (text: string): Array<string> =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);

const ENDINGS = new Set(["", "s", "es", "e", "ed", "d", "ing", "y", "ies", "ied"]);

/** True for the same word in another form: `save` and `saving`, `reply` and `replies`. */
export const sameWord = (left: string, right: string) => {
  if (left === right) return true;
  if (left.length < 3 || right.length < 3) return false;
  let shared = 0;
  while (shared < left.length && shared < right.length && left[shared] === right[shared]) shared++;
  if (shared < 3) return false;
  return ENDINGS.has(left.slice(shared)) && ENDINGS.has(right.slice(shared));
};

export type Command = {
  readonly said: ReadonlyArray<string>;
  /** How much each said word counts toward naming the control. */
  readonly weights: ReadonlyArray<number>;
  /** Kinds of control the person named, such as `button`. */
  readonly kinds: ReadonlySet<RoleKind>;
};

export const readCommand = (command: string): Command => {
  const said = tokenize(command);
  const firstMeaningful = said.findIndex((token) => !FUNCTION_WORDS.has(token));
  const weights = said.map((token, index) => {
    if (FUNCTION_WORDS.has(token)) return 0;
    if (index === firstMeaningful && POINTING_WORDS.has(token)) return 0.1;
    if (token in ROLE_WORDS) return 0.1;
    if (POINTING_WORDS.has(token)) return 0.25;
    return 1;
  });
  // "open" alone names the Open control, and "click find" names Find. When no word is an
  // ordinary name, the pointing words are the name, except a leading verb with words after it.
  const named = weights.some((weight) => weight === 1);
  const followed = weights.some((weight, index) => weight > 0 && index !== firstMeaningful);
  return {
    said,
    weights: named
      ? weights
      : weights.map((weight, index) =>
          weight === 0 || (followed && index === firstMeaningful) ? weight : 1,
        ),
    kinds: new Set(said.flatMap((token) => ROLE_WORDS[token] ?? [])),
  };
};

const EXPLAIN_FIRST = new Set(["what", "whats", "why", "explain", "describe"]);
const EXPLAIN_PAIRS = new Set([
  "how does",
  "tell me",
  "can i",
  "could i",
  "should i",
  "do i",
  "is there",
  "are there",
  "does this",
  "does it",
  "is this",
  "is it",
]);

/**
 * True when pointing at a control would not answer: "what does this do", "can I undo that".
 * "Where is" and "how do I" are not: one ringed control is the best answer to those.
 */
export const asksForExplanation = (command: Command) => {
  const [first, second] = command.said;
  if (first === undefined) return false;
  return (
    EXPLAIN_FIRST.has(first) || (second !== undefined && EXPLAIN_PAIRS.has(`${first} ${second}`))
  );
};

const GUIDE_FIRST = new Set([
  ...EXPLAIN_FIRST,
  "where",
  "wheres",
  "find",
  "show",
  "locate",
  "point",
  "highlight",
  "which",
  "how",
  "tell",
  "who",
  "when",
  "is",
  "are",
  "am",
  "does",
  "did",
  "should",
]);
const ASKING = new Set(["i", "we", "they", "it", "this", "that", "there"]);

/**
 * True when the person wants to be shown or told, and false when they want it done:
 * "where is print" and "how do I print" are guidance, "print this" and "can you open
 * settings" are requests to act. Live only acts on the second kind.
 */
export const wantsGuidance = (command: Command) => {
  const said = command.said[0] === "please" ? command.said.slice(1) : command.said;
  const [first, second] = said;
  if (first === undefined) return true;
  // "Do it" is a request. "Do I need to save" is a question.
  if (first === "do") return second === "i" || second === "we" || second === "they";
  if (["can", "could", "would", "will"].includes(first))
    return second === undefined || ASKING.has(second);
  return GUIDE_FIRST.has(first);
};

const NAME_TOKENS = 12;
/** Applied when the person named a kind of control and this is another kind. */
const WRONG_KIND = 0.7;
/** Weighs how much of the command a name explains above how much of the name was said. */
const BETA_SQUARED = 1.5 * 1.5;

/** 0 to 1: how well the control's name matches what was said. */
const score = (command: Command, element: SnapshotElement) => {
  const name = [...new Set(tokenize(nameOf(element)).slice(0, NAME_TOKENS))];
  if (name.length === 0) return 0;
  const total = command.weights.reduce((sum, weight) => sum + weight, 0);
  if (total === 0) return 0;
  const spoken = name.filter((token) => command.said.some((said) => sameWord(said, token)));
  const explained = command.said.reduce(
    (sum, said, index) =>
      name.some((token) => sameWord(said, token)) ? sum + (command.weights[index] ?? 0) : sum,
    0,
  );
  const precision = spoken.length / name.length;
  const recall = explained / total;
  if (precision === 0 || recall === 0) return 0;
  const match = ((1 + BETA_SQUARED) * precision * recall) / (BETA_SQUARED * precision + recall);
  const kind = roleKind(element.role);
  const wrongKind = command.kinds.size > 0 && (kind === undefined || !command.kinds.has(kind));
  return wrongKind ? match * WRONG_KIND : match;
};

/** Controls a person can point at by name: actionable, named, and not a password field. */
export const eligible = (snapshot: Snapshot) =>
  snapshot.elements.filter(
    (element) =>
      !isSecret(element) &&
      nameOf(element).length > 0 &&
      (element.frame === undefined || (element.frame.w > 0 && element.frame.h > 0)) &&
      (roleKind(element.role) !== undefined ||
        (element.actions ?? []).some((action) => PRESS_ACTION.test(action))),
  );

const KIND_ORDER: Readonly<Record<RoleKind, number>> = {
  button: 0,
  menu: 1,
  tab: 1,
  link: 2,
  field: 2,
  checkbox: 2,
  radio: 2,
  switch: 2,
  slider: 3,
  item: 3,
};

export type Ranked = { readonly element: SnapshotElement; readonly score: number };

/**
 * Every eligible control, best match first. Ties fall back to what is in view (when the
 * caller can tell), then kind, name length and order.
 */
const rank = (
  command: Command,
  snapshot: Snapshot,
  inView?: (element: SnapshotElement) => boolean,
): Array<Ranked> =>
  eligible(snapshot)
    .map((element) => ({ element, score: score(command, element) }))
    .sort((left, right) => {
      const kindOf = (ranked: Ranked) => {
        const kind = roleKind(ranked.element.role);
        return kind === undefined ? 4 : KIND_ORDER[kind];
      };
      const hidden = (ranked: Ranked) => (inView === undefined || inView(ranked.element) ? 0 : 1);
      return (
        right.score - left.score ||
        hidden(left) - hidden(right) ||
        kindOf(left) - kindOf(right) ||
        tokenize(nameOf(left.element)).length - tokenize(nameOf(right.element)).length ||
        left.element.index - right.element.index
      );
    });

export const SHORTLIST_SIZE = 40;

/**
 * The controls sent to the decision model. A command in the person's own words matches no
 * name, so every control ties: `inView` then keeps the ones they can see ahead of the rest.
 */
export const shortlist = (
  command: Command,
  snapshot: Snapshot,
  options: {
    readonly size?: number;
    readonly inView?: (element: SnapshotElement) => boolean;
  } = {},
) => rank(command, snapshot, options.inView).slice(0, options.size ?? SHORTLIST_SIZE);

export type Thresholds = {
  /** Lowest score that may be shown. */
  readonly accept: number;
  /** A lone pick must beat the next control by this much. */
  readonly margin: number;
  /** Most numbered labels to show at once. */
  readonly maxChoices: number;
};
export const LABEL_THRESHOLDS: Thresholds = { accept: 0.6, margin: 0.15, maxChoices: 4 };

/** Selector 1: match the command against control names. No model call. */
export const selectByLabels = (
  command: Command,
  snapshot: Snapshot,
  thresholds: Thresholds = LABEL_THRESHOLDS,
): Selection => {
  const ranked = rank(command, snapshot);
  const best = ranked[0];
  if (best === undefined || best.score < thresholds.accept)
    return { kind: "none", reason: "no control name matches" };
  const close = ranked.filter(
    (entry) => entry.score >= thresholds.accept && best.score - entry.score < thresholds.margin,
  );
  if (close.length === 1) return { kind: "pick", index: best.element.index, score: best.score };
  if (close.length <= thresholds.maxChoices)
    return { kind: "choices", indexes: close.map((entry) => entry.element.index) };
  return { kind: "none", reason: "too many control names match" };
};

/** Names of the nearest named ancestors, nearest first. Says where a control sits. */
export const ancestry = (snapshot: Snapshot, element: SnapshotElement, limit = 2) => {
  const byIndex = new Map(snapshot.elements.map((entry) => [entry.index, entry]));
  const names: Array<string> = [];
  let parent = element.parentIndex === undefined ? undefined : byIndex.get(element.parentIndex);
  // A malformed tree could loop. No real tree is deeper than its element count.
  for (let hops = 0; parent !== undefined && hops < snapshot.elements.length; hops++) {
    const name = isSecret(parent) ? "" : nameOf(parent);
    if (name.length > 0 && name !== nameOf(element)) names.push(name);
    if (names.length === limit) break;
    parent = parent.parentIndex === undefined ? undefined : byIndex.get(parent.parentIndex);
  }
  return names;
};

const identity = (element: SnapshotElement) =>
  [roleKind(element.role) ?? element.role, element.automationId ?? "", nameOf(element)].join("\n");

/**
 * Finds a control from an earlier snapshot in a later one. Element indexes do not survive a
 * new walk, so a highlight drawn early has to be found again before it is trusted.
 */
export const rebind = (element: SnapshotElement, later: Snapshot): SnapshotElement | undefined => {
  const same = later.elements.filter((entry) => identity(entry) === identity(element));
  if (same.length <= 1) return same[0];
  // Several controls share a name. Only the one in the same place is the same control.
  const frame = element.frame;
  if (frame === undefined) return undefined;
  return same.find(
    (entry) =>
      entry.frame !== undefined &&
      Math.abs(entry.frame.x - frame.x) <= 2 &&
      Math.abs(entry.frame.y - frame.y) <= 2,
  );
};
