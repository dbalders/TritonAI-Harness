import { assert, describe, it } from "@effect/vitest";
import { LIVE_STEP_KEYS, type LiveStepKey } from "@t3tools/contracts";

import { chooseTargetWindow } from "./liveCapture.ts";
import { toScreenFrames } from "./liveFrames.ts";
import {
  addressOf,
  desktopEntryName,
  findLinuxApp,
  findOwnWindow,
  helperRefs,
  isLinuxPreview,
  linuxBarRect,
  linuxDisableRule,
  linuxKeyArguments,
  linuxLaunchCommand,
  linuxPlacementRule,
  linuxTypeArguments,
  monitorFor,
  readableAppName,
  readDesktopApp,
  readHelperOutput,
  readHyprClients,
  readHyprMonitors,
  toLinuxMonitor,
  toWindowInfos,
  isTerminalProcess,
  toWindowState,
  windowIdOf,
} from "./liveLinux.ts";
import { LIVE_ATSPI_HELPER } from "./liveLinuxHelper.ts";
import { makeLiveLinuxDesktop, type LinuxRun } from "./LiveLinuxDesktop.ts";

const OWN_PID = 4_242;

const client = (overrides: Record<string, unknown>) => ({
  address: "0x55d0aa10",
  mapped: true,
  hidden: false,
  at: [12, 38],
  size: [900, 600],
  workspace: { id: 1, name: "1" },
  floating: false,
  class: "org.gnome.Papers",
  title: "report.pdf",
  pid: 300,
  focusHistoryID: 0,
  xwayland: false,
  ...overrides,
});

const MONITORS = JSON.stringify([
  {
    id: 0,
    name: "eDP-1",
    x: 0,
    y: 0,
    width: 3072,
    height: 1920,
    scale: 2,
    transform: 0,
    reserved: [0, 26, 0, 0],
    activeWorkspace: { id: 1, name: "1" },
    specialWorkspace: { address: "", name: "" },
  },
]);

const clientsJson = (...clients: ReadonlyArray<Record<string, unknown>>) => JSON.stringify(clients);

const read = (clients: string, monitors = MONITORS) =>
  toWindowInfos(readHyprClients(clients) ?? [], readHyprMonitors(monitors) ?? []);

describe("Hyprland's window list", () => {
  it("becomes the driver's window list", () => {
    const [window] = read(clientsJson(client({})));
    assert.deepEqual(window, {
      windowId: 0x55d0aa10n,
      pid: 300,
      appName: "Papers",
      title: "report.pdf",
      bounds: { x: 12, y: 38, width: 900, height: 600 },
      isOnScreen: true,
      zIndex: 1_000_000n,
    });
  });

  it("puts the window used last in front", () => {
    const windows = read(
      clientsJson(
        client({ address: "0xa", pid: 1, focusHistoryID: 2 }),
        client({ address: "0xb", pid: OWN_PID, focusHistoryID: 0, class: "tritonai-harness-dev" }),
        client({ address: "0xc", pid: 3, focusHistoryID: 1, class: "google-chrome" }),
      ),
    );
    assert.deepEqual(chooseTargetWindow(windows, OWN_PID), {
      pid: 3,
      windowId: 0xcn,
      app: "Google Chrome",
      title: "report.pdf",
      bounds: { x: 12, y: 38, width: 900, height: 600 },
    });
  });

  it.each([
    ["on a workspace that is not showing", { workspace: { id: 9 } }],
    ["not mapped", { mapped: false }],
    ["hidden", { hidden: true }],
  ] as ReadonlyArray<readonly [string, Record<string, unknown>]>)(
    "never targets a window that is %s",
    (_name, overrides) => {
      const windows = read(clientsJson(client(overrides)));
      assert.strictEqual(windows[0]?.isOnScreen, false);
      assert.strictEqual(chooseTargetWindow(windows, OWN_PID), undefined);
    },
  );

  it("counts a special workspace that is showing as on screen", () => {
    const monitors = JSON.stringify([
      { ...JSON.parse(MONITORS)[0], specialWorkspace: { id: -98, name: "special:magic" } },
    ]);
    assert.strictEqual(
      read(clientsJson(client({ workspace: { id: -98 } })), monitors)[0]?.isOnScreen,
      true,
    );
  });

  it("gives a window that was never focused no place in the order", () => {
    assert.strictEqual(read(clientsJson(client({ focusHistoryID: -1 })))[0]?.zIndex, undefined);
  });

  it("reads nothing from output that is not a window list", () => {
    assert.strictEqual(readHyprClients("Couldn't connect to Hyprland"), undefined);
    assert.strictEqual(readHyprMonitors("[]")?.length, 0);
    assert.strictEqual(readHyprClients(JSON.stringify([{ address: "0x1" }])), undefined);
  });

  it("keeps a window address as an id and back", () => {
    assert.strictEqual(windowIdOf("0x55678549afc0"), 0x55678549afc0n);
    assert.strictEqual(addressOf(0x55678549afc0n), "0x55678549afc0");
    assert.strictEqual(windowIdOf("not an address"), undefined);
  });

  it.each([
    ["org.gnome.Papers", "Papers"],
    ["google-chrome", "Google Chrome"],
    ["folio", "Folio"],
    ["com.t3tools.T3Code", "T3Code"],
    ["", ""],
  ] as const)("calls %s %s", (windowClass, name) => {
    assert.strictEqual(readableAppName(windowClass), name);
  });

  it("prefers the name in the app's desktop entry", () => {
    const entry = "[Desktop Entry]\nType=Application\nName=Document Viewer\nName[de]=Dokumente\n";
    assert.strictEqual(desktopEntryName(entry), "Document Viewer");
    assert.strictEqual(desktopEntryName("[Desktop Action new]\nName=New Window\n"), undefined);
    const windows = toWindowInfos(
      readHyprClients(clientsJson(client({}))) ?? [],
      readHyprMonitors(MONITORS) ?? [],
      () => desktopEntryName(entry),
    );
    assert.strictEqual(windows[0]?.appName, "Document Viewer");
  });

  it("says so in the app name when the window's process is a terminal", () => {
    const windows = toWindowInfos(
      readHyprClients(
        clientsJson(
          client({ address: "0xa", pid: 11, class: "org.omarchy.btop", title: "btop" }),
          client({ address: "0xb", pid: 12 }),
        ),
      ) ?? [],
      readHyprMonitors(MONITORS) ?? [],
      () => undefined,
      new Set([11]),
    );
    assert.deepEqual(
      windows.map((window) => window.appName),
      ["Btop (terminal)", "Papers"],
    );
  });

  it.each([
    ["foot"],
    ["footclient"],
    ["alacritty"],
    ["kitty"],
    ["ghostty"],
    ["wezterm-gui"],
    ["gnome-terminal-"],
    ["konsole"],
    ["xterm"],
    ["urxvtd"],
    ["Ptyxis"],
    [" foot\n"],
  ] as const)("knows the process %s as a terminal", (name) => {
    assert.strictEqual(isTerminalProcess(name), true);
  });

  it.each([["chrome"], ["papers"], ["electron"], ["footnotes"], ["kittycat"], [""]] as const)(
    "does not take the process %s for a terminal",
    (name) => {
      assert.strictEqual(isTerminalProcess(name), false);
    },
  );
});

