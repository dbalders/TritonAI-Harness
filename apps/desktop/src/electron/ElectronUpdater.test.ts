// @effect-diagnostics nodeBuiltinImport:off -- Intercepts the spawn electron-updater requires natively.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { autoUpdater, MacUpdater, type UpdateDownloadedEvent } from "electron-updater";
import type * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import { afterEach, beforeEach, vi } from "vite-plus/test";

// electron-updater requires Electron natively, outside vi.mock's reach, and builds its
// autoUpdater singleton as soon as it is imported. ElectronUpdater.ts imports Electron's
// native autoUpdater through ESM, so vi.mock serves it the same emitter.
const { nativeUpdaterMock } = vi.hoisted(() => {
  const NodeModule = process.getBuiltinModule("node:module");
  const NodeEvents = process.getBuiltinModule("node:events");
  const require = NodeModule.createRequire(import.meta.url);
  const electronPath = NodeModule.createRequire(require.resolve("electron-updater")).resolve(
    "electron",
  );
  const nativeUpdater = new NodeEvents.EventEmitter();
  const electronModule = new NodeModule.Module(electronPath);
  electronModule.filename = electronPath;
  electronModule.loaded = true;
  electronModule.exports = {
    app: {
      getVersion: () => "1.0.0",
      getName: () => "TritonAI Harness",
      isPackaged: true,
      quit: () => undefined,
      once: () => undefined,
    },
    autoUpdater: nativeUpdater,
  };
  require.cache[electronPath] = electronModule;
  return { nativeUpdaterMock: nativeUpdater };
});

vi.mock("electron", () => ({ autoUpdater: nativeUpdaterMock }));

import * as ElectronUpdater from "./ElectronUpdater.ts";

const childProcess = NodeModule.createRequire(import.meta.url)("node:child_process") as {
  spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => NodeChildProcess.ChildProcess;
};

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater AppImage install",
  () => {
    it.live("relaunches the installed AppImage without the updating process's descriptors", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-appimage-install-" });
        const appImagePath = path.join(dir, "T3-Code.AppImage");
        const stagedPath = path.join(dir, "T3-Code-1.0.1.AppImage");
        const fdReportPath = path.join(dir, "relaunched-fds.txt");
        yield* fileSystem.writeFileString(appImagePath, "old AppImage");
        yield* fileSystem.writeFileString(
          stagedPath,
          `#!/bin/sh\nls /proc/self/fd > '${fdReportPath}'\n`,
        );
        yield* fileSystem.chmod(stagedPath, 0o755);

        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("APPIMAGE", appImagePath)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          downloadedUpdateHelper: {
            file: stagedPath,
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });

        // Electron's main process holds the AppImage runtime's keepalive pipe and some
        // Chromium files without O_CLOEXEC. Node cannot hold such a descriptor, so the
        // relaunch runs with fd 7 opened that way to stand in for them.
        const relaunched = yield* Deferred.make<void>();
        const realSpawn = childProcess.spawn;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = (command, args, options) => {
              const child = realSpawn(
                "bash",
                ["-c", 'exec 7</dev/null; exec "$@"', "leaky-parent", command, ...args],
                options,
              );
              child.once("exit", () => Deferred.doneUnsafe(relaunched, Effect.void));
              return child;
            };
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = realSpawn;
              NodeModule.syncBuiltinESMExports();
            }),
        );

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(relaunched);

        const descriptors = (yield* fileSystem.readFileString(fdReportPath)).trim().split("\n");
        assert.notInclude(
          descriptors,
          "7",
          `relaunched AppImage inherited the updating process's fd 7 (open fds: ${descriptors.join(" ")})`,
        );
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );
  },
);

const downloadedUpdate = (version: string): UpdateDownloadedEvent => ({
  version,
  files: [],
  path: `TritonAI-Harness-${version}-mac.zip`,
  sha512: "",
  releaseDate: "2026-09-15T00:00:00.000Z",
  downloadedFile: `/tmp/TritonAI-Harness-${version}-mac.zip`,
});

