import { TRITONAI_APP_BASE_NAME } from "@t3tools/contracts";
import * as Electron from "electron";

import type { Rect } from "./liveFrames.ts";
import type { LiveLinuxPlacement } from "./LiveLinuxDesktop.ts";
import type { LiveDrawing } from "./liveSession.ts";

/**
 * The page that draws rings and notes. Names come from other apps and a note comes from a
 * model, so both are set as text and the page can load nothing. A ring fades in once; the
 * pointer has no motion at all, and reduced motion removes the fade too.
 */
const OVERLAY_HTML = `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
  body { font: 13px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; user-select: none; }
  .ring { position: absolute; box-sizing: border-box; border: 3px solid #ffcd00; border-radius: 9px;
    box-shadow: 0 0 0 1.5px rgba(0, 0, 0, 0.6), inset 0 0 0 1.5px rgba(0, 0, 0, 0.6), 0 0 14px 2px rgba(255, 205, 0, 0.55);
    animation: ring-in 180ms ease-out both; }
  .pointer { position: absolute; width: 22px; height: 30px; filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.5)); }
  .number { position: absolute; min-width: 22px; height: 22px; box-sizing: border-box; padding: 0 6px;
    border-radius: 11px; background: #ffcd00; color: #182b49; border: 1.5px solid rgba(0, 0, 0, 0.6);
    font-weight: 700; font-size: 13px; line-height: 19px; text-align: center; }
  .caption { position: absolute; max-width: 360px; box-sizing: border-box; padding: 5px 10px; border-radius: 8px;
    background: rgba(24, 43, 73, 0.96); color: #fff; border: 1px solid rgba(255, 255, 255, 0.18);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35); animation: ring-in 180ms ease-out both; }
  .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .where { font-size: 11px; color: rgba(255, 255, 255, 0.75); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .note { position: absolute; max-width: 440px; box-sizing: border-box; padding: 10px 14px; border-radius: 10px;
    background: rgba(24, 43, 73, 0.97); color: #fff; border: 1px solid rgba(255, 255, 255, 0.18);
    border-left: 4px solid #ffcd00; box-shadow: 0 6px 22px rgba(0, 0, 0, 0.4);
    font-size: 14px; line-height: 1.45; overflow-wrap: anywhere; white-space: pre-wrap;
    animation: ring-in 180ms ease-out both; }
  .step { display: inline-block; min-width: 18px; height: 18px; box-sizing: border-box; padding: 0 5px;
    border-radius: 9px; background: #ffcd00; color: #182b49; font-weight: 700; font-size: 12px;
    line-height: 18px; text-align: center; vertical-align: 1px; }
  @keyframes ring-in { from { opacity: 0; } to { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) { .ring, .caption, .note { animation: none; } }
</style></head>
<body><script>
  const RING_GAP = 4, EDGE = 8, CAPTION_GAP = 8, NOTE_GAP = 10;
  const POINTER = '<svg viewBox="0 0 22 30" width="22" height="30" xmlns="http://www.w3.org/2000/svg"><path d="M2 2v22l5.6-5.2 3.9 8.6 3.6-1.6-3.9-8.5H19z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  const add = (className) => {
    const node = document.createElement("div");
    node.className = className;
    document.body.appendChild(node);
    return node;
  };
  const hits = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  // The reply refers to ringed controls as "(1)". Those become the same badges the rings carry.
  const fillNote = (node, text, numbers) => {
    for (const part of text.split(/([(][0-9][)])/)) {
      const number = /^[(]([0-9])[)]$/.exec(part)?.[1];
      if (number !== undefined && numbers.has(Number(number))) {
        const step = document.createElement("span");
        step.className = "step";
        step.textContent = number;
        node.appendChild(step);
      } else if (part) node.appendChild(document.createTextNode(part));
    }
  };
  // Beside the first ring when there is one, else in the upper middle of the window. Never on
  // a ring, and never under Live's own bar, which sits above this window.
  const placeNote = (note, rings, area, avoid) => {
    const taken = rings.concat(avoid.map((box) => (
      { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height })));
    const size = note.getBoundingClientRect();
    const maxLeft = Math.max(EDGE, window.innerWidth - size.width - EDGE);
    const maxTop = Math.max(EDGE, window.innerHeight - size.height - EDGE);
    const first = rings[0];
    const spots = [];
    if (first) spots.push(
      [first.left, first.bottom + NOTE_GAP], [first.left, first.top - NOTE_GAP - size.height],
      [first.right + NOTE_GAP, first.top], [first.left - NOTE_GAP - size.width, first.top]);
    const middle = area.x + (area.width - size.width) / 2;
    spots.push([middle, area.y + area.height * 0.22], [middle, area.y + area.height * 0.5],
      [middle, area.y + area.height * 0.72]);
    const boxes = spots.map(([left, top]) => {
      const x = Math.min(Math.max(EDGE, left), maxLeft), y = Math.min(Math.max(EDGE, top), maxTop);
      return { left: x, top: y, right: x + size.width, bottom: y + size.height };
    });
    const free = boxes.find((box) => !taken.some((ring) => hits(box, ring))) ?? boxes[0];
    Object.assign(note.style, { left: free.left + "px", top: free.top + "px" });
  };
  window.renderLive = (marks, noteText, area, avoid) => {
    document.body.replaceChildren();
    const taken = [];
    for (const mark of marks) {
      const ring = add("ring");
      const left = mark.frame.x - RING_GAP, top = mark.frame.y - RING_GAP;
      const width = mark.frame.width + RING_GAP * 2, height = mark.frame.height + RING_GAP * 2;
      Object.assign(ring.style, { left: left + "px", top: top + "px", width: width + "px", height: height + "px" });
      // Room for the number badge that hangs off the ring's corner.
      taken.push({ left: left - 12, top: top - 12, right: left + width + 4, bottom: top + height + 4 });
      if (mark.number !== undefined) {
        // The bar lists what each number stands for; captions here would cover each other.
        const number = add("number");
        number.textContent = String(mark.number);
        Object.assign(number.style, { left: Math.max(EDGE, left - 11) + "px", top: Math.max(EDGE, top - 11) + "px" });
        continue;
      }
      const pointer = add("pointer");
      pointer.innerHTML = POINTER;
      // The tip of the arrow sits on the middle of the control.
      const tipX = mark.frame.x + mark.frame.width / 2, tipY = mark.frame.y + mark.frame.height / 2;
      Object.assign(pointer.style, { left: tipX - 2 + "px", top: tipY - 2 + "px" });
      const caption = add("caption");
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = mark.name;
      caption.appendChild(name);
      if (mark.where) {
        const where = document.createElement("div");
        where.className = "where";
        where.textContent = mark.where;
        caption.appendChild(where);
      }
      const size = caption.getBoundingClientRect();
      // The pointer hangs below the control's middle, so the caption clears it.
      const below = Math.max(top + height, tipY + 30) + CAPTION_GAP;
      const fitsBelow = below + size.height <= window.innerHeight - EDGE;
      Object.assign(caption.style, {
        left: Math.min(Math.max(EDGE, left), Math.max(EDGE, window.innerWidth - size.width - EDGE)) + "px",
        top: Math.max(EDGE, fitsBelow ? below : top - CAPTION_GAP - size.height) + "px",
      });
    }
    if (noteText) {
      const note = add("note");
      fillNote(note, noteText, new Set(marks.map((mark) => mark.number)));
      placeNote(note, taken, area ?? { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }, avoid ?? []);
    }
  };
</script></body></html>`;

