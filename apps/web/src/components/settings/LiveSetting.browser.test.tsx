import type { DesktopBridge, DesktopLiveState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ control, children }) => (
    <div>
      {control}
      {children}
    </div>
  ),
}));

import { LiveSetting } from "./LiveSetting";

const OFF: DesktopLiveState = {
  available: false,
  reason: "turned-off",
  enabled: false,
  active: false,
  shortcut: "Control+Alt+Space",
};
const ON: DesktopLiveState = { ...OFF, available: true, enabled: true };
delete (ON as { reason?: string }).reason;

function installBridge(initial: DesktopLiveState) {
  const setLiveEnabled = vi.fn(async (enabled: boolean) => (enabled ? ON : OFF));
  const bridge = {
    getLiveState: async () => initial,
    onLiveState: () => () => undefined,
    setLiveEnabled,
  } satisfies Pick<DesktopBridge, "getLiveState" | "onLiveState" | "setLiveEnabled">;
  window.desktopBridge = bridge as unknown as DesktopBridge;
  return {
    setLiveEnabled,
    [Symbol.dispose]: () => void Reflect.deleteProperty(window, "desktopBridge"),
  };
}

describe("the Live switch in Labs", () => {
  it("turns Live on through the desktop app and then gives the shortcut", async () => {
    using bridge = installBridge(OFF);
    await using _screen = await render(<LiveSetting />, { router: false });

    const toggle = page.getByRole("switch", { name: "Live (experimental)" });
    await expect.element(toggle).not.toBeChecked();
    await expect.element(page.getByRole("status")).not.toBeInTheDocument();
    await toggle.click();

    expect(bridge.setLiveEnabled).toHaveBeenCalledWith(true);
    await expect.element(toggle).toBeChecked();
    // The keys are spelled for the computer the test runs on.
    await expect
      .poll(() => document.querySelector('[role="status"]')?.textContent)
      .toMatch(/^Live is on\. Press .+ in any app to open it\.$/);
  });

  it("turns Live off again", async () => {
    using bridge = installBridge(ON);
    await using _screen = await render(<LiveSetting />, { router: false });

    const toggle = page.getByRole("switch", { name: "Live (experimental)" });
    await expect.element(toggle).toBeChecked();
    await toggle.click();

    expect(bridge.setLiveEnabled).toHaveBeenCalledWith(false);
    await expect.element(toggle).not.toBeChecked();
  });

  it("shows nothing outside a desktop app that knows the switch", async () => {
    await using screen = await render(<LiveSetting />, { router: false });
    expect(screen.container.textContent).toBe("");
  });
});
