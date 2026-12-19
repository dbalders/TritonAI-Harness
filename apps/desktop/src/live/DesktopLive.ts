// @effect-diagnostics globalTimers:off -- The session's timers are plain Electron-side callbacks outside any Effect fiber.
import type {
  DesktopLiveLocateResult,
  DesktopLiveShown,
  DesktopLiveState,
  LiveAnswer,
} from "@t3tools/contracts";
import { isFeatureAvailable, resolveFeatureEnvironment } from "@t3tools/shared/features";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopComputerUse from "../computerUse/DesktopComputerUse.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { getDesktopUrl } from "../electron/ElectronProtocol.ts";
import { LIVE_STATE_CHANNEL } from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { makeLiveBar } from "./LiveBar.ts";
import { liveCopy } from "./liveCopy.ts";
import type { Rect } from "./liveFrames.ts";
import { readDesktopApp, type LinuxApp } from "./liveLinux.ts";
import { makeLiveLinuxDesktop, type LinuxRun } from "./LiveLinuxDesktop.ts";
import { makeLiveOverlay } from "./LiveOverlay.ts";
import { makeLiveSession, resolveLiveAvailability } from "./liveSession.ts";

/** Turns Live on and off from anywhere. Control+Option+Space on a Mac keyboard. */
const LIVE_SHORTCUT = "Control+Alt+Space";

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-live");

/**
 * Points a person at a control in another app's window, and carries out a task there when
 * asked to. The session decides what a task may do; the platform's actor does it.
 */
export class DesktopLive extends Context.Service<
  DesktopLive,
  {
    /** Takes the global shortcut, in builds that have Live and where it is turned on. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    readonly getState: Effect.Effect<DesktopLiveState>;
    /** The switch in Settings > Labs. Off gives the shortcut back and closes Live. */
    readonly setEnabled: (
      enabled: boolean,
    ) => Effect.Effect<DesktopLiveState, DesktopAppSettings.DesktopSettingsWriteError>;
    readonly locate: (command: string) => Effect.Effect<DesktopLiveLocateResult>;
    readonly resolve: (
      requestId: string,
      answer: LiveAnswer,
    ) => Effect.Effect<DesktopLiveLocateResult>;
    readonly act: (command: string) => Effect.Effect<DesktopLiveLocateResult>;
    readonly confirm: (requestId: string, allow: boolean) => Effect.Effect<DesktopLiveLocateResult>;
    readonly choose: (number: number) => Effect.Effect<DesktopLiveShown>;
    readonly clear: Effect.Effect<void>;
    readonly close: Effect.Effect<void>;
  }
>()("@t3tools/desktop/live/DesktopLive") {}

const toRectangle = (rect: Rect): Electron.Rectangle => ({
  x: Math.round(rect.x),
  y: Math.round(rect.y),
  width: Math.max(1, Math.round(rect.width)),
  height: Math.max(1, Math.round(rect.height)),
});

