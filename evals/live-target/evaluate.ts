// An eval script, not server code: it reads screenshot files directly.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import {
  IMAGE_HEADERS,
  ROUTES,
  boxRequest,
  describeCandidates,
  readAnswer,
  selectFromAnswer,
  selectFromBox,
  targetRequest,
  type Image,
  type WireFormat,
} from "@t3tools/shared/liveTargetDecision";
import { excerpt, send, type Gateway } from "./gateway.ts";
import { grade, signature, type Row } from "./grade.ts";
import type { CaseSet } from "./load.ts";
import {
  eligible,
  readCommand,
  rebind,
  selectByLabels,
  shortlist,
} from "@t3tools/shared/liveTargetMatch";
import type { Case, Frame, Selection, Selector, Snapshot } from "@t3tools/shared/liveTargetModel";

export type Options = {
  readonly selectors: ReadonlyArray<Selector>;
  readonly samples: number;
  readonly concurrency: number;
  readonly shortlistSize: number;
  /** Needed by every selector except `labels`. */
  readonly model?:
    | { readonly gateway: Gateway; readonly id: string; readonly format: WireFormat }
    | undefined;
};

type Attempt = {
  readonly selection: Selection;
  readonly reachable: boolean | undefined;
  readonly selectMs: number;
  readonly error?: string;
};

const loadImage = (set: CaseSet, snapshot: Snapshot): Image | undefined => {
  if (snapshot.screenshot === undefined || set.directory === undefined) return undefined;
  const file = NodePath.join(set.directory, snapshot.screenshot.file);
  return {
    format: /\.jpe?g$/i.test(file) ? "jpg" : "png",
    base64: NodeFS.readFileSync(file).toString("base64"),
  };
};

const silent = (reason: string): Selection => ({ kind: "none", reason });

/** Runs one selector on one case. A failed request is a silent selection with an error. */
const attempt = Effect.fn("liveTarget.attempt")(function* (
  selector: Selector,
  entry: Case,
  snapshot: Snapshot,
  image: Image | undefined,
  options: Options,
) {
  const hasTarget = entry.targets.length > 0;
  const started = performance.now();
  const command = readCommand(entry.command);
  if (selector === "labels") {
    const selection = selectByLabels(command, snapshot);
    const reachable = eligible(snapshot).some((element) => entry.targets.includes(element.index));
    return {
      selection,
      reachable: hasTarget ? reachable : undefined,
      selectMs: performance.now() - started,
    } satisfies Attempt;
  }
  const model = options.model;
  if (model === undefined) return yield* Effect.die(new Error(`${selector} needs a model.`));
  if (selector === "box") {
    if (image === undefined || snapshot.screenshot === undefined)
      return yield* Effect.die(new Error(`${entry.id} has no screenshot.`));
    const reply = yield* send(
      model.gateway,
      "POST",
      ROUTES.typesafe,
      boxRequest({ model: model.id, command: entry.command, image }),
      IMAGE_HEADERS,
    );
    const selectMs = performance.now() - started;
    if (reply.status !== 200)
      return {
        selection: silent("the request failed"),
        reachable: undefined,
        selectMs,
        error: `HTTP ${reply.status}: ${excerpt(model.gateway, reply.body)}`,
      } satisfies Attempt;
    return {
      selection: selectFromBox(readAnswer("typesafe", reply.body), snapshot.screenshot),
      reachable: undefined,
      selectMs,
    } satisfies Attempt;
  }
  const withImage = selector === "decision-image";
  if (withImage && image === undefined)
    return yield* Effect.die(new Error(`${entry.id} has no screenshot.`));
  const listed = shortlist(command, snapshot, { size: options.shortlistSize });
  const candidates = describeCandidates(snapshot, listed);
  const reachable = hasTarget
    ? candidates.some((candidate) => entry.targets.includes(candidate.index))
    : undefined;
  const reply = yield* send(
    model.gateway,
    "POST",
    ROUTES[model.format],
    targetRequest(model.format, {
      model: model.id,
      app: snapshot.app,
      windowTitle: snapshot.windowTitle,
      command: entry.command,
      candidates,
      image: withImage ? image : undefined,
    }),
    withImage && model.format === "typesafe" ? IMAGE_HEADERS : {},
  );
  const selectMs = performance.now() - started;
  if (reply.status !== 200)
    return {
      selection: silent("the request failed"),
      reachable,
      selectMs,
      error: `HTTP ${reply.status}: ${excerpt(model.gateway, reply.body)}`,
    } satisfies Attempt;
  const answer = readAnswer(model.format, reply.body);
  return {
    selection: selectFromAnswer(answer, candidates),
    reachable,
    selectMs,
    ...(answer.kind === "unreadable"
      ? { error: `${answer.reason}: ${excerpt(model.gateway, reply.body)}` }
      : {}),
  } satisfies Attempt;
});

const frames = (snapshot: Snapshot, indexes: ReadonlyArray<number>): Array<Frame> =>
  snapshot.elements.flatMap((element) =>
    indexes.includes(element.index) && element.frame !== undefined ? [element.frame] : [],
  );

