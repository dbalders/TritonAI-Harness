import type { ComputerUseReader } from "../computerUse/DesktopComputerUse.ts";
import { isBlockedAppName } from "./liveAct.ts";
import type { LiveActor, LiveActorElement, LiveActorWindow } from "./liveActor.ts";
import type { Rect } from "./liveFrames.ts";
import {
  addressOf,
  clientRect,
  desktopEntryName,
  findLinuxApp,
  findOwnWindow,
  helperRefs,
  linuxBarRect,
  linuxDisableRule,
  linuxFocusCommand,
  linuxKeyArguments,
  linuxLaunchCommand,
  linuxMoveCommands,
  linuxPlacementRule,
  linuxRaiseCommand,
  monitorFor,
  readHelperOutput,
  readHyprClients,
  readHyprMonitors,
  sameRect,
  toLinuxMonitor,
  linuxTypeArguments,
  toWindowInfos,
  isTerminalProcess,
  toWindowState,
  type LinuxApp,
  type LinuxPlacement,
} from "./liveLinux.ts";
import { LIVE_ATSPI_HELPER } from "./liveLinuxHelper.ts";

/** Runs a program and gives back what it printed, or undefined when it failed or overran. */
export type LinuxRun = (
  command: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
) => Promise<string | undefined>;

const HYPRCTL_TIMEOUT_MS = 1_500;
const PROBE_TIMEOUT_MS = 3_000;
/** How long one answer about the accessibility bus is trusted. */
const PROBE_LIFETIME_MS = 60_000;
/**
 * AT-SPI answers one control at a time, so a window costs hundreds of round trips. The
 * walk gets this long at least; the helper is killed a little after its own deadline.
 */
const WALK_FLOOR_MS = 2_500;
const WALK_GRACE_MS = 2_000;
/** A window Hyprland has just been asked to show is listed a moment later. */
const SETTLE_ATTEMPTS = 6;
const SETTLE_WAIT_MS = 40;
const KINDS: ReadonlyArray<LinuxPlacement["kind"]> = ["bar", "overlay"];
const ACT_TIMEOUT_MS = 4_000;
/** Long enough for 500 characters at the pace `wtype` types them. */
const KEYS_TIMEOUT_MS = 6_000;
/** A window that was just given the keyboard, and a field that was, need a moment to have it. */
const FOCUS_SETTLE_MS = 150;
const KEYS_SETTLE_MS = 120;
const APPS_LIFETIME_MS = 60_000;
/** The windows whose newest read is remembered, so a control in one can be pressed. */
const READS_KEPT = 8;
/** Processes whose kind is remembered before the list starts again. */
const KNOWN_PROCESSES = 256;

export type LiveLinuxPlacement = {
  /** Before the window is shown: tells Hyprland where it goes. Resolves with that place. */
  readonly prepare: (
    kind: LinuxPlacement["kind"],
    title: string,
    near: Rect | undefined,
    size: { readonly width: number; readonly height: number } | undefined,
  ) => Promise<Rect | undefined>;
  /** After the window is shown: where it really is, corrected when the rule missed. */
  readonly settle: (
    kind: LinuxPlacement["kind"],
    title: string,
    wanted: Rect,
  ) => Promise<Rect | undefined>;
  /**
   * Before one of Live's windows is hidden: when it holds the keyboard, the window on
   * screen that held it before. Hyprland's own next choice may be a different one.
   */
  readonly returnFocusFrom: (title: string) => Promise<bigint | undefined>;
  /** After the window is hidden: turns its rule off, so none is live while Live is closed. */
  readonly release: (kind: LinuxPlacement["kind"]) => Promise<void>;
  /** Gives the keyboard back to another app's window. */
  readonly focus: (windowId: bigint) => Promise<void>;
  /** Gives the keyboard to one of Live's own windows. */
  readonly focusOwn: (title: string) => Promise<void>;
};

/**
 * Live on Hyprland: the two read calls the session needs, answered by `hyprctl` and the
 * accessibility helper, the placement of Live's own two windows, and the actor that presses
 * and types in another app. The session decides what may be done; this only does it.
 */
