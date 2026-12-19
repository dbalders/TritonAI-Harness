import { it } from "@effect/vitest";
import type { LiveAskInput, LiveSelectTargetInput, LiveStepInput } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect, vi } from "vite-plus/test";
import * as LiveTarget from "./LiveTarget.ts";

const input: LiveSelectTargetInput = {
  command: "where is the reply all button",
  app: "Mail",
  windowTitle: "Inbox",
  candidates: [
    { key: "c1", description: 'button "Reply All", in Inbox › Message toolbar' },
    { key: "c2", description: 'button "Reply", in Inbox › Message toolbar' },
  ],
};

const openAiAnswer = (choice: string) =>
  Response.json({
    answers: [
      {
        name: "target",
        type: "choice",
        choice,
        probabilities: [
          { value: choice, probability: 0.9 },
          { value: "none", probability: 0.1 },
        ],
      },
    ],
  });
const typeSafeAnswer = (choice: string) =>
  Response.json({
    model: LiveTarget.LIVE_TARGET_MODEL,
    answers: { target: { type: "choice", choice, probabilities: { [choice]: 0.8, none: 0.2 } } },
  });

const question: LiveAskInput = {
  question: "how do I print this",
  app: "Preview",
  windowTitle: "Report.pdf",
  controls: [
    { key: "c1", description: 'menu "File", in Menu bar' },
    { key: "c2", description: 'button "Share", in Report.pdf › Toolbar' },
  ],
};

const chatReply = (content: unknown) =>
  Response.json({
    choices: [{ message: { role: "assistant", content: JSON.stringify(content) } }],
  });

const task: LiveStepInput = {
  task: "search for tide pools",
  app: "Chrome",
  windowTitle: "Tide pool - Wikipedia",
  controls: [
    { key: "c1", description: 'menu "Tools", in Menu bar' },
    { key: "c2", description: 'text field "Search Wikipedia", in Header' },
  ],
  windows: [{ key: "w7", description: 'Calculator, "Calculator"' }],
  history: ['Pressed menu "View". The window changed.'],
};

const nextStep = (step: Record<string, unknown>) =>
  chatReply({ say: "Doing it.", action: "done", target: "", text: "", submit: false, ...step });

const campus = { TRITONAI_API_KEY: "campus-key" };

