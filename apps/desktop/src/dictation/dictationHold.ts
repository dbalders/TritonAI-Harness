import type { DesktopDictationCommand, DesktopDictationEvent } from "@t3tools/contracts";
import type { macDictationTarget } from "./MacDictationTarget.ts";

export type WorkerEvent = DesktopDictationEvent | { type: "inserted" | "missed"; id: string };

/** Each physical hold owns one insertion. A late transcript cannot complete a later hold. */
export function makeDictationHold(
  capture: () => ReturnType<typeof macDictationTarget>,
  send: (event: WorkerEvent) => void,
) {
  let sequence = 0;
  let active: {
    id: string;
    target: NonNullable<ReturnType<typeof macDictationTarget>>;
    released: boolean;
  } | null = null;

  function end(result: "cancel" | "inserted" | "missed") {
    if (!active) return;
    active.target.close();
    send({ type: result, id: active.id });
    active = null;
  }
  return {
    get active() {
      return active !== null;
    },
    start() {
      if (active) return;
      const id = process.pid + "-" + ++sequence;
      const target = capture();
      if (!target) return send({ type: "missed", id });
      active = { id, target, released: false };
      send({ type: "start", id });
    },
    cancel() {
      end("cancel");
    },
    release() {
      if (!active || active.released) return;
      if (!active.target.current()) return end("cancel");
      active.released = true;
      send({ type: "stop", id: active.id });
    },
    receive(command: DesktopDictationCommand) {
      if (!active || !("id" in command) || active.id !== command.id) return;
      if (command.type === "insert" && active.released)
        end(active.target.insert(command.text) ? "inserted" : "missed");
      else if (command.type === "cancel" || command.type === "error") end("cancel");
    },
  };
}
