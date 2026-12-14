import { dictationAccelerator } from "./dictationAccelerator.ts";
import { macDictationShortcut } from "./macDictationShortcut.ts";
import { assert, it } from "@effect/vitest";
import { makeDictationHold, type WorkerEvent } from "./dictationHold.ts";

it("drops an interrupted hold's late transcript even after a second field is ready", () => {
  const fields = ["", ""];
  let focus = 0;
  const events: WorkerEvent[] = [];
  const hold = makeDictationHold(
    () => {
      const field = focus;
      return {
        current: () => field === focus,
        insert(text) {
          fields[field] += text;
          return true;
        },
        close() {},
      };
    },
    (event) => events.push(event),
  );
  hold.start();
  focus = 1;
  hold.release();
  hold.start();
  hold.release();
  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "cancel", "start", "stop"],
  );
  hold.receive({ type: "insert", id: events[0]!.id, text: "old draft" });
  hold.receive({ type: "insert", id: events[2]!.id, text: "new draft" });
  hold.receive({ type: "insert", id: events[2]!.id, text: "duplicate" });
  assert.deepEqual(fields, ["", "new draft"]);
});

it("requires the full recorded combination and releases on either key without accepting a different side", () => {
  const pressed = new Set<number>();
  const down = (code: number) => pressed.has(code);
  const leftControl = 0x01;
  const rightOption = 0x40;
  const leftOption = 0x20;
  const modifiers = macDictationShortcut("Left Control+Right Option");
  assert.isFalse(modifiers.down(leftControl | leftOption, down));
  assert.isTrue(modifiers.down(leftControl | rightOption, down));
  assert.isFalse(modifiers.down(rightOption, down));
  assert.isFalse(modifiers.down(leftControl, down));

  const shortcut = macDictationShortcut("Control+Option+D");
  pressed.add(2); // ANSI D
  assert.isFalse(shortcut.down(leftControl, down));
  assert.isTrue(shortcut.down(leftControl | rightOption, down));
  assert.isTrue(shortcut.extraModifier(leftControl | rightOption | 0x04));
  pressed.clear();
  assert.isFalse(shortcut.down(leftControl | rightOption, down));
});

it("allows Shift with a function key while protecting typing and common app commands", () => {
  for (const key of ["Shift+F1", "Shift+F13", "Shift+F20"]) {
    assert.equal(dictationAccelerator(key), key);
  }
  assert.isNull(dictationAccelerator("Shift+F"));
  assert.isNull(dictationAccelerator("Command+V"));
});
