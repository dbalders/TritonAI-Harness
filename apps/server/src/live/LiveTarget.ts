import {
  DEFAULT_TRITONAI_AI_BASE_URL,
  TRITONAI_API_KEY_ENV,
  TRITONAI_ONPREM_API_KEY_ENV,
  type LiveAnswer,
  type LiveAskInput,
  type LiveAskResult,
  type LiveSelectTargetInput,
  type LiveSelectTargetResult,
  type LiveStepInput,
  type LiveStepResult,
} from "@t3tools/contracts";
import { isFeatureAvailable, resolveFeatureEnvironment } from "@t3tools/shared/features";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readReply, replyRequest } from "@t3tools/shared/liveReply";
import { readStep, stepRequest } from "@t3tools/shared/liveStep";
import {
  NONE,
  ROUTES,
  WIRE_FORMATS,
  readAnswer,
  targetRequest,
  type WireFormat,
} from "@t3tools/shared/liveTargetDecision";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as TritonAiRequestAnalytics from "../telemetry/TritonAiRequestAnalytics.ts";

/** A decisions model on the campus gateway's public list. */
export const LIVE_TARGET_MODEL = "api-open-jev";
const ANSWER_TIMEOUT = Duration.seconds(4);
/** The campus-hosted chat model that writes a reply and proposes a task's next step. */
const LIVE_REPLY_MODEL = "api-default";
const REPLY_TIMEOUT = Duration.seconds(20);
const REPLY_MAX_BYTES = 64 * 1024;
// Screen contents go to the campus gateway only, whatever UCSD_AI_BASE_URL says.
const CAMPUS_BASE_URL = DEFAULT_TRITONAI_AI_BASE_URL.replace(/\/+$/u, "");

export class LiveTarget extends Context.Service<
  LiveTarget,
  {
    /** Asks the campus decision model which control the person meant. Never fails. */
    readonly selectTarget: (input: LiveSelectTargetInput) => Effect.Effect<LiveSelectTargetResult>;
    /** Asks the campus chat model to answer a question about the window. Never fails. */
    readonly ask: (input: LiveAskInput) => Effect.Effect<LiveAskResult>;
    /** Asks the campus chat model for the next step of a task. It proposes; it never acts. Never fails. */
    readonly step: (input: LiveStepInput) => Effect.Effect<LiveStepResult>;
  }
>()("t3/live/LiveTarget") {}

const unavailable = (reason: string): LiveAnswer => ({ kind: "unavailable", reason });

/** The frontier key is never read: screen contents go to campus models only. */
const campusApiKey = (environment: NodeJS.ProcessEnv) =>
  environment[TRITONAI_API_KEY_ENV]?.trim() || environment[TRITONAI_ONPREM_API_KEY_ENV]?.trim();

/** `maybeWrongShape`: the gateway may have rejected the request's shape, so the other gets one try. */
type Attempt = { readonly answer: LiveAnswer; readonly maybeWrongShape: boolean };
const settled = (answer: LiveAnswer): Attempt => ({ answer, maybeWrongShape: false });
const wrongShape = (answer: LiveAnswer): Attempt => ({ answer, maybeWrongShape: true });

const other = (format: WireFormat) => WIRE_FORMATS.find((candidate) => candidate !== format)!;

/** Undefined when the body is not an answer to a choice question in this shape. */
const toLiveAnswer = (
  format: WireFormat,
  body: string,
  input: LiveSelectTargetInput,
): LiveAnswer | undefined => {
  const answer = readAnswer(format, body);
  switch (answer.kind) {
    case "refusal":
      return answer;
    case "choice":
      return answer.choice === NONE || input.candidates.some(({ key }) => key === answer.choice)
        ? { kind: "choice", choice: answer.choice, probabilities: answer.probabilities }
        : unavailable("The campus decision model chose a control that wasn't offered.");
    case "box":
    case "unreadable":
      return undefined;
  }
};

/** Undefined when the body is longer than `maxBytes` or cannot be read. */
const readBoundedText = Effect.fn("LiveTarget.readBoundedText")(function* (
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
) {
  let bytes = 0;
  const chunks = yield* response.stream.pipe(
    Stream.takeWhile((chunk) => (bytes += chunk.byteLength) <= maxBytes),
    Stream.runCollect,
    Effect.option,
  );
  return Option.isSome(chunks) && bytes <= maxBytes
    ? Buffer.concat(chunks.value).toString("utf8")
    : undefined;
});

