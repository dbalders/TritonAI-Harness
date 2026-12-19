import type { CuaDriverLike } from "@trycua/cua-driver";
import type { EmbeddedCuaDriverHost, EmbeddedDriverConnection } from "@trycua/cua-driver/embedded";
import type { MacOSPermissionStatus } from "@trycua/cua-driver/electron";
import type { DesktopComputerUseState, DesktopMcpServerConfiguration } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import type { LiveActor } from "../live/liveActor.ts";
import {
  type LiveMacClient,
  type LiveMacReads,
  makeLiveMacActor,
  makeLiveMacReads,
} from "../live/liveMacActor.ts";
import { requestComputerUsePermissions } from "./requestPermissions.ts";

const CUA_DRIVER_PATH_ENV = "TRITONAI_CUA_DRIVER_PATH";
const CUA_DRIVER_HOME_DIRNAME = "cua-driver-home";
const CUA_DRIVER_CONFIG_DIRNAME = ".cua-driver";
const CUA_DRIVER_CONFIG_FILENAME = "config.json";

export const CUA_DRIVER_POLICY = {
  telemetry_enabled: false,
  update_check_enabled: false,
} as const;
// The SDK inherits allowlisted environment overrides ahead of persisted config.
const driverEnvironment = (home: string) => ({
  HOME: home,
  CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
  CUA_DRIVER_RS_UPDATE_CHECK: "false",
});

export const CuaDriverPolicy = Schema.Struct({
  telemetry_enabled: Schema.Boolean,
  update_check_enabled: Schema.Boolean,
});
const encodeCuaDriverPolicy = Schema.encodeSync(Schema.fromJsonString(CuaDriverPolicy));

type EmbeddedHost = ReturnType<typeof EmbeddedCuaDriverHost.withOptions> & {
  readonly uniffiDestroy?: () => void;
};

class DesktopComputerUseRuntimeError extends Schema.TaggedError<DesktopComputerUseRuntimeError>()(
  "DesktopComputerUseRuntimeError",
  {
    operation: Schema.Literals([
      "availability",
      "connect",
      "permissions",
      "open-settings",
      "policy",
      "start",
      "stop",
    ]),
    cause: Schema.Defect(),
  },
) {}

export function resolveCuaDriverBinaryPath(
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  configuredPath: string | undefined = process.env[CUA_DRIVER_PATH_ENV],
): string {
  const override = configuredPath?.trim();
  if (override && !environment.isPackaged) return environment.path.resolve(override);
  const executableName = environment.platform === "win32" ? "cua-driver.exe" : "cua-driver";
  return environment.path.join(environment.resourcesPath, "cua-driver", executableName);
}

export function createCuaDriverHostOptions(
  input: {
    readonly binaryPath: string;
    readonly driverHomeDirectory: string;
    readonly hostBundleId: string;
    readonly inheritStderr: boolean;
  },
  embedded: typeof import("@trycua/cua-driver/embedded"),
) {
  return embedded.EmbeddedDriverHostOptions.new({
    binaryPath: input.binaryPath,
    hostBundleId: input.hostBundleId,
    permissionMode: embedded.EmbeddedPermissionMode.Standard,
    approveCapabilityManifest: false,
    approveSessionPolicy: false, // Deprecated alias still required by the generated SDK.
    dangerouslyBypassApprovals: false,
    environment: Object.entries(driverEnvironment(input.driverHomeDirectory)).map(
      ([name, value]) => ({ name, value }),
    ),
    inheritStderr: input.inheritStderr,
  });
}

export function prepareCuaDriverHome(input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: { readonly join: (...paths: ReadonlyArray<string>) => string };
  readonly driverHomeDirectory: string;
}) {
  const configDirectory = input.path.join(input.driverHomeDirectory, CUA_DRIVER_CONFIG_DIRNAME);
  const configPath = input.path.join(configDirectory, CUA_DRIVER_CONFIG_FILENAME);

  return Effect.gen(function* () {
    yield* input.fileSystem.makeDirectory(configDirectory, { recursive: true });
    yield* input.fileSystem.writeFileString(
      configPath,
      `${encodeCuaDriverPolicy(CUA_DRIVER_POLICY)}\n`,
      { mode: 0o600 },
    );
    return configPath;
  });
}

