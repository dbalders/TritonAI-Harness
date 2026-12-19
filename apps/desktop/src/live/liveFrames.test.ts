import { assert, describe, it } from "@effect/vitest";

import { toScreenFrames } from "./liveFrames.ts";

const window = { x: 400, y: 300, width: 800, height: 600 };
/** A toolbar across the top, a button in it, and a status bar along the bottom, window-local. */
const local = [
  { x: 0, y: 0, w: 800, h: 40 },
  { x: 700, y: 8, w: 80, h: 24 },
  { x: 0, y: 580, w: 800, h: 20 },
];

describe("reading the driver's frames against the window bounds", () => {
  it("keeps frames that are already in the desktop's space", () => {
    const desktop = local.map((frame) => ({
      ...frame,
      x: frame.x + window.x,
      y: frame.y + window.y,
    }));
    const placed = toScreenFrames(desktop, window, 2);
    assert.strictEqual(placed.space, "desktop");
    assert.strictEqual(placed.fit, 1);
    assert.deepEqual(placed.frames[1], { x: 1100, y: 308, width: 80, height: 24 });
  });

  it("moves window-local frames to where the window is", () => {
    const placed = toScreenFrames(local, window, 2);
    assert.strictEqual(placed.space, "window");
    assert.deepEqual(placed.frames[1], { x: 1100, y: 308, width: 80, height: 24 });
  });

  it("scales screenshot pixels down on a sharper display", () => {
    const pixels = local.map(({ x, y, w, h }) => ({ x: x * 2, y: y * 2, w: w * 2, h: h * 2 }));
    const placed = toScreenFrames(pixels, window, 2);
    assert.strictEqual(placed.space, "window-pixels");
    assert.deepEqual(placed.frames[1], { x: 1100, y: 308, width: 80, height: 24 });
  });

  it("never places a frame that falls outside the window", () => {
    const scrolledAway = { x: window.x + 20, y: window.y + 900, w: 200, h: 30 };
    const desktop = local.map((frame) => ({
      ...frame,
      x: frame.x + window.x,
      y: frame.y + window.y,
    }));
    const placed = toScreenFrames([...desktop, scrolledAway], window, 1);
    assert.strictEqual(placed.space, "desktop");
    assert.strictEqual(placed.frames[3], undefined);
    assert.strictEqual(placed.fit, 0.75);
  });

  it("keeps the desktop reading for a maximized window just under the menu bar", () => {
    // Both readings keep every frame, and the window-local one reaches 25 points lower.
    const maximized = { x: 0, y: 25, width: 1440, height: 875 };
    const desktop = [
      { x: 0, y: 25, w: 1440, h: 52 },
      { x: 1300, y: 37, w: 80, h: 28 },
      { x: 0, y: 77, w: 240, h: 700 },
    ];
    const placed = toScreenFrames(desktop, maximized, 2);
    assert.strictEqual(placed.space, "desktop");
    assert.deepEqual(placed.frames[1], { x: 1300, y: 37, width: 80, height: 28 });
  });

  it("trusts the frame that is the window itself", () => {
    const maximized = { x: 0, y: 25, width: 1440, height: 875 };
    const button = { x: 1300, y: 12, w: 80, h: 28 };
    const windowLocal = toScreenFrames([{ x: 0, y: 0, w: 1440, h: 875 }, button], maximized, 2);
    assert.strictEqual(windowLocal.space, "window");
    assert.deepEqual(windowLocal.frames[1], { x: 1300, y: 37, width: 80, height: 28 });
    const desktop = toScreenFrames(
      [
        { x: 0, y: 25, w: 1440, h: 875 },
        { ...button, y: 37 },
      ],
      maximized,
      2,
    );
    assert.strictEqual(desktop.space, "desktop");
    assert.deepEqual(desktop.frames[1], { x: 1300, y: 37, width: 80, height: 28 });
  });

  it("places nothing when no reading puts a frame inside the window", () => {
    const placed = toScreenFrames([{ x: 5_000, y: 5_000, w: 10, h: 10 }], window, 2);
    assert.deepEqual(placed.frames, [undefined]);
    assert.strictEqual(placed.fit, 0);
  });
});
