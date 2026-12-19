import {
  ChromeBrowserToolError,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as ChromeBrowserService from "../../../chromeBrowser/ChromeBrowserService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { layerScreenshot, layerStandard } from "./handlers.ts";
import { ChromeScreenshotToolkit, ChromeStandardToolkit } from "./tools.ts";

const THREAD_ID = ThreadId.make("thread-chrome-1");
const ENV_ID = EnvironmentId.make("env-local");
const PROVIDER_ID = ProviderInstanceId.make("codex");

const makeInvocation = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) =>
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: ENV_ID,
    capabilities: new Set(capabilities),
    issuedAt: 1_700_000_000_000,
    requestNamespace: "test",
    thread: {
      threadId: THREAD_ID,
      providerSessionId: "session-1",
      providerInstanceId: PROVIDER_ID,
    },
    client: undefined,
  });

const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
  getThreadShell: () =>
    Effect.succeed({
      id: THREAD_ID,
      title: "Research suppliers",
      deletedAt: null,
      archivedAt: null,
      activeRunId: "run-1",
      providerInstanceId: PROVIDER_ID,
      pendingBackgroundTasks: [],
    } as never),
});

const runStream = <A, E, R>(effect: Effect.Effect<Stream.Stream<A, E, R>, E, R>) =>
  effect.pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));

it.effect("rejects chrome tools when the thread lacks the chrome capability", () =>
  Effect.gen(function* () {
    const deps = Layer.mergeAll(
      makeInvocation(["preview"]),
      mockThreads,
      Layer.mock(ChromeBrowserService.ChromeBrowserService)({}),
    );
    const toolkit = yield* ChromeStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard).pipe(Layer.provide(deps))),
    );
    const exit = yield* Effect.exit(
      runStream(toolkit.handle("chrome_status", {})).pipe(Effect.provide(deps)),
    );
    assert.equal(exit._tag, "Failure");
  }),
);

it.effect("defaults chrome_open to background=true and translates chrome_act actions", () =>
  Effect.gen(function* () {
    const calls: Array<{ readonly operation: string; readonly args?: Record<string, unknown> }> =
      [];
    const deps = Layer.mergeAll(
      makeInvocation(["preview", "chrome"]),
      mockThreads,
      Layer.mock(ChromeBrowserService.ChromeBrowserService)({
        execute: (input) => {
          calls.push({
            operation: input.operation,
            ...(input.args === undefined ? {} : { args: input.args }),
          });
          return Effect.succeed({ ok: true, tabId: 42 });
        },
        finishThread: (input) => {
          calls.push({
            operation: "finishThread",
            args: input as unknown as Record<string, unknown>,
          });
          return Effect.succeed({ finished: true });
        },
      }),
    );

    const toolkit = yield* ChromeStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard).pipe(Layer.provide(deps))),
    );
    yield* runStream(toolkit.handle("chrome_open", { url: "https://example.com" })).pipe(
      Effect.provide(deps),
    );
    yield* runStream(
      toolkit.handle("chrome_act", {
        tabId: 42,
        action: "fill",
        locator: { label: "Email" },
        text: "person@ucsd.edu",
      }),
    ).pipe(Effect.provide(deps));
    yield* runStream(
      toolkit.handle("chrome_finish", {
        keepTabs: [{ tabId: 42, disposition: "deliverable" }],
      }),
    ).pipe(Effect.provide(deps));

    assert.deepEqual(calls[0], {
      operation: "tabs.open",
      args: { url: "https://example.com", background: true },
    });
    assert.deepEqual(calls[1], {
      operation: "page.fill",
      args: { tabId: 42, locator: { label: "Email" }, text: "person@ucsd.edu" },
    });
    assert.equal(calls[2]?.operation, "finishThread");
  }),
);

it.effect("returns screenshot metadata and image bytes from chrome_screenshot", () =>
  Effect.gen(function* () {
    const deps = Layer.mergeAll(
      makeInvocation(["chrome"]),
      mockThreads,
      Layer.mock(ChromeBrowserService.ChromeBrowserService)({
        screenshot: () =>
          Effect.succeed({
            tabId: 7,
            url: "https://example.com",
            screenshot: {
              mimeType: "image/png" as const,
              width: 800,
              height: 600,
              data: "iVBORw0KGgo=",
            },
          }),
      }),
    );
    const toolkit = yield* ChromeScreenshotToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerScreenshot).pipe(Layer.provide(deps))),
    );
    const output = yield* runStream(toolkit.handle("chrome_screenshot", { tabId: 7 })).pipe(
      Effect.provide(deps),
    );
    assert.equal(output.isFailure, false);
    if (!("tabId" in output.result)) {
      throw new Error("Expected chrome_screenshot success result");
    }
    assert.equal(output.result.tabId, 7);
    assert.equal(output.result.screenshot.mimeType, "image/png");
  }),
);

it.effect("propagates ChromeBrowserToolError cleanly on invalid navigate arguments", () =>
  Effect.gen(function* () {
    const deps = Layer.mergeAll(
      makeInvocation(["chrome"]),
      mockThreads,
      Layer.mock(ChromeBrowserService.ChromeBrowserService)({
        execute: () =>
          Effect.fail(
            new ChromeBrowserToolError({ code: "SITE_ACCESS_REQUIRED", message: "Approve" }),
          ),
      }),
    );
    const toolkit = yield* ChromeStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard).pipe(Layer.provide(deps))),
    );
    const exit = yield* Effect.exit(
      runStream(
        toolkit.handle("chrome_navigate", { tabId: 1, url: "https://a.test", history: "back" }),
      ).pipe(Effect.provide(deps)),
    );
    assert.equal(exit._tag, "Failure");
  }),
);