/** A service on a fake gateway. `respond` sees each request's path and JSON body. */
const serve = (
  environment: NodeJS.ProcessEnv,
  respond: (path: string, body: Record<string, unknown>) => Response | Promise<Response>,
  inThisBuild = true,
) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url, init) =>
      respond(new URL(String(url)).pathname, JSON.parse(String(init?.body))),
    );
    const service = yield* LiveTarget.LiveTarget.pipe(
      Effect.provide(
        LiveTarget.layerFor({ inThisBuild }).pipe(Layer.provide(FetchHttpClient.layer)),
      ),
      Effect.provideService(HostProcess.Environment, environment),
    );
    const select = (request: LiveSelectTargetInput = input) =>
      service.selectTarget(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    const ask = (request: LiveAskInput = question) =>
      service.ask(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    const step = (request: LiveStepInput = task) =>
      service.step(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    const paths = () => upstream.mock.calls.map(([url]) => new URL(String(url)).pathname);
    return { upstream, select, ask, step, paths };
  });

describe("LiveTarget.selectTarget", () => {
  it.effect("asks the campus model in the OpenAI Decisions shape", () =>
    Effect.gen(function* () {
      let sent: Record<string, unknown> | undefined;
      const gateway = yield* serve(campus, (_path, body) => {
        sent = body;
        return openAiAnswer("c1");
      });
      const result = yield* gateway.select();
      expect(result).toMatchObject({
        answer: { kind: "choice", choice: "c1", probabilities: { c1: 0.9, none: 0.1 } },
        model: "api-open-jev",
      });
      expect(result.ms).toBeGreaterThanOrEqual(0);
      const [url, init] = gateway.upstream.mock.calls[0]!;
      expect(String(url)).toBe("https://tritonai-api.ucsd.edu/v1/decisions");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer campus-key");
      expect(sent).toMatchObject({
        model: "api-open-jev",
        input: JSON.stringify({ app: "Mail", window: "Inbox", said: input.command }),
        questions: [
          { name: "target", choices: [{ value: "c1" }, { value: "c2" }, { value: "none" }] },
        ],
      });
    }),
  );

  it.effect("falls back to TypeSafe System One on a 404 and remembers it", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, (path) =>
        path.endsWith("/decisions") ? new Response("", { status: 404 }) : typeSafeAnswer("c2"),
      );
      expect((yield* gateway.select()).answer).toEqual({
        kind: "choice",
        choice: "c2",
        probabilities: { c2: 0.8, none: 0.2 },
      });
      expect((yield* gateway.select()).answer).toMatchObject({ kind: "choice", choice: "c2" });
      expect(gateway.paths()).toEqual(["/v1/decisions", "/v1/systemone", "/v1/systemone"]);
    }),
  );

  it.effect("falls back on a 405 too, and is unavailable when neither shape exists", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(
        campus,
        (path) => new Response("", { status: path.endsWith("/decisions") ? 405 : 404 }),
      );
      expect((yield* gateway.select()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus gateway doesn't offer the decision model.",
      });
      expect(gateway.paths()).toEqual(["/v1/decisions", "/v1/systemone"]);
    }),
  );

  it.effect.each([400, 422])("tries the other shape when the first is rejected with %d", (status) =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, (path) =>
        path.endsWith("/decisions") ? new Response("", { status }) : typeSafeAnswer("c1"),
      );
      expect((yield* gateway.select()).answer).toMatchObject({ kind: "choice", choice: "c1" });
      expect(gateway.paths()).toEqual(["/v1/decisions", "/v1/systemone"]);
    }),
  );

  it.effect("reports the first rejection when both shapes are rejected", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => new Response("", { status: 422 }));
      expect((yield* gateway.select()).answer).toEqual({
        kind: "unavailable",
        reason: "The TritonAI key has reached its usage limit.",
      });
      expect(gateway.paths()).toEqual(["/v1/decisions", "/v1/systemone"]);
    }),
  );

  it.effect("does not try the other shape once one has answered", () =>
    Effect.gen(function* () {
      let exhausted = false;
      const gateway = yield* serve(campus, () =>
        exhausted ? new Response("", { status: 422 }) : openAiAnswer("c1"),
      );
      yield* gateway.select();
      exhausted = true;
      expect((yield* gateway.select()).answer).toEqual({
        kind: "unavailable",
        reason: "The TritonAI key has reached its usage limit.",
      });
      expect(gateway.paths()).toEqual(["/v1/decisions", "/v1/decisions"]);
    }),
  );

  it.effect("reports a key problem found on the second shape", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(
        campus,
        (path) => new Response("", { status: path.endsWith("/decisions") ? 404 : 401 }),
      );
      expect((yield* gateway.select()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus gateway didn't accept the TritonAI key.",
      });
    }),
  );

  it.effect.each([401, 403])("treats %d as a key problem and does not fall back", (status) =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => new Response("bad key", { status }));
      expect((yield* gateway.select()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus gateway didn't accept the TritonAI key.",
      });
      expect(gateway.paths()).toEqual(["/v1/decisions"]);
    }),
  );

  it.effect("gives up after 4 seconds", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(
        campus,
        () =>
          new Promise<Response>(() => {
            // Never answers.
          }),
      );
      const fiber = yield* gateway.select().pipe(Effect.forkChild);
      yield* TestClock.adjust("4 seconds");
      const result = yield* Fiber.join(fiber);
      expect(result.answer).toEqual({
        kind: "unavailable",
        reason: "The campus decision model didn't answer within 4 seconds.",
      });
      expect(result.ms).toBe(4_000);
    }),
  );

  it.effect("is unavailable without a campus key and sends nothing", () =>
    Effect.gen(function* () {
      const gateway = yield* serve({}, () => openAiAnswer("c1"));
      expect((yield* gateway.select()).answer).toMatchObject({ kind: "unavailable" });
      expect(gateway.upstream).not.toHaveBeenCalled();
    }),
  );

  it.effect("sends nothing in a build without Live", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => openAiAnswer("c1"), false);
      expect((yield* gateway.select()).answer).toEqual({
        kind: "unavailable",
        reason: "This build doesn't include Live.",
      });
      expect(gateway.upstream).not.toHaveBeenCalled();
    }),
  );

  it.effect("never reads or sends the frontier key", () =>
    Effect.gen(function* () {
      const gateway = yield* serve({ TRITONAI_FRONTIER_API_KEY: "frontier-key" }, () =>
        openAiAnswer("c1"),
      );
      expect((yield* gateway.select()).answer).toMatchObject({ kind: "unavailable" });
      expect(gateway.upstream).not.toHaveBeenCalled();
    }),
  );

  it.effect("uses the on-prem key when there is no combined key", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(
        { TRITONAI_ONPREM_API_KEY: "onprem-key", TRITONAI_FRONTIER_API_KEY: "frontier-key" },
        () => openAiAnswer("c1"),
      );
      expect((yield* gateway.select()).answer).toMatchObject({ kind: "choice" });
      const [, init] = gateway.upstream.mock.calls[0]!;
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer onprem-key");
    }),
  );

  it.effect("passes a refusal through", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () =>
        Response.json({ answers: [{ name: "target", type: "refusal" }] }),
      );
      expect((yield* gateway.select()).answer).toEqual({ kind: "refusal" });
    }),
  );

  it.effect("passes a choice of none through", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => openAiAnswer("none"));
      expect((yield* gateway.select()).answer).toMatchObject({ kind: "choice", choice: "none" });
    }),
  );

  it.effect("is unavailable for an unreadable reply or a control that wasn't offered", () =>
    Effect.gen(function* () {
      let offered = false;
      const gateway = yield* serve(campus, () =>
        offered ? openAiAnswer("c9") : new Response("<html>gateway error</html>"),
      );
      expect((yield* gateway.select()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus decision model's reply couldn't be read.",
      });
      // Neither shape was readable, so both were tried and neither is remembered.
      expect(gateway.paths()).toEqual(["/v1/decisions", "/v1/systemone"]);
      offered = true;
      expect((yield* gateway.select()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus decision model chose a control that wasn't offered.",
      });
    }),
  );

  it.effect("does not settle on a shape whose 200 reply is not an answer", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, (path) =>
        path.endsWith("/decisions") ? new Response("<html>sign in</html>") : typeSafeAnswer("c2"),
      );
      expect((yield* gateway.select()).answer).toMatchObject({ kind: "choice", choice: "c2" });
      expect((yield* gateway.select()).answer).toMatchObject({ kind: "choice", choice: "c2" });
      expect(gateway.paths()).toEqual(["/v1/decisions", "/v1/systemone", "/v1/systemone"]);
    }),
  );

  it.effect("is unavailable when the gateway can't be reached or fails", () =>
    Effect.gen(function* () {
      const replies = [
        () => Promise.reject(new TypeError("fetch failed")),
        () => new Response("", { status: 503 }),
      ];
      const gateway = yield* serve(campus, () => replies.shift()!());
      expect((yield* gateway.select()).answer).toEqual({
        kind: "unavailable",
        reason: "Couldn't reach the campus gateway.",
      });
      expect((yield* gateway.select()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus decision model isn't available right now (HTTP 503).",
      });
    }),
  );
});