describe("Hyprland's monitors", () => {
  const monitors = (readHyprMonitors(MONITORS) ?? []).map(toLinuxMonitor);

  it("are measured in the units windows are placed in", () => {
    assert.deepEqual(monitors[0], {
      name: "eDP-1",
      scale: 2,
      bounds: { x: 0, y: 0, width: 1536, height: 960 },
      workArea: { x: 0, y: 26, width: 1536, height: 934 },
    });
  });

  it("swap their sides when turned a quarter", () => {
    const turned = toLinuxMonitor({ ...(readHyprMonitors(MONITORS) ?? [])[0]!, transform: 1 });
    assert.deepEqual(turned.bounds, { x: 0, y: 0, width: 960, height: 1536 });
  });

  it("are chosen by where the target window is", () => {
    const second = {
      ...monitors[0]!,
      name: "DP-1",
      bounds: { x: 1536, y: 0, width: 1920, height: 1080 },
    };
    const both = [monitors[0]!, second];
    assert.strictEqual(monitorFor(both, { x: 1600, y: 40, width: 800, height: 600 })?.name, "DP-1");
    assert.strictEqual(monitorFor(both, { x: 10, y: 40, width: 800, height: 600 })?.name, "eDP-1");
    assert.strictEqual(monitorFor(both, undefined)?.name, "eDP-1");
    assert.strictEqual(monitorFor([], undefined), undefined);
  });

  it("put the bar at the bottom centre, clear of panels", () => {
    assert.deepEqual(linuxBarRect(monitors[0]!, { width: 620, height: 208 }), {
      x: 458,
      y: 728,
      width: 620,
      height: 208,
    });
  });
});

describe("placing Live's own windows", () => {
  const monitor = toLinuxMonitor((readHyprMonitors(MONITORS) ?? [])[0]!);

  it("floats the highlight over the whole monitor where it can take no click or focus", () => {
    const rule = linuxPlacementRule({
      kind: "overlay",
      title: "TritonAI Harness Live highlight",
      monitor,
      at: monitor.bounds,
    });
    for (const part of [
      'name = "tritonai-live-overlay"',
      'match = { title = "^TritonAI Harness Live highlight$" }',
      "float = true",
      'monitor = "eDP-1"',
      "move = { 0, 0 }",
      "size = { 1536, 960 }",
      "no_focus = true",
      "no_initial_focus = true",
      "border_size = 0",
      "rounding = 0",
      "no_shadow = true",
      "no_blur = true",
      "no_dim = true",
      "no_anim = true",
    ])
      assert.include(rule, part);
    assert.notInclude(rule, "pin = true");
  });

  it("floats the bar where it can be typed into", () => {
    const rule = linuxPlacementRule({
      kind: "bar",
      title: "TritonAI Harness Live",
      monitor: { ...monitor, bounds: { ...monitor.bounds, x: 1536 } },
      at: { x: 1994, y: 728, width: 620, height: 208 },
    });
    assert.include(rule, 'match = { title = "^TritonAI Harness Live$" }');
    assert.include(rule, "move = { 458, 728 }");
    assert.notInclude(rule, "no_focus");
  });

  it("escapes a title before it reaches Hyprland", () => {
    const rule = linuxPlacementRule({
      kind: "bar",
      title: 'A "quoted" (title)',
      monitor,
      at: monitor.bounds,
    });
    assert.include(rule, 'match = { title = "^A \\"quoted\\" \\\\(title\\\\)$" }');
  });

  it("matches this app's own class when it is known, and turns the rule on", () => {
    const rule = linuxPlacementRule({
      kind: "bar",
      title: "TritonAI Harness Live",
      monitor,
      at: monitor.bounds,
      windowClass: "tritonai-harness-dev",
    });
    assert.include(
      rule,
      'match = { title = "^TritonAI Harness Live$", class = "^tritonai-harness-dev$" }',
    );
    assert.include(rule, ":set_enabled(true)");
  });

  it("turns a rule off by its name", () => {
    assert.include(linuxDisableRule("bar"), 'name = "tritonai-live-bar"');
    assert.include(linuxDisableRule("bar"), ":set_enabled(false)");
  });

  it("finds its own window by process and title only", () => {
    const clients =
      readHyprClients(
        clientsJson(
          client({ address: "0x1", pid: 300, title: "TritonAI Harness Live" }),
          client({ address: "0x2", pid: OWN_PID, title: "TritonAI Harness" }),
          client({ address: "0x3", pid: OWN_PID, title: "TritonAI Harness Live" }),
        ),
      ) ?? [];
    assert.strictEqual(findOwnWindow(clients, OWN_PID, "TritonAI Harness Live")?.address, "0x3");
    assert.strictEqual(findOwnWindow(clients, OWN_PID, "Something else"), undefined);
  });
});

const HELPER_READ = JSON.stringify({
  ok: true,
  found: true,
  app: "papers",
  truncated: false,
  window: [0, 0, 900, 600],
  elements: [
    {
      index: 0,
      role: "frame",
      depth: 0,
      enabled: true,
      name: "report.pdf",
      frame: [0, 0, 900, 600],
    },
    {
      index: 1,
      role: "toggle button",
      depth: 4,
      parent: 0,
      enabled: true,
      selected: true,
      name: "Toggle Sidebar",
      actions: ["click"],
      frame: [217, 0, 34, 34],
    },
    { index: 2, role: "button", depth: 4, parent: 0, enabled: false, name: "Zoom In" },
    {
      index: 3,
      role: "password text",
      depth: 4,
      parent: 0,
      enabled: true,
      password: true,
      frame: [40, 300, 200, 30],
    },
  ],
});

const WINDOW = {
  pid: 300,
  windowId: 0x55d0aa10n,
  appName: "Papers",
  title: "report.pdf",
  bounds: { x: 12, y: 38, width: 900, height: 600 },
};

