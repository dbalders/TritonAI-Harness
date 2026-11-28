import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  Architecture as HostProcessArchitecture,
  Platform as HostProcessPlatform,
} from "@t3tools/shared/HostProcess";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as AnalyticsService from "./AnalyticsService.ts";

interface RecordedEventRequest {
  readonly path: string;
  readonly userAgent: string | undefined;
  readonly body: {
    readonly domain?: string;
    readonly name?: string;
    readonly url?: string;
    readonly props?: Readonly<Record<string, unknown>>;
  } | null;
}
it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AnalyticsService test", (it) => {
  it.effect("flush delivers buffered events individually to Plausible", () =>
    Effect.gen(function* () {
      const capturedRequests: Array<RecordedEventRequest> = [];
      const serverConfigLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-telemetry-base-",
      });

      const telemetryLayer = AnalyticsService.layer.pipe(Layer.provideMerge(serverConfigLayer));
      const configLayer = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_TELEMETRY_ENABLED: true,
          TRITONAI_PLAUSIBLE_EVENTS_ENDPOINT: "/api/event",
          TRITONAI_PLAUSIBLE_SITE_ID: "tritonai-harness-test",
        }),
      );
      const eventServerLayer = HttpServer.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.method !== "POST") {
            return HttpServerResponse.empty({ status: 404 });
          }

          const payload = yield* request.json.pipe(
            Effect.map((body) => body as RecordedEventRequest["body"]),
            Effect.orElseSucceed(() => null),
          );

          capturedRequests.push({
            path: request.url,
            userAgent: request.headers["user-agent"],
            body: payload,
          });

          return HttpServerResponse.empty({ status: 202 });
        }),
      );
      const runtimeLayer = telemetryLayer.pipe(
        Layer.provide(configLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcessPlatform, "linux"),
            Layer.succeed(HostProcessArchitecture, "arm64"),
          ),
        ),
        Layer.provideMerge(NodeHttpServer.layerTest),
      );

      yield* Effect.gen(function* () {
        yield* Layer.launch(eventServerLayer).pipe(Effect.forkScoped);
        const analytics = yield* AnalyticsService.AnalyticsService;

        for (let index = 0; index < 45; index += 1) {
          yield* analytics.record("server.boot.heartbeat", {
            threadCount: index,
            projectCount: index + 1,
            ...(index === 0
              ? {
                  nestedValueIsDropped: { private: "value" },
                  nonFiniteValueIsDropped: Number.NaN,
                }
              : {}),
          });
        }
        yield* analytics.record("provider.turn.completed", {
          provider: "codex",
          terminalStatus: "completed",
          interactionMode: "default",
          runtimeMode: "full-access",
          durationMs: 1_234,
          mixedModels: false,
          usageStatus: "complete",
          usageScope: "main_agent",
          hasSubagents: false,
          inputTokens: 100,
          cachedInputTokens: 40,
          cacheCreationTokens: 0,
          outputTokens: 20,
          reasoningTokens: 5,
          model: "private-model-name",
          effort: "high",
        });
        yield* analytics.record("client.turn.requested", {
          surface: "desktop",
          appVersion: "1.2.3",
          clientAppVersion: "1.2.3",
          clientOs: "macOS",
          clientDeviceType: "desktop",
          connectionMethod: "direct",
          clientBrowser: "private-browser",
          deviceModel: "private-device-model",
        });
        const inheritedProperties = Object.assign(
          Object.create({ provider: "private-inherited-provider" }) as Record<string, unknown>,
          { interactionMode: "full" },
        );
        yield* analytics.record("provider.turn.sent", inheritedProperties);
        yield* analytics.record("provider.turn.sent", {
          provider: "codex",
          model: "private-model-name",
          interactionMode: "plan",
          attachmentCount: 2,
        });
        yield* analytics.record("provider.turn.sent", {
          provider: "private-customer-provider",
          interactionMode: "full",
          attachmentCount: 0,
        });
        yield* analytics.record("private.unknown.event", {
          privateValue: "must not be sent",
        });
        yield* analytics.record("constructor", {
          privateValue: "must not be sent",
        });

        yield* analytics.flush;
      }).pipe(Effect.provide(runtimeLayer));

      assert.equal(capturedRequests.length, 50);
      // Plausible rejects events with more than 30 custom props.
      assert.isTrue(
        capturedRequests.every((request) => Object.keys(request.body?.props ?? {}).length <= 30),
      );
      assert.equal(
        capturedRequests.every((request) => request.path === "/api/event"),
        true,
      );
      assert.equal(
        capturedRequests.every(
          (request) => request.userAgent === `TritonAI-Harness/${packageJson.version}`,
        ),
        true,
      );

      const deliveredThreadCounts = capturedRequests
        .filter((request) => request.body?.name === "server.boot.heartbeat")
        .map((request) => request.body?.props?.threadCount)
        .filter((index): index is number => typeof index === "number");
      assert.deepEqual(
        deliveredThreadCounts,
        Array.from({ length: 45 }, (_, index) => index),
      );

      const firstRequest = capturedRequests[0];
      assert.isDefined(firstRequest);
      assert.equal(firstRequest?.body?.domain, "tritonai-harness-test");
      assert.equal(firstRequest?.body?.url, "https://tritonai-harness-test/");
      assert.equal(firstRequest?.body?.props?.version, packageJson.version);
      assert.equal(firstRequest?.body?.props?.clientType, "cli-web-client");
      assert.equal(typeof firstRequest?.body?.props?.platform, "string");
      assert.equal(typeof firstRequest?.body?.props?.arch, "string");
      assert.equal(firstRequest?.body?.props?.wsl, false);
      assert.equal(firstRequest?.body?.props?.serverOs, "Linux");
      assert.equal(firstRequest?.body?.props?.serverArch, "arm64");
      assert.equal(firstRequest?.body?.props?.serverAppVersion, packageJson.version);
      assert.equal(firstRequest?.body?.props?.serverMode, "web");
      assert.notProperty(firstRequest?.body?.props ?? {}, "nestedValueIsDropped");
      assert.notProperty(firstRequest?.body?.props ?? {}, "nonFiniteValueIsDropped");

      // Every event carries the same random install ID.
      const installIds = new Set(capturedRequests.map((request) => request.body?.props?.aid));
      assert.equal(installIds.size, 1);
      assert.match(
        String([...installIds][0]),
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );

      const turnCompletedRequest = capturedRequests.find(
        (request) => request.body?.name === "provider.turn.completed",
      );
      assert.equal(turnCompletedRequest?.body?.props?.terminalStatus, "completed");
      assert.equal(turnCompletedRequest?.body?.props?.durationMs, 1_234);
      assert.equal(turnCompletedRequest?.body?.props?.inputTokens, 100);
      assert.equal(turnCompletedRequest?.body?.props?.reasoningTokens, 5);
      assert.equal(turnCompletedRequest?.body?.props?.usageStatus, "complete");
      assert.notProperty(turnCompletedRequest?.body?.props ?? {}, "model");
      assert.notProperty(turnCompletedRequest?.body?.props ?? {}, "effort");

      const clientTurnRequest = capturedRequests.find(
        (request) => request.body?.name === "client.turn.requested",
      );
      assert.equal(clientTurnRequest?.body?.props?.surface, "desktop");
      assert.equal(clientTurnRequest?.body?.props?.clientAppVersion, "1.2.3");
      assert.equal(clientTurnRequest?.body?.props?.clientOs, "macOS");
      assert.equal(clientTurnRequest?.body?.props?.connectionMethod, "direct");
      assert.notProperty(clientTurnRequest?.body?.props ?? {}, "clientBrowser");
      assert.notProperty(clientTurnRequest?.body?.props ?? {}, "deviceModel");

      const inheritedPropertyRequest = capturedRequests.at(-3);
      assert.equal(inheritedPropertyRequest?.body?.name, "provider.turn.sent");
      assert.equal(inheritedPropertyRequest?.body?.props?.interactionMode, "full");
      assert.notProperty(inheritedPropertyRequest?.body?.props ?? {}, "provider");

      const turnSentRequest = capturedRequests.at(-2);
      assert.equal(turnSentRequest?.body?.name, "provider.turn.sent");
      assert.equal(turnSentRequest?.body?.props?.provider, "codex");
      assert.equal(turnSentRequest?.body?.props?.interactionMode, "plan");
      assert.equal(turnSentRequest?.body?.props?.attachmentCount, 2);
      assert.notProperty(turnSentRequest?.body?.props ?? {}, "model");

      const privateProviderRequest = capturedRequests.at(-1);
      assert.equal(privateProviderRequest?.body?.name, "provider.turn.sent");
      assert.equal(privateProviderRequest?.body?.props?.provider, "other");
    }),
  );

  it.effect.each([
    { name: "disabled", enabled: false, policyDisabled: false, environment: {} },
    { name: "policy", enabled: true, policyDisabled: true, environment: {} },
    {
      name: "shell consent pending",
      enabled: true,
      policyDisabled: false,
      environment: { T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" },
    },
    {
      name: "DO_NOT_TRACK",
      enabled: true,
      policyDisabled: false,
      environment: { DO_NOT_TRACK: "1" },
    },
    // A CI runner reports nothing unless the environment opts in explicitly.
    { name: "CI", enabled: undefined, policyDisabled: false, environment: { CI: "true" } },
  ])(
    "does not send or create an install ID without consent ($name)",
    ({ enabled, policyDisabled, environment }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-telemetry-disabled-",
        });
        const serverConfigLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), baseDir);
        const runtimeLayer = AnalyticsService.layer.pipe(
          Layer.provideMerge(serverConfigLayer),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown(
                enabled === undefined ? {} : { T3CODE_TELEMETRY_ENABLED: enabled },
              ),
            ),
          ),
          Layer.provide(
            ManagedPolicy.layerTest(
              policyDisabled
                ? { schemaVersion: 1, organization: "Test", limits: { telemetry: false } }
                : undefined,
            ),
          ),
          Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcessPlatform, "linux"),
              Layer.succeed(HostProcessArchitecture, "arm64"),
            ),
          ),
          Layer.provideMerge(NodeHttpServer.layerTest),
        );

        const anonymousIdPath = yield* Effect.gen(function* () {
          const analytics = yield* AnalyticsService.AnalyticsService;
          assert.isFalse(
            yield* analytics.record("server.boot.heartbeat", {
              threadCount: 1,
              projectCount: 1,
            }),
          );
          yield* analytics.flush;
          return (yield* ServerConfig.ServerConfig).anonymousIdPath;
        }).pipe(Effect.provide(runtimeLayer));

        assert.isFalse(yield* fileSystem.exists(anonymousIdPath));
      }),
  );

  it.effect("waits for shell consent and assigns a stable anonymous ID after opt-in", () =>
    Effect.gen(function* () {
      const environment: NodeJS.ProcessEnv = { T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" };
      const bodies: Array<NonNullable<RecordedEventRequest["body"]>> = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          assert.equal(request.body._tag, "Uint8Array");
          if (request.body._tag === "Uint8Array")
            bodies.push(JSON.parse(new TextDecoder().decode(request.body.body)));
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
        }),
      );
      const runtime = AnalyticsService.layer.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "harness-late-consent-" }),
        ),
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_TELEMETRY_ENABLED: true })),
        ),
        Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      );
      yield* Effect.gen(function* () {
        const analytics = yield* AnalyticsService.AnalyticsService;
        const { anonymousIdPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* analytics.record("thread.created");
        yield* analytics.flush;
        assert.isFalse(yield* fs.exists(anonymousIdPath));
        delete environment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING;
        environment.T3CODE_TELEMETRY_ENABLED = "false";
        yield* analytics.record("thread.created");
        yield* analytics.flush;
        assert.isFalse(yield* fs.exists(anonymousIdPath));
        environment.T3CODE_TELEMETRY_ENABLED = "true";
        yield* analytics.record("thread.created");
        yield* analytics.flush;
        yield* analytics.record("thread.created");
        yield* analytics.flush;
        const savedId = (yield* fs.readFileString(anonymousIdPath)).trim();
        assert.equal(bodies.length, 2);
        assert.deepEqual(
          bodies.map((body) => body.props?.aid),
          [savedId, savedId],
        );
      }).pipe(Effect.provide(runtime));
    }),
  );

  it.effect("never sends events outside the allow-list, and sends anonymous ones unlinked", () =>
    Effect.gen(function* () {
      const bodies: Array<NonNullable<RecordedEventRequest["body"]>> = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.body._tag === "Uint8Array")
            bodies.push(JSON.parse(new TextDecoder().decode(request.body.body)));
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
        }),
      );
      const runtime = AnalyticsService.layer.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "harness-telemetry-allowlist-" }),
        ),
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_TELEMETRY_ENABLED: true })),
        ),
        Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      );
      yield* Effect.gen(function* () {
        const analytics = yield* AnalyticsService.AnalyticsService;
        const { anonymousIdPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        // Upstream agent feedback carries agent-written text; it stays in the local copy.
        assert.isFalse(
          yield* analytics.record(
            "agent.feedback",
            { kind: "bug", expected: "private text" },
            { anonymous: true },
          ),
        );
        yield* analytics.recordOwners([{ source: "device", ownerId: "a".repeat(64) }], "client");
        assert.isTrue(
          yield* analytics.record("ideas.sent", { section: "tools" }, { anonymous: true }),
        );
        yield* analytics.flush;
        assert.deepEqual(
          bodies.map((body) => body.name),
          ["ideas.sent"],
        );
        assert.deepEqual(bodies[0]?.props, { section: "tools", version: packageJson.version });
        assert.isFalse(yield* fs.exists(anonymousIdPath));
      }).pipe(Effect.provide(runtime));
    }),
  );

  it.effect("retains the failed event when the buffer fills during delivery", () =>
    Effect.gen(function* () {
      const capturedThreadCounts: Array<unknown> = [];
      let markFirstRequestStarted!: () => void;
      const firstRequestStarted = new Promise<void>((resolve) => {
        markFirstRequestStarted = resolve;
      });
      let releaseFirstRequest!: () => void;
      const firstRequestCanFinish = new Promise<void>((resolve) => {
        releaseFirstRequest = resolve;
      });
      let requestCount = 0;
      const serverConfigLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-telemetry-concurrent-retry-",
      });
      const telemetryLayer = AnalyticsService.layer.pipe(Layer.provideMerge(serverConfigLayer));
      const configLayer = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_TELEMETRY_ENABLED: true,
          T3CODE_TELEMETRY_MAX_BUFFERED_EVENTS: 2,
          TRITONAI_PLAUSIBLE_EVENTS_ENDPOINT: "https://example.invalid/api/event",
          TRITONAI_PLAUSIBLE_SITE_ID: "tritonai-harness-test",
        }),
      );
      const httpClientLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.promise(async () => {
            requestCount += 1;
            if (requestCount === 1) {
              markFirstRequestStarted();
              await firstRequestCanFinish;
            }
            const rawBody = (request.body as { readonly body?: Uint8Array }).body;
            assert.isDefined(rawBody);
            const body = JSON.parse(
              new TextDecoder().decode(rawBody),
            ) as RecordedEventRequest["body"];
            capturedThreadCounts.push(body?.props?.threadCount);
            if (requestCount === 1) {
              return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }));
            }
            return HttpClientResponse.fromWeb(request, new Response("", { status: 202 }));
          }),
        ),
      );
      const runtimeLayer = telemetryLayer.pipe(
        Layer.provide(configLayer),
        Layer.provide(httpClientLayer),
      );

      yield* Effect.gen(function* () {
        const analytics = yield* AnalyticsService.AnalyticsService;
        yield* analytics.record("server.boot.heartbeat", { threadCount: 1, projectCount: 1 });
        yield* analytics.record("server.boot.heartbeat", { threadCount: 2, projectCount: 1 });

        yield* Effect.all(
          [
            analytics.flush,
            Effect.gen(function* () {
              yield* Effect.promise(() => firstRequestStarted);
              yield* analytics.record("server.boot.heartbeat", {
                threadCount: 3,
                projectCount: 1,
              });
              releaseFirstRequest();
            }),
          ],
          { concurrency: "unbounded" },
        );

        yield* analytics.flush;
        assert.deepEqual(capturedThreadCounts, [1, 1, 2]);
      }).pipe(Effect.provide(runtimeLayer));
    }),
  );
});
