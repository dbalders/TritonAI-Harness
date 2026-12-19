import type { DesktopLiveState } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { isMacPlatform } from "~/lib/utils";
import { acceleratorLabel } from "../live/liveBar.logic";
import { liveSettingNote, liveSwitchLocked } from "./liveSetting.logic";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/**
 * The Labs switch for Live. The desktop app keeps the setting, since it holds the global
 * shortcut, so the row exists only in a desktop shell that knows the switch.
 */
export function LiveSetting() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const [state, setState] = useState<DesktopLiveState | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const getState = bridge?.getLiveState;
  const onState = bridge?.onLiveState;
  const setEnabled = bridge?.setLiveEnabled;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to the desktop app's Live state and stop listening on unmount.
  useEffect(() => {
    if (!getState) return;
    let current = true;
    const unsubscribe = onState?.((next) => {
      if (current) setState(next);
    });
    void getState().then(
      (next) => {
        if (current) setState(next);
      },
      () => undefined,
    );
    return () => {
      current = false;
      unsubscribe?.();
    };
  }, [getState, onState]);

  if (!getState || !setEnabled) return null;
  const enabled = state?.enabled === true;
  const shortcut =
    state === null ? "" : acceleratorLabel(state.shortcut, isMacPlatform(navigator.platform));
  const note = liveSettingNote(
    state,
    shortcut,
    (keys) => gt("Live is on. Press {shortcut} in any app to open it.", { shortcut: keys }),
    m,
  );
  const update = (next: boolean) => {
    setPending(true);
    setFailed(false);
    void setEnabled(next)
      .then(setState, () => setFailed(true))
      .finally(() => setPending(false));
  };

  return (
    <SettingsRow
      {...searchableSetting("experimental-live")}
      devicePreference
      description={gt(
        "A floating bar that points out controls in other apps and carries out typed tasks there, using campus models. It stays out of password fields and terminals, and asks before steps that look destructive or reach someone else.",
      )}
      control={
        <Switch
          checked={enabled}
          disabled={pending || liveSwitchLocked(state)}
          onCheckedChange={(checked) => update(Boolean(checked))}
          aria-label={gt("Live (experimental)")}
        />
      }
    >
      {note === null ? null : (
        <p className="mt-2 text-xs text-muted-foreground" role="status">
          {note}
        </p>
      )}
      {failed ? (
        <p className="mt-2 text-xs text-destructive" role="alert">
          {gt("Could not change Live. Try again.")}
        </p>
      ) : null}
    </SettingsRow>
  );
}
