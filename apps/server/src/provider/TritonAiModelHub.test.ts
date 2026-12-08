import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  TRITONAI_MODEL_HUB_URL,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import { ServerConfig } from "../config.ts";
import {
  applyTritonAiModelHubMetadata,
  makeLayer,
  parseTritonAiModelHubResponse,
  resolveTritonAiModelHubUrl,
  TritonAiModelHub,
} from "./TritonAiModelHub.ts";

const decodeServerProvider = Schema.decodeSync(ServerProvider);

function makeCodexProvider(instanceId: "codex" | "codex_frontier"): ServerProvider {
  return decodeServerProvider({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "0.161.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-08T00:00:00.000Z",
    models:
      instanceId === "codex"
        ? [
            {
              slug: "api-default",
              name: "Default",
              shortName: "Default",
              roleHint: "Work / Tasks",
              isCustom: false,
              isDefault: true,
              capabilities: {
                inputModalities: ["text", "image"],
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select",
                    options: [
                      { id: "low", label: "Low" },
                      { id: "high", label: "High", isDefault: true },
                      { id: "max", label: "Max" },
                    ],
                    currentValue: "high",
                  },
                ],
              },
            },
            {
              slug: "api-heavy",
              name: "Heavy",
              shortName: "Heavy",
              roleHint: "Build / Code",
              isCustom: true,
              capabilities: {
                inputModalities: ["text", "image"],
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select",
                    options: [{ id: "high", label: "High", isDefault: true }],
                    currentValue: "high",
                  },
                ],
              },
            },
          ]
        : [
            {
              slug: "gpt-6.1-sol",
              name: "GPT-6.1 Sol",
              isCustom: true,
              capabilities: null,
            },
          ],
    slashCommands: [],
    skills: [],
  });
}

function makeMockHttpClient(
  handler: (
    url: string,
  ) => Effect.Effect<{ readonly status: number; readonly body: string }, string>,
) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      handler(request.url).pipe(
        Effect.map((response) =>
          HttpClientResponse.fromWeb(
            request,
            new Response(response.body, {
              status: response.status,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
        Effect.mapError(
          (message) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                cause: new Error(message),
              }),
            }),
        ),
      ),
    ),
  );
}

