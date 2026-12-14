import { KEY_NAMES } from "../skillRecording/skillRecordingInput.ts";

// Side-specific device flags. A system accelerator accepts either side.
const masks: Readonly<Record<string, number>> = {
  "Right Option": 0x40,
  "Left Option": 0x20,
  "Right Control": 0x2000,
  "Left Control": 0x01,
  "Right Shift": 0x04,
  "Left Shift": 0x02,
  "Right Command": 0x10,
  "Left Command": 0x08,
  Control: 0x2001,
  Option: 0x60,
  Shift: 0x06,
  Command: 0x18,
};

const codes = new Map(
  Object.entries(KEY_NAMES).map(([code, name]) => [name, Number(code)] as const),
);
for (const [index, code] of [105, 107, 113, 106, 64, 79, 80, 90].entries()) {
  codes.set("F" + (13 + index), code);
}

export function macDictationShortcut(key: string) {
  const keys = key.split("+");
  const code = codes.get(keys.at(-1)!);
  if (code !== undefined) keys.pop();
  const required = keys.map((part) => masks[part]!);
  const allowed = required.reduce((mask, bits) => mask | bits, 0);
  return {
    modifiersOnly: code === undefined,
    triggerReleased: (keyDown: (code: number) => boolean) => code !== undefined && !keyDown(code),
    down: (flags: number, keyDown: (code: number) => boolean) =>
      required.every((mask) => (flags & mask) !== 0) && (code === undefined || keyDown(code)),
    extraModifier: (flags: number) => (flags & 0x207f & ~allowed) !== 0,
  };
}
