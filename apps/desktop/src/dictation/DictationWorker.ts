// @effect-diagnostics globalTimers:off -- Isolated Mac shortcut helper, outside the Effect runtime.
import type { DictationKey } from "@t3tools/contracts";
import { loadMacSkillInput } from "../skillRecording/MacSkillInput.ts";
import { makeDictationHold } from "./dictationHold.ts";
import { macDictationTarget } from "./MacDictationTarget.ts";

// Use the side-specific device flags (as in SnapShot) for modifiers and virtual key codes for Fn keys.
const codes: Record<DictationKey, number> = {
  "Right Option": 0x40,
  "Left Option": 0x20,
  "Right Control": 0x2000,
  "Left Control": 0x01,
  "Right Shift": 0x04,
  "Left Shift": 0x02,
  "Right Command": 0x10,
  "Left Command": 0x08,
  F1: 122,
  F2: 120,
  F3: 99,
  F4: 118,
  F5: 96,
  F6: 97,
  F7: 98,
  F8: 100,
  F9: 101,
  F10: 109,
  F11: 103,
  F12: 111,
  F13: 105,
  F14: 107,
  F15: 113,
  F16: 106,
  F17: 64,
  F18: 79,
  F19: 80,
  F20: 90,
};
process.once("disconnect", () => process.exit(0));

async function run() {
  const native = await loadMacSkillInput();
  const { call, D } = native;
  const keyboard = native.forApp(process.ppid);
  const key = process.argv[2] as DictationKey;
  const code = codes[key];
  if (code === undefined) return process.exit(1);
  const modifier = !key.startsWith("F");
  const down = () => (modifier ? (Number(keyboard.flags()) & code) !== 0 : keyboard.keyDown(code));
  const keyPresses = () =>
    call<number>("cg", "CGEventSourceCounterForEventType", D.U32, [D.I32, D.U32], [0, 10]);
  let presses = 0;
  // Function keys repeat. Modifier holds must stay clear of ordinary shortcuts.
  const interrupted = () =>
    (Number(keyboard.flags()) & 0x207f & ~(modifier ? code : 0)) !== 0 ||
    keyboard.keyDown(53) ||
    (modifier && keyPresses() !== presses);
  let held = down();
  let pending: ReturnType<typeof setTimeout> | undefined;
  const hold = makeDictationHold(
    () => macDictationTarget(native, process.ppid),
    (event) => process.send?.(event),
  );
  process.on("message", hold.receive);
  setInterval(() => {
    const pressed = down();
    if (hold.active && interrupted()) hold.cancel();
    if (pressed === held) return;
    held = pressed;
    clearTimeout(pending);
    if (!pressed) return hold.release();
    if (hold.active) return;
    presses = keyPresses();
    // A tap or an ordinary shortcut must not open the microphone.
    pending = setTimeout(() => {
      if (down() && !interrupted() && keyboard.frontPid() !== process.ppid) hold.start();
    }, 180);
  }, 32);
}
void run().catch(() => process.exit(1));
