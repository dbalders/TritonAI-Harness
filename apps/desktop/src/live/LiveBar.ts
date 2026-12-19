import { TRITONAI_APP_BASE_NAME } from "@t3tools/contracts";
import * as Electron from "electron";

import { trustAuxiliarySender } from "../ipc/DesktopIpc.ts";
import { isSameOriginRendererNavigation } from "../window/DesktopWindow.ts";
import type { Rect } from "./liveFrames.ts";
import type { LiveLinuxPlacement } from "./LiveLinuxDesktop.ts";

/** The route the web app draws the bar on. */
const LIVE_BAR_ROUTE = "/live-bar";
const LIVE_BAR_SIZE = { width: 620, height: 208 } as const;
const BOTTOM_MARGIN = 24;

/** Bottom centre of the work area, clear of the Dock or taskbar. */
const liveBarBounds = (workArea: Rect): Electron.Rectangle => ({
  x: Math.round(workArea.x + (workArea.width - LIVE_BAR_SIZE.width) / 2),
  y: Math.round(workArea.y + workArea.height - LIVE_BAR_SIZE.height - BOTTOM_MARGIN),
  ...LIVE_BAR_SIZE,
});

/**
 * The small window a person types into. It loads the web app's bar route with the app's own
 * preload, so it is kept on the app origin and its renderer is trusted like the main one.
 * It is made on first use and hidden, not destroyed, between uses.
 */
export function makeLiveBar(input: {
  readonly platform: NodeJS.Platform;
  /** The app's own origin, ending in a slash, as the main window loads it. */
  readonly applicationUrl: string;
  readonly preloadPath: string;
  readonly create: (options: Electron.BrowserWindowConstructorOptions) => Electron.BrowserWindow;
  /** The window went away without Live being turned off first. */
  readonly onClosed: () => void;
  /** Hyprland only: Wayland ignores the position a window asks for, so the compositor is told. */
  readonly placement?: LiveLinuxPlacement | undefined;
}) {
  const title = `${TRITONAI_APP_BASE_NAME} Live`;
  let current: Electron.BrowserWindow | null = null;
  let loadFailed = false;
  /** Rises with every show and hide, so a placement that answers late does nothing. */
  let showing = 0;
  /** Where the bar is while it is on screen, so the overlay can keep its note clear of it. */
  let shownAt: Rect | undefined;
  const url = new URL(LIVE_BAR_ROUTE, input.applicationUrl).toString();
  const load = (window: Electron.BrowserWindow) => {
    loadFailed = false;
    void window.loadURL(url).catch(() => undefined);
  };

  const ensure = (bounds: Electron.Rectangle) => {
    if (current !== null && !current.isDestroyed()) {
      current.setBounds(bounds);
      // The dev server may not have been up the first time.
      if (loadFailed) load(current);
      return current;
    }
    const window = input.create({
      ...bounds,
      alwaysOnTop: true,
      backgroundColor: "#00000000",
      frame: false,
      fullscreenable: false,
      hasShadow: false,
      maximizable: false,
      minimizable: false,
      resizable: false,
      show: false,
      skipTaskbar: true,
      title,
      transparent: true,
      // A panel takes the keyboard without bringing this app's other windows forward.
      ...(input.platform === "darwin" ? { type: "panel" } : {}),
      webPreferences: {
        preload: input.preloadPath,
        // The app boots while this window is still hidden; a throttled renderer stalls there.
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    current = window;
    const untrust = trustAuxiliarySender(window.webContents);
    window.setAlwaysOnTop(true, "floating");
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    // Trusted for IPC only while it shows the app itself.
    window.webContents.on("will-navigate", (event, url) => {
      if (
        !isSameOriginRendererNavigation({
          applicationUrl: input.applicationUrl,
          navigationUrl: url,
        })
      )
        event.preventDefault();
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-attach-webview", (event) => event.preventDefault());
    // Hyprland finds this window by its title, so the page must not rename it.
    if (input.placement !== undefined)
      window.on("page-title-updated", (event) => event.preventDefault());
    window.once("closed", () => {
      untrust();
      if (current !== window) return;
      current = null;
      input.onClosed();
    });
    window.webContents.on("did-fail-load", (_event, _code, _description, _url, isMainFrame) => {
      if (isMainFrame) loadFailed = true;
    });
    load(window);
    return window;
  };

  /** Loads the bar without showing it, so the first press of the shortcut finds it ready. */
  const warm = () => {
    ensure(liveBarBounds(Electron.screen.getPrimaryDisplay().workArea));
  };

  const showPlaced = (placement: LiveLinuxPlacement, near: Rect | undefined) => {
    const mine = ++showing;
    void placement
      .prepare("bar", title, near, LIVE_BAR_SIZE)
      .then(async (at) => {
        if (mine !== showing) return;
        const bounds =
          at === undefined
            ? liveBarBounds(Electron.screen.getPrimaryDisplay().workArea)
            : { x: at.x, y: at.y, ...LIVE_BAR_SIZE };
        const window = ensure(bounds);
        shownAt = bounds;
        // The app's appearance sync paints every window's background, this one included.
        window.setBackgroundColor("#00000000");
        window.show();
        window.focus();
        if (at === undefined) return;
        const settled = await placement.settle("bar", title, at);
        if (mine === showing && settled !== undefined) shownAt = settled;
      })
      .catch(() => undefined);
  };

  const show = (near: Rect | undefined) => {
    if (input.placement !== undefined) {
      showPlaced(input.placement, near);
      return;
    }
    const display =
      near === undefined
        ? Electron.screen.getDisplayNearestPoint(Electron.screen.getCursorScreenPoint())
        : Electron.screen.getDisplayMatching({
            x: Math.round(near.x),
            y: Math.round(near.y),
            width: Math.max(1, Math.round(near.width)),
            height: Math.max(1, Math.round(near.height)),
          });
    const bounds = liveBarBounds(display.workArea);
    const window = ensure(bounds);
    shownAt = bounds;
    // The app's appearance sync paints every window's background, this one included.
    window.setBackgroundColor("#00000000");
    window.show();
    window.focus();
  };

  const hide = () => {
    const mine = ++showing;
    shownAt = undefined;
    const window = current;
    const { placement } = input;
    if (window === null || window.isDestroyed() || placement === undefined || !window.isVisible()) {
      if (window !== null && !window.isDestroyed()) window.hide();
      void placement?.release("bar").catch(() => undefined);
      return;
    }
    void placement
      .returnFocusFrom(title)
      .catch(() => undefined)
      .then(async (previous) => {
        if (mine !== showing) return;
        if (!window.isDestroyed()) window.hide();
        // Asked for before anything is awaited, so a show that follows comes after it.
        const released = placement.release("bar");
        if (previous !== undefined) await placement.focus(previous);
        await released;
      })
      .catch(() => undefined);
  };

  /** Takes the keyboard back after another app's window came forward. */
  const focus = () => {
    const window = current;
    if (window === null || window.isDestroyed() || !window.isVisible()) return;
    if (input.placement === undefined) window.focus();
    else void input.placement.focusOwn(title).catch(() => undefined);
  };

  const destroy = () => {
    const window = current;
    current = null;
    shownAt = undefined;
    if (window !== null && !window.isDestroyed()) window.destroy();
    void input.placement?.release("bar").catch(() => undefined);
  };

  return {
    warm,
    show,
    hide,
    focus,
    destroy,
    /** In screen coordinates, while the bar is on screen. */
    bounds: () => shownAt,
    owns: (window: Electron.BrowserWindow) => current === window,
  };
}