describe("ElectronUpdater macOS readiness", () => {
  // The real singleton is the host platform's updater. These cases run it as a MacUpdater
  // with a stubbed transfer, so Squirrel's native events decide when an update is ready.
  const hostPrototype = Object.getPrototypeOf(autoUpdater) as object;
  const downloadUpdate = () => vi.mocked(autoUpdater.downloadUpdate);

  beforeEach(() => {
    Object.setPrototypeOf(autoUpdater, MacUpdater.prototype);
    vi.spyOn(autoUpdater, "downloadUpdate").mockImplementation(async () => []);
    nativeUpdaterMock.removeAllListeners();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    autoUpdater.removeAllListeners("update-downloaded");
    Object.setPrototypeOf(autoUpdater, hostPrototype);
    nativeUpdaterMock.removeAllListeners();
  });

  // regression: #236 fix(desktop): harden macOS updates and release validation
  it.effect("keeps macOS download pending until native validation succeeds", () =>
    Effect.gen(function* () {
      let downloadFinished = false;
      const transferred = Promise.withResolvers<void>();
      downloadUpdate().mockImplementationOnce(async () => {
        assert.equal(nativeUpdaterMock.listenerCount("update-downloaded"), 1);
        transferred.resolve();
        return [];
      });
      const updater = yield* ElectronUpdater.ElectronUpdater;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const result = yield* updater.downloadUpdate.pipe(
            Effect.andThen(
              Effect.sync(() => {
                downloadFinished = true;
              }),
            ),
            Effect.forkScoped,
          );
          yield* Effect.promise(() => transferred.promise);
          assert.isFalse(downloadFinished);
          nativeUpdaterMock.emit("update-downloaded");
          yield* Fiber.join(result);
          assert.isTrue(downloadFinished);
          assert.equal(nativeUpdaterMock.listenerCount("update-downloaded"), 0);
          assert.equal(nativeUpdaterMock.listenerCount("error"), 0);
        }),
      );
    }).pipe(Effect.provide(ElectronUpdater.layer)),
  );

  // regression: #236 fix(desktop): harden macOS updates and release validation
  it.effect("rejects a ZIP that native validation rejects after transfer", () =>
    Effect.gen(function* () {
      const cause = new Error("signature rejected");
      downloadUpdate().mockImplementationOnce(async () => {
        queueMicrotask(() => nativeUpdaterMock.emit("error", cause));
        return [];
      });
      const updater = yield* ElectronUpdater.ElectronUpdater;
      const error = yield* updater.downloadUpdate.pipe(Effect.flip);
      assert.strictEqual(error.cause, cause);
      assert.equal(nativeUpdaterMock.listenerCount("update-downloaded"), 0);
      assert.equal(nativeUpdaterMock.listenerCount("error"), 0);
    }).pipe(Effect.provide(ElectronUpdater.layer)),
  );

  // regression: #236 fix(desktop): harden macOS updates and release validation
  it.effect("announces macOS readiness only after Squirrel validates the matching transfer", () =>
    Effect.gen(function* () {
      const listener = vi.fn();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updater = yield* ElectronUpdater.ElectronUpdater;
          yield* updater.on("update-downloaded", listener);
          autoUpdater.emit("update-downloaded", downloadedUpdate("1.2.4"));
          assert.equal(listener.mock.calls.length, 0);
          nativeUpdaterMock.emit("error", new Error("invalid ZIP"));
          nativeUpdaterMock.emit("update-downloaded");
          assert.equal(listener.mock.calls.length, 0);
          autoUpdater.emit("update-downloaded", downloadedUpdate("1.2.5"));
          nativeUpdaterMock.emit("update-downloaded");
          assert.deepEqual(listener.mock.calls, [[downloadedUpdate("1.2.5")]]);
        }),
      );
      assert.equal(nativeUpdaterMock.listenerCount("update-downloaded"), 0);
      assert.equal(nativeUpdaterMock.listenerCount("error"), 0);
    }).pipe(Effect.provide(ElectronUpdater.layer)),
  );
});