describe("LiveTarget.ask", () => {
  it.effect("asks the campus chat model and returns its reply", () =>
    Effect.gen(function* () {
      let sent: Record<string, unknown> | undefined;
      const gateway = yield* serve(
        { ...campus, TRITONAI_FRONTIER_API_KEY: "frontier-key" },
        (_path, body) => {
          sent = body;
          return chatReply({ reply: "Open File (1), then choose Print.", steps: ["id-aa"] });
        },
      );
      const result = yield* gateway.ask();
      expect(result).toMatchObject({
        answer: { kind: "reply", text: "Open File (1), then choose Print.", steps: ["c1"] },
        model: "api-default",
      });
      expect(result.ms).toBeGreaterThanOrEqual(0);
      expect(gateway.upstream).toHaveBeenCalledTimes(1);
      const [url, init] = gateway.upstream.mock.calls[0]!;
      expect(String(url)).toBe("https://tritonai-api.ucsd.edu/v1/chat/completions");
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer campus-key");
      expect(JSON.stringify([...headers, String(init?.body)])).not.toContain("frontier-key");
      expect(sent).toMatchObject({
        model: "api-default",
        reasoning_effort: "low",
        response_format: { type: "json_schema", json_schema: { strict: true } },
        messages: [
          { role: "system" },
          {
            role: "user",
            content: JSON.stringify({
              app: "Preview",
              window: "Report.pdf",
              question: "how do I print this",
              controls: question.controls.map(({ description }, position) => ({
                key: ["id-aa", "id-ab"][position],
                description,
              })),
            }),
          },
        ],
      });
      expect(sent).not.toHaveProperty("stream");
    }),
  );

  it.effect("ignores UCSD_AI_BASE_URL", () =>
    Effect.gen(function* () {
      const gateway = yield* serve({ ...campus, UCSD_AI_BASE_URL: "https://example.test/v1" }, () =>
        chatReply({ reply: "Use Share (1).", steps: ["id-ab"] }),
      );
      yield* gateway.ask();
      expect(String(gateway.upstream.mock.calls[0]![0])).toBe(
        "https://tritonai-api.ucsd.edu/v1/chat/completions",
      );
    }),
  );

  it.effect("drops steps the window did not offer", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () =>
        chatReply({ reply: "Open File (1), then Print (2).", steps: ["id-aa", "id-zz", "id-aa"] }),
      );
      expect((yield* gateway.ask()).answer).toEqual({
        kind: "reply",
        text: "Open File (1), then Print.",
        steps: ["c1"],
      });
    }),
  );

  it.effect("returns a reply that points at no control", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () =>
        chatReply({ reply: "I can't see the page, so try the File menu.", steps: [] }),
      );
      expect((yield* gateway.ask()).answer).toEqual({
        kind: "reply",
        text: "I can't see the page, so try the File menu.",
        steps: [],
      });
    }),
  );

  it.effect.each([
    ["a page that is not a completion", () => new Response("<html>sign in</html>")],
    [
      "content that is not JSON",
      () => Response.json({ choices: [{ message: { content: "Open the File menu." } }] }),
    ],
    ["an empty reply", () => chatReply({ reply: "   ", steps: [] })],
    ["a completion with no choices", () => Response.json({ choices: [] })],
  ] as const)("is unavailable for %s", ([, respond]) =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, respond);
      expect((yield* gateway.ask()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus model's reply couldn't be read.",
      });
      expect(gateway.paths()).toEqual(["/v1/chat/completions"]);
    }),
  );

  it.effect("reads at most 64 KB of reply", () =>
    Effect.gen(function* () {
      let padding = 60 * 1024;
      const gateway = yield* serve(campus, () =>
        chatReply({ reply: "Open File (1).", steps: ["id-aa"], padding: "a".repeat(padding) }),
      );
      expect((yield* gateway.ask()).answer).toMatchObject({ kind: "reply", steps: ["c1"] });
      padding = 64 * 1024;
      expect((yield* gateway.ask()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus model's reply couldn't be read.",
      });
    }),
  );

  it.effect.each([401, 403])("treats %d as a key problem", (status) =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => new Response("bad key", { status }));
      expect((yield* gateway.ask()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus gateway didn't accept the TritonAI key.",
      });
      expect(gateway.paths()).toEqual(["/v1/chat/completions"]);
    }),
  );

  it.effect.each([429, 422])("treats %d as a used-up key", (status) =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => new Response("", { status }));
      expect((yield* gateway.ask()).answer).toEqual({
        kind: "unavailable",
        reason: "The TritonAI key has reached its usage limit.",
      });
    }),
  );

  it.effect.each([500, 503, 404])("is unavailable when the gateway answers %d", (status) =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => new Response("", { status }));
      expect((yield* gateway.ask()).answer).toEqual({
        kind: "unavailable",
        reason: `The campus model isn't available right now (HTTP ${status}).`,
      });
      expect(gateway.upstream).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("is unavailable when the gateway can't be reached", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => Promise.reject(new TypeError("fetch failed")));
      expect((yield* gateway.ask()).answer).toEqual({
        kind: "unavailable",
        reason: "Couldn't reach the campus gateway.",
      });
    }),
  );

  it.effect("gives up after 20 seconds", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(
        campus,
        () =>
          new Promise<Response>(() => {
            // Never answers.
          }),
      );
      const fiber = yield* gateway.ask().pipe(Effect.forkChild);
      yield* TestClock.adjust("19 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual({
        answer: {
          kind: "unavailable",
          reason: "The campus model didn't answer within 20 seconds.",
        },
        ms: 20_000,
        model: "api-default",
      });
    }),
  );

  it.effect("is unavailable without a campus key and sends nothing", () =>
    Effect.gen(function* () {
      const gateway = yield* serve({ TRITONAI_FRONTIER_API_KEY: "frontier-key" }, () =>
        chatReply({ reply: "Open File (1).", steps: ["id-aa"] }),
      );
      expect((yield* gateway.ask()).answer).toEqual({
        kind: "unavailable",
        reason: "Live needs a TritonAI campus key, and this computer doesn't have one.",
      });
      expect(gateway.upstream).not.toHaveBeenCalled();
    }),
  );

  it.effect("uses the on-prem key when there is no combined key", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(
        { TRITONAI_ONPREM_API_KEY: "onprem-key", TRITONAI_FRONTIER_API_KEY: "frontier-key" },
        () => chatReply({ reply: "Open File (1).", steps: ["id-aa"] }),
      );
      expect((yield* gateway.ask()).answer).toMatchObject({ kind: "reply" });
      const [, init] = gateway.upstream.mock.calls[0]!;
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer onprem-key");
    }),
  );

  it.effect("sends nothing in a build without Live", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(
        campus,
        () => chatReply({ reply: "Open File (1).", steps: ["id-aa"] }),
        false,
      );
      expect((yield* gateway.ask()).answer).toEqual({
        kind: "unavailable",
        reason: "This build doesn't include Live.",
      });
      expect(gateway.upstream).not.toHaveBeenCalled();
    }),
  );
});

