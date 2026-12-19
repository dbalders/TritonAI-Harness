import type { WindowElement, WindowInfo, WindowStateOutput } from "@trycua/cua-driver";
import type { LiveStepKey } from "@t3tools/contracts";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { Rect } from "./liveFrames.ts";

/**
 * Live's Linux preview: development builds on Hyprland. Hyprland says which windows are open
 * and where; the accessibility bus (AT-SPI) says which controls are in one of them. Nothing
 * here is used on macOS or Windows.
 */

const Pair = Schema.Tuple([Schema.Number, Schema.Number]);

const HyprClient = Schema.Struct({
  address: Schema.String,
  mapped: Schema.Boolean,
  hidden: Schema.Boolean,
  at: Pair,
  size: Pair,
  workspace: Schema.Struct({ id: Schema.Number }),
  class: Schema.String,
  title: Schema.String,
  pid: Schema.Number,
  focusHistoryID: Schema.Number,
});
export type HyprClient = typeof HyprClient.Type;

const HyprMonitor = Schema.Struct({
  name: Schema.String,
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  scale: Schema.Number,
  transform: Schema.Number,
  /** Space the bar and panels keep: left, top, right, bottom. */
  reserved: Schema.Array(Schema.Number),
  activeWorkspace: Schema.Struct({ id: Schema.Number }),
  specialWorkspace: Schema.Struct({ id: Schema.optionalKey(Schema.Number) }),
});
export type HyprMonitor = typeof HyprMonitor.Type;

const decodeClients = decodeJsonResult(Schema.Array(HyprClient));
const decodeMonitors = decodeJsonResult(Schema.Array(HyprMonitor));

/** Undefined when `hyprctl -j clients` printed something else, such as an error line. */
export const readHyprClients = (json: string): ReadonlyArray<HyprClient> | undefined =>
  Result.getOrUndefined(decodeClients(json));

export const readHyprMonitors = (json: string): ReadonlyArray<HyprMonitor> | undefined =>
  Result.getOrUndefined(decodeMonitors(json));

/** A monitor in the logical units Hyprland uses for window positions. */
export type LinuxMonitor = {
  readonly name: string;
  readonly bounds: Rect;
  readonly scale: number;
  /** The part panels leave free. */
  readonly workArea: Rect;
};

export const toLinuxMonitor = (monitor: HyprMonitor): LinuxMonitor => {
  const scale = monitor.scale > 0 ? monitor.scale : 1;
  // Odd transforms are the quarter turns, where the panel's width is the screen's height.
  const turned = monitor.transform % 2 === 1;
  const width = (turned ? monitor.height : monitor.width) / scale;
  const height = (turned ? monitor.width : monitor.height) / scale;
  const [left = 0, top = 0, right = 0, bottom = 0] = monitor.reserved;
  return {
    name: monitor.name,
    scale,
    bounds: { x: monitor.x, y: monitor.y, width, height },
    workArea: {
      x: monitor.x + left,
      y: monitor.y + top,
      width: Math.max(1, width - left - right),
      height: Math.max(1, height - top - bottom),
    },
  };
};

/** The monitor that holds the middle of `rect`, else the first one. */
export const monitorFor = (
  monitors: ReadonlyArray<LinuxMonitor>,
  rect: Rect | undefined,
): LinuxMonitor | undefined => {
  if (rect === undefined) return monitors[0];
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  return (
    monitors.find(
      ({ bounds }) =>
        x >= bounds.x &&
        x < bounds.x + bounds.width &&
        y >= bounds.y &&
        y < bounds.y + bounds.height,
    ) ?? monitors[0]
  );
};

/** Hyprland's window address ("0x55d0…") is the window id. It does not fit a number. */
export const windowIdOf = (address: string): bigint | undefined => {
  try {
    return BigInt(address.startsWith("0x") ? address : `0x${address}`);
  } catch {
    return undefined;
  }
};

export const addressOf = (windowId: bigint) => `0x${windowId.toString(16)}`;

