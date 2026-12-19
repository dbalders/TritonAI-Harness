import type { WindowElement, WindowInfo, WindowStateOutput } from "@trycua/cua-driver";
import type { Snapshot, SnapshotElement } from "@t3tools/shared/liveTargetModel";

import type { Rect } from "./liveFrames.ts";

/** The window Live points into. `windowId` stays a bigint: the driver's ids do not fit a number. */
export type LiveTarget = {
  readonly pid: number;
  readonly windowId: bigint;
  readonly app: string;
  readonly title: string;
  readonly bounds: Rect;
};

/** macOS puts the menu bar, the Dock and status items on other layers. */
const ORDINARY_WINDOW_LAYER = 0;

/**
 * The window in front that is not this app. Stacking order comes from `zIndex` only: the
 * driver says array position means nothing, so a window without one is never chosen.
 */
export const chooseTargetWindow = (
  windows: ReadonlyArray<WindowInfo>,
  ownPid: number,
): LiveTarget | undefined => {
  let front: (WindowInfo & { readonly pid: number; readonly zIndex: bigint }) | undefined;
  for (const window of windows) {
    const { pid, zIndex } = window;
    if (pid === undefined || pid === ownPid || zIndex === undefined) continue;
    // A `kind` marks something that is not one of the app's windows, such as a capture indicator.
    if (window.kind !== undefined) continue;
    if (!window.isOnScreen || window.minimized === true || window.onCurrentSpace === false)
      continue;
    if ((window.layer ?? ORDINARY_WINDOW_LAYER) !== ORDINARY_WINDOW_LAYER) continue;
    if (window.bounds.width <= 0 || window.bounds.height <= 0) continue;
    if (front === undefined || zIndex > front.zIndex) front = { ...window, pid, zIndex };
  }
  return front === undefined
    ? undefined
    : {
        pid: front.pid,
        windowId: front.windowId,
        app: front.appName,
        title: front.title,
        bounds: front.bounds,
      };
};

/** A field's contents (`value`) are the person's own text and are never copied. */
const toSnapshotElement = (element: WindowElement): SnapshotElement => ({
  index: Number(element.elementIndex),
  role: element.role,
  depth: element.depth,
  ...(element.parentIndex === undefined ? {} : { parentIndex: Number(element.parentIndex) }),
  ...(element.label === undefined ? {} : { label: element.label }),
  ...(element.valueDescription === undefined ? {} : { valueDescription: element.valueDescription }),
  ...(element.automationId === undefined ? {} : { automationId: element.automationId }),
  ...(element.enabled === undefined ? {} : { enabled: element.enabled }),
  ...(element.selected === undefined ? {} : { selected: element.selected }),
  ...(element.isPassword === undefined ? {} : { isPassword: element.isPassword }),
  ...(element.inWebContent === undefined ? {} : { inWebContent: element.inWebContent }),
  ...(element.actions === undefined ? {} : { actions: element.actions }),
  ...(element.frame === undefined ? {} : { frame: element.frame }),
});

/** Maps one driver read to the shared snapshot. Frames stay as the driver gave them. */
export const toSnapshot = (input: {
  readonly id: string;
  readonly platform: Snapshot["platform"];
  readonly target: LiveTarget;
  readonly state: WindowStateOutput;
  readonly captureMs: number;
}): Snapshot => {
  const windowTitle = input.state.windowTitle ?? input.target.title;
  return {
    id: input.id,
    platform: input.platform,
    app: input.state.appName ?? input.target.app,
    ...(windowTitle.length === 0 ? {} : { windowTitle }),
    captureMs: input.captureMs,
    ...(input.state.truncated === undefined ? {} : { truncated: input.state.truncated }),
    elements: (input.state.elements ?? []).map(toSnapshotElement),
  };
};
