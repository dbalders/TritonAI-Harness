import type {
  DesktopBridge,
  DesktopLiveLocateResult,
  DesktopLiveShown,
  DesktopLiveState,
} from "@t3tools/contracts";

export type { DesktopLiveLocateResult, DesktopLiveShown, DesktopLiveState };

export type DesktopLiveChoice = Extract<DesktopLiveShown, { kind: "choices" }>["options"][number];

const LIVE_METHODS = [
  "getLiveState",
  "onLiveState",
  "liveLocate",
  "liveResolve",
  "liveChoose",
  "liveClear",
  "liveClose",
] as const;

/** `liveAct` and `liveConfirm` stay optional: a desktop without them still guides. */
export type DesktopLiveBridge = Required<Pick<DesktopBridge, (typeof LIVE_METHODS)[number]>> &
  Pick<DesktopBridge, "liveAct" | "liveConfirm">;

/** The desktop bridge when this page runs in a desktop shell that has Live, otherwise null. */
export function readLiveBridge(): DesktopLiveBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = window.desktopBridge;
  if (!bridge) return null;
  return LIVE_METHODS.every((method) => typeof bridge[method] === "function")
    ? (bridge as DesktopLiveBridge)
    : null;
}
