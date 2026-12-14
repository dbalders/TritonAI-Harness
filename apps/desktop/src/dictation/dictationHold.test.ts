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
