import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import { makeTritonAiClientHeaders } from "../tritonAiClientHeaders.ts";
import * as TritonAiRequestAnalytics from "./TritonAiRequestAnalytics.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("TritonAiRequestAnalytics", (it) => {
  it.effect.each([false, "invalid"])(
    "omits analytics and does not create an ID when telemetry is %s",
    (value) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const analytics = yield* TritonAiRequestAnalytics.TritonAiRequestAnalytics.pipe(
          Effect.provide(
            TritonAiRequestAnalytics.layer.pipe(
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromUnknown({ T3CODE_TELEMETRY_ENABLED: value }),
                ),
              ),
            ),
          ),
        );
        assert.deepEqual(analytics.headers("chat"), makeTritonAiClientHeaders());
        assert.deepEqual(analytics.headers("voice"), makeTritonAiClientHeaders());
        assert.isFalse(yield* fs.exists(config.anonymousIdPath));
      }).pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-opt-out-" })),
      ),
  );

  it.effect.each([{ DO_NOT_TRACK: "1" }, { CI: "true" }])(
    "omits analytics and does not create an ID when the environment is %o",
    (environment) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const analytics = yield* TritonAiRequestAnalytics.TritonAiRequestAnalytics.pipe(
          Effect.provide(
            TritonAiRequestAnalytics.layer.pipe(
              Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
              Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
            ),
          ),
        );
        assert.deepEqual(analytics.headers("chat"), makeTritonAiClientHeaders());
        assert.isFalse(yield* fs.exists(config.anonymousIdPath));
      }).pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-opt-out-" })),
      ),
  );
});