function destroyHost(host: EmbeddedHost): void {
  host.uniffiDestroy?.();
}

/**
 * The driver calls main-process code may make. Both only read what is on screen: nothing
 * here clicks, types, scrolls or moves the pointer.
 */
export type ComputerUseReader = Pick<CuaDriverLike, "listWindows" | "getWindowState">;

type ReaderClient = CuaDriverLike & { readonly uniffiDestroy?: () => void };

/**
 * Hands out the two read calls only, so a caller cannot reach an input method by mistake.
 * Each window read is noted, because the actor may only press what the newest read holds.
 */
const narrowReader = (driver: CuaDriverLike, reads: LiveMacReads): ComputerUseReader => ({
  listWindows: (input, options) => driver.listWindows(input, options),
  getWindowState: async (input, options) => {
    const state = await driver.getWindowState(input, options);
    reads.remember(state);
    return state;
  },
});

/** Hands out only the calls Live acts with. The reader never carries these. */
const narrowActor = (driver: CuaDriverLike): LiveMacClient => ({
  click: (input, options) => driver.click(input, options),
  pressKey: (input, options) => driver.pressKey(input, options),
  hotkey: (input, options) => driver.hotkey(input, options),
  scroll: (input, options) => driver.scroll(input, options),
  listApps: (input, options) => driver.listApps(input, options),
  getWindowState: (input, options) => driver.getWindowState(input, options),
  callTool: (name, argumentsJson) => driver.callTool(name, argumentsJson),
});

export class DesktopComputerUse extends Context.Service<
  DesktopComputerUse,
  {
    readonly acquire: Effect.Effect<void, never, Scope.Scope>;
    readonly getState: (
      enabled: boolean,
    ) => Effect.Effect<DesktopComputerUseState, DesktopComputerUseRuntimeError>;
    readonly requestPermissions: Effect.Effect<
      MacOSPermissionStatus | null,
      DesktopComputerUseRuntimeError
    >;
    readonly currentMcpConfiguration: Effect.Effect<DesktopMcpServerConfiguration | undefined>;
    /** Reads through the running driver. Undefined while the driver is not running. */
    readonly reader: Effect.Effect<ComputerUseReader | undefined>;
    /**
     * Acts through the running driver, on the reader's connection. Undefined while the
     * driver is not running, and anywhere but macOS.
     */
    readonly actor: Effect.Effect<LiveActor | undefined>;
  }
>()("@t3tools/desktop/computerUse/DesktopComputerUse") {}

