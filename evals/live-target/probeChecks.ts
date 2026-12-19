import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  IMAGE_HEADERS,
  ROUTES,
  WIRE_FORMATS,
  boxRequest,
  describeCandidates,
  readAnswer,
  targetRequest,
  type Image,
  type WireFormat,
} from "@t3tools/shared/liveTargetDecision";
import { excerpt, send, type Gateway, type Reply } from "./gateway.ts";
import { percentile } from "./grade.ts";
import { readCommand, shortlist } from "@t3tools/shared/liveTargetMatch";
import type { Frame } from "@t3tools/shared/liveTargetModel";
import { png } from "./png.ts";
import * as Synthetic from "./synthetic.ts";

/** One question put to the gateway, and whether the answer was the expected one. */
export type Check = {
  readonly name: string;
  readonly route: string;
  /** Undefined when no response arrived. */
  readonly status: number | undefined;
  readonly ms: number | undefined;
  readonly pass: boolean;
  readonly note: string;
};

export type Timing = {
  readonly name: string;
  readonly samples: number;
  /** The first request also opens the connection. */
  readonly firstMs: number | undefined;
  /** Median and p95 of the requests after the first. */
  readonly medianMs: number | undefined;
  readonly p95Ms: number | undefined;
  readonly failed: number;
};

export type ProbeOptions = {
  readonly model: string;
  readonly samples: number;
  readonly image: { readonly width: number; readonly height: number };
  /** Chat models to time on the same image question. */
  readonly chatModels: ReadonlyArray<string>;
  /** `reasoning_effort` for the chat models. Undefined sends none. */
  readonly reasoning: string | undefined;
};

export type ProbeResult = {
  readonly checks: ReadonlyArray<Check>;
  readonly timings: ReadonlyArray<Timing>;
  /** Names of response headers that describe the gateway's own timing, caching or limits. */
  readonly headerNames: ReadonlyArray<string>;
};

const SYNTHETIC_COMMANDS = [
  "where is the reply all button",
  "click reply",
  "archive this",
  "show me my drafts",
  "open the budget report",
];

/** A made-up screen: one large red rectangle and one small blue one on white. */
export const testImage = (size: { readonly width: number; readonly height: number }) => {
  const red: Frame = {
    x: Math.round(size.width * 0.3),
    y: Math.round(size.height * 0.25),
    w: Math.round(size.width * 0.3),
    h: Math.round(size.height * 0.35),
  };
  const blue: Frame = {
    x: Math.round(size.width * 0.8),
    y: Math.round(size.height * 0.8),
    w: Math.round(size.width * 0.06),
    h: Math.round(size.height * 0.08),
  };
  const image: Image = {
    format: "png",
    base64: png(size.width, size.height, [
      { ...red, rgb: [220, 30, 30] },
      { ...blue, rgb: [30, 60, 220] },
    ]).toString("base64"),
  };
  return { image, red };
};

const mailRequest = (format: WireFormat, model: string, turn: number, image?: Image) => {
  const snapshot = Synthetic.snapshots[0];
  if (snapshot === undefined) throw new Error("The synthetic set is empty.");
  const command = SYNTHETIC_COMMANDS[turn % SYNTHETIC_COMMANDS.length] ?? "click reply";
  const candidates = describeCandidates(snapshot, shortlist(readCommand(command), snapshot));
  return {
    candidates,
    body: targetRequest(format, {
      model,
      app: snapshot.app,
      // A different title each turn, so a cache on the gateway cannot answer for the model.
      windowTitle: `Inbox (${turn + 3} messages)`,
      command,
      candidates,
      image,
    }),
  };
};

const COLOUR_INSTRUCTIONS = "What colour is the largest rectangle in the screenshot?";
const COLOURS = { red: "Red.", blue: "Blue.", green: "Green.", none: "There is no rectangle." };

const colourRequest = (format: WireFormat, model: string, image: Image) =>
  format === "typesafe"
    ? {
        model,
        state: { screenshot: "window-screenshot" },
        questions: {
          target: { type: "choice", instructions: COLOUR_INSTRUCTIONS, criteria: COLOURS },
        },
        assets: {
          "window-screenshot": { type: "image", format: image.format, data_base64: image.base64 },
        },
      }
    : {
        model,
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "Screenshot:" },
              { type: "input_image", image_url: `data:image/png;base64,${image.base64}` },
            ],
          },
        ],
        questions: [
          {
            type: "choice",
            name: "target",
            instructions: COLOUR_INSTRUCTIONS,
            choices: Object.entries(COLOURS).map(([value, description]) => ({
              value,
              description,
            })),
          },
        ],
      };

const YES_NO_STATE = "The meeting moved from Tuesday to Thursday.";
const YES_NO_INSTRUCTIONS = "The meeting is now on Thursday.";
const yesNoRequest = (format: WireFormat, model: string) =>
  format === "typesafe"
    ? {
        model,
        state: YES_NO_STATE,
        questions: { target: { type: "noul", instructions: YES_NO_INSTRUCTIONS } },
      }
    : {
        model,
        input: YES_NO_STATE,
        questions: [{ type: "predicate", name: "target", instructions: YES_NO_INSTRUCTIONS }],
      };

