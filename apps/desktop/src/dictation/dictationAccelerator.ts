import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import { snapShotShortcutSystemConflict, toElectronAccelerator } from "../snapShot/snapShot.ts";

export function dictationAccelerator(key: string) {
  const shortcut = parseKeybindingShortcut(key.replace("Command", "mod"));
  if (!shortcut) return null;
  // Shift with a function key doesn't type text or extend a selection.
  const shiftFunctionKey = /^Shift\+F\d+$/.test(key);
  if (!shiftFunctionKey && snapShotShortcutSystemConflict(shortcut)) return null;
  return toElectronAccelerator(shortcut);
}
