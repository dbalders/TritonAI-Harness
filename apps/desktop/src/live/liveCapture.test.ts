import { assert, describe, it } from "@effect/vitest";
import type { WindowInfo, WindowStateOutput } from "@trycua/cua-driver";

import { chooseTargetWindow, toSnapshot } from "./liveCapture.ts";

const OWN_PID = 4_242;

const window = (overrides: Partial<WindowInfo>): WindowInfo => ({
  windowId: 1n,
  pid: 100,
  appName: "Mail",
  title: "Inbox",
  bounds: { x: 0, y: 25, width: 900, height: 700 },
  isOnScreen: true,
  zIndex: 1n,
  layer: 0,
  ...overrides,
});

describe("choosing the window Live points into", () => {
  it("takes the window in front that is not this app", () => {
    const target = chooseTargetWindow(
      [
        window({ windowId: 1n, appName: "Notes", zIndex: 3n }),
        window({ windowId: 2n, appName: "TritonAI Harness", pid: OWN_PID, zIndex: 9n }),
        window({ windowId: 3n, appName: "Mail", pid: 300, zIndex: 7n, title: "Inbox" }),
      ],
      OWN_PID,
    );
    assert.deepEqual(target, {
      pid: 300,
      windowId: 3n,
      app: "Mail",
      title: "Inbox",
      bounds: { x: 0, y: 25, width: 900, height: 700 },
    });
  });

  it.each([
    ["a capture indicator", { kind: "window_sharing_indicator" }],
    ["a window with no stacking order", { zIndex: undefined }],
    ["a window with no process", { pid: undefined }],
    ["a minimized window", { minimized: true }],
    ["a window on another space", { onCurrentSpace: false }],
    ["the menu bar's layer", { layer: 25 }],
    ["a window that is off screen", { isOnScreen: false }],
    ["an empty window", { bounds: { x: 0, y: 0, width: 0, height: 0 } }],
  ] as ReadonlyArray<readonly [string, Partial<WindowInfo>]>)("skips %s", (_name, overrides) => {
    const behind = window({ windowId: 1n, appName: "Notes", zIndex: 2n });
    const target = chooseTargetWindow(
      [behind, window({ windowId: 2n, zIndex: 8n, ...overrides })],
      OWN_PID,
    );
    assert.strictEqual(target?.windowId, 1n);
  });

  it("has no target when only this app is on screen", () => {
    assert.strictEqual(chooseTargetWindow([window({ pid: OWN_PID })], OWN_PID), undefined);
  });
});

describe("mapping a driver read to a snapshot", () => {
  const state: WindowStateOutput = {
    pid: 300,
    windowId: 3n,
    appName: "Mail",
    windowTitle: "Inbox — 4 messages",
    truncated: true,
    images: [],
    elements: [
      { elementIndex: 0n, role: "AXToolbar", depth: 1, label: "Toolbar" },
      {
        elementIndex: 1n,
        role: "AXButton",
        depth: 2,
        parentIndex: 0n,
        label: "Reply All",
        automationId: "reply-all",
        enabled: true,
        actions: ["AXPress"],
        frame: { x: 10, y: 20, w: 30, h: 40 },
      },
      {
        elementIndex: 2n,
        role: "AXTextField",
        depth: 2,
        parentIndex: 0n,
        label: "Search",
        value: "quarterly budget",
        valueDescription: "search text",
      },
      {
        elementIndex: 3n,
        role: "AXSecureTextField",
        depth: 2,
        label: "Password",
        value: "hunter2",
        isPassword: true,
      },
    ],
  };
  const snapshot = toSnapshot({
    id: "live-1",
    platform: "macos",
    target: {
      pid: 300,
      windowId: 3n,
      app: "Mail",
      title: "Inbox",
      bounds: { x: 0, y: 0, width: 1, height: 1 },
    },
    state,
    captureMs: 12,
  });

  it("keeps what names and places a control", () => {
    assert.strictEqual(snapshot.app, "Mail");
    assert.strictEqual(snapshot.windowTitle, "Inbox — 4 messages");
    assert.strictEqual(snapshot.truncated, true);
    assert.deepEqual(snapshot.elements[1], {
      index: 1,
      role: "AXButton",
      depth: 2,
      parentIndex: 0,
      label: "Reply All",
      automationId: "reply-all",
      enabled: true,
      actions: ["AXPress"],
      frame: { x: 10, y: 20, w: 30, h: 40 },
    });
  });

  it("never copies what is typed in a field", () => {
    assert.isFalse(JSON.stringify(snapshot).includes("quarterly budget"));
    assert.isFalse(JSON.stringify(snapshot).includes("hunter2"));
    assert.strictEqual(snapshot.elements[3]?.isPassword, true);
  });
});