const make = Effect.gen(function* () {
  // The native SDK exposes only ESM entrypoints; keep import() in the CJS main bundle.
  const [driver, embedded, permissions] = yield* Effect.promise(() =>
    Promise.all([
      import("@trycua/cua-driver"),
      import("@trycua/cua-driver/embedded"),
      import("@trycua/cua-driver/electron"),
    ]),
  );
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const connectionRef = yield* Ref.make<EmbeddedDriverConnection | undefined>(undefined);
  const readerRef = yield* Ref.make<
    | {
        readonly generation: string;
        readonly handle: ReaderClient;
        readonly reads: LiveMacReads;
      }
    | undefined
  >(undefined);
  const connecting = yield* Semaphore.make(1);
  const closeReader = Ref.getAndSet(readerRef, undefined).pipe(
    Effect.map((current) => current?.handle.uniffiDestroy?.()),
  );
  const binaryPath = resolveCuaDriverBinaryPath(environment);
  const driverHomeDirectory = environment.path.join(
    environment.stateDir,
    "computer-use",
    CUA_DRIVER_HOME_DIRNAME,
  );

  const readPermissionStatus = Effect.fn("desktop.computerUse.readPermissionStatus")(function* (
    request: boolean,
  ) {
    if (environment.platform !== "darwin") return null;
    return yield* Effect.tryPromise({
      try: () =>
        request
          ? requestComputerUsePermissions({
              requestNativePermissions: permissions.requestMacOSPermissions,
              requestScreenCapture: () =>
                Electron.desktopCapturer.getSources({
                  types: ["screen"],
                  thumbnailSize: { width: 1, height: 1 },
                  fetchWindowIcons: false,
                }),
              readPermissions: driver.currentMacOsPermissionStatus,
            })
          : Promise.resolve(driver.currentMacOsPermissionStatus()),
      catch: (cause) => new DesktopComputerUseRuntimeError({ operation: "permissions", cause }),
    });
  });

  const getState = Effect.fn("desktop.computerUse.getState")(function* (enabled: boolean) {
    const [available, permissionStatus, connection] = yield* Effect.all([
      fileSystem
        .exists(binaryPath)
        .pipe(
          Effect.mapError(
            (cause) => new DesktopComputerUseRuntimeError({ operation: "availability", cause }),
          ),
        ),
      readPermissionStatus(false),
      Ref.get(connectionRef),
    ]);
    return {
      enabled,
      available,
      running: connection !== undefined,
      accessibilityPermission: permissionStatus?.accessibility ?? null,
      screenRecordingPermission: permissionStatus?.screenRecording ?? null,
    } satisfies DesktopComputerUseState;
  });

  const requestPermissions = Effect.gen(function* () {
    const permissionStatus = yield* readPermissionStatus(true);
    if (permissionStatus !== null && !permissionStatus.screenRecording) {
      yield* Effect.tryPromise({
        try: permissions.openMacOSScreenRecordingSettings,
        catch: (cause) => new DesktopComputerUseRuntimeError({ operation: "open-settings", cause }),
      });
    }
    return permissionStatus;
  }).pipe(Effect.withSpan("desktop.computerUse.requestPermissions"));

  const acquire = Effect.gen(function* () {
    const attempt = Effect.gen(function* () {
      const state = yield* getState(true);

      if (!state.available) {
        yield* Effect.logWarning(
          environment.isPackaged
            ? `Bundled Cua Driver is missing at ${binaryPath}; computer use is unavailable.`
            : `Cua Driver is unavailable. Set ${CUA_DRIVER_PATH_ENV} to a local cua-driver executable.`,
        );
        return;
      }

      if (
        environment.platform === "darwin" &&
        !permissions.hasRequiredMacOSPermissions({
          accessibility: state.accessibilityPermission === true,
          screenRecording: state.screenRecordingPermission === true,
        })
      ) {
        yield* Effect.logWarning(
          "Computer use is enabled but waiting for macOS Accessibility and Screen Recording permissions.",
        );
        return;
      }

      yield* prepareCuaDriverHome({
        fileSystem,
        path: environment.path,
        driverHomeDirectory,
      }).pipe(
        Effect.mapError(
          (cause) => new DesktopComputerUseRuntimeError({ operation: "policy", cause }),
        ),
      );

      const host = embedded.EmbeddedCuaDriverHost.withOptions(
        createCuaDriverHostOptions(
          {
            binaryPath,
            driverHomeDirectory,
            hostBundleId: environment.appUserModelId,
            inheritStderr: environment.isDevelopment,
          },
          embedded,
        ),
      ) as EmbeddedHost;

      const connection = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => host.start(),
          catch: (cause) => new DesktopComputerUseRuntimeError({ operation: "start", cause }),
        }).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              destroyHost(host);
            }),
          ),
        ),
        () =>
          // The reader is a client of this daemon; it goes before the socket does.
          closeReader.pipe(
            Effect.andThen(
              Effect.tryPromise({
                try: () => host.stop(),
                catch: (cause) => new DesktopComputerUseRuntimeError({ operation: "stop", cause }),
              }),
            ),
            Effect.catch((error) => Effect.logWarning("Failed to stop Cua Driver cleanly.", error)),
            Effect.ensuring(
              Effect.gen(function* () {
                yield* Ref.set(connectionRef, undefined);
                destroyHost(host);
              }),
            ),
          ),
      );

      yield* Ref.set(connectionRef, connection);
      yield* Effect.logInfo("Cua Driver ready.", {
        driverVersion: connection.driverVersion,
        contractVersion: connection.contractVersion,
        pid: connection.pid,
      });
    });

    yield* attempt.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Cua Driver is unavailable for this app session.", error),
      ),
    );
  }).pipe(Effect.withSpan("desktop.computerUse.acquire"));

  const currentMcpConfiguration = Ref.get(connectionRef).pipe(
    Effect.map((connection): DesktopMcpServerConfiguration | undefined => {
      const mcp = connection?.mcp;
      if (!mcp) return undefined;
      return {
        command: mcp.command,
        args: [...mcp.args],
        environment: {
          ...Object.fromEntries(mcp.environment.map(({ name, value }) => [name, value])),
          ...driverEnvironment(driverHomeDirectory),
        },
      };
    }),
  );

  // Codex reaches the driver over its MCP launch contract. The main process uses the same
  // daemon's private socket, so it adds no second driver and no second set of grants.
  // The reader and the actor share one client: the driver ties a control's token to the
  // connection that read it. The permit keeps two first callers from opening two.
  const client = Effect.gen(function* () {
    const connection = yield* Ref.get(connectionRef);
    if (connection === undefined) return undefined;
    const current = yield* Ref.get(readerRef);
    if (current?.generation === connection.generation) return current;
    yield* closeReader;
    const handle: ReaderClient = yield* Effect.try({
      try: () => driver.CuaDriver.connect(connection.socketPath),
      catch: (cause) => new DesktopComputerUseRuntimeError({ operation: "connect", cause }),
    });
    const next = { generation: connection.generation, handle, reads: makeLiveMacReads() };
    yield* Ref.set(readerRef, next);
    return next;
  }).pipe(connecting.withPermit);

  const reader = client.pipe(
    Effect.map((current) => current && narrowReader(current.handle, current.reads)),
    Effect.catch((error) =>
      Effect.logWarning("Could not connect to the Cua Driver for reading.", error).pipe(
        Effect.as(undefined),
      ),
    ),
    Effect.withSpan("desktop.computerUse.reader"),
  );

  // The actor's keys and launch rules are the Mac's, so no other platform gets one.
  const actor: Effect.Effect<LiveActor | undefined> =
    environment.platform !== "darwin"
      ? Effect.undefined
      : client.pipe(
          Effect.map(
            (current) =>
              current &&
              makeLiveMacActor(narrowActor(current.handle), {
                sdk: driver,
                reads: current.reads,
              }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Could not connect to the Cua Driver for acting.", error).pipe(
              Effect.as(undefined),
            ),
          ),
          Effect.withSpan("desktop.computerUse.actor"),
        );

  return DesktopComputerUse.of({
    acquire,
    getState,
    requestPermissions,
    currentMcpConfiguration,
    reader,
    actor,
  });
});

export const layer = Layer.effect(DesktopComputerUse, make);

export const layerTest = (input?: {
  readonly state?: Partial<Omit<DesktopComputerUseState, "enabled">>;
  readonly onRequestPermissions?: Effect.Effect<void>;
  readonly mcpConfiguration?: DesktopMcpServerConfiguration;
  readonly reader?: ComputerUseReader;
  readonly actor?: LiveActor;
}) =>
  Layer.succeed(
    DesktopComputerUse,
    DesktopComputerUse.of({
      acquire: Effect.void,
      getState: Effect.fn("DesktopComputerUse.getState")((enabled) =>
        Effect.succeed({
          enabled,
          available: input?.state?.available ?? true,
          running: input?.state?.running ?? false,
          accessibilityPermission: input?.state?.accessibilityPermission ?? null,
          screenRecordingPermission: input?.state?.screenRecordingPermission ?? null,
        }),
      ),
      requestPermissions: (input?.onRequestPermissions ?? Effect.void).pipe(Effect.as(null)),
      currentMcpConfiguration: Effect.succeed(input?.mcpConfiguration),
      reader: Effect.succeed(input?.reader),
      actor: Effect.succeed(input?.actor),
    }),
  );