/** "org.gnome.Papers" and "google-chrome" as a person would say them, when no app name is known. */
export const readableAppName = (windowClass: string) => {
  const trimmed = windowClass.trim();
  const last = /^[\w-]+(\.[\w-]+)+$/.test(trimmed) ? (trimmed.split(".").at(-1) ?? "") : trimmed;
  return last
    .split(/[-_\s]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
};

/** The app's name from its desktop entry: the first `Name=` under `[Desktop Entry]`. */
export const desktopEntryName = (contents: string): string | undefined => {
  let inEntry = false;
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) inEntry = trimmed === "[Desktop Entry]";
    else if (inEntry && trimmed.startsWith("Name=")) {
      const name = trimmed.slice("Name=".length).trim();
      return name.length > 0 ? name : undefined;
    }
  }
  return undefined;
};

/**
 * A terminal by the name of its process. A terminal can show any app name and title it is
 * given, so the name of the window says nothing: the process does.
 */
const TERMINAL_PROCESSES =
  /^(foot(client)?|alacritty|kitty|ghostty|wezterm(-gui)?|konsole|gnome-terminal\S*|kgx|ptyxis\S*|xterm|u?rxvtd?|st|tilix|terminator|guake|yakuake|tilda|rio|contour|cool-retro-term|blackbox|xfce4-terminal|lxterminal|mate-terminal|qterminal|sakura|terminology|warp\S*|tabby|hyper|havoc|wayst)$/i;

export const isTerminalProcess = (name: string) => TERMINAL_PROCESSES.test(name.trim());

/** Hyprland counts focus history from 0, the window used last. The driver's order runs the other way. */
const FOCUS_ORDER_TOP = 1_000_000;

/**
 * Hyprland's windows in the shape the driver reports them. A window counts as on screen when
 * it is mapped, not hidden, and on a workspace some monitor is showing.
 */
export const toWindowInfos = (
  clients: ReadonlyArray<HyprClient>,
  monitors: ReadonlyArray<HyprMonitor>,
  /** A recognisable name for a window class, when one is known. */
  appName: (windowClass: string) => string | undefined = () => undefined,
  /** The processes that are terminals. Their windows say so in the app name. */
  terminals: ReadonlySet<number> = new Set(),
): Array<WindowInfo> => {
  const showing = new Set(
    monitors.flatMap((monitor) => [
      monitor.activeWorkspace.id,
      ...(monitor.specialWorkspace.id === undefined ? [] : [monitor.specialWorkspace.id]),
    ]),
  );
  return clients.flatMap((client) => {
    const windowId = windowIdOf(client.address);
    if (windowId === undefined) return [];
    const name = appName(client.class) ?? readableAppName(client.class);
    return [
      {
        windowId,
        pid: client.pid,
        appName: terminals.has(client.pid) ? `${name} (terminal)` : name,
        title: client.title,
        bounds: { x: client.at[0], y: client.at[1], width: client.size[0], height: client.size[1] },
        isOnScreen: client.mapped && !client.hidden && showing.has(client.workspace.id),
        ...(client.focusHistoryID < 0
          ? {}
          : { zIndex: BigInt(Math.max(0, FOCUS_ORDER_TOP - client.focusHistoryID)) }),
      },
    ];
  });
};

const Box = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number]);

const HelperElement = Schema.Struct({
  index: Schema.Number,
  role: Schema.String,
  depth: Schema.Number,
  parent: Schema.optionalKey(Schema.Number),
  name: Schema.optionalKey(Schema.String),
  enabled: Schema.optionalKey(Schema.Boolean),
  selected: Schema.optionalKey(Schema.Boolean),
  password: Schema.optionalKey(Schema.Boolean),
  actions: Schema.optionalKey(Schema.Array(Schema.String)),
  /** x, y, width, height, measured from the window's top-left corner. */
  frame: Schema.optionalKey(Box),
  /** The control's address on the accessibility bus: who owns it, and its path there. */
  ref: Schema.optionalKey(Schema.Tuple([Schema.String, Schema.String])),
});