describe("LiveTarget.step", () => {
  it.effect("asks the campus chat model for the next step and returns it", () =>
    Effect.gen(function* () {
      let sent: Record<string, unknown> | undefined;
      const gateway = yield* serve(
        { ...campus, TRITONAI_FRONTIER_API_KEY: "frontier-key" },
        (_path, body) => {
          sent = body;
          return nextStep({
            say: "Searching for tide pools.",
            action: "type",
            target: "id-ab",
            text: "tide pools",
            submit: true,
          });
        },
      );
      const result = yield* gateway.step();
      expect(result).toEqual({
        answer: {
          kind: "step",
          action: "type",
          say: "Searching for tide pools.",
          target: "c2",
          text: "tide pools",
          submit: true,
        },
        ms: expect.any(Number),
        model: "api-default",
      });
      expect(result.ms).toBeGreaterThanOrEqual(0);
      expect(gateway.upstream).toHaveBeenCalledTimes(1);
      const [url, init] = gateway.upstream.mock.calls[0]!;
      expect(String(url)).toBe("https://tritonai-api.ucsd.edu/v1/chat/completions");
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer campus-key");
      expect(JSON.stringify([...headers, String(init?.body)])).not.toContain("frontier-key");
      expect(sent).toMatchObject({
        model: "api-default",
        reasoning_effort: "low",
        response_format: {
          type: "json_schema",
          json_schema: { name: "tritonai_live_step", strict: true },
        },
        messages: [
          { role: "system" },
          {
            role: "user",
            content: JSON.stringify({
              task: "search for tide pools",
              app: "Chrome",
              window: "Tide pool - Wikipedia",
              controls: task.controls.map(({ description }, position) => ({
                key: ["id-aa", "id-ab"][position],
                description,
              })),
              other_windows: [{ key: "win-a", description: task.windows[0]!.description }],
              done_so_far: task.history,
            }),
          },
        ],
      });
      expect(sent).not.toHaveProperty("stream");
      expect(sent).not.toHaveProperty("tools");
    }),
  );

  it.effect("sends the same analytics headers as a written reply", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, (path) =>
        path.endsWith("/chat/completions") ? nextStep({}) : new Response("", { status: 500 }),
      );
      yield* gateway.ask();
      yield* gateway.step();
      const [asked, stepped] = gateway.upstream.mock.calls.map(([, init]) =>
        [...new Headers(init?.headers)].filter(([name]) => name.startsWith("x-tritonai-")),
      );
      expect(asked!.length).toBeGreaterThan(0);
      expect(stepped).toEqual(asked);
    }),
  );

  it.effect("ignores UCSD_AI_BASE_URL", () =>
    Effect.gen(function* () {
      const gateway = yield* serve({ ...campus, UCSD_AI_BASE_URL: "https://example.test/v1" }, () =>
        nextStep({}),
      );
      yield* gateway.step();
      expect(String(gateway.upstream.mock.calls[0]![0])).toBe(
        "https://tritonai-api.ucsd.edu/v1/chat/completions",
      );
    }),
  );

  it.effect("returns a step for a window with no controls, no other window and no history", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () =>
        nextStep({ say: "Opening the calculator.", action: "open", text: " Calculator " }),
      );
      const bare = { task: task.task, app: "", controls: [], windows: [], history: [] };
      expect((yield* gateway.step(bare)).answer).toEqual({
        kind: "step",
        action: "open",
        say: "Opening the calculator.",
        text: "Calculator",
      });
    }),
  );

  it.effect("switches by the window's own key, and names no target that was not offered", () =>
    Effect.gen(function* () {
      const replies = [
        nextStep({ action: "switch", target: "win-a" }),
        nextStep({ action: "switch", target: "win-b" }),
        nextStep({ action: "press", target: "c1" }),
        nextStep({ action: "key", text: "ctrl+w" }),
      ];
      const gateway = yield* serve(campus, () => replies.shift()!);
      expect((yield* gateway.step()).answer).toEqual({
        kind: "step",
        action: "switch",
        say: "Doing it.",
        target: "w7",
      });
      expect((yield* gateway.step()).answer).toEqual({
        kind: "step",
        action: "switch",
        say: "Doing it.",
      });
      expect((yield* gateway.step()).answer).toEqual({
        kind: "step",
        action: "press",
        say: "Doing it.",
      });
      expect((yield* gateway.step()).answer).toEqual({
        kind: "step",
        action: "key",
        say: "Doing it.",
      });
    }),
  );

  it.effect.each([
    ["a page that is not a completion", () => new Response("<html>sign in</html>")],
    [
      "content that is not JSON",
      () => Response.json({ choices: [{ message: { content: "I will press Tools." } }] }),
    ],
    ["an action Live does not take", () => nextStep({ action: "delete" })],
    ["a completion with no choices", () => Response.json({ choices: [] })],
  ] as const)("is unavailable for %s", ([, respond]) =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, respond);
      expect((yield* gateway.step()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus model's reply couldn't be read.",
      });
      expect(gateway.paths()).toEqual(["/v1/chat/completions"]);
    }),
  );

  it.effect("reads at most 64 KB of reply", () =>
    Effect.gen(function* () {
      let padding = 60 * 1024;
      const gateway = yield* serve(campus, () =>
        nextStep({ action: "press", target: "id-aa", padding: "a".repeat(padding) }),
      );
      expect((yield* gateway.step()).answer).toMatchObject({ kind: "step", target: "c1" });
      padding = 64 * 1024;
      expect((yield* gateway.step()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus model's reply couldn't be read.",
      });
    }),
  );

  it.effect.each([401, 403])("treats %d as a key problem", (status) =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => new Response("bad key", { status }));
      expect((yield* gateway.step()).answer).toEqual({
        kind: "unavailable",
        reason: "The campus gateway didn't accept the TritonAI key.",
      });
      expect(gateway.paths()).toEqual(["/v1/chat/completions"]);
    }),
  );

  it.effect.each([429, 422])("treats %d as a used-up key", (status) =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => new Response("", { status }));
      expect((yield* gateway.step()).answer).toEqual({
        kind: "unavailable",
        reason: "The TritonAI key has reached its usage limit.",
      });
    }),
  );

  it.effect.each([500, 503, 404])("is unavailable when the gateway answers %d", (status) =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => new Response("", { status }));
      expect((yield* gateway.step()).answer).toEqual({
        kind: "unavailable",
        reason: `The campus model isn't available right now (HTTP ${status}).`,
      });
      expect(gateway.upstream).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("is unavailable when the gateway can't be reached", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => Promise.reject(new TypeError("fetch failed")));
      expect((yield* gateway.step()).answer).toEqual({
        kind: "unavailable",
        reason: "Couldn't reach the campus gateway.",
      });
    }),
  );

  it.effect("gives up after 20 seconds", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(
        campus,
        () =>
          new Promise<Response>(() => {
            // Never answers.
          }),
      );
      const fiber = yield* gateway.step().pipe(Effect.forkChild);
      yield* TestClock.adjust("19 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual({
        answer: {
          kind: "unavailable",
          reason: "The campus model didn't answer within 20 seconds.",
        },
        ms: 20_000,
        model: "api-default",
      });
    }),
  );

  it.effect("is unavailable without a campus key and never sends the frontier key", () =>
    Effect.gen(function* () {
      const gateway = yield* serve({ TRITONAI_FRONTIER_API_KEY: "frontier-key" }, () =>
        nextStep({}),
      );
      expect((yield* gateway.step()).answer).toEqual({
        kind: "unavailable",
        reason: "Live needs a TritonAI campus key, and this computer doesn't have one.",
      });
      expect(gateway.upstream).not.toHaveBeenCalled();
    }),
  );

  it.effect("uses the on-prem key when there is no combined key", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(
        { TRITONAI_ONPREM_API_KEY: "onprem-key", TRITONAI_FRONTIER_API_KEY: "frontier-key" },
        () => nextStep({}),
      );
      expect((yield* gateway.step()).answer).toMatchObject({ kind: "step", action: "done" });
      const [, init] = gateway.upstream.mock.calls[0]!;
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer onprem-key");
    }),
  );

  it.effect("sends nothing in a build without Live", () =>
    Effect.gen(function* () {
      const gateway = yield* serve(campus, () => nextStep({}), false);
      expect((yield* gateway.step()).answer).toEqual({
        kind: "unavailable",
        reason: "This build doesn't include Live.",
      });
      expect(gateway.upstream).not.toHaveBeenCalled();
    }),
  );
});