describe("what the accessibility helper prints", () => {
  it("becomes the driver's window state, with frames on the desktop", () => {
    const output = readHelperOutput(HELPER_READ);
    assert.isDefined(output);
    const state = toWindowState(output!, WINDOW);
    assert.strictEqual(state.appName, "Papers");
    assert.strictEqual(state.windowTitle, "report.pdf");
    assert.strictEqual(state.truncated, undefined);
    assert.deepEqual(state.elements?.[1], {
      elementIndex: 1n,
      role: "toggle button",
      depth: 4,
      parentIndex: 0n,
      label: "Toggle Sidebar",
      enabled: true,
      selected: true,
      actions: ["click"],
      frame: { x: 229, y: 38, w: 34, h: 34 },
    });
    // No frame: the control exists but has no place on screen.
    assert.strictEqual(state.elements?.[2]?.frame, undefined);
    const placed = toScreenFrames(
      (state.elements ?? []).flatMap((element) => (element.frame ? [element.frame] : [])),
      WINDOW.bounds,
      state.screenshotScale ?? 2,
    );
    assert.strictEqual(placed.space, "desktop");
    assert.strictEqual(placed.fit, 1);
  });

  it("keeps nothing of a password field but that it is one", () => {
    const output = readHelperOutput(
      JSON.stringify({
        ok: true,
        elements: [
          {
            index: 0,
            role: "password text",
            depth: 1,
            password: true,
            name: "hunter2",
            actions: ["activate"],
          },
        ],
      }),
    );
    const [field] = toWindowState(output!, WINDOW).elements ?? [];
    assert.strictEqual(field?.isPassword, true);
    assert.strictEqual(field?.label, undefined);
    assert.strictEqual(field?.value, undefined);
    assert.strictEqual(field?.actions, undefined);
  });

  it("rescales frames a toolkit measured in other units than Hyprland", () => {
    const output = readHelperOutput(
      JSON.stringify({
        ok: true,
        window: [0, 0, 1800, 1200],
        elements: [{ index: 0, role: "button", depth: 1, name: "Save", frame: [200, 100, 80, 40] }],
      }),
    );
    assert.deepEqual(toWindowState(output!, WINDOW).elements?.[0]?.frame, {
      x: 112,
      y: 88,
      w: 40,
      h: 20,
    });
  });

  it("reads a Chromium page in device pixels and its toolbar in window units", () => {
    const output = readHelperOutput(
      JSON.stringify({
        ok: true,
        window: [0, 0, 900, 600],
        elements: [
          { index: 0, role: "frame", depth: 0, name: "Notes", frame: [0, 0, 900, 600] },
          {
            index: 1,
            role: "button",
            depth: 2,
            parent: 0,
            name: "Reload",
            frame: [78, 46, 34, 34],
          },
          {
            index: 2,
            role: "document web",
            depth: 2,
            parent: 0,
            name: "Notes",
            frame: [0, 174, 1800, 1026],
          },
          {
            index: 3,
            role: "landmark",
            depth: 3,
            parent: 2,
            name: "Sign in",
            frame: [40, 418, 691, 501],
          },
          {
            index: 4,
            role: "button",
            depth: 4,
            parent: 3,
            name: "Sign in",
            frame: [74, 822, 142, 64],
          },
          // Scrolled far below the window: still device pixels, and still out of view.
          {
            index: 5,
            role: "button",
            depth: 4,
            parent: 3,
            name: "Delete",
            frame: [74, 2400, 142, 64],
          },
        ],
      }),
    );
    const state = toWindowState(output!, { ...WINDOW, scale: 2 });
    assert.deepEqual(state.elements?.[1]?.frame, { x: 90, y: 84, w: 34, h: 34 });
    assert.deepEqual(state.elements?.[4]?.frame, { x: 49, y: 449, w: 71, h: 32 });
    assert.deepEqual(state.elements?.[5]?.frame, { x: 49, y: 1238, w: 71, h: 32 });
    // On a monitor at scale 1 the same numbers are already window units.
    const plain = toWindowState(output!, { ...WINDOW, scale: 1 });
    assert.deepEqual(plain.elements?.[4]?.frame, { x: 86, y: 860, w: 142, h: 64 });
  });

  it("leaves a page alone when it fits the window as measured", () => {
    const output = readHelperOutput(
      JSON.stringify({
        ok: true,
        window: [0, 0, 900, 600],
        elements: [
          { index: 0, role: "document web", depth: 1, name: "Notes", frame: [0, 87, 900, 513] },
          { index: 1, role: "button", depth: 2, parent: 0, name: "Save", frame: [40, 200, 80, 30] },
        ],
      }),
    );
    assert.deepEqual(toWindowState(output!, { ...WINDOW, scale: 2 }).elements?.[1]?.frame, {
      x: 52,
      y: 238,
      w: 80,
      h: 30,
    });
  });

  it("marks a walk that ran out of time or room", () => {
    const output = readHelperOutput(JSON.stringify({ ok: true, truncated: true, elements: [] }));
    assert.strictEqual(toWindowState(output!, WINDOW).truncated, true);
  });

  it("reads nothing from output that is not the helper's", () => {
    assert.strictEqual(readHelperOutput("Traceback (most recent call last):"), undefined);
    assert.strictEqual(readHelperOutput(""), undefined);
    assert.strictEqual(readHelperOutput(JSON.stringify({ elements: [] })), undefined);
  });

  it("remembers where each control lives, except password fields and controls with no address", () => {
    const output = readHelperOutput(
      JSON.stringify({
        ok: true,
        elements: [
          { index: 0, role: "frame", depth: 0, name: "Sign in" },
          { index: 1, role: "button", depth: 1, name: "Next", ref: [":1.42", "/a11y/17"] },
          { index: 2, role: "password text", depth: 1, password: true, ref: [":1.42", "/a11y/18"] },
          {
            index: 4,
            role: "entry",
            depth: 1,
            name: "Email",
            password: false,
            ref: [":1.42", "/a11y/19"],
          },
        ],
      }),
    );
    assert.deepEqual(
      [...helperRefs(output!)],
      [
        [1, [":1.42", "/a11y/17"]],
        [4, [":1.42", "/a11y/19"]],
      ],
    );
    assert.strictEqual(helperRefs(readHelperOutput(JSON.stringify({ ok: true }))!).size, 0);
  });

  it("never asks the accessibility bus for a control's text or value, and never sets one", () => {
    for (const call of [
      "GetText",
      "CurrentValue",
      "SetTextContents",
      "InsertText",
      "SetCurrentValue",
    ])
      assert.notInclude(LIVE_ATSPI_HELPER, call);
  });

  it("presses and gives the keyboard only where it has checked for a password field", () => {
    const act = LIVE_ATSPI_HELPER.slice(LIVE_ATSPI_HELPER.indexOf("def act("));
    const refusal = act.indexOf("if role == PASSWORD:");
    assert.isAbove(refusal, 0);
    for (const call of ["GrabFocus", "DoAction"]) {
      assert.notInclude(
        LIVE_ATSPI_HELPER.slice(0, LIVE_ATSPI_HELPER.indexOf("def act(")),
        `"${call}"`,
      );
      assert.isAbove(act.indexOf(`"${call}"`), refusal);
    }
  });
});

describe("the keys Live presses on Linux", () => {
  const KEYS: Readonly<Record<LiveStepKey, ReadonlyArray<string>>> = {
    enter: ["-k", "Return"],
    escape: ["-k", "Escape"],
    tab: ["-k", "Tab"],
    "shift+tab": ["-M", "shift", "-k", "Tab", "-m", "shift"],
    space: ["-k", "space"],
    backspace: ["-k", "BackSpace"],
    up: ["-k", "Up"],
    down: ["-k", "Down"],
    left: ["-k", "Left"],
    right: ["-k", "Right"],
    pageup: ["-k", "Prior"],
    pagedown: ["-k", "Next"],
    home: ["-k", "Home"],
    end: ["-k", "End"],
    back: ["-M", "alt", "-k", "Left", "-m", "alt"],
    forward: ["-M", "alt", "-k", "Right", "-m", "alt"],
    find: ["-M", "ctrl", "-k", "f", "-m", "ctrl"],
    reload: ["-M", "ctrl", "-k", "r", "-m", "ctrl"],
    selectall: ["-M", "ctrl", "-k", "a", "-m", "ctrl"],
    undo: ["-M", "ctrl", "-k", "z", "-m", "ctrl"],
    zoomin: ["-M", "ctrl", "-k", "plus", "-m", "ctrl"],
    zoomout: ["-M", "ctrl", "-k", "minus", "-m", "ctrl"],
  };

  it.each(LIVE_STEP_KEYS.map((key) => [key, KEYS[key]] as const))(
    "presses %s with wtype",
    (key, args) => {
      assert.deepEqual(linuxKeyArguments(key), args);
    },
  );

  it("holds what is held before the key and lets it go after, last held first", () => {
    for (const key of LIVE_STEP_KEYS) {
      const args = linuxKeyArguments(key);
      const at = args.indexOf("-k");
      const before = args.slice(0, at);
      const after = args.slice(at + 2);
      const named = (part: ReadonlyArray<string>) => part.filter((_, place) => place % 2 === 1);
      const flags = (part: ReadonlyArray<string>) => part.filter((_, place) => place % 2 === 0);
      assert.strictEqual(new Set(flags(before)).size <= 1 && (flags(before)[0] ?? "-M"), "-M");
      assert.strictEqual(new Set(flags(after)).size <= 1 && (flags(after)[0] ?? "-m"), "-m");
      assert.deepEqual(named(after), named(before).toReversed());
    }
  });

  it("replaces a field's text by selecting all of it and typing over it", () => {
    assert.deepEqual(linuxTypeArguments("tide pools", { submit: false }), [
      ["-M", "ctrl", "-k", "a", "-m", "ctrl"],
      ["-d", "4", "--", "tide pools"],
    ]);
  });

  it("presses Enter after the text only when asked to", () => {
    assert.deepEqual(linuxTypeArguments("tide pools", { submit: true }), [
      ["-M", "ctrl", "-k", "a", "-m", "ctrl"],
      ["-d", "4", "--", "tide pools"],
      ["-k", "Return"],
    ]);
  });

  it.each([["-rf"], ["--help"], ["-k Return"], ["-"]] as const)(
    "types %s as text, never as an option",
    (text) => {
      const [, typed] = linuxTypeArguments(text, { submit: false });
      assert.deepEqual(typed, ["-d", "4", "--", text]);
    },
  );

  it("clears a field for empty text by selecting all of it and deleting", () => {
    assert.deepEqual(linuxTypeArguments("", { submit: false }), [
      ["-M", "ctrl", "-k", "a", "-m", "ctrl"],
      ["-k", "BackSpace"],
    ]);
    assert.deepEqual(linuxTypeArguments("", { submit: true }).at(-1), ["-k", "Return"]);
  });
});