/** What the accessibility helper prints: one JSON object, then it exits. */
export const HelperOutput = Schema.Struct({
  ok: Schema.Boolean,
  /** Probe: how many apps are on the accessibility bus. */
  apps: Schema.optionalKey(Schema.Number),
  /** False when the app has no window on the accessibility bus. */
  found: Schema.optionalKey(Schema.Boolean),
  elements: Schema.optionalKey(Schema.Array(HelperElement)),
  truncated: Schema.optionalKey(Schema.Boolean),
  /** The window's own box, in the units the helper measured the controls in. */
  window: Schema.optionalKey(Box),
  /** Press and focus: whether the control took it, and a word for why not. */
  done: Schema.optionalKey(Schema.Boolean),
  why: Schema.optionalKey(Schema.String),
});
export type HelperOutput = typeof HelperOutput.Type;

/** Where each control of one read lives on the accessibility bus, by element index. */
export const helperRefs = (output: HelperOutput): ReadonlyMap<number, readonly [string, string]> =>
  new Map(
    (output.elements ?? []).flatMap((element) =>
      element.ref === undefined || element.password === true
        ? []
        : [[element.index, element.ref] as const],
    ),
  );

const decodeHelper = decodeJsonResult(HelperOutput);

export const readHelperOutput = (json: string): HelperOutput | undefined =>
  Result.getOrUndefined(decodeHelper(json));

/** Toolkits may measure in other units than Hyprland (X11 apps on a scaled display do). */
const SAME_SIZE = 0.02;
/** A page's own box may sit a little outside the window that shows it. */
const DOCUMENT_SLACK = 4;
const isDocument = (role: string) => /^document /.test(role);

/**
 * One helper read in the driver's shape. Frames arrive measured from the window's corner and
 * leave in Hyprland's desktop coordinates, the space `window.bounds` is in.
 */
export const toWindowState = (
  output: HelperOutput,
  window: { readonly pid: number; readonly windowId: bigint } & Pick<
    WindowInfo,
    "appName" | "title" | "bounds"
  > & {
      /** Device pixels per unit of `bounds` on the window's monitor. */
      readonly scale?: number | undefined;
    },
): WindowStateOutput => {
  const [, , measuredWidth = 0, measuredHeight = 0] = output.window ?? [];
  const ratio = (measured: number, actual: number) =>
    measured > 0 && actual > 0 && Math.abs(measured / actual - 1) > SAME_SIZE
      ? actual / measured
      : 1;
  const scaleX = ratio(measuredWidth, window.bounds.width);
  const scaleY = ratio(measuredHeight, window.bounds.height);
  const monitorScale = window.scale !== undefined && window.scale > 0 ? window.scale : 1;
  const fits = (frame: readonly [number, number, number, number], unit: number) =>
    frame[0] * unit * scaleX >= -DOCUMENT_SLACK &&
    frame[1] * unit * scaleY >= -DOCUMENT_SLACK &&
    (frame[0] + frame[2]) * unit * scaleX <= window.bounds.width + DOCUMENT_SLACK &&
    (frame[1] + frame[3]) * unit * scaleY <= window.bounds.height + DOCUMENT_SLACK;
  // Chromium measures a page in device pixels and its own toolbar in window units. A page
  // that cannot fit the window as given, and fits once divided by the monitor's scale, is
  // in device pixels, and so is everything inside it.
  const units = new Map<number, number>();
  const elements = (output.elements ?? []).map((element): WindowElement => {
    const password = element.password === true;
    const inherited = element.parent === undefined ? 1 : (units.get(element.parent) ?? 1);
    const unit =
      inherited === 1 &&
      monitorScale !== 1 &&
      element.frame !== undefined &&
      isDocument(element.role) &&
      !fits(element.frame, 1) &&
      fits(element.frame, 1 / monitorScale)
        ? 1 / monitorScale
        : inherited;
    units.set(element.index, unit);
    return {
      elementIndex: BigInt(element.index),
      role: element.role,
      depth: element.depth,
      ...(element.parent === undefined ? {} : { parentIndex: BigInt(element.parent) }),
      // A password field keeps no name, so nothing about it can be shown or sent.
      ...(password || element.name === undefined ? {} : { label: element.name }),
      ...(element.enabled === undefined ? {} : { enabled: element.enabled }),
      ...(element.selected === undefined ? {} : { selected: element.selected }),
      ...(password ? { isPassword: true } : {}),
      ...(password || element.actions === undefined ? {} : { actions: [...element.actions] }),
      ...(element.frame === undefined
        ? {}
        : {
            frame: {
              x: window.bounds.x + element.frame[0] * unit * scaleX,
              y: window.bounds.y + element.frame[1] * unit * scaleY,
              w: element.frame[2] * unit * scaleX,
              h: element.frame[3] * unit * scaleY,
            },
          }),
    };
  });
  return {
    pid: window.pid,
    windowId: window.windowId,
    appName: window.appName,
    windowTitle: window.title,
    treeFormat: "elements",
    elements,
    elementCount: BigInt(elements.length),
    ...(output.truncated === true ? { truncated: true } : {}),
    // Frames are already in window units, so no reading of them as pixels applies.
    screenshotScale: 1,
    images: [],
  };
};