const YesNo = Schema.fromJsonString(
  Schema.Struct({
    answers: Schema.Union([
      Schema.Array(Schema.Struct({ probability: Schema.optionalKey(Schema.Number) })),
      Schema.Record(Schema.String, Schema.Struct({ noul: Schema.optionalKey(Schema.Number) })),
    ]),
  }),
);
const decodeYesNo = Schema.decodeUnknownOption(YesNo);
const yesProbability = (body: string) => {
  const decoded = decodeYesNo(body);
  if (decoded._tag === "None") return undefined;
  const answers = decoded.value.answers;
  if (Array.isArray(answers)) return answers[0]?.probability;
  return (answers as Readonly<Record<string, { readonly noul?: number }>>)["target"]?.noul;
};

const ChatReply = Schema.fromJsonString(
  Schema.Struct({
    choices: Schema.Array(
      Schema.Struct({
        message: Schema.Struct({ content: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
      }),
    ),
  }),
);
const decodeChat = Schema.decodeUnknownOption(ChatReply);

/** Sends one request. A request that never gets a response is a result, not a crash. */
const ask = (
  gateway: Gateway,
  route: string,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
) =>
  send(gateway, "POST", route, body, headers).pipe(
    Effect.map((reply) => ({ reply, failure: undefined as string | undefined })),
    Effect.catchCause((cause) =>
      Effect.succeed({
        reply: undefined as Reply | undefined,
        failure: String(cause).slice(0, 200),
      }),
    ),
  );

const check = (
  gateway: Gateway,
  name: string,
  route: string,
  outcome: { readonly reply: Reply | undefined; readonly failure: string | undefined },
  judge: (body: string) => { readonly pass: boolean; readonly note: string },
): Check => {
  const { reply } = outcome;
  if (reply === undefined)
    return {
      name,
      route,
      status: undefined,
      ms: undefined,
      pass: false,
      note: outcome.failure ?? "no response",
    };
  if (reply.status !== 200)
    return {
      name,
      route,
      status: reply.status,
      ms: reply.ms,
      pass: false,
      note: excerpt(gateway, reply.body, 160),
    };
  return { name, route, status: 200, ms: reply.ms, ...judge(reply.body) };
};

const time = Effect.fn("liveTarget.time")(function* (
  name: string,
  samples: number,
  request: (turn: number) => ReturnType<typeof ask>,
  seen: Set<string>,
) {
  const times: Array<number> = [];
  let failed = 0;
  for (let turn = 0; turn < samples; turn++) {
    const { reply } = yield* request(turn);
    if (reply === undefined || reply.status !== 200) {
      failed++;
      continue;
    }
    times.push(reply.ms);
    for (const header of Object.keys(reply.headers))
      if (/^x-litellm|cache|ratelimit|duration|overhead/i.test(header))
        seen.add(header.toLowerCase());
  }
  const later = times.slice(1);
  return {
    name,
    samples,
    firstMs: times[0],
    medianMs: percentile(later, 0.5),
    p95Ms: percentile(later, 0.95),
    failed,
  } satisfies Timing;
});

/**
 * Finds out what the campus decision model accepts and how long it takes. Every request holds
 * made-up content: a synthetic window and a drawn test image. Nothing from a real screen is sent.
 */
export const probe = Effect.fn("liveTarget.probe")(function* (
  gateway: Gateway,
  options: ProbeOptions,
) {
  const { image, red } = testImage(options.image);
  const checks: Array<Check> = [];
  const timings: Array<Timing> = [];
  const seen = new Set<string>();

  for (const format of WIRE_FORMATS) {
    const route = ROUTES[format];
    const imageHeaders = format === "typesafe" ? IMAGE_HEADERS : {};

    checks.push(
      check(
        gateway,
        `${format}: yes or no`,
        route,
        yield* ask(gateway, route, yesNoRequest(format, options.model)),
        (body) => {
          const probability = yesProbability(body);
          return probability === undefined
            ? { pass: false, note: `no probability in ${excerpt(gateway, body, 120)}` }
            : { pass: probability > 0.5, note: `probability ${probability}` };
        },
      ),
    );

    const mail = mailRequest(format, options.model, 0);
    const choice = check(
      gateway,
      `${format}: one of ${mail.candidates.length} controls`,
      route,
      yield* ask(gateway, route, mail.body),
      (body) => {
        const answer = readAnswer(format, body);
        if (answer.kind !== "choice")
          return { pass: false, note: `${answer.kind}: ${excerpt(gateway, body, 120)}` };
        const chosen = mail.candidates.find((candidate) => candidate.key === answer.choice);
        return {
          pass: chosen?.description.includes('"Reply All"') === true,
          note: `chose ${chosen?.description ?? answer.choice} at ${answer.probabilities[answer.choice] ?? "?"}, ${Object.keys(answer.probabilities).length} probabilities`,
        };
      },
    );
    checks.push(choice);

    const sees = check(
      gateway,
      `${format}: sees an image`,
      route,
      yield* ask(gateway, route, colourRequest(format, options.model, image), imageHeaders),
      (body) => {
        const answer = readAnswer(format, body);
        return answer.kind === "choice"
          ? { pass: answer.choice === "red", note: `said ${answer.choice}` }
          : { pass: false, note: `${answer.kind}: ${excerpt(gateway, body, 120)}` };
      },
    );
    checks.push(sees);

    if (format === "typesafe")
      checks.push(
        check(
          gateway,
          "typesafe: box around the red rectangle",
          route,
          yield* ask(
            gateway,
            route,
            boxRequest({ model: options.model, command: "the red rectangle", image }),
            IMAGE_HEADERS,
          ),
          (body) => {
            const answer = readAnswer("typesafe", body);
            if (answer.kind !== "box")
              return { pass: false, note: `${answer.kind}: ${excerpt(gateway, body, 120)}` };
            const x = ((answer.box.left + answer.box.right) / 2) * options.image.width;
            const y = ((answer.box.top + answer.box.bottom) / 2) * options.image.height;
            return {
              pass: x >= red.x && x <= red.x + red.w && y >= red.y && y <= red.y + red.h,
              note: `box ${JSON.stringify(answer.box)}, confidence ${answer.confidence}; the rectangle is ${JSON.stringify(red)} in ${options.image.width}x${options.image.height}`,
            };
          },
        ),
      );

    if (choice.pass)
      timings.push(
        yield* time(
          `${format}: one of 20 controls, text only`,
          options.samples,
          (turn) => ask(gateway, route, mailRequest(format, options.model, turn + 1).body),
          seen,
        ),
      );
    if (choice.pass && sees.pass)
      timings.push(
        yield* time(
          `${format}: one of 20 controls, with a ${options.image.width}x${options.image.height} image`,
          options.samples,
          (turn) =>
            ask(
              gateway,
              route,
              mailRequest(format, options.model, turn + 1, image).body,
              imageHeaders,
            ),
          seen,
        ),
      );
  }

  for (const model of options.chatModels) {
    const body = (turn: number) => ({
      model,
      max_tokens: 200,
      ...(options.reasoning === undefined ? {} : { reasoning_effort: options.reasoning }),
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `Question ${turn + 1}. ${COLOUR_INSTRUCTIONS} Answer with one word.`,
            },
            { type: "image_url", image_url: { url: `data:image/png;base64,${image.base64}` } },
          ],
        },
      ],
    });
    const first = check(
      gateway,
      `chat ${model}: sees an image`,
      "/chat/completions",
      yield* ask(gateway, "/chat/completions", body(0)),
      (text) => {
        const decoded = decodeChat(text);
        const content =
          decoded._tag === "Some" ? (decoded.value.choices[0]?.message.content ?? "") : "";
        return { pass: /\bred\b/i.test(content), note: `said "${content.trim().slice(0, 60)}"` };
      },
    );
    checks.push(first);
    if (first.pass)
      timings.push(
        yield* time(
          `chat ${model}: image question, reasoning ${options.reasoning ?? "unset"}`,
          options.samples,
          (turn) => ask(gateway, "/chat/completions", body(turn + 1)),
          seen,
        ),
      );
  }

  return { checks, timings, headerNames: [...seen].toSorted() } satisfies ProbeResult;
});