export function makeLiveLinuxDesktop(input: {
  readonly run: LinuxRun;
  readonly ownPid: number;
  /** The contents of the desktop entry for a window class, when there is one. */
  readonly readDesktopEntry: (windowClass: string) => Promise<string | undefined>;
  /** The apps a person can start by name. */
  readonly listApps: () => Promise<ReadonlyArray<LinuxApp>>;
  /** The name of a running process, when it can be read. */
  readonly readProcessName?: (pid: number) => Promise<string | undefined>;
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
}) {
  const { run } = input;
  const names = new Map<string, string | undefined>();
  let probed: { readonly at: number; readonly accessibility: boolean } | undefined;
  const placed = new Set<LinuxPlacement["kind"]>();
  let cleaned = false;
  let ownClass: string | undefined;
  /** By window: where each control of its newest read lives on the accessibility bus. */
  const reads = new Map<string, ReadonlyMap<number, readonly [string, string]>>();
  const readKey = (window: LiveActorWindow) => `${window.pid}:${window.windowId}`;
  let apps: { readonly at: number; readonly list: ReadonlyArray<LinuxApp> } | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  /** Rule changes reach Hyprland in the order they were asked for. */
  const inOrder = <A>(task: () => Promise<A>): Promise<A> => {
    const next = queue.then(task);
    queue = next.catch(() => undefined);
    return next;
  };

  const hyprctl = (...args: ReadonlyArray<string>) => run("hyprctl", args, HYPRCTL_TIMEOUT_MS);
  const evaluate = async (lua: string) => (await hyprctl("eval", lua))?.trim() === "ok";
  const readMonitors = async () => readHyprMonitors((await hyprctl("-j", "monitors")) ?? "");
  const readClients = async () => readHyprClients((await hyprctl("-j", "clients")) ?? "");
  const helper = (request: Record<string, unknown>, timeoutMs: number) =>
    run("python3", ["-I", "-c", LIVE_ATSPI_HELPER, JSON.stringify(request)], timeoutMs).then(
      (printed) => (printed === undefined ? undefined : readHelperOutput(printed)),
    );

  /** By process: whether it is a terminal. Asked once for each. */
  const terminals = new Map<number, boolean>();
  const terminalFor = async (pid: number) => {
    if (terminals.has(pid) || input.readProcessName === undefined) return;
    if (terminals.size >= KNOWN_PROCESSES) terminals.clear();
    const name = await input.readProcessName(pid).catch(() => undefined);
    terminals.set(pid, name !== undefined && isTerminalProcess(name));
  };

  const nameFor = async (windowClass: string) => {
    if (names.has(windowClass)) return;
    const entry = await input.readDesktopEntry(windowClass).catch(() => undefined);
    names.set(windowClass, entry === undefined ? undefined : desktopEntryName(entry));
  };

  const desktop = async () => {
    const [clients, monitors] = await Promise.all([readClients(), readMonitors()]);
    if (clients === undefined || monitors === undefined)
      throw new Error("Hyprland did not list its windows.");
    await Promise.all([
      ...[...new Set(clients.map((client) => client.class))].map(nameFor),
      ...[...new Set(clients.map((client) => client.pid))].map(terminalFor),
    ]);
    return {
      windows: toWindowInfos(
        clients,
        monitors,
        (windowClass) => names.get(windowClass),
        new Set([...terminals].flatMap(([pid, terminal]) => (terminal ? [pid] : []))),
      ),
      monitors: monitors.map(toLinuxMonitor),
    };
  };
  const windows = async () => (await desktop()).windows;

  const reader: ComputerUseReader = {
    listWindows: async (request) => ({
      windows: (await windows()).filter(
        (window) =>
          (request.pid === undefined || window.pid === request.pid) &&
          (request.onScreenOnly !== true || window.isOnScreen),
      ),
    }),
    getWindowState: async (request) => {
      const { windows: open, monitors } = await desktop();
      const window = open.find(
        (candidate) => candidate.windowId === request.windowId && candidate.pid === request.pid,
      );
      if (window === undefined) throw new Error("The window is no longer open.");
      const timeoutMs = Math.max(WALK_FLOOR_MS, request.timeoutMs ?? 0);
      const output = await helper(
        {
          mode: "read",
          pid: request.pid,
          title: window.title,
          maxElements: request.maxElements ?? 2_000,
          timeoutMs,
        },
        timeoutMs + WALK_GRACE_MS,
      );
      if (output === undefined || !output.ok)
        throw new Error("The accessibility helper did not answer.");
      const key = readKey(request);
      reads.delete(key);
      reads.set(key, helperRefs(output));
      const oldest = reads.size > READS_KEPT ? reads.keys().next().value : undefined;
      if (oldest !== undefined) reads.delete(oldest);
      return toWindowState(output, {
        ...window,
        pid: request.pid,
        scale: monitorFor(monitors, window.bounds)?.scale,
      });
    },
  };

  const control = async (mode: "press" | "focus", element: LiveActorElement) => {
    const ref = reads.get(readKey(element))?.get(element.elementIndex);
    if (ref === undefined) throw new Error("The control is not in the newest read of its window.");
    const output = await helper({ mode, pid: element.pid, ref }, ACT_TIMEOUT_MS);
    if (output?.done !== true)
      throw new Error(`The control did not take it (${output?.why ?? "no answer"}).`);
  };
  const keyboardHolder = async () =>
    (await readClients())?.find((client) => client.focusHistoryID === 0)?.address;
  /**
   * Typed keys go to whichever window holds the keyboard. This gives it to `windowId`, runs
   * `task`, and gives it back to the window that had it, which is Live's bar.
   */
  const withKeyboard = async <A>(
    window: LiveActorWindow,
    task: (address: string) => Promise<A>,
  ): Promise<A> => {
    const address = addressOf(window.windowId);
    const clients = (await readClients()) ?? [];
    // Hyprland can give a closed window's address to a new one. The process settles it.
    if (clients.find((client) => client.address === address)?.pid !== window.pid)
      throw new Error("The window is no longer open.");
    const before = clients.find((client) => client.focusHistoryID === 0)?.address;
    if (before !== address) {
      await evaluate(linuxFocusCommand(address));
      await input.wait(FOCUS_SETTLE_MS);
    }
    try {
      if ((await keyboardHolder()) !== address)
        throw new Error("The window did not take the keyboard.");
      return await task(address);
    } finally {
      if (before !== undefined && before !== address) await evaluate(linuxFocusCommand(before));
    }
  };
  /** Typed keys land in whichever window holds the keyboard, so that is checked each time. */
  const sendKeys = async (address: string, args: ReadonlyArray<string>) => {
    if ((await keyboardHolder()) !== address)
      throw new Error("The window does not hold the keyboard.");
    if ((await run("wtype", args, KEYS_TIMEOUT_MS)) === undefined)
      throw new Error("The keys could not be sent.");
    await input.wait(KEYS_SETTLE_MS);
  };
  const installedApps = async () => {
    if (apps === undefined || input.now() - apps.at > APPS_LIFETIME_MS)
      apps = { at: input.now(), list: await input.listApps().catch(() => []) };
    return apps.list;
  };

  const actor: LiveActor = {
    press: (element) => control("press", element),
    type: (element, text, options) =>
      withKeyboard(element, async (address) => {
        await control("focus", element);
        await input.wait(KEYS_SETTLE_MS);
        for (const args of linuxTypeArguments(text, options)) await sendKeys(address, args);
      }),
    key: (window, key) =>
      withKeyboard(window, (address) => sendKeys(address, linuxKeyArguments(key))),
    scroll: (window, direction) =>
      withKeyboard(window, (address) =>
        sendKeys(address, linuxKeyArguments(direction === "up" ? "pageup" : "pagedown")),
      ),
    focusWindow: async (window) => {
      const address = addressOf(window.windowId);
      if ((await readClients())?.find((client) => client.address === address)?.pid !== window.pid)
        throw new Error("The window is no longer open.");
      if (!(await evaluate(linuxFocusCommand(address))))
        throw new Error("Hyprland did not bring the window forward.");
    },
    openApp: async (name, options) => {
      const app = findLinuxApp(await installedApps(), name);
      if (app === undefined) return undefined;
      // The name asked for was checked. This is the app it turned out to mean.
      if (isBlockedAppName(app.name) || isBlockedAppName(app.id)) return undefined;
      if (options?.stillWanted?.() === false) return undefined;
      if (!(await evaluate(linuxLaunchCommand(app))))
        throw new Error("Hyprland did not start the app.");
      return app.name;
    },
  };

  /** Whether Hyprland answers and the helper reaches the accessibility bus. */
  const probe = async () => {
    const hyprland = (await readMonitors()) !== undefined;
    if (!hyprland) return { hyprland, accessibility: false };
    if (probed === undefined || input.now() - probed.at > PROBE_LIFETIME_MS) {
      const output = await helper({ mode: "probe" }, PROBE_TIMEOUT_MS);
      probed = { at: input.now(), accessibility: output?.ok === true };
    }
    return { hyprland, accessibility: probed.accessibility };
  };

  /** A rule Hyprland could not be told about stays on the list, to be tried again. */
  const turnOff = async (kind: LinuxPlacement["kind"]) => {
    if (placed.has(kind) && (await evaluate(linuxDisableRule(kind)))) placed.delete(kind);
  };

  const placement: LiveLinuxPlacement = {
    prepare: (kind, title, near, size) =>
      inOrder(async () => {
        const [monitors, clients] = await Promise.all([readMonitors(), readClients()]);
        const monitor = monitorFor((monitors ?? []).map(toLinuxMonitor), near);
        if (monitor === undefined) return undefined;
        const at = size === undefined ? monitor.bounds : linuxBarRect(monitor, size);
        // A run that was killed with Live open could not turn its rules off.
        if (!cleaned) {
          cleaned = true;
          await Promise.all(
            KINDS.filter((other) => other !== kind).map((other) =>
              evaluate(linuxDisableRule(other)),
            ),
          );
        }
        ownClass ??= (clients ?? []).find(
          (client) => client.pid === input.ownPid && client.class !== "",
        )?.class;
        placed.add(kind);
        await evaluate(linuxPlacementRule({ kind, title, monitor, at, windowClass: ownClass }));
        return at;
      }),
    release: (kind) => inOrder(() => turnOff(kind)),
    settle: async (kind, title, wanted) => {
      for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
        const own = findOwnWindow((await readClients()) ?? [], input.ownPid, title);
        if (own === undefined) {
          await input.wait(SETTLE_WAIT_MS);
          continue;
        }
        const at = clientRect(own);
        const moved = sameRect(at, wanted)
          ? true
          : (await Promise.all(linuxMoveCommands(own.address, wanted).map(evaluate))).every(
              Boolean,
            );
        if (kind === "overlay") await evaluate(linuxRaiseCommand(own.address));
        if (sameRect(at, wanted)) return at;
        if (!moved) return at;
        const again = findOwnWindow((await readClients()) ?? [], input.ownPid, title);
        return again === undefined ? at : clientRect(again);
      }
      return undefined;
    },
    returnFocusFrom: async (title) => {
      const [clients, monitors] = await Promise.all([readClients(), readMonitors()]);
      if (clients === undefined || monitors === undefined) return undefined;
      const own = findOwnWindow(clients, input.ownPid, title);
      if (own === undefined || own.focusHistoryID !== 0) return undefined;
      const previous = clients.find((client) => client.focusHistoryID === 1);
      if (previous === undefined) return undefined;
      return toWindowInfos([previous], monitors).find((window) => window.isOnScreen)?.windowId;
    },
    focus: async (windowId) => {
      await evaluate(linuxFocusCommand(addressOf(windowId)));
    },
    focusOwn: async (title) => {
      const own = findOwnWindow((await readClients()) ?? [], input.ownPid, title);
      if (own !== undefined) await evaluate(linuxFocusCommand(own.address));
    },
  };

  /** Turns off the rules still on. Hyprland keeps them, inert, until its next reload. */
  const retire = () =>
    inOrder(async () => {
      await Promise.all([...placed].map(turnOff));
    });

  return { reader, actor, probe, placement, retire };
}

export type LiveLinuxDesktop = ReturnType<typeof makeLiveLinuxDesktop>;
