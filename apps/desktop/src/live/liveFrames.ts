import type { Frame } from "@t3tools/shared/liveTargetModel";

export type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/**
 * How the driver's element frames relate to the window bounds from `listWindows`. The driver
 * does not say and it can differ by platform, so each capture works it out from the frames.
 * `window-pixels` is window-local like `window`, but in screenshot pixels.
 */
const SCREEN_FRAME_SPACES = ["desktop", "window", "window-pixels"] as const;
export type ScreenFrameSpace = (typeof SCREEN_FRAME_SPACES)[number];

/** Borders and focus rings may sit a little outside the window they belong to. */
const EDGE_TOLERANCE = 2;

const convert = (space: ScreenFrameSpace, frame: Frame, window: Rect, scale: number): Rect => {
  if (space === "desktop") return { x: frame.x, y: frame.y, width: frame.w, height: frame.h };
  const unit = space === "window-pixels" ? scale : 1;
  return {
    x: window.x + frame.x / unit,
    y: window.y + frame.y / unit,
    width: frame.w / unit,
    height: frame.h / unit,
  };
};

const insideWindow = (rect: Rect, window: Rect) =>
  rect.width > 0 &&
  rect.height > 0 &&
  rect.x >= window.x - EDGE_TOLERANCE &&
  rect.y >= window.y - EDGE_TOLERANCE &&
  rect.x + rect.width <= window.x + window.width + EDGE_TOLERANCE &&
  rect.y + rect.height <= window.y + window.height + EDGE_TOLERANCE;

/** macOS accessibility reports screen coordinates, and the Linux reader converts to them. */
const EXPECTED_SPACE: ScreenFrameSpace = "desktop";
/** How much larger another reading's share must be before it replaces the expected one. */
const CLEAR_MARGIN = 0.15;
/** A frame this close to the window's bounds is the window's own element. */
const ANCHOR_TOLERANCE = 3;

const isWindowItself = (rect: Rect, window: Rect) =>
  Math.abs(rect.x - window.x) <= ANCHOR_TOLERANCE &&
  Math.abs(rect.y - window.y) <= ANCHOR_TOLERANCE &&
  Math.abs(rect.width - window.width) <= ANCHOR_TOLERANCE &&
  Math.abs(rect.height - window.height) <= ANCHOR_TOLERANCE;

/**
 * Puts element frames into the space of the window bounds. The reading under which some
 * frame is the window itself is certain. Without one, the expected reading stands unless
 * another puts a clearly larger share of frames inside the window; `fit` is that share. A
 * frame left outside the window comes back as `undefined` and must never be drawn.
 */
export const toScreenFrames = (
  frames: ReadonlyArray<Frame>,
  window: Rect,
  /** Screenshot pixels per unit of window bounds. 1 leaves `window-pixels` out. */
  scale: number,
) => {
  const readings = SCREEN_FRAME_SPACES.filter(
    (space) => space !== "window-pixels" || (Number.isFinite(scale) && scale > 0 && scale !== 1),
  ).map((space) => {
    const converted = frames.map((frame) => convert(space, frame, window, scale));
    const kept = converted.filter((rect) => insideWindow(rect, window));
    const fit = converted.length === 0 ? 0 : kept.length / converted.length;
    // Points read as pixels all land inside the window, bunched in one corner. The right
    // reading also reaches the far edges, because some frame spans the window.
    const reach = Math.min(
      1,
      Math.max(0, ...kept.map((rect) => rect.x + rect.width - window.x)) / window.width,
      Math.max(0, ...kept.map((rect) => rect.y + rect.height - window.y)) / window.height,
    );
    return {
      space,
      frames: converted.map((rect) => (insideWindow(rect, window) ? rect : undefined)),
      fit,
      score: fit * reach,
      anchored: converted.some((rect) => isWindowItself(rect, window)),
    };
  });
  // Earlier readings win a tie: they change the numbers least.
  const best = readings.reduce<(typeof readings)[number] | undefined>(
    (winner, reading) => (winner === undefined || reading.score > winner.score ? reading : winner),
    undefined,
  );
  const expected = readings.find((reading) => reading.space === EXPECTED_SPACE);
  // A window near the screen's corner makes two readings differ by a few points only, and
  // the wrong one can reach further. That must not move every ring off its control.
  const chosen =
    readings.find((reading) => reading.anchored) ??
    (expected !== undefined &&
    expected.score > 0 &&
    (best === undefined || best.fit <= expected.fit + CLEAR_MARGIN)
      ? expected
      : best);
  return chosen === undefined || chosen.score === 0
    ? { space: "desktop" as const, frames: frames.map(() => undefined), fit: 0 }
    : { space: chosen.space, frames: chosen.frames, fit: chosen.fit };
};
