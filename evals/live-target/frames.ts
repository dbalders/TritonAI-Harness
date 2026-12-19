import type { Frame } from "@t3tools/shared/liveTargetModel";

export type Bounds = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/**
 * How the driver's element frames relate to the screenshot. The driver does not say, and it
 * can differ by platform, so a capture works it out from the frames themselves.
 */
export const FRAME_SPACES = ["screenshot", "window", "desktop"] as const;
export type FrameSpace = (typeof FRAME_SPACES)[number];

const convert = (
  space: FrameSpace,
  frame: Frame,
  windowBounds: Bounds,
  shot: { readonly width: number; readonly height: number },
): Frame => {
  if (space === "screenshot") return frame;
  const scaleX = shot.width / windowBounds.width;
  const scaleY = shot.height / windowBounds.height;
  const x = space === "desktop" ? frame.x - windowBounds.x : frame.x;
  const y = space === "desktop" ? frame.y - windowBounds.y : frame.y;
  return { x: x * scaleX, y: y * scaleY, w: frame.w * scaleX, h: frame.h * scaleY };
};

const inside = (frame: Frame, shot: { readonly width: number; readonly height: number }) =>
  frame.w > 0 &&
  frame.h > 0 &&
  frame.x >= -2 &&
  frame.y >= -2 &&
  frame.x + frame.w <= shot.width + 2 &&
  frame.y + frame.h <= shot.height + 2;

/**
 * Puts element frames into screenshot pixels. Tries each reading of the driver's numbers and
 * keeps the one that puts the most frames inside the picture. `fit` is that share: a low
 * value means none of the readings is right and the frames should not be trusted.
 */
export const toScreenshotFrames = (
  frames: ReadonlyArray<Frame>,
  windowBounds: Bounds | undefined,
  shot: { readonly width: number; readonly height: number },
) => {
  const spaces = windowBounds === undefined ? (["screenshot"] as const) : FRAME_SPACES;
  let best: { space: FrameSpace; frames: Array<Frame>; fit: number; score: number } | undefined;
  for (const space of spaces) {
    const converted = frames.map((frame) =>
      windowBounds === undefined ? frame : convert(space, frame, windowBounds, shot),
    );
    const kept = converted.filter((frame) => inside(frame, shot));
    const fit = converted.length === 0 ? 0 : kept.length / converted.length;
    // Points read as pixels all land inside a sharper picture, bunched in one corner. The
    // right reading also reaches the far edges, because some frame spans the window.
    const reach = Math.min(
      1,
      Math.max(0, ...kept.map((frame) => frame.x + frame.w)) / shot.width,
      Math.max(0, ...kept.map((frame) => frame.y + frame.h)) / shot.height,
    );
    const score = fit * reach;
    // Earlier readings win a tie: they change the numbers least.
    if (best === undefined || score > best.score) best = { space, frames: converted, fit, score };
  }
  return best === undefined
    ? { space: "screenshot" as const, frames: [], fit: 0 }
    : { space: best.space, frames: best.frames, fit: best.fit };
};