/** A window class is used as a file name, so it may only look like one. */
const DESKTOP_ENTRY_CLASS = /^[\w.-]{1,200}$/;

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostEnvironment = yield* HostProcess.Environment;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const computerUse = yield* DesktopComputerUse.DesktopComputerUse;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);
  const runSync = Effect.runSyncWith(context);
  const inThisBuild = isFeatureAvailable(
    "live",
    resolveFeatureEnvironment({
      version: environment.appVersion,
      development: environment.isDevelopment,
    }),
  );

  // Auxiliary, so neither window is ever taken for the main window.
  const createWindow = (options: Electron.BrowserWindowConstructorOptions) =>
    runSync(electronWindow.create(options, { auxiliary: true }));

  const run: LinuxRun = (command, args, timeoutMs) =>
    runPromise(
      spawner
        .string(
          ChildProcess.make(command, [...args], {
            stdin: "ignore",
            stderr: "ignore",
            // Releasing a timed-out helper otherwise waits on SIGTERM indefinitely.
            forceKillAfter: "1 second",
          }),
        )
        .pipe(
          Effect.timeout(Duration.millis(timeoutMs)),
          Effect.orElseSucceed(() => undefined),
        ),
    );
  const applicationDirectories = [
    hostEnvironment.XDG_DATA_HOME?.trim() ||
      environment.path.join(environment.homeDirectory, ".local", "share"),
    ...(hostEnvironment.XDG_DATA_DIRS?.trim() || "/usr/local/share:/usr/share").split(":"),
  ]
    .filter((directory) => directory.length > 0)
    .map((directory) => environment.path.join(directory, "applications"));
  const readDesktopEntry = (windowClass: string) =>
    runPromise(
      DESKTOP_ENTRY_CLASS.test(windowClass)
        ? Effect.firstSuccessOf(
            applicationDirectories.map((directory) =>
              fileSystem.readFileString(environment.path.join(directory, `${windowClass}.desktop`)),
            ),
          ).pipe(Effect.orElseSucceed(() => undefined))
        : Effect.undefined,
    );
  // Every app a menu would list. A user's own entry replaces the system's entry of that name.
  const listApps = () =>
    runPromise(
      Effect.forEach(applicationDirectories, (directory) =>
        fileSystem.readDirectory(directory).pipe(
          Effect.orElseSucceed((): Array<string> => []),
          Effect.flatMap((files) =>
            Effect.forEach(
              files.filter((file) => file.endsWith(".desktop")),
              (file) =>
                fileSystem.readFileString(environment.path.join(directory, file)).pipe(
                  Effect.map((contents) => ({ file, app: readDesktopApp(file, contents) })),
                  Effect.orElseSucceed(() => ({ file, app: undefined })),
                ),
              { concurrency: 16 },
            ),
          ),
        ),
      ).pipe(
        Effect.map((directories) => {
          const seen = new Set<string>();
          const apps: Array<LinuxApp> = [];
          for (const { file, app } of directories.flat()) {
            if (seen.has(file)) continue;
            seen.add(file);
            if (app !== undefined) apps.push(app);
          }
          return apps;
        }),
      ),
    );
  // The Linux preview: a development build inside a Hyprland session. Nightly and stable
  // builds, and every other Linux desktop, never reach it.
  const linux =
    inThisBuild &&
    environment.platform === "linux" &&
    environment.isDevelopment &&
    (hostEnvironment.HYPRLAND_INSTANCE_SIGNATURE ?? "").trim().length > 0
      ? makeLiveLinuxDesktop({
          run,
          ownPid: process.pid,
          readDesktopEntry,
          listApps,
          readProcessName: (pid) =>
            runPromise(
              fileSystem
                .readFileString(`/proc/${pid}/comm`)
                .pipe(Effect.orElseSucceed(() => undefined)),
            ),
          now: () => performance.now(),
          wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        })
      : undefined;

  const overlay = makeLiveOverlay(environment.platform, createWindow, linux?.placement);
  const bar = makeLiveBar({
    platform: environment.platform,
    applicationUrl: getDesktopUrl(environment.isDevelopment, environment.appVersion),
    preloadPath: environment.preloadPath,
    create: createWindow,
    onClosed: () => session.close(),
    placement: linux?.placement,
  });

  const availability = Effect.gen(function* () {
    const settings = yield* appSettings.get;
    if (linux !== undefined) {
      const preview = yield* Effect.promise(() => linux.probe());
      return resolveLiveAvailability({
        inThisBuild,
        enabled: settings.liveEnabled,
        platform: environment.platform,
        computerUseEnabled: false,
        driver: undefined,
        linux: { development: environment.isDevelopment, ...preview },
      });
    }
    const driver = settings.computerUseEnabled
      ? yield* computerUse.getState(true).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    return resolveLiveAvailability({
      inThisBuild,
      enabled: settings.liveEnabled,
      platform: environment.platform,
      computerUseEnabled: settings.computerUseEnabled,
      driver,
    });
  });

  // The session does not know about the switch, so every state that leaves here says it.
  const withEnabled = (state: DesktopLiveState) =>
    appSettings.get.pipe(
      Effect.map((settings): DesktopLiveState => ({ ...state, enabled: settings.liveEnabled })),
    );

  const session = makeLiveSession({
    platform:
      environment.platform === "darwin"
        ? "macos"
        : environment.platform === "win32"
          ? "windows"
          : "linux",
    ownPid: process.pid,
    shortcut: LIVE_SHORTCUT,
    availability: () => runPromise(availability),
    driver: () =>
      linux === undefined ? runPromise(computerUse.reader) : Promise.resolve(linux.reader),
    actor: () =>
      linux === undefined ? runPromise(computerUse.actor) : Promise.resolve(linux.actor),
    scaleFactor: (window) => Electron.screen.getDisplayMatching(toRectangle(window)).scaleFactor,
    // macOS reports windows and controls in the points Electron uses. Windows reports
    // physical pixels, which Electron converts per display.
    toScreen: (rect) =>
      environment.platform === "win32"
        ? Electron.screen.screenToDipRect(null, toRectangle(rect))
        : rect,
    overlay: {
      show: (drawing) => {
        const barAt = bar.bounds();
        overlay.show(barAt === undefined ? drawing : { ...drawing, avoid: [barAt] });
      },
      clear: overlay.clear,
    },
    bar,
    now: () => performance.now(),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    schedule: (run, afterMs) => {
      const timer = setTimeout(run, afterMs);
      return () => clearTimeout(timer);
    },
    copy: liveCopy,
    onState: (state) =>
      void runFork(
        withEnabled(state).pipe(
          Effect.flatMap((full) => electronWindow.sendAll(LIVE_STATE_CHANNEL, full)),
        ),
      ),
    log: (message, detail) => void runFork(logInfo(message, detail)),
  });

  const ownsWindow = (window: Electron.BrowserWindow) => bar.owns(window) || overlay.owns(window);
  // Outside macOS the app quits when its last window closes, and Live's hidden windows
  // would keep it alive after the person closed everything they can see.
  const closeWithLastWindow = () => {
    if (environment.platform === "darwin") return;
    if (Electron.BrowserWindow.getAllWindows().some((window) => !ownsWindow(window))) return;
    session.close();
    bar.destroy();
    overlay.destroy();
  };
  // The app's permission handler arrives with the main window, and until then Electron
  // grants whatever a page asks. So the bar is loaded only after another window has.
  let warmPending = false;
  const warmOnce = () => {
    if (!warmPending) return;
    warmPending = false;
    bar.warm();
  };
  const watchWindow = (window: Electron.BrowserWindow) => {
    if (ownsWindow(window)) return;
    window.once("closed", closeWithLastWindow);
    window.webContents.once("did-finish-load", warmOnce);
  };
  const onWindowCreated = (_event: Electron.Event, window: Electron.BrowserWindow) =>
    // The window is not yet known to the bar or overlay that is creating it.
    queueMicrotask(() => watchWindow(window));

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      Electron.app.off("browser-window-created", onWindowCreated);
      session.close();
      bar.destroy();
      overlay.destroy();
    }),
  );

  if (linux !== undefined)
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => linux.retire()).pipe(Effect.timeout("2 seconds"), Effect.ignore),
    );

  // The shortcut is taken from every other app, so Live holds it only while turned on.
  let shortcutHeld = false;
  const holdShortcut = () => {
    if (shortcutHeld) return true;
    try {
      shortcutHeld = Electron.globalShortcut.register(LIVE_SHORTCUT, () => void session.toggle());
    } catch {
      shortcutHeld = false;
    }
    return shortcutHeld;
  };
  const dropShortcut = () => {
    if (!shortcutHeld) return;
    Electron.globalShortcut.unregister(LIVE_SHORTCUT);
    shortcutHeld = false;
  };

  const turnOn = Effect.gen(function* () {
    const held = yield* Effect.sync(holdShortcut);
    yield* held
      ? logInfo("Live shortcut registered", { shortcut: LIVE_SHORTCUT })
      : logWarning("Live shortcut could not be registered; another app may hold it", {
          shortcut: LIVE_SHORTCUT,
        });
    // The bar is the whole web app in a second renderer. People who cannot use Live never
    // pay for it; for the others the first press finds it loaded. Nothing waits for it.
    yield* Effect.sync(
      () =>
        void runFork(
          availability.pipe(
            Effect.map(({ available }) => {
              if (!available) return;
              warmPending = true;
              // A window that has already loaded will not say so again.
              const loaded = Electron.BrowserWindow.getAllWindows().some(
                (window) =>
                  !ownsWindow(window) &&
                  window.webContents.getURL() !== "" &&
                  !window.webContents.isLoading(),
              );
              if (loaded) warmOnce();
            }),
          ),
        ),
    );
  });

  const getState = Effect.promise(() => session.state()).pipe(Effect.flatMap(withEnabled));

  const setEnabled = Effect.fn("DesktopLive.setEnabled")(function* (enabled: boolean) {
    if (inThisBuild) {
      yield* appSettings.setLiveEnabled(enabled);
      if (enabled) yield* turnOn;
      else
        yield* Effect.sync(() => {
          dropShortcut();
          session.close();
        });
    }
    const state = yield* getState;
    yield* electronWindow.sendAll(LIVE_STATE_CHANNEL, state);
    return state;
  });

  const start = Effect.gen(function* () {
    if (!inThisBuild) return;
    yield* Effect.sync(() => {
      for (const window of Electron.BrowserWindow.getAllWindows()) watchWindow(window);
      Electron.app.on("browser-window-created", onWindowCreated);
    });
    if (linux !== undefined) {
      const retire = () => {
        session.close();
        bar.destroy();
        overlay.destroy();
        return linux.retire().catch(() => undefined);
      };
      const onSignal = () => void retire();
      // Quit can outrun this layer's own finalizers. This scope is one the quit waits for.
      yield* Effect.addFinalizer(() =>
        Effect.promise(retire).pipe(Effect.timeout("2 seconds"), Effect.ignore),
      );
      // A stopped development app is killed before that scope's turn, so the signal counts too.
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGTERM", onSignal);
          process.on("SIGINT", onSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGTERM", onSignal);
            process.off("SIGINT", onSignal);
          }),
      );
    }
    yield* Effect.addFinalizer(() => Effect.sync(dropShortcut));
    if ((yield* appSettings.get).liveEnabled) yield* turnOn;
  }).pipe(Effect.withSpan("desktop.live.start"));

  return DesktopLive.of({
    start,
    getState,
    setEnabled,
    locate: Effect.fn("DesktopLive.locate")((command) =>
      Effect.promise(() => session.locate(command)),
    ),
    resolve: Effect.fn("DesktopLive.resolve")((requestId, answer) =>
      Effect.promise(() => session.resolve(requestId, answer)),
    ),
    act: Effect.fn("DesktopLive.act")((command) => Effect.promise(() => session.act(command))),
    confirm: Effect.fn("DesktopLive.confirm")((requestId, allow) =>
      Effect.promise(() => session.confirm(requestId, allow)),
    ),
    choose: Effect.fn("DesktopLive.choose")((number) =>
      Effect.promise(() => session.choose(number)),
    ),
    clear: Effect.sync(() => session.clear()),
    close: Effect.sync(() => session.close()),
  });
});

export const layer = Layer.effect(DesktopLive, make);