const make = Effect.fn("LiveTarget.make")(function* (inThisBuild: boolean) {
  const http = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const analytics = yield* TritonAiRequestAnalytics.TritonAiRequestAnalytics;
  // Which request shape the model accepts is unknown until one answers; later calls use that one.
  const known = yield* Ref.make<{ readonly format: WireFormat; readonly confirmed: boolean }>({
    format: "openai",
    confirmed: false,
  });

  const attempt = Effect.fn("LiveTarget.attempt")(function* (
    format: WireFormat,
    key: string,
    input: LiveSelectTargetInput,
  ): Effect.fn.Return<Attempt> {
    const request = HttpClientRequest.post(`${CAMPUS_BASE_URL}${ROUTES[format]}`).pipe(
      HttpClientRequest.bearerToken(Redacted.make(key)),
      HttpClientRequest.setHeaders(analytics.headers("live")),
      HttpClientRequest.bodyJsonUnsafe(
        targetRequest(format, {
          model: LIVE_TARGET_MODEL,
          app: input.app,
          windowTitle: input.windowTitle,
          command: input.command,
          candidates: input.candidates.map(({ key, description }, index) => ({
            key,
            index,
            description,
          })),
        }),
      ),
    );
    const response = yield* http.execute(request).pipe(
      // A redirect would carry the key to another host.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.option,
    );
    if (Option.isNone(response)) return settled(unavailable("Couldn't reach the campus gateway."));
    const { status } = response.value;
    yield* Effect.annotateCurrentSpan({ "live.format": format, "http.status": status });
    if (status === 404 || status === 405)
      return wrongShape(unavailable("The campus gateway doesn't offer the decision model."));
    if (status === 401 || status === 403)
      return settled(unavailable("The campus gateway didn't accept the TritonAI key."));
    if (status === 429)
      return settled(unavailable("The TritonAI key has reached its usage limit."));
    // The gateway answers an exhausted key budget with 422, and so can a request in the wrong shape.
    if (status === 422)
      return wrongShape(unavailable("The TritonAI key has reached its usage limit."));
    if (status === 400)
      return wrongShape(
        unavailable("The campus decision model isn't available right now (HTTP 400)."),
      );
    if (status < 200 || status >= 300)
      return settled(
        unavailable(`The campus decision model isn't available right now (HTTP ${status}).`),
      );
    const body = yield* response.value.text.pipe(Effect.option);
    if (Option.isNone(body))
      return settled(unavailable("The campus decision model's reply couldn't be read."));
    const read = toLiveAnswer(format, body.value, input);
    // A 2xx that is not an answer (a proxy page, the other shape's reply) proves nothing.
    if (read === undefined)
      return wrongShape(unavailable("The campus decision model's reply couldn't be read."));
    yield* Ref.set(known, { format, confirmed: true });
    return settled(read);
  });

  const answer = Effect.fn("LiveTarget.answer")(function* (input: LiveSelectTargetInput) {
    // The desktop offers Live in the same builds; a build without it sends nothing.
    if (!inThisBuild) return unavailable("This build doesn't include Live.");
    const key = campusApiKey(environment);
    if (!key)
      return unavailable("Live needs a TritonAI campus key, and this computer doesn't have one.");
    const { format, confirmed } = yield* Ref.get(known);
    const first = yield* attempt(format, key, input);
    // Once a shape has answered, a later rejection is not about the shape.
    if (!first.maybeWrongShape || confirmed) return first.answer;
    const second = yield* attempt(other(format), key, input);
    return second.maybeWrongShape ? first.answer : second.answer;
  });

  const selectTarget = Effect.fn("LiveTarget.selectTarget")(function* (
    input: LiveSelectTargetInput,
  ) {
    const started = yield* Clock.currentTimeMillis;
    const result = yield* answer(input).pipe(
      Effect.timeoutOrElse({
        duration: ANSWER_TIMEOUT,
        orElse: () =>
          Effect.succeed(unavailable("The campus decision model didn't answer within 4 seconds.")),
      }),
    );
    const finished = yield* Clock.currentTimeMillis;
    yield* Effect.annotateCurrentSpan({ "live.answer": result.kind });
    return { answer: result, ms: finished - started, model: LIVE_TARGET_MODEL };
  });

  /**
   * Sends one chat completion to the campus chat model and hands a 2xx body to `read`, which
   * answers undefined for a body it cannot use. Untraced, so the status lands on the caller's span.
   */
  const complete = Effect.fnUntraced(function* (
    body: unknown,
    read: (body: string) => LiveAnswer | undefined,
  ): Effect.fn.Return<LiveAnswer> {
    if (!inThisBuild) return unavailable("This build doesn't include Live.");
    const key = campusApiKey(environment);
    if (!key)
      return unavailable("Live needs a TritonAI campus key, and this computer doesn't have one.");
    const request = HttpClientRequest.post(`${CAMPUS_BASE_URL}/chat/completions`).pipe(
      HttpClientRequest.bearerToken(Redacted.make(key)),
      HttpClientRequest.setHeaders(analytics.headers("live")),
      HttpClientRequest.bodyJsonUnsafe(body),
    );
    const response = yield* http.execute(request).pipe(
      // A redirect would carry the key to another host.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.option,
    );
    if (Option.isNone(response)) return unavailable("Couldn't reach the campus gateway.");
    const { status } = response.value;
    yield* Effect.annotateCurrentSpan({ "http.status": status });
    if (status === 401 || status === 403)
      return unavailable("The campus gateway didn't accept the TritonAI key.");
    // The gateway answers an exhausted key budget with 422.
    if (status === 429 || status === 422)
      return unavailable("The TritonAI key has reached its usage limit.");
    if (status < 200 || status >= 300)
      return unavailable(`The campus model isn't available right now (HTTP ${status}).`);
    const text = yield* readBoundedText(response.value, REPLY_MAX_BYTES);
    return (
      (text === undefined ? undefined : read(text)) ??
      unavailable("The campus model's reply couldn't be read.")
    );
  });

  /** Gives the chat model 20 seconds and reports how long the answer took. */
  const timed = Effect.fnUntraced(function* (answer: Effect.Effect<LiveAnswer>) {
    const started = yield* Clock.currentTimeMillis;
    const result = yield* answer.pipe(
      Effect.timeoutOrElse({
        duration: REPLY_TIMEOUT,
        orElse: () =>
          Effect.succeed(unavailable("The campus model didn't answer within 20 seconds.")),
      }),
    );
    const finished = yield* Clock.currentTimeMillis;
    return { answer: result, ms: finished - started, model: LIVE_REPLY_MODEL };
  });

  const reply = Effect.fn("LiveTarget.reply")(function* (
    input: LiveAskInput,
  ): Effect.fn.Return<LiveAnswer> {
    const answer = yield* complete(
      replyRequest({
        model: LIVE_REPLY_MODEL,
        app: input.app,
        windowTitle: input.windowTitle,
        question: input.question,
        controls: input.controls,
      }),
      (body) => {
        const read = readReply(
          body,
          input.controls.map(({ key }) => key),
        );
        return read.kind === "unreadable"
          ? undefined
          : { kind: "reply", text: read.text, steps: read.steps };
      },
    );
    if (answer.kind === "reply")
      yield* Effect.annotateCurrentSpan({
        "live.reply.length": answer.text.length,
        "live.reply.steps": answer.steps.length,
      });
    return answer;
  });

  const ask = Effect.fn("LiveTarget.ask")(function* (input: LiveAskInput) {
    const result = yield* timed(reply(input));
    yield* Effect.annotateCurrentSpan({
      "live.answer": result.answer.kind,
      "live.controls": input.controls.length,
    });
    return result;
  });

  const nextStep = Effect.fn("LiveTarget.nextStep")(function* (
    input: LiveStepInput,
  ): Effect.fn.Return<LiveAnswer> {
    const answer = yield* complete(
      stepRequest({
        model: LIVE_REPLY_MODEL,
        task: input.task,
        app: input.app,
        windowTitle: input.windowTitle,
        controls: input.controls,
        windows: input.windows,
        history: input.history,
      }),
      (body) => {
        const read = readStep(body, {
          controls: input.controls.map(({ key }) => key),
          windows: input.windows.map(({ key }) => key),
        });
        return read.kind === "unreadable" ? undefined : read;
      },
    );
    // The action's name only: the task, the names and what is typed or said stay out of traces.
    if (answer.kind === "step")
      yield* Effect.annotateCurrentSpan({ "live.step.action": answer.action });
    return answer;
  });

  const step = Effect.fn("LiveTarget.step")(function* (input: LiveStepInput) {
    const result = yield* timed(nextStep(input));
    yield* Effect.annotateCurrentSpan({
      "live.answer": result.answer.kind,
      "live.controls": input.controls.length,
      "live.windows": input.windows.length,
      "live.history": input.history.length,
    });
    return result;
  });

  return LiveTarget.of({ selectTarget, ask, step });
});

/** For a build known to have Live or not. The server works it out in `layer`. */
export const layerFor = (build: { readonly inThisBuild: boolean }) =>
  Layer.effect(LiveTarget, make(build.inThisBuild));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const inThisBuild = isFeatureAvailable(
      "live",
      resolveFeatureEnvironment({
        version: packageJson.version,
        development: config.devUrl !== undefined,
      }),
    );
    return layerFor({ inThisBuild });
  }),
);
