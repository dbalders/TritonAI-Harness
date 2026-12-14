// @effect-diagnostics globalTimers:off -- Isolated Mac shortcut helper, outside the Effect runtime.
import { macDictationShortcut } from "./macDictationShortcut.ts";
import { loadMacSkillInput } from "../skillRecording/MacSkillInput.ts";
import { makeDictationHold } from "./dictationHold.ts";
import { macDictationTarget } from "./MacDictationTarget.ts";

process.once("disconnect", () => process.exit(0));

async function run() {
  const native = await loadMacSkillInput();
  const { call, D } = native;
  const keyboard = native.forApp(process.ppid);
  const shortcut = macDictationShortcut(process.argv[2]!);
  const down = () => shortcut.down(Number(keyboard.flags()), keyboard.keyDown);
  // Modifier transitions are flagsChanged events. For repeating keys count key-ups
  // instead, so even a quick Escape between polls cancels the hold.
  const keyEvents = () =>
    call<number>(
      "cg",
      "CGEventSourceCounterForEventType",
      D.U32,
      [D.I32, D.U32],
      [0, shortcut.modifiersOnly ? 10 : 11],
    );
  let baseline = 0;
  const interrupted = () =>
    shortcut.extraModifier(Number(keyboard.flags())) ||
    keyboard.keyDown(53) ||
    keyEvents() - baseline > (shortcut.triggerReleased(keyboard.keyDown) ? 1 : 0);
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
    baseline = keyEvents();
    // A tap or an ordinary shortcut must not open the microphone.
    pending = setTimeout(() => {
      if (down() && !interrupted() && keyboard.frontPid() !== process.ppid) hold.start();
    }, 180);
  }, 32);
}
void run().catch(() => process.exit(1));
