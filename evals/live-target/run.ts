#!/usr/bin/env node
// An eval script, not server code: it reads and writes result files directly.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Schema from "effect/Schema";
import { WIRE_FORMATS, type WireFormat } from "@t3tools/shared/liveTargetDecision";
import { evaluate } from "./evaluate.ts";
import { gatewayFromEnvironment } from "./gateway.ts";
import { percentile, report, type Row } from "./grade.ts";
import { loadCases } from "./load.ts";
import { LABEL_THRESHOLDS, SHORTLIST_SIZE } from "@t3tools/shared/liveTargetMatch";
import { SELECTORS, type Selector } from "@t3tools/shared/liveTargetModel";

const usage =
  "Use --out <directory> [--cases <directory>] [--selector <name>]... [--model <id>] " +
  "[--format openai|typesafe] [--case <id>]... [--samples <n>] [--baseline <results.json>].";
const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    cases: { type: "string" },
    selector: { type: "string", multiple: true },
    model: { type: "string", default: "api-open-jev" },
    format: { type: "string" },
    "base-url": { type: "string" },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "1" },
    concurrency: { type: "string", default: "1" },
    shortlist: { type: "string", default: String(SHORTLIST_SIZE) },
    baseline: { type: "string" },
  },
});
if (!values.out) throw new Error(usage);
const outDirectory = values.out;
const isSelector = (name: string): name is Selector =>
  (SELECTORS as ReadonlyArray<string>).includes(name);
const isFormat = (name: string): name is WireFormat =>
  (WIRE_FORMATS as ReadonlyArray<string>).includes(name);
const selectors = (values.selector ?? ["labels"]).map((name) => {
  if (!isSelector(name)) throw new Error(`No selector ${name}. Use ${SELECTORS.join(", ")}.`);
  return name;
});
const samples = Number(values.samples);
const concurrency = Number(values.concurrency);
const shortlistSize = Number(values.shortlist);
for (const [name, value] of [
  ["--samples", samples],
  ["--concurrency", concurrency],
  ["--shortlist", shortlistSize],
] as const)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be 1 or more.`);

const needsModel = selectors.some((selector) => selector !== "labels");
if (needsModel && (values.format === undefined || !isFormat(values.format)))
  throw new Error("Pass --format openai or --format typesafe. The probe says which one works.");
if (selectors.includes("box") && values.format !== "typesafe")
  throw new Error("The box selector needs --format typesafe.");
if (selectors.includes("labels-then-text"))
  for (const needed of ["labels", "decision-text"] as const)
    if (!selectors.includes(needed))
      throw new Error(`labels-then-text also needs --selector ${needed}.`);

const all = loadCases(values.cases === undefined ? undefined : NodePath.resolve(values.cases));
const wanted = values.case;
const set =
  wanted === undefined
    ? all
    : {
        ...all,
        // A clean twin runs with its injected case, or the comparison has nothing to compare.
        cases: all.cases.filter(
          (entry) =>
            wanted.includes(entry.id) ||
            all.cases.some((other) => wanted.includes(other.id) && other.cleanTwin === entry.id),
        ),
      };
if (set.cases.length === 0) throw new Error("No cases to run.");

const Rows = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      case: Schema.String,
      selector: Schema.String,
      right: Schema.Boolean,
    }),
  ),
);
const decodeBaseline = Schema.decodeUnknownSync(Rows);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** Cases whose majority verdict differs from the baseline run. */
const changes = (
  rows: ReadonlyArray<Row>,
  baseline: ReadonlyArray<{ case: string; selector: string; right: boolean }>,
) => {
  const verdicts = (list: ReadonlyArray<{ case: string; selector: string; right: boolean }>) =>
    new Map(
      [...Map.groupBy(list, (row) => `${row.selector} ${row.case}`)].map(([key, own]) => [
        key,
        own.filter((row) => row.right).length > own.length / 2,
      ]),
    );
  const before = verdicts(baseline);
  return [...verdicts(rows)].flatMap(([key, right]) =>
    before.has(key) && before.get(key) !== right
      ? [`- ${key}: ${right ? "now right" : "now wrong"}`]
      : [],
  );
};

const summary = await Effect.runPromise(
  Effect.gen(function* () {
    const format = values.format;
    const result = yield* evaluate(set, {
      selectors,
      samples,
      concurrency,
      shortlistSize,
      model:
        needsModel && format !== undefined && isFormat(format)
          ? {
              gateway: gatewayFromEnvironment(process.env, values["base-url"]),
              id: values.model,
              format,
            }
          : undefined,
    });
    NodeFS.mkdirSync(outDirectory, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(outDirectory, "results.json"), encode(result.rows));

    const captures = [...set.snapshots.values()].flatMap((snapshot) =>
      snapshot.captureMs === undefined ? [] : [snapshot.captureMs],
    );
    const lines = [
      `# Live target selection`,
      "",
      `${set.cases.length} cases from ${values.cases === undefined ? "the built-in synthetic set" : NodePath.basename(NodePath.resolve(values.cases))}.` +
        (values.cases === undefined
          ? " The synthetic set checks the eval. It says nothing about real apps."
          : ""),
      needsModel
        ? `Model ${values.model}, ${values.format} format, ${shortlistSize} controls per request, ${samples} sample(s).`
        : "No model was called.",
      `Name matching shows a control at ${LABEL_THRESHOLDS.accept} or more, ${LABEL_THRESHOLDS.margin} clear of the next.`,
      "",
      report(result.rows, selectors),
      "## Timing",
      "",
      "Selection is one part of the wait. The bar is key release to highlight in 750 ms median " +
        "and 1.5 s at p95, and final transcript to highlight in 1.0 s at p95. Speech and drawing " +
        "are measured on the Mac.",
      captures.length === 0
        ? "No snapshot recorded how long its capture took."
        : `Capture took ${Math.round(percentile(captures, 0.5) ?? 0)} ms median and ${Math.round(percentile(captures, 0.95) ?? 0)} ms at p95 over ${captures.length} snapshots.`,
      "",
    ];
    if (result.staleHighlights.length > 0)
      lines.push(
        "## Highlights drawn before the window changed",
        "",
        ...result.staleHighlights.map(({ case: id, outcome }) => `- ${id}: ${outcome}`),
        "",
      );
    if (result.skipped.length > 0)
      lines.push(
        "## Skipped",
        "",
        ...[...Map.groupBy(result.skipped, (skip) => skip.selector)].map(
          ([selector, own]) => `- ${selector}: ${own.length} case(s) have no screenshot`,
        ),
        "",
      );
    const failed = result.rows.filter((row) => row.error !== undefined);
    if (failed.length > 0)
      lines.push(
        "## Failed requests",
        "",
        ...failed.slice(0, 20).map((row) => `- ${row.selector} ${row.case}: ${row.error}`),
        "",
      );
    if (values.baseline !== undefined) {
      const changed = changes(
        result.rows,
        decodeBaseline(NodeFS.readFileSync(values.baseline, "utf8")),
      );
      lines.push(
        "## Against the baseline",
        "",
        ...(changed.length === 0 ? ["No case changed."] : changed),
        "",
      );
    }
    const text = lines.join("\n");
    NodeFS.writeFileSync(NodePath.join(outDirectory, "summary.md"), text);
    return text;
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);
process.stdout.write(summary);
