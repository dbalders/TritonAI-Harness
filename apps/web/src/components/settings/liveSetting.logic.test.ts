import type { DesktopLiveState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { liveSettingNote, liveSwitchLocked } from "./liveSetting.logic";

const state = (change: Partial<DesktopLiveState>): DesktopLiveState => ({
  available: false,
  active: false,
  shortcut: "Control+Alt+Space",
  ...change,
});
const ready = (shortcut: string) => `ready ${shortcut}`;

describe("the note under the Live switch in Labs", () => {
  it("says nothing until the desktop app has answered", () => {
    expect(liveSettingNote(null, "", ready)).toBeNull();
  });

  it("says nothing while Live is off, which the switch already shows", () => {
    expect(
      liveSettingNote(state({ enabled: false, reason: "turned-off" }), "Ctrl+Alt+Space", ready),
    ).toBeNull();
  });

  it("gives the shortcut once Live is on and can be used", () => {
    expect(
      liveSettingNote(state({ enabled: true, available: true }), "Ctrl+Alt+Space", ready),
    ).toBe("ready Ctrl+Alt+Space");
  });

  it("says what is still missing when Live is on and cannot be used yet", () => {
    expect(
      liveSettingNote(state({ enabled: true, reason: "computer-use-off" }), "⌃⌥Space", ready),
    ).toBe("Turn on computer use in Settings > General, then press ⌃⌥Space again.");
    expect(liveSettingNote(state({ enabled: true, reason: "permissions" }), "⌃⌥Space", ready)).toBe(
      "Live needs Accessibility and Screen Recording access. Allow both in Settings > General, then press ⌃⌥Space again.",
    );
    expect(liveSettingNote(state({ enabled: true }), "⌃⌥Space", ready)).toBe(
      "Live isn't available right now.",
    );
  });

  it("says so on a computer Live cannot run on, on or off", () => {
    for (const enabled of [true, false])
      expect(
        liveSettingNote(
          state({ enabled, reason: "unsupported-platform" }),
          "Ctrl+Alt+Space",
          ready,
        ),
      ).toBe("Live works on macOS for now.");
  });

  it("says nothing for a desktop app too old to know the switch", () => {
    expect(liveSettingNote(state({ reason: "computer-use-off" }), "⌃⌥Space", ready)).toBeNull();
  });
});

describe("whether the Live switch can be changed", () => {
  it.each([
    ["before the desktop app has answered", null, true],
    ["off on a computer Live cannot run on", state({ reason: "unsupported-platform" }), true],
    [
      "on, on a computer Live cannot run on, so it can still be turned off",
      state({ enabled: true, reason: "unsupported-platform" }),
      false,
    ],
    ["off where Live can run", state({ enabled: false, reason: "turned-off" }), false],
    ["on and usable", state({ enabled: true, available: true }), false],
  ] as const)("%s", (_name, input, locked) => {
    expect(liveSwitchLocked(input)).toBe(locked);
  });
});