describe("TritonAiModelHub", () => {
  it("resolves the /public/model_hub endpoint from UCSD_AI_BASE_URL or falls back to the default", () => {
    assert.equal(resolveTritonAiModelHubUrl({}), TRITONAI_MODEL_HUB_URL);
    assert.equal(TRITONAI_MODEL_HUB_URL, "https://tritonai-api.ucsd.edu/public/model_hub");
    assert.equal(
      resolveTritonAiModelHubUrl({ UCSD_AI_BASE_URL: "https://staging.tritonai.ucsd.edu/v1" }),
      "https://staging.tritonai.ucsd.edu/public/model_hub",
    );
    assert.equal(
      resolveTritonAiModelHubUrl({ UCSD_AI_BASE_URL: "http://insecure.example/v1" }),
      TRITONAI_MODEL_HUB_URL,
    );
  });

  it("extracts real_model_name and reasoning levels from top-level array or wrapped data payloads", () => {
    const arrayPayload = [
      {
        model_group: "api-default",
        supported_reasoning_efforts: ["low", "high", "max"],
        custom_metadata: {
          real_model_name: "  GLM 5.3 Flash \n",
          default_reasoning_effort: "high",
        },
      },
      {
        model_group: "api-heavy",
        supported_reasoning_efforts: ["low", "high", "max", "high"],
        custom_metadata: {
          real_model_name: "DeepSeek 4.1 Flash",
          default_reasoning_effort: "max",
        },
      },
      {
        model_group: "gpt-6.1-sol",
        supported_reasoning_efforts: ["high"],
        custom_metadata: { real_model_name: "Should Be Ignored" },
      },
      {
        model_group: "api-glm-5.3-flash",
        custom_metadata: null,
      },
    ];

    const expected = {
      "api-default": {
        realModelName: "GLM 5.3 Flash",
        supportedReasoningEfforts: ["low", "high", "max"],
        defaultReasoningEffort: "high",
      },
      "api-heavy": {
        realModelName: "DeepSeek 4.1 Flash",
        supportedReasoningEfforts: ["low", "high", "max"],
        defaultReasoningEffort: "max",
      },
    };

    assert.deepEqual(
      parseTritonAiModelHubResponse(arrayPayload, new Set(["api-default", "api-heavy"])),
      expected,
    );
    assert.deepEqual(
      parseTritonAiModelHubResponse({ data: arrayPayload }, new Set(["api-default", "api-heavy"])),
      expected,
    );

    assert.deepEqual(
      parseTritonAiModelHubResponse(
        [
          { model_group: "api-default", custom_metadata: null },
          { model_group: "api-heavy", custom_metadata: { real_model_name: "   " } },
        ],
        new Set(["api-default", "api-heavy"]),
      ),
      {},
    );

    assert.isNull(parseTritonAiModelHubResponse({ notData: [] }));
  });

  it("applies subtitles and dynamic reasoning levels only on the managed on-prem Codex provider", () => {
    const onPrem = makeCodexProvider("codex");
    const frontier = makeCodexProvider("codex_frontier");

    const decorated = applyTritonAiModelHubMetadata(onPrem, {
      "api-default": {
        realModelName: "GLM 5.3 Flash",
        supportedReasoningEfforts: ["low", "high", "max"],
        defaultReasoningEffort: "high",
      },
      "api-heavy": {
        realModelName: "DeepSeek 4.1 Flash",
        supportedReasoningEfforts: ["medium", "high", "max"],
        defaultReasoningEffort: "medium",
      },
    });

    assert.equal(decorated.models[0]?.subtitle, "GLM 5.3 Flash");
    assert.equal(decorated.models[1]?.subtitle, "DeepSeek 4.1 Flash");
    assert.deepEqual(decorated.models[1]?.capabilities, {
      inputModalities: ["text", "image"],
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
            { id: "max", label: "Max" },
          ],
          currentValue: "medium",
        },
      ],
    });

    const cleared = applyTritonAiModelHubMetadata(decorated, {
      "api-default": { realModelName: "GLM 5.4 Flash" },
    });
    assert.equal(cleared.models[0]?.subtitle, "GLM 5.4 Flash");
    assert.isUndefined(cleared.models[1]?.subtitle);
    // Clearing dynamic reasoning efforts restores baseline managed-config reasoning options.
    assert.deepEqual(cleared.models[1]?.capabilities, {
      inputModalities: ["text", "image"],
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
            { id: "max", label: "Max" },
          ],
          currentValue: "high",
        },
      ],
    });

    const untouchedFrontier = applyTritonAiModelHubMetadata(frontier, {
      "gpt-6.1-sol": { realModelName: "Ignored" },
    });
    assert.strictEqual(untouchedFrontier, frontier);
  });

  it.effect("hydrates from disk cache, fetches after startup delay, and polls every 4 hours", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "tritonai-model-hub-test-" });
      const stateDir = path.join(baseDir, "state");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "tritonai-model-hub-cache.json"),
        JSON.stringify({
          version: 2,
          fetchedAtMs: 0,
          models: {
            "api-default": {
              realModelName: "Cached Flash",
              supportedReasoningEfforts: ["low", "high"],
              defaultReasoningEffort: "high",
            },
          },
        }),
      );

      let requestCount = 0;
      const responses = [
        JSON.stringify([
          {
            model_group: "api-default",
            supported_reasoning_efforts: ["low", "high", "max"],
            custom_metadata: {
              real_model_name: "GLM 5.3 Flash",
              default_reasoning_effort: "high",
            },
          },
          {
            model_group: "api-heavy",
            supported_reasoning_efforts: ["low", "high", "max"],
            custom_metadata: {
              real_model_name: "DeepSeek 4.1 Flash",
              default_reasoning_effort: "high",
            },
          },
        ]),
        JSON.stringify([
          {
            model_group: "api-default",
            supported_reasoning_efforts: ["low", "medium", "high"],
            custom_metadata: {
              real_model_name: "GLM 5.4 Flash",
              default_reasoning_effort: "medium",
            },
          },
          {
            model_group: "api-heavy",
            supported_reasoning_efforts: ["high", "max"],
            custom_metadata: {
              real_model_name: "DeepSeek 4.2",
              default_reasoning_effort: "high",
            },
          },
        ]),
      ];

      const baseConfig = yield* ServerConfig.pipe(
        Effect.provide(
          ServerConfig.layerTest(baseDir, { prefix: "tritonai-model-hub-cfg-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const customConfigLayer = Layer.succeed(ServerConfig, {
        ...baseConfig,
        stateDir,
      });

      const scopedLayer = makeLayer({
        url: "https://tritonai.example.test/public/model_hub",
        allowedModelGroups: new Set(["api-default", "api-heavy"]),
        startupDelayMs: 2_000,
        pollIntervalMs: 4 * 60 * 60 * 1_000,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            customConfigLayer,
            makeMockHttpClient(() => {
              const body = responses[Math.min(requestCount, responses.length - 1)]!;
              requestCount += 1;
              return Effect.succeed({ status: 200, body });
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const hub = yield* TritonAiModelHub;

        // Immediately available from disk cache before startup delay elapses (zero network block).
        assert.deepEqual(yield* hub.current, {
          "api-default": {
            realModelName: "Cached Flash",
            supportedReasoningEfforts: ["low", "high"],
            defaultReasoningEffort: "high",
          },
        });
        assert.equal(requestCount, 0);

        const firstChangeFiber = yield* hub.streamChanges.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        // Startup delay triggers the first live fetch.
        yield* TestClock.adjust(Duration.seconds(2));
        const firstObserved = yield* Fiber.join(firstChangeFiber);
        assert.equal(requestCount, 1);
        const firstExpected = {
          "api-default": {
            realModelName: "GLM 5.3 Flash",
            supportedReasoningEfforts: ["low", "high", "max"],
            defaultReasoningEffort: "high",
          },
          "api-heavy": {
            realModelName: "DeepSeek 4.1 Flash",
            supportedReasoningEfforts: ["low", "high", "max"],
            defaultReasoningEffort: "high",
          },
        };
        assert.deepEqual(firstObserved, [firstExpected]);
        assert.deepEqual(yield* hub.current, firstExpected);

        // Subscribe for the second poll change and let the fiber enter its 4-hour sleep.
        const secondChangeFiber = yield* hub.streamChanges.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // 4 hours later triggers the second poll and picks up swapped models + reasoning levels.
        yield* TestClock.adjust(Duration.hours(4));
        const secondObserved = yield* Fiber.join(secondChangeFiber);
        assert.equal(requestCount, 2);
        const secondExpected = {
          "api-default": {
            realModelName: "GLM 5.4 Flash",
            supportedReasoningEfforts: ["low", "medium", "high"],
            defaultReasoningEffort: "medium",
          },
          "api-heavy": {
            realModelName: "DeepSeek 4.2",
            supportedReasoningEfforts: ["high", "max"],
            defaultReasoningEffort: "high",
          },
        };
        assert.deepEqual(secondObserved, [secondExpected]);
        assert.deepEqual(yield* hub.current, secondExpected);
      }).pipe(Effect.provide(scopedLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves cached values on network errors and enforces on-demand cooldown", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "tritonai-model-hub-err-" });
      const stateDir = path.join(baseDir, "state");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      const baseConfig = yield* ServerConfig.pipe(
        Effect.provide(
          ServerConfig.layerTest(baseDir, { prefix: "tritonai-model-hub-cfg-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const configLayer = Layer.succeed(ServerConfig, { ...baseConfig, stateDir });

      let attempts = 0;
      const scopedLayer = makeLayer({
        url: "https://tritonai.example.test/public/model_hub",
        allowedModelGroups: new Set(["api-default", "api-heavy"]),
        enableBackgroundPolling: false,
        onDemandTtlMs: 15 * 60 * 1_000,
        failureBackoffMs: 5 * 60 * 1_000,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            configLayer,
            makeMockHttpClient(() => {
              attempts += 1;
              if (attempts === 1) {
                return Effect.succeed({
                  status: 200,
                  body: JSON.stringify([
                    {
                      model_group: "api-default",
                      supported_reasoning_efforts: ["low", "high", "max"],
                      custom_metadata: {
                        real_model_name: "GLM 5.3 Flash",
                        default_reasoning_effort: "high",
                      },
                    },
                  ]),
                });
              }
              return Effect.fail("offline");
            }),
          ),
        ),
      );

      const expected = {
        "api-default": {
          realModelName: "GLM 5.3 Flash",
          supportedReasoningEfforts: ["low", "high", "max"],
          defaultReasoningEffort: "high",
        },
      };

      yield* Effect.gen(function* () {
        const hub = yield* TritonAiModelHub;
        assert.deepEqual(yield* hub.refreshOnDemand, expected);
        assert.equal(attempts, 1);

        // Within 15-minute cooldown: does not re-fetch.
        yield* TestClock.adjust(Duration.minutes(5));
        assert.deepEqual(yield* hub.refreshOnDemand, expected);
        assert.equal(attempts, 1);

        // After 15-minute cooldown: retries, fails offline, preserves last known metadata.
        yield* TestClock.adjust(Duration.minutes(11));
        assert.deepEqual(yield* hub.refreshOnDemand, expected);
        assert.equal(attempts, 2);

        // Within 5-minute failure backoff: does not hammer endpoint.
        yield* TestClock.adjust(Duration.minutes(2));
        assert.deepEqual(yield* hub.refreshOnDemand, expected);
        assert.equal(attempts, 2);
      }).pipe(Effect.provide(scopedLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("aborts and rejects oversized chunked responses without Content-Length", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "tritonai-model-hub-big-" });
      const stateDir = path.join(baseDir, "state");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      const baseConfig = yield* ServerConfig.pipe(
        Effect.provide(
          ServerConfig.layerTest(baseDir, { prefix: "tritonai-model-hub-cfg-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const configLayer = Layer.succeed(ServerConfig, { ...baseConfig, stateDir });

      const oversizedBody = JSON.stringify([
        {
          model_group: "api-default",
          custom_metadata: { real_model_name: "Oversized" },
          padding: "x".repeat(2 * 1024 * 1024 + 1024),
        },
      ]);

      const scopedLayer = makeLayer({
        url: "https://tritonai.example.test/public/model_hub",
        allowedModelGroups: new Set(["api-default", "api-heavy"]),
        enableBackgroundPolling: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            configLayer,
            makeMockHttpClient(() => Effect.succeed({ status: 200, body: oversizedBody })),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const hub = yield* TritonAiModelHub;
        assert.deepEqual(yield* hub.refreshOnDemand, {});
      }).pipe(Effect.provide(scopedLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