describe("the apps a person can start on Linux", () => {
  const entry = (...lines: ReadonlyArray<string>) => ["[Desktop Entry]", ...lines, ""].join("\n");
  const CALCULATOR_ENTRY = entry(
    "Type=Application",
    "Name=Calculator",
    "Name[de]=Taschenrechner",
    "Exec=gnome-calculator",
    "Icon=org.gnome.Calculator",
  );

  it("reads an app's id and name from its desktop entry", () => {
    assert.deepEqual(readDesktopApp("org.gnome.Calculator.desktop", CALCULATOR_ENTRY), {
      id: "org.gnome.Calculator",
      name: "Calculator",
    });
    assert.deepEqual(
      readDesktopApp(
        "google-chrome.desktop",
        entry("Name = Google Chrome", "Type = Application", "Exec = chrome %U"),
      ),
      { id: "google-chrome", name: "Google Chrome" },
    );
  });

  it.each([
    ["has no name", entry("Type=Application", "Exec=tool")],
    ["has an empty name", entry("Type=Application", "Name=", "Exec=tool")],
    ["is a link, not an app", entry("Type=Link", "Name=Docs", "Exec=tool")],
    ["says no type", entry("Name=Tool", "Exec=tool")],
    ["is kept out of menus", entry("Type=Application", "Name=Tool", "Exec=tool", "NoDisplay=true")],
    ["is hidden", entry("Type=Application", "Name=Tool", "Exec=tool", "Hidden=true")],
    ["runs in a terminal", entry("Type=Application", "Name=Top", "Exec=top", "Terminal=true")],
    ["starts nothing", entry("Type=Application", "Name=Tool")],
    ["starts nothing but spaces", entry("Type=Application", "Name=Tool", "Exec=  ")],
  ] as const)("leaves out an entry that %s", (_name, contents) => {
    assert.strictEqual(readDesktopApp("tool.desktop", contents), undefined);
  });

  it.each([
    ["my app.desktop"],
    ["-rf.desktop"],
    ["--help.desktop"],
    ['a";os.execute("x").desktop'],
    ["a$(x).desktop"],
    ["a;b.desktop"],
    [".desktop"],
    ["calculator"],
    ["calculator.txt"],
    [`${"a".repeat(201)}.desktop`],
  ] as const)("refuses the file name %s, which could not be one plain word", (fileName) => {
    assert.strictEqual(readDesktopApp(fileName, CALCULATOR_ENTRY), undefined);
  });

  it("reads only the entry itself, not the actions listed after it", () => {
    const actions =
      "[Desktop Action new-window]\nName=New Window\nExec=tool --new\nType=Application\n";
    assert.strictEqual(readDesktopApp("tool.desktop", actions), undefined);
    assert.deepEqual(readDesktopApp("tool.desktop", `${actions}\n${CALCULATOR_ENTRY}${actions}`), {
      id: "tool",
      name: "Calculator",
    });
    // What an action says cannot hide the app or name it.
    const hiding = `${CALCULATOR_ENTRY}[Desktop Action x]\nNoDisplay=true\nTerminal=true\n`;
    assert.strictEqual(readDesktopApp("tool.desktop", hiding)?.name, "Calculator");
  });

  it("takes the first value an entry gives for a key", () => {
    const twice = entry("Type=Application", "Name=First", "Name=Second", "Exec=tool");
    assert.strictEqual(readDesktopApp("tool.desktop", twice)?.name, "First");
  });

  const CALCULATOR = { id: "org.gnome.Calculator", name: "Calculator" };
  const PAPERS = { id: "org.gnome.Papers", name: "Document Viewer" };
  const CHROME = { id: "google-chrome", name: "Google Chrome" };
  const APPS = [PAPERS, CHROME, CALCULATOR];

  it.each([
    ["Calculator", CALCULATOR],
    ["calculator", CALCULATOR],
    ["the calculator app", CALCULATOR],
    ["  Google   Chrome ", CHROME],
    ["chrome", CHROME],
    ["document viewer", PAPERS],
    ["papers", PAPERS],
    ["the Papers app", PAPERS],
  ] as const)("finds the app meant by %s", (said, app) => {
    assert.deepEqual(findLinuxApp(APPS, said), app);
  });

  it("finds an app by one word of a longer name, and the shortest name when several fit", () => {
    const gnome = { id: "org.gnome.Calculator", name: "GNOME Calculator" };
    const kde = { id: "org.kde.kcalc", name: "KDE Scientific Calculator" };
    assert.deepEqual(findLinuxApp([kde, gnome], "calculator"), gnome);
    assert.deepEqual(findLinuxApp([kde], "the calculator"), kde);
    // The very name said wins over a shorter one that only holds the word.
    const exact = { id: "calculator-plus", name: "Calculator Plus" };
    assert.deepEqual(findLinuxApp([gnome, exact], "calculator plus"), exact);
  });

  it("chooses the same app every time when two names are as short", () => {
    const one = { id: "b.notes", name: "Fast Notes" };
    const other = { id: "a.notes", name: "Good Notes" };
    assert.deepEqual(findLinuxApp([one, other], "notes"), other);
    assert.deepEqual(findLinuxApp([other, one], "notes"), other);
  });

  it.each([["Spreadsheet"], ["calculator pro"], [""], ["   "], ["the app"], ["!?"]] as const)(
    "finds nothing for %s",
    (said) => {
      assert.strictEqual(findLinuxApp(APPS, said), undefined);
    },
  );

  it("finds nothing when no app is installed", () => {
    assert.strictEqual(findLinuxApp([], "calculator"), undefined);
  });

  it("starts an app by its id alone, as one quoted word list for Hyprland", () => {
    assert.strictEqual(
      linuxLaunchCommand(CALCULATOR),
      'hl.dispatch(hl.dsp.exec_cmd("gtk-launch org.gnome.Calculator"))',
    );
    const named = linuxLaunchCommand({ id: "tool", name: 'Evil" ) os.execute("x") --' });
    assert.strictEqual(named, 'hl.dispatch(hl.dsp.exec_cmd("gtk-launch tool"))');
  });
});