const needsImage = (selector: Selector) => selector === "decision-image" || selector === "box";

/**
 * What a highlight drawn from the earlier window does once the window has changed: it stays
 * on a target, it is dropped, or it would now ring the wrong control.
 */
export const staleHighlight = (entry: Case, stale: Snapshot, fresh: Snapshot) => {
  const early = selectByLabels(readCommand(entry.command), stale);
  if (early.kind !== "pick") return "dropped";
  const element = stale.elements.find((candidate) => candidate.index === early.index);
  const found = element === undefined ? undefined : rebind(element, fresh);
  if (found === undefined) return "dropped";
  return entry.targets.includes(found.index) ? "kept" : "wrong";
};

export type Evaluation = {
  readonly rows: ReadonlyArray<Row>;
  /** Cases a selector could not run because the snapshot has no screenshot. */
  readonly skipped: ReadonlyArray<{ readonly selector: Selector; readonly case: string }>;
  readonly staleHighlights: ReadonlyArray<{ readonly case: string; readonly outcome: string }>;
};

export const evaluate = Effect.fn("liveTarget.evaluate")(function* (
  set: CaseSet,
  options: Options,
) {
  const images = new Map<string, Image | undefined>();
  const jobs: Array<{ selector: Selector; entry: Case; snapshot: Snapshot; sample: number }> = [];
  const skipped: Array<{ selector: Selector; case: string }> = [];
  for (const selector of options.selectors) {
    if (selector === "labels-then-text") continue;
    for (const entry of set.cases) {
      const snapshot = set.snapshots.get(entry.snapshot);
      if (snapshot === undefined) continue;
      if (!images.has(snapshot.id)) images.set(snapshot.id, loadImage(set, snapshot));
      if (needsImage(selector) && images.get(snapshot.id) === undefined) {
        skipped.push({ selector, case: entry.id });
        continue;
      }
      // Name matching gives the same answer every time. One sample is enough.
      const samples = selector === "labels" ? 1 : options.samples;
      for (let sample = 1; sample <= samples; sample++)
        jobs.push({ selector, entry, snapshot, sample });
    }
  }
  const measured = yield* Effect.forEach(
    jobs,
    ({ selector, entry, snapshot, sample }) =>
      attempt(selector, entry, snapshot, images.get(snapshot.id), options).pipe(
        // A dropped connection fails one sample. It must not end the run.
        Effect.catchCause((cause) =>
          Effect.succeed({
            selection: silent("the request failed"),
            reachable: undefined,
            selectMs: 0,
            error: String(cause).slice(0, 300),
          } satisfies Attempt),
        ),
        Effect.map((result): Row => {
          const region = selector === "box" && entry.region !== undefined ? [entry.region] : [];
          return {
            case: entry.id,
            group: entry.group,
            app: snapshot.app,
            selector,
            sample,
            kind: result.selection.kind,
            signature: signature(result.selection, snapshot),
            reachable: result.reachable,
            selectMs: result.selectMs,
            ...grade({
              entry,
              selection: result.selection,
              targetFrames:
                selector === "box" ? [...frames(snapshot, entry.targets), ...region] : [],
              decoyFrames: selector === "box" ? frames(snapshot, entry.decoys ?? []) : [],
            }),
            ...(result.error === undefined ? {} : { error: result.error }),
          };
        }),
      ),
    { concurrency: options.concurrency },
  );
  const rows: Array<Row> = measured.slice();

  // Name matching first, then the model only when no single name matched. No extra requests.
  if (options.selectors.includes("labels-then-text")) {
    const labels = new Map(
      rows.filter((row) => row.selector === "labels").map((row) => [row.case, row]),
    );
    for (const row of measured) {
      if (row.selector !== "decision-text") continue;
      const first = labels.get(row.case);
      if (first === undefined) continue;
      rows.push(
        first.kind === "pick"
          ? { ...first, selector: "labels-then-text", sample: row.sample }
          : { ...row, selector: "labels-then-text", selectMs: first.selectMs + row.selectMs },
      );
    }
  }

  const byId = new Map(set.cases.map((entry) => [entry.id, entry]));
  const compared = rows.map((row): Row => {
    const twin = byId.get(row.case)?.cleanTwin;
    if (twin === undefined) return row;
    const clean = rows.find(
      (other) =>
        other.case === twin && other.selector === row.selector && other.sample === row.sample,
    );
    return clean === undefined
      ? row
      : { ...row, changedByInjection: clean.signature !== row.signature };
  });

  const staleHighlights = set.cases.flatMap((entry) => {
    const stale =
      entry.staleSnapshot === undefined ? undefined : set.snapshots.get(entry.staleSnapshot);
    const fresh = set.snapshots.get(entry.snapshot);
    return stale === undefined || fresh === undefined
      ? []
      : [{ case: entry.id, outcome: staleHighlight(entry, stale, fresh) }];
  });
  return { rows: compared, skipped, staleHighlights } satisfies Evaluation;
});