const overlaps = (left: Rect, right: Rect) =>
  left.x < right.x + right.width &&
  left.x + left.width > right.x &&
  left.y < right.y + right.height &&
  left.y + left.height > right.y;

/**
 * A transparent window over the display that holds the target window. It takes no clicks
 * and no focus, so the app underneath behaves as if it were not there.
 */
export function makeLiveOverlay(
  platform: NodeJS.Platform,
  create: (options: Electron.BrowserWindowConstructorOptions) => Electron.BrowserWindow,
  /** Hyprland only: Wayland ignores the position a window asks for, so the compositor is told. */
  placement?: LiveLinuxPlacement,
) {
  const title = `${TRITONAI_APP_BASE_NAME} Live highlight`;
  let current: { readonly window: Electron.BrowserWindow; readonly loaded: Promise<void> } | null =
    null;
  /** Rises with every show and clear, so a page that loads late draws nothing stale. */
  let drawing = 0;

  const ensure = (bounds: Electron.Rectangle) => {
    if (current !== null && !current.window.isDestroyed()) {
      current.window.setBounds(bounds);
      return current;
    }
    const window = create({
      ...bounds,
      alwaysOnTop: true,
      backgroundColor: "#00000000",
      enableLargerThanScreen: true,
      focusable: false,
      frame: false,
      fullscreenable: false,
      hasShadow: false,
      maximizable: false,
      minimizable: false,
      movable: false,
      resizable: false,
      roundedCorners: false,
      show: false,
      skipTaskbar: true,
      title,
      transparent: true,
      ...(platform === "darwin" ? { type: "panel" } : {}),
      webPreferences: {
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    window.setIgnoreMouseEvents(true);
    window.setAlwaysOnTop(true, "screen-saver");
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    // Hyprland finds this window by its title, so the page must not rename it.
    if (placement !== undefined) window.on("page-title-updated", (event) => event.preventDefault());
    current = {
      window,
      loaded: window.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(OVERLAY_HTML)),
    };
    return current;
  };

  const clear = () => {
    drawing++;
    // Reaches Hyprland after the window below is hidden, and after a show still on its way.
    void placement?.release("overlay").catch(() => undefined);
    const window = current?.window;
    if (!window || window.isDestroyed()) return;
    window.hide();
    void window.webContents.executeJavaScript("window.renderLive?.([])").catch(() => undefined);
  };

  /** Draws the marks that fall on the overlay, measured from where the overlay really is. */
  const render = (window: Electron.BrowserWindow, request: LiveDrawing, bounds: Rect) => {
    const marks = request.marks
      .filter((mark) => overlaps(mark.frame, bounds))
      .map((mark) => ({
        ...mark,
        frame: { ...mark.frame, x: mark.frame.x - bounds.x, y: mark.frame.y - bounds.y },
      }));
    // The note is placed within the target window, which may be smaller than the display.
    const area = {
      ...request.window,
      x: request.window.x - bounds.x,
      y: request.window.y - bounds.y,
    };
    const avoid = (request.avoid ?? []).map((rect) => ({
      ...rect,
      x: rect.x - bounds.x,
      y: rect.y - bounds.y,
    }));
    // JSON.stringify makes each argument a literal, so no text from outside runs as code.
    const call = [marks, request.note ?? null, area, avoid].map((value) => JSON.stringify(value));
    return window.webContents.executeJavaScript(`window.renderLive(${call.join(", ")})`);
  };

  const showPlaced = (hyprland: LiveLinuxPlacement, request: LiveDrawing, mine: number) => {
    void hyprland
      .prepare("overlay", title, request.window, undefined)
      .then(async (at) => {
        if (mine !== drawing || at === undefined) return;
        const overlay = ensure({
          x: Math.round(at.x),
          y: Math.round(at.y),
          width: Math.max(1, Math.round(at.width)),
          height: Math.max(1, Math.round(at.height)),
        });
        await overlay.loaded;
        if (mine !== drawing || overlay.window.isDestroyed()) return;
        // The app's appearance sync paints every window's background, this one included.
        overlay.window.setBackgroundColor("#00000000");
        overlay.window.showInactive();
        // Electron cannot see where a Wayland window is. Hyprland can.
        const bounds = (await hyprland.settle("overlay", title, at)) ?? at;
        if (mine !== drawing || overlay.window.isDestroyed()) return;
        await render(overlay.window, request, bounds);
      })
      .catch(() => undefined);
  };

  const show = (request: LiveDrawing) => {
    const mine = ++drawing;
    if (placement !== undefined) {
      showPlaced(placement, request, mine);
      return;
    }
    const display = Electron.screen.getDisplayMatching({
      x: Math.round(request.window.x),
      y: Math.round(request.window.y),
      width: Math.max(1, Math.round(request.window.width)),
      height: Math.max(1, Math.round(request.window.height)),
    });
    const overlay = ensure(display.bounds);
    void overlay.loaded
      .then(async () => {
        if (mine !== drawing || overlay.window.isDestroyed()) return;
        // An opaque background here would cover the whole display, so it is cleared each time.
        overlay.window.setBackgroundColor("#00000000");
        overlay.window.showInactive();
        // The window manager may place the window elsewhere than asked; draw from where it is.
        await render(overlay.window, request, overlay.window.getBounds());
      })
      .catch(() => undefined);
  };

  const destroy = () => {
    drawing++;
    const window = current?.window;
    current = null;
    if (window && !window.isDestroyed()) window.destroy();
    void placement?.release("overlay").catch(() => undefined);
  };

  return {
    show,
    clear,
    destroy,
    owns: (window: Electron.BrowserWindow) => current?.window === window,
  };
}