/** What decides whether the Linux preview can run. */
export type LinuxPreview = {
  readonly development: boolean;
  /** `hyprctl` answered for the session this app runs in. */
  readonly hyprland: boolean;
  /** The helper reached the accessibility bus. */
  readonly accessibility: boolean;
};

/** Development builds on Hyprland only: Nightly and stable keep saying Live is for macOS. */
export const isLinuxPreview = (
  platform: NodeJS.Platform,
  preview: Pick<LinuxPreview, "development" | "hyprland"> | undefined,
) => platform === "linux" && preview?.development === true && preview.hyprland;

/** The windows Live itself puts on screen. Titles are how Hyprland tells them apart. */
export type LinuxPlacement =
  | {
      readonly kind: "bar";
      readonly title: string;
      readonly monitor: LinuxMonitor;
      readonly at: Rect;
      /** This app's own window class, so the rule can touch no other app's window. */
      readonly windowClass?: string | undefined;
    }
  | {
      readonly kind: "overlay";
      readonly title: string;
      readonly monitor: LinuxMonitor;
      readonly at: Rect;
      readonly windowClass?: string | undefined;
    };

const BAR_BOTTOM_MARGIN = 24;

/** Bottom centre of the monitor's work area. */
export const linuxBarRect = (
  monitor: LinuxMonitor,
  size: { readonly width: number; readonly height: number },
): Rect => ({
  x: Math.round(monitor.workArea.x + (monitor.workArea.width - size.width) / 2),
  y: Math.round(monitor.workArea.y + monitor.workArea.height - size.height - BAR_BOTTOM_MARGIN),
  width: size.width,
  height: size.height,
});

const luaString = (text: string) =>
  `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;

/** A title or class as an exact Hyprland match. */
const exactly = (text: string) => `^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;

const matching = (placement: Pick<LinuxPlacement, "title" | "windowClass">) =>
  placement.windowClass === undefined || placement.windowClass === ""
    ? `match = { title = ${luaString(exactly(placement.title))} }`
    : `match = { title = ${luaString(exactly(placement.title))}, class = ${luaString(exactly(placement.windowClass))} }`;

const linuxRuleName = (kind: LinuxPlacement["kind"]) => `tritonai-live-${kind}`;

/**
 * The Hyprland rule that puts one of Live's own windows where it belongs the moment it
 * appears. Wayland ignores a position a client asks for, so the compositor has to be told.
 * Registering a name again replaces the rule, so each show can carry fresh numbers.
 */
export const linuxPlacementRule = (placement: LinuxPlacement) => {
  const { monitor, at } = placement;
  const overlay = placement.kind === "overlay";
  const fields = [
    `name = ${luaString(linuxRuleName(placement.kind))}`,
    matching(placement),
    "float = true",
    `monitor = ${luaString(monitor.name)}`,
    `move = { ${Math.round(at.x - monitor.bounds.x)}, ${Math.round(at.y - monitor.bounds.y)} }`,
    `size = { ${Math.round(at.width)}, ${Math.round(at.height)} }`,
    'suppress_event = "fullscreen maximize fullscreenoutput"',
    "border_size = 0",
    "rounding = 0",
    "no_shadow = true",
    "no_blur = true",
    "no_dim = true",
    "no_anim = true",
    'opacity = "1.0 override 1.0 override"',
    // The highlight must never take a click or the keyboard from the app under it.
    ...(overlay ? ["no_initial_focus = true", "no_focus = true"] : ["pin = true"]),
  ];
  // Omarchy's title bar plugin gives every floating window a bar. Where the plugin is not
  // loaded Hyprland refuses the rule, which is why it is separate and may fail.
  const bare = [
    `name = ${luaString(`${linuxRuleName(placement.kind)}-bare`)}`,
    matching(placement),
    '["hyprbars:no_bar"] = true',
  ];
  // A name that was turned off stays off until it is turned on again.
  return (
    `hl.window_rule({ ${fields.join(", ")} }):set_enabled(true); ` +
    `pcall(function() hl.window_rule({ ${bare.join(", ")} }):set_enabled(true) end)`
  );
};