const ms = (value: number | undefined) => (value === undefined ? "" : `${Math.round(value)}`);

/** The probe's findings for a person. `place` says where the machine was, such as on campus. */
export const probeReport = (result: ProbeResult, model: string, place: string) =>
  [
    `# Campus decision model probe`,
    "",
    `Model ${model}, measured from: ${place}. Every request held made-up content.`,
    "",
    "| check | route | status | ms | result | note |",
    "|---|---|---|---|---|---|",
    ...result.checks.map(
      (entry) =>
        `| ${entry.name} | ${entry.route} | ${entry.status ?? "no response"} | ${ms(entry.ms)} | ${entry.pass ? "pass" : "FAIL"} | ${entry.note.replaceAll("|", "\\|")} |`,
    ),
    "",
    "| timing | samples | failed | first ms | median ms | p95 ms |",
    "|---|---|---|---|---|---|",
    ...result.timings.map(
      (entry) =>
        `| ${entry.name} | ${entry.samples} | ${entry.failed} | ${ms(entry.firstMs)} | ${ms(entry.medianMs)} | ${ms(entry.p95Ms)} |`,
    ),
    "",
    "The first request also opens the connection, so the median and p95 leave it out.",
    result.headerNames.length === 0
      ? "No gateway timing, cache or limit headers were seen."
      : `Gateway headers seen: ${result.headerNames.join(", ")}.`,
    "",
  ].join("\n");