describe("the Linux preview", () => {
  it.each([
    ["a development build on Hyprland", "linux", { development: true, hyprland: true }, true],
    ["a build that is not for development", "linux", { development: false, hyprland: true }, false],
    ["another Linux desktop", "linux", { development: true, hyprland: false }, false],
    ["Linux with nothing known", "linux", undefined, false],
    ["macOS", "darwin", { development: true, hyprland: true }, false],
    ["Windows", "win32", { development: true, hyprland: true }, false],
  ] as const)("covers %s: %s", (_name, platform, preview, expected) => {
    assert.strictEqual(isLinuxPreview(platform, preview), expected);
  });
});

describe("reading through Hyprland and the accessibility helper", () => {
  const make = (answers: {
    /** What `hyprctl -j clients` prints. A function is asked each time. */
    readonly clients?: string | (() => string | undefined) | undefined;
    readonly monitors?: string | undefined;
    readonly helper?: (request: Record<string, unknown>) => string | undefined;
    readonly apps?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    /** What Hyprland prints when it is given Lua to run. Left out: "ok". */
    readonly evaluated?: ((lua: string) => string | undefined) | undefined;
    /** What `wtype` prints for one run, undefined when it fails. Left out: it sends the keys. */
    readonly keys?: ((args: ReadonlyArray<string>) => string | undefined) | undefined;
    /** The name of each running process, by pid. */
    readonly processes?: Readonly<Record<number, string>> | undefined;
  }) => {
    const calls: Array<{ command: string; args: ReadonlyArray<string>; timeoutMs: number }> = [];
    const run: LinuxRun = async (command, args, timeoutMs) => {
      calls.push({ command, args, timeoutMs });
      if (command === "hyprctl") {
        if (args[0] === "eval")
          return answers.evaluated === undefined ? "ok\n" : answers.evaluated(args[1] ?? "");
        if (args[1] !== "clients") return answers.monitors ?? MONITORS;
        return typeof answers.clients === "function" ? answers.clients() : answers.clients;
      }
      if (command === "wtype") return answers.keys === undefined ? "" : answers.keys(args);
      return answers.helper?.(JSON.parse(args.at(-1) ?? "{}") as Record<string, unknown>);
    };
    let now = 0;
    let appLists = 0;
    const processReads: Array<number> = [];
    const desktop = makeLiveLinuxDesktop({
      run,
      ownPid: OWN_PID,
      readDesktopEntry: async (windowClass) =>
        windowClass === "org.gnome.Papers" ? "[Desktop Entry]\nName=Papers\n" : undefined,
      listApps: async () => {
        appLists++;
        return answers.apps ?? [];
      },
      readProcessName: async (pid) => {
        processReads.push(pid);
        const name = answers.processes?.[pid];
        if (name === undefined) throw new Error("no such process");
        return name;
      },
      now: () => now,
      wait: async () => undefined,
    });
    return {
      desktop,
      calls,
      processReads,
      advance: (ms: number) => (now += ms),
      appLists: () => appLists,
    };
  };

  it("names a terminal's window as one, whatever app name it was started under", async () => {
    const { desktop, processReads } = make({
      clients: clientsJson(
        client({ address: "0xa", pid: 1 }),
        client({ address: "0xb", pid: 2, class: "org.omarchy.lazygit", title: "lazygit" }),
        client({ address: "0xc", pid: 3, class: "mystery" }),
      ),
      processes: { 1: "papers\n", 2: "foot\n" },
    });
    const first = await desktop.reader.listWindows({});
    assert.deepEqual(
      first.windows.map((window) => window.appName),
      ["Papers", "Lazygit (terminal)", "Mystery"],
    );
    await desktop.reader.listWindows({});
    // Each process is asked about once, the one that could not be read included.
    assert.deepEqual(processReads.toSorted(), [1, 2, 3]);
  });

  it("lists windows, filtered the way the driver filters them", async () => {
    const { desktop } = make({
      clients: clientsJson(
        client({ address: "0xa", pid: 1 }),
        client({ address: "0xb", pid: 2, workspace: { id: 9 } }),
      ),
    });
    const all = await desktop.reader.listWindows({});
    assert.deepEqual(
      all.windows.map((window) => window.windowId),
      [0xan, 0xbn],
    );
    const onScreen = await desktop.reader.listWindows({ onScreenOnly: true });
    assert.deepEqual(
      onScreen.windows.map((window) => window.windowId),
      [0xan],
    );
    const ofOne = await desktop.reader.listWindows({ pid: 2 });
    assert.deepEqual(
      ofOne.windows.map((window) => window.windowId),
      [0xbn],
    );
  });

  it("fails a listing when Hyprland does not answer", async () => {
    const { desktop } = make({ clients: undefined });
    const failed = await desktop.reader.listWindows({}).then(
      () => false,
      () => true,
    );
    assert.strictEqual(failed, true);
  });

  it("reads one window through the helper, by process and title, within a time limit", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const { desktop, calls } = make({
      clients: clientsJson(client({})),
      helper: (request) => {
        requests.push(request);
        return HELPER_READ;
      },
    });
    const state = await desktop.reader.getWindowState({
      pid: 300,
      windowId: 0x55d0aa10n,
      maxElements: 2_000,
      timeoutMs: 1_000,
    });
    assert.strictEqual(state.elements?.length, 4);
    assert.deepEqual(requests, [
      { mode: "read", pid: 300, title: "report.pdf", maxElements: 2_000, timeoutMs: 2_500 },
    ]);
    const helper = calls.find((call) => call.command === "python3");
    assert.deepEqual(helper?.args.slice(0, 2), ["-I", "-c"]);
    assert.strictEqual(helper?.timeoutMs, 4_500);
  });

  it.each([
    ["the helper overran and was stopped", (): string | undefined => undefined],
    ["the helper could not reach the bus", () => JSON.stringify({ ok: false, error: "GLibError" })],
  ] as const)("fails the read when %s", async (_name, helper) => {
    const { desktop } = make({ clients: clientsJson(client({})), helper });
    const failed = await desktop.reader.getWindowState({ pid: 300, windowId: 0x55d0aa10n }).then(
      () => false,
      () => true,
    );
    assert.strictEqual(failed, true);
  });

  it("fails the read of a window that has closed", async () => {
    const { desktop } = make({ clients: clientsJson(), helper: () => HELPER_READ });
    const failed = await desktop.reader.getWindowState({ pid: 300, windowId: 0x55d0aa10n }).then(
      () => false,
      () => true,
    );
    assert.strictEqual(failed, true);
  });

  it("probes Hyprland and the accessibility bus, and asks the bus again only after a while", async () => {
    let probes = 0;
    const { desktop, advance } = make({
      helper: (request) => {
        if (request.mode === "probe") probes++;
        return JSON.stringify({ ok: true, apps: 4 });
      },
    });
    assert.deepEqual(await desktop.probe(), { hyprland: true, accessibility: true });
    assert.deepEqual(await desktop.probe(), { hyprland: true, accessibility: true });
    assert.strictEqual(probes, 1);
    advance(61_000);
    await desktop.probe();
    assert.strictEqual(probes, 2);
  });

  it("reports no accessibility when the helper cannot reach the bus", async () => {
    const { desktop } = make({ helper: () => JSON.stringify({ ok: false, error: "GLibError" }) });
    assert.deepEqual(await desktop.probe(), { hyprland: true, accessibility: false });
  });

  it("reports no Hyprland when hyprctl does not answer", async () => {
    const { desktop, calls } = make({ monitors: "Couldn't connect" });
    assert.deepEqual(await desktop.probe(), { hyprland: false, accessibility: false });
    assert.strictEqual(
      calls.some((call) => call.command === "python3"),
      false,
    );
  });

  it("places a window with a rule, then corrects it when it landed elsewhere", async () => {
    const title = "TritonAI Harness Live";
    const { desktop, calls } = make({
      clients: clientsJson(
        client({ address: "0xbar", pid: OWN_PID, title, at: [458, 376], size: [620, 208] }),
      ),
    });
    const at = await desktop.placement.prepare("bar", title, undefined, {
      width: 620,
      height: 208,
    });
    assert.deepEqual(at, { x: 458, y: 728, width: 620, height: 208 });
    await desktop.placement.settle("bar", title, at!);
    const evaluated = calls
      .filter((call) => call.args[0] === "eval")
      .map((call) => call.args[1] ?? "");
    assert.isTrue(
      evaluated.some(
        (lua) => lua.includes('name = "tritonai-live-bar"') && lua.includes(":set_enabled(true)"),
      ),
    );
    assert.isTrue(
      evaluated.some(
        (lua) => lua.includes("hl.dsp.window.move") && lua.includes("x = 458, y = 728"),
      ),
    );
    await desktop.retire();
    const last = calls.filter((call) => call.args[0] === "eval").at(-1)?.args[1] ?? "";
    assert.include(last, ":set_enabled(false)");
  });

  it("leaves no rule on once its window is hidden", async () => {
    const title = "TritonAI Harness Live";
    const { desktop, calls } = make({
      clients: clientsJson(
        client({ address: "0xmain", pid: OWN_PID, class: "tritonai-harness-dev", title: "Main" }),
      ),
    });
    const evaluated = () =>
      calls.filter((call) => call.args[0] === "eval").map((call) => call.args[1] ?? "");
    await desktop.placement.release("bar");
    assert.deepEqual(evaluated(), []);

    const shown = desktop.placement.prepare("bar", title, undefined, { width: 620, height: 208 });
    const hidden = desktop.placement.release("bar");
    const again = desktop.placement.prepare("bar", title, undefined, { width: 620, height: 208 });
    await Promise.all([shown, hidden, again]);
    const bar = evaluated().filter((lua) => lua.includes('name = "tritonai-live-bar"'));
    assert.deepEqual(
      bar.map((lua) => lua.includes(":set_enabled(true)")),
      [true, false, true],
    );
    assert.include(bar[0], 'class = "^tritonai-harness-dev$"');

    await desktop.placement.release("bar");
    await desktop.retire();
    assert.include(evaluated().at(-1), ":set_enabled(false)");
    assert.strictEqual(
      bar.length + 1,
      evaluated().filter((lua) => lua.includes('"tritonai-live-bar"')).length,
    );
  });

  it("turns off what a killed run left behind, once, the first time Live shows a window", async () => {
    const title = "TritonAI Harness Live";
    const { desktop, calls } = make({ clients: clientsJson() });
    await desktop.placement.prepare("bar", title, undefined, { width: 620, height: 208 });
    await desktop.placement.prepare("bar", title, undefined, { width: 620, height: 208 });
    const overlay = calls
      .filter((call) => call.args[0] === "eval")
      .map((call) => call.args[1] ?? "")
      .filter((lua) => lua.includes('name = "tritonai-live-overlay"'));
    assert.strictEqual(overlay.length, 1);
    assert.include(overlay[0], ":set_enabled(false)");
  });

  it("returns the keyboard to the window used before the bar, when the bar holds it", async () => {
    const title = "TritonAI Harness Live";
    const held = make({
      clients: clientsJson(
        client({ address: "0xbar", pid: OWN_PID, title, focusHistoryID: 0 }),
        client({ address: "0xc", pid: 3, focusHistoryID: 1 }),
      ),
    });
    assert.strictEqual(await held.desktop.placement.returnFocusFrom(title), 0xcn);
    const elsewhere = make({
      clients: clientsJson(
        client({ address: "0xbar", pid: OWN_PID, title, focusHistoryID: 1 }),
        client({ address: "0xc", pid: 3, focusHistoryID: 0 }),
      ),
    });
    assert.strictEqual(await elsewhere.desktop.placement.returnFocusFrom(title), undefined);
    const otherWorkspace = make({
      clients: clientsJson(
        client({ address: "0xbar", pid: OWN_PID, title, focusHistoryID: 0 }),
        client({ address: "0xc", pid: 3, focusHistoryID: 1, workspace: { id: 9 } }),
      ),
    });
    assert.strictEqual(await otherWorkspace.desktop.placement.returnFocusFrom(title), undefined);
  });

  describe("acting in another app's window", () => {
    const BAR = "0xb0";
    const APP = "0x55d0aa10";
    const APP_WINDOW = { pid: 300, windowId: 0x55d0aa10n };
    const ZOOM = [":1.42", "/org/a11y/atspi/accessible/17"];
    const FIELD = [":1.42", "/org/a11y/atspi/accessible/23"];
    const READ = JSON.stringify({
      ok: true,
      found: true,
      window: [0, 0, 900, 600],
      elements: [
        { index: 0, role: "frame", depth: 0, name: "report.pdf" },
        { index: 1, role: "button", depth: 2, parent: 0, name: "Zoom In", ref: ZOOM },
        { index: 2, role: "entry", depth: 2, parent: 0, name: "Search", ref: FIELD },
        {
          index: 3,
          role: "password text",
          depth: 2,
          parent: 0,
          password: true,
          ref: [":1.42", "/org/a11y/atspi/accessible/31"],
        },
      ],
    });
    const TOOK_IT = JSON.stringify({ ok: true, done: true });
    const SELECT_ALL = ["-M", "ctrl", "-k", "a", "-m", "ctrl"];

    /** The reason a call failed, or undefined when it went through. */
    const failure = (call: Promise<unknown>) =>
      call.then(
        () => undefined,
        (error: unknown) => String(error),
      );

    /**
     * A desktop as it is during a task: Live's bar holds the keyboard and the app's window
     * was used before it. Asking Hyprland to focus a window gives that window the keyboard.
     */
    const acting = (
      options: {
        readonly holder?: string;
        /** True: the app's window does not take the keyboard when Hyprland is asked. */
        readonly refusesKeyboard?: boolean;
        /** What the helper prints for a press or a focus. */
        readonly helper?: (request: Record<string, unknown>) => string | undefined;
        readonly read?: () => string;
        readonly keys?: (args: ReadonlyArray<string>) => string | undefined;
      } = {},
    ) => {
      let holder = options.holder ?? BAR;
      const requests: Array<Record<string, unknown>> = [];
      const test = make({
        clients: () =>
          clientsJson(
            client({
              address: BAR,
              pid: OWN_PID,
              class: "tritonai-harness-dev",
              title: "TritonAI Harness Live",
              focusHistoryID: holder === BAR ? 0 : 1,
            }),
            client({ address: APP, focusHistoryID: holder === APP ? 0 : 1 }),
          ),
        evaluated: (lua) => {
          const address = /address:(0x[0-9a-f]+)/.exec(lua)?.[1];
          const refused = options.refusesKeyboard === true && address === APP;
          if (lua.includes("hl.dsp.focus(") && address !== undefined && !refused) holder = address;
          return "ok\n";
        },
        helper: (request) => {
          if (request.mode === "read") return (options.read ?? (() => READ))();
          requests.push(request);
          return options.helper === undefined ? TOOK_IT : options.helper(request);
        },
        keys: options.keys,
      });
      const keys = () =>
        test.calls.filter((call) => call.command === "wtype").map((call) => call.args);
      /** What was done to the desktop, in order. What was only asked of it is left out. */
      const done = () =>
        test.calls.flatMap(({ command, args }) => {
          if (command === "wtype") return ["keys"];
          if (command === "python3") {
            const request = JSON.parse(args.at(-1) ?? "{}") as Record<string, unknown>;
            return request.mode === "read" ? [] : [`helper ${String(request.mode)}`];
          }
          if (args[0] !== "eval") return [];
          const lua = args[1] ?? "";
          const address = /address:(0x[0-9a-f]+)/.exec(lua)?.[1] ?? "";
          return [lua.includes("hl.dsp.focus(") ? `keyboard to ${address}` : lua];
        });
      return { ...test, requests, keys, done, holder: () => holder };
    };
    /** A desktop whose app window has just been read, as before every step. */
    const afterRead = async (options: Parameters<typeof acting>[0] = {}) => {
      const test = acting(options);
      await test.desktop.reader.getWindowState(APP_WINDOW);
      return test;
    };

    it("presses a control by where the newest read found it, without taking the keyboard", async () => {
      const test = await afterRead();
      await test.desktop.actor.press({ ...APP_WINDOW, elementIndex: 1 });
      assert.deepEqual(test.requests, [{ mode: "press", pid: 300, ref: ZOOM }]);
      assert.deepEqual(test.done(), ["helper press"]);
      assert.strictEqual(
        test.calls.findLast((call) => call.command === "python3")?.timeoutMs,
        4_000,
      );
      assert.strictEqual(test.holder(), BAR);
    });

    it.each([
      ["a number that was not in the read", { ...APP_WINDOW, elementIndex: 9 }],
      ["a part of the window that cannot be pressed", { ...APP_WINDOW, elementIndex: 0 }],
      ["a password field", { ...APP_WINDOW, elementIndex: 3 }],
      ["a window that was never read", { pid: 301, windowId: 0x1n, elementIndex: 1 }],
      ["another process with the same window", { ...APP_WINDOW, pid: 301, elementIndex: 1 }],
    ] as const)("presses nothing for %s", async (_name, element) => {
      const test = await afterRead();
      assert.include(await failure(test.desktop.actor.press(element)), "newest read");
      assert.deepEqual(test.requests, []);
      assert.deepEqual(test.done(), []);
    });

    it("presses nothing before the window has been read at all", async () => {
      const test = acting();
      assert.isDefined(await failure(test.desktop.actor.press({ ...APP_WINDOW, elementIndex: 1 })));
      assert.deepEqual(test.requests, []);
    });

    it("goes by the newest read only: what an earlier read found is forgotten", async () => {
      const moved = [":1.42", "/org/a11y/atspi/accessible/99"];
      const reads = [
        READ,
        JSON.stringify({
          ok: true,
          elements: [{ index: 5, role: "button", depth: 1, name: "Zoom In", ref: moved }],
        }),
      ];
      const test = acting({ read: () => reads.shift() ?? READ });
      await test.desktop.reader.getWindowState(APP_WINDOW);
      await test.desktop.reader.getWindowState(APP_WINDOW);
      assert.isDefined(await failure(test.desktop.actor.press({ ...APP_WINDOW, elementIndex: 1 })));
      await test.desktop.actor.press({ ...APP_WINDOW, elementIndex: 5 });
      assert.deepEqual(test.requests, [{ mode: "press", pid: 300, ref: moved }]);
    });

    it.each([
      [
        "refuses a password field",
        JSON.stringify({ ok: true, done: false, why: "secret" }),
        "secret",
      ],
      ["finds the control gone", JSON.stringify({ ok: true, done: false, why: "gone" }), "gone"],
      ["cannot reach the bus", JSON.stringify({ ok: false }), "no answer"],
      ["prints nothing", undefined, "no answer"],
      ["prints something else", "Traceback (most recent call last):", "no answer"],
    ] as const)("fails the press when the helper %s", async (_name, printed, why) => {
      const test = await afterRead({ helper: () => printed });
      assert.include(
        await failure(test.desktop.actor.press({ ...APP_WINDOW, elementIndex: 1 })),
        why,
      );
    });

    it("types by giving the window the keyboard, then the field, then giving it back", async () => {
      const test = await afterRead();
      await test.desktop.actor.type({ ...APP_WINDOW, elementIndex: 2 }, "tide pools", {
        submit: true,
      });
      assert.deepEqual(test.done(), [
        `keyboard to ${APP}`,
        "helper focus",
        "keys",
        "keys",
        "keys",
        `keyboard to ${BAR}`,
      ]);
      assert.deepEqual(test.requests, [{ mode: "focus", pid: 300, ref: FIELD }]);
      assert.deepEqual(test.keys(), [
        SELECT_ALL,
        ["-d", "4", "--", "tide pools"],
        ["-k", "Return"],
      ]);
      assert.strictEqual(test.holder(), BAR);
      const focus = test.calls.find((call) => call.args[0] === "eval");
      assert.strictEqual(
        focus?.args[1],
        `hl.dispatch(hl.dsp.focus({ window = "address:${APP}" }))`,
      );
      assert.strictEqual(test.calls.find((call) => call.command === "wtype")?.timeoutMs, 6_000);
    });

    it("does not press Enter after the text unless asked to", async () => {
      const test = await afterRead();
      await test.desktop.actor.type({ ...APP_WINDOW, elementIndex: 2 }, "-rf", { submit: false });
      assert.deepEqual(test.keys(), [SELECT_ALL, ["-d", "4", "--", "-rf"]]);
    });

    it("types nothing when the window does not take the keyboard, and gives it back", async () => {
      const test = await afterRead({ refusesKeyboard: true });
      const failed = await failure(
        test.desktop.actor.type({ ...APP_WINDOW, elementIndex: 2 }, "tide pools", { submit: true }),
      );
      assert.include(failed, "did not take the keyboard");
      assert.deepEqual(test.keys(), []);
      assert.deepEqual(test.requests, []);
      assert.deepEqual(test.done(), [`keyboard to ${APP}`, `keyboard to ${BAR}`]);
    });

    it("leaves the keyboard where it is when the window already has it", async () => {
      const test = await afterRead({ holder: APP });
      await test.desktop.actor.type({ ...APP_WINDOW, elementIndex: 2 }, "tide", { submit: false });
      assert.deepEqual(test.done(), ["helper focus", "keys", "keys"]);
      assert.strictEqual(test.holder(), APP);
    });

    it.each([
      ["a password field", 3],
      ["a control that was not in the read", 9],
    ] as const)(
      "types nothing into %s, and gives the keyboard back",
      async (_name, elementIndex) => {
        const test = await afterRead();
        const failed = await failure(
          test.desktop.actor.type({ ...APP_WINDOW, elementIndex }, "hunter2", { submit: true }),
        );
        assert.include(failed, "newest read");
        assert.deepEqual(test.keys(), []);
        assert.deepEqual(test.requests, []);
        assert.strictEqual(test.holder(), BAR);
      },
    );

    it("types nothing when the field does not take the keyboard", async () => {
      const refusal = JSON.stringify({ ok: true, done: false, why: "secret" });
      const test = await afterRead({ helper: () => refusal });
      const failed = await failure(
        test.desktop.actor.type({ ...APP_WINDOW, elementIndex: 2 }, "hunter2", { submit: true }),
      );
      assert.include(failed, "secret");
      assert.deepEqual(test.keys(), []);
      assert.deepEqual(test.done(), [`keyboard to ${APP}`, "helper focus", `keyboard to ${BAR}`]);
    });

    it("stops at the first keys that cannot be sent, and never goes on to Enter", async () => {
      const test = await afterRead({ keys: (args) => (args.includes("--") ? undefined : "") });
      const failed = await failure(
        test.desktop.actor.type({ ...APP_WINDOW, elementIndex: 2 }, "tide pools", { submit: true }),
      );
      assert.include(failed, "could not be sent");
      assert.deepEqual(test.keys(), [SELECT_ALL, ["-d", "4", "--", "tide pools"]]);
      assert.strictEqual(test.done().at(-1), `keyboard to ${BAR}`);
      assert.strictEqual(test.holder(), BAR);
    });

    it.each([
      ["pagedown", ["-k", "Next"]],
      ["escape", ["-k", "Escape"]],
      ["back", ["-M", "alt", "-k", "Left", "-m", "alt"]],
      ["zoomin", ["-M", "ctrl", "-k", "plus", "-m", "ctrl"]],
    ] as const)("presses %s in the window and gives the keyboard back", async (key, args) => {
      const test = acting();
      await test.desktop.actor.key(APP_WINDOW, key);
      assert.deepEqual(test.keys(), [args]);
      assert.deepEqual(test.done(), [`keyboard to ${APP}`, "keys", `keyboard to ${BAR}`]);
      assert.deepEqual(test.requests, []);
    });

    it.each([
      ["up", ["-k", "Prior"]],
      ["down", ["-k", "Next"]],
    ] as const)(
      "scrolls %s a page with the keyboard, and gives it back",
      async (direction, args) => {
        const test = acting();
        await test.desktop.actor.scroll(APP_WINDOW, direction);
        assert.deepEqual(test.keys(), [args]);
        assert.deepEqual(test.done(), [`keyboard to ${APP}`, "keys", `keyboard to ${BAR}`]);
      },
    );

    it("presses no key when the window does not take the keyboard", async () => {
      const test = acting({ refusesKeyboard: true });
      assert.include(await failure(test.desktop.actor.key(APP_WINDOW, "enter")), "keyboard");
      assert.include(await failure(test.desktop.actor.scroll(APP_WINDOW, "down")), "keyboard");
      assert.deepEqual(test.keys(), []);
      assert.strictEqual(test.holder(), BAR);
    });

    it("brings another window forward through Hyprland", async () => {
      const test = acting();
      await test.desktop.actor.focusWindow(APP_WINDOW);
      assert.deepEqual(test.done(), [`keyboard to ${APP}`]);
      assert.strictEqual(test.holder(), APP);
    });

    it("fails to bring a window forward when Hyprland refuses", async () => {
      const { desktop } = make({
        clients: clientsJson(client({ address: "0x55d0aa10", pid: 300 })),
        evaluated: () => "error: no such window",
      });
      assert.include(await failure(desktop.actor.focusWindow(APP_WINDOW)), "did not bring");
    });

    it("brings nothing forward when the address now belongs to another process", async () => {
      const { desktop, calls } = make({
        clients: clientsJson(client({ address: "0x55d0aa10", pid: 301 })),
      });
      assert.include(await failure(desktop.actor.focusWindow(APP_WINDOW)), "no longer open");
      assert.deepEqual(
        calls.filter((call) => call.command === "hyprctl" && call.args[0] === "eval"),
        [],
      );
    });

    it("sends no key to a window whose address now belongs to another process", async () => {
      const test = await afterRead();
      assert.include(
        await failure(test.desktop.actor.key({ ...APP_WINDOW, pid: 301 }, "enter")),
        "no longer open",
      );
      assert.deepEqual(test.keys(), []);
      assert.deepEqual(test.done(), []);
    });

    it("starts nothing once the task that asked for the app has stopped", async () => {
      const { desktop, calls } = make({
        apps: [{ id: "org.gnome.Calculator", name: "Calculator" }],
      });
      assert.strictEqual(
        await desktop.actor.openApp("calculator", { stillWanted: () => false }),
        undefined,
      );
      assert.deepEqual(
        calls.filter((call) => call.command === "hyprctl" && call.args[0] === "eval"),
        [],
      );
      assert.strictEqual(
        await desktop.actor.openApp("calculator", { stillWanted: () => true }),
        "Calculator",
      );
    });

    it("starts nothing when the name turns out to mean a terminal", async () => {
      const { desktop, calls } = make({
        apps: [
          { id: "cool-retro-term", name: "Cool Retro Term" },
          { id: "org.gnome.Ptyxis", name: "Console Two" },
        ],
      });
      assert.strictEqual(await desktop.actor.openApp("retro"), undefined);
      assert.strictEqual(await desktop.actor.openApp("console two"), undefined);
      assert.deepEqual(
        calls.filter((call) => call.command === "hyprctl" && call.args[0] === "eval"),
        [],
      );
    });

    const CALCULATOR = { id: "org.gnome.Calculator", name: "Calculator" };
    const evaluated = (calls: ReturnType<typeof make>["calls"]) =>
      calls.filter((call) => call.args[0] === "eval").map((call) => call.args[1]);

    it("starts nothing for a name no installed app has", async () => {
      const { desktop, calls } = make({ apps: [CALCULATOR] });
      assert.strictEqual(await desktop.actor.openApp("Spreadsheet"), undefined);
      assert.strictEqual(await desktop.actor.openApp(""), undefined);
      assert.deepEqual(evaluated(calls), []);
    });

    it("starts an installed app by its id and says which app it was", async () => {
      const { desktop, calls } = make({ apps: [CALCULATOR] });
      assert.strictEqual(await desktop.actor.openApp("the calculator app"), "Calculator");
      assert.deepEqual(evaluated(calls), [
        'hl.dispatch(hl.dsp.exec_cmd("gtk-launch org.gnome.Calculator"))',
      ]);
      // Hyprland starts it. This app runs nothing but hyprctl.
      assert.deepEqual([...new Set(calls.map((call) => call.command))], ["hyprctl"]);
    });

    it("fails when Hyprland does not start the app", async () => {
      const { desktop } = make({ apps: [CALCULATOR], evaluated: () => undefined });
      assert.include(await failure(desktop.actor.openApp("calculator")), "did not start");
    });

    it("reads the list of installed apps once and uses it again for a minute", async () => {
      const { desktop, advance, appLists } = make({ apps: [CALCULATOR] });
      await desktop.actor.openApp("calculator");
      await desktop.actor.openApp("spreadsheet");
      advance(60_000);
      await desktop.actor.openApp("calculator");
      assert.strictEqual(appLists(), 1);
      advance(1);
      await desktop.actor.openApp("calculator");
      assert.strictEqual(appLists(), 2);
    });
  });
});
