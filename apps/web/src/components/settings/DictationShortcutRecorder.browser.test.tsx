import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { DEFAULT_DICTATION_KEY } from "@t3tools/contracts";
import { act, render } from "../../../test/render";
import { DictationShortcutRecorder } from "./DictationShortcutRecorder";

function Settings() {
  const [value, setValue] = useState(DEFAULT_DICTATION_KEY);
  return <DictationShortcutRecorder value={value} onChange={setValue} />;
}

it("records the complete hold, cancels without overwriting it, and restores Right Option", async () => {
  const check = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  vi.stubGlobal("desktopBridge", { dictation: check });
  try {
    await using screen = await render(<Settings />);
    const button = screen.getByRole("button", { name: /Change dictation shortcut/ });
    await button.click();
    await userEvent.keyboard("{Control>}{Shift>}d{/Shift}{/Control}");
    await expect.element(button).toHaveTextContent("ControlShiftD");
    await button.click();
    await userEvent.keyboard("{Alt>}{Escape}{/Alt}");
    await expect.element(button).toHaveTextContent("ControlShiftD");
    await button.click();
    // The browser driver's Alt token always sends AltLeft. Exercise the actual
    // right-hand code and a modifier-only hold without a printable key.
    for (const [type, code] of [
      ["keydown", "ControlLeft"],
      ["keydown", "AltRight"],
      ["keyup", "AltRight"],
      ["keyup", "ControlLeft"],
    ] as const) {
      await act(async () => {
        button.element().dispatchEvent(new KeyboardEvent(type, { code, bubbles: true }));
      });
    }
    await expect.element(button).toHaveTextContent("Left ControlRight Option");
    let approve!: (available: boolean) => void;
    check.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        approve = resolve;
      }),
    );
    await button.click();
    await userEvent.keyboard("{Shift}");
    await screen.getByRole("button", { name: "Reset" }).click();
    await act(async () => approve(true));
    await expect.element(button).toHaveTextContent("Right Option");
  } finally {
    vi.unstubAllGlobals();
  }
});
