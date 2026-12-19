import type { DesktopLiveState } from "@t3tools/contracts";

import { m, type MessageResolver } from "~/i18n/messages";
import { liveUnavailableMessage } from "../live/liveBar.logic";

/** What the Labs row says under its description, or null when it has nothing to add. */
export function liveSettingNote(
  state: DesktopLiveState | null,
  shortcut: string,
  ready: (shortcut: string) => string,
  resolve: MessageResolver = m,
): string | null {
  if (state === null) return null;
  if (state.available) return ready(shortcut);
  // A computer Live cannot run on is worth saying whether the switch is on or off.
  if (state.reason === "unsupported-platform")
    return liveUnavailableMessage(state, shortcut, resolve);
  // Off is what the switch already shows.
  if (state.enabled !== true || state.reason === "turned-off") return null;
  return liveUnavailableMessage(state, shortcut, resolve);
}

/** The switch is locked while Live is off on a computer it cannot run on. */
export function liveSwitchLocked(state: DesktopLiveState | null): boolean {
  return state === null || (state.enabled !== true && state.reason === "unsupported-platform");
}