const RETIRED = 'match = { title = "^tritonai-live-retired$" }';

/** Hyprland has no call that deletes a rule. A disabled rule does nothing until a reload drops it. */
export const linuxDisableRule = (kind: LinuxPlacement["kind"]) => {
  const name = linuxRuleName(kind);
  return (
    `hl.window_rule({ name = ${luaString(name)}, ${RETIRED} }):set_enabled(false); ` +
    `pcall(function() hl.window_rule({ name = ${luaString(`${name}-bare`)}, ${RETIRED}, ["hyprbars:no_bar"] = true }):set_enabled(false) end)`
  );
};

/** Moves a window Hyprland already shows, for when the rule put it somewhere else. */
export const linuxMoveCommands = (address: string, at: Rect): ReadonlyArray<string> => [
  `hl.dispatch(hl.dsp.window.resize({ window = ${luaString(`address:${address}`)}, x = ${Math.round(at.width)}, y = ${Math.round(at.height)} }))`,
  `hl.dispatch(hl.dsp.window.move({ window = ${luaString(`address:${address}`)}, x = ${Math.round(at.x)}, y = ${Math.round(at.y)} }))`,
];

export const linuxRaiseCommand = (address: string) =>
  `hl.dispatch(hl.dsp.window.alter_zorder({ window = ${luaString(`address:${address}`)}, mode = "top" }))`;

export const linuxFocusCommand = (address: string) =>
  `hl.dispatch(hl.dsp.focus({ window = ${luaString(`address:${address}`)} }))`;

/** One of this app's windows, by the title it was made with. */
export const findOwnWindow = (
  clients: ReadonlyArray<HyprClient>,
  ownPid: number,
  title: string,
): HyprClient | undefined =>
  clients.find((client) => client.pid === ownPid && client.title === title && client.mapped);

export const clientRect = (client: HyprClient): Rect => ({
  x: client.at[0],
  y: client.at[1],
  width: client.size[0],
  height: client.size[1],
});

const NEAR = 2;

export const sameRect = (left: Rect, right: Rect) =>
  Math.abs(left.x - right.x) <= NEAR &&
  Math.abs(left.y - right.y) <= NEAR &&
  Math.abs(left.width - right.width) <= NEAR &&
  Math.abs(left.height - right.height) <= NEAR;

type LinuxModifier = "ctrl" | "alt" | "shift";

/** Each key Live may press, as the keyboard symbol `wtype` sends and what is held with it. */
const LINUX_KEYS: Readonly<
  Record<LiveStepKey, { readonly key: string; readonly held?: ReadonlyArray<LinuxModifier> }>
> = {
  enter: { key: "Return" },
  escape: { key: "Escape" },
  tab: { key: "Tab" },
  "shift+tab": { key: "Tab", held: ["shift"] },
  space: { key: "space" },
  backspace: { key: "BackSpace" },
  up: { key: "Up" },
  down: { key: "Down" },
  left: { key: "Left" },
  right: { key: "Right" },
  pageup: { key: "Prior" },
  pagedown: { key: "Next" },
  home: { key: "Home" },
  end: { key: "End" },
  back: { key: "Left", held: ["alt"] },
  forward: { key: "Right", held: ["alt"] },
  find: { key: "f", held: ["ctrl"] },
  reload: { key: "r", held: ["ctrl"] },
  selectall: { key: "a", held: ["ctrl"] },
  undo: { key: "z", held: ["ctrl"] },
  zoomin: { key: "plus", held: ["ctrl"] },
  zoomout: { key: "minus", held: ["ctrl"] },
};

/** The `wtype` arguments that press one key, with its modifiers held and let go around it. */
export const linuxKeyArguments = (key: LiveStepKey): ReadonlyArray<string> => {
  const { key: symbol, held = [] } = LINUX_KEYS[key];
  return [
    ...held.flatMap((modifier) => ["-M", modifier]),
    "-k",
    symbol,
    ...held.toReversed().flatMap((modifier) => ["-m", modifier]),
  ];
};

/** A short pause between characters, so an app that handles each key keeps up. */
const TYPE_DELAY_MS = 4;

/**
 * The `wtype` runs that replace a focused field's text. The text follows `--`, so words
 * that begin with a dash are typed and never read as options.
 */
export const linuxTypeArguments = (
  text: string,
  options: { readonly submit: boolean },
): ReadonlyArray<ReadonlyArray<string>> => [
  linuxKeyArguments("selectall"),
  text.length === 0 ? linuxKeyArguments("backspace") : ["-d", String(TYPE_DELAY_MS), "--", text],
  ...(options.submit ? [linuxKeyArguments("enter")] : []),
];

/** An app a person can start, from one desktop entry. */
export type LinuxApp = { readonly id: string; readonly name: string };

/** A desktop entry's file name without its ending. It becomes a word on a command line. */
const DESKTOP_ID = /^[A-Za-z0-9_][\w.-]{0,199}$/;

/**
 * Reads one desktop entry. Undefined unless it is an app with a name that menus would list:
 * settings panels and helper entries are hidden from menus, and are not started by name here.
 */
export const readDesktopApp = (fileName: string, contents: string): LinuxApp | undefined => {
  const id = fileName.endsWith(".desktop") ? fileName.slice(0, -".desktop".length) : "";
  if (!DESKTOP_ID.test(id)) return undefined;
  const fields = new Map<string, string>();
  let inEntry = false;
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) inEntry = trimmed === "[Desktop Entry]";
    else if (inEntry) {
      const at = trimmed.indexOf("=");
      if (at > 0 && !fields.has(trimmed.slice(0, at).trim()))
        fields.set(trimmed.slice(0, at).trim(), trimmed.slice(at + 1).trim());
    }
  }
  const name = fields.get("Name") ?? "";
  if (name.length === 0 || fields.get("Type") !== "Application") return undefined;
  if (fields.get("NoDisplay") === "true" || fields.get("Hidden") === "true") return undefined;
  // An entry that runs in a terminal would open one, and Live does not act in terminals.
  if (fields.get("Terminal") === "true" || (fields.get("Exec") ?? "").length === 0)
    return undefined;
  // A terminal says so in its categories, whatever it is called.
  if ((fields.get("Categories") ?? "").split(";").includes("TerminalEmulator")) return undefined;
  return { id, name };
};

const appWords = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0 && word !== "the" && word !== "app");

/**
 * The installed app a spoken name means: the same name, else the shortest name that holds
 * every word said ("calculator" finds "GNOME Calculator"). Undefined when none does.
 */
export const findLinuxApp = (
  apps: ReadonlyArray<LinuxApp>,
  wanted: string,
): LinuxApp | undefined => {
  const said = appWords(wanted);
  if (said.length === 0) return undefined;
  const exact = apps.find((app) => appWords(app.name).join(" ") === said.join(" "));
  if (exact !== undefined) return exact;
  return apps
    .filter((app) => {
      const words = new Set([...appWords(app.name), ...appWords(app.id.split(".").at(-1) ?? "")]);
      return said.every((word) => words.has(word));
    })
    .toSorted(
      (left, right) => left.name.length - right.name.length || left.id.localeCompare(right.id),
    )[0];
};

/** Starts an installed app through its desktop entry. Hyprland is the parent, not this app. */
export const linuxLaunchCommand = (app: LinuxApp) =>
  `hl.dispatch(hl.dsp.exec_cmd(${luaString(`gtk-launch ${app.id}`)}))`;
