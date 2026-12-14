import { DEFAULT_DICTATION_KEY, isDictationKey } from "@t3tools/contracts";
import { useRef, useState, type KeyboardEvent } from "react";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";

const modifierNames: Readonly<Record<string, string>> = {
  AltLeft: "Left Option",
  AltRight: "Right Option",
  ControlLeft: "Left Control",
  ControlRight: "Right Control",
  ShiftLeft: "Left Shift",
  ShiftRight: "Right Shift",
  MetaLeft: "Left Command",
  MetaRight: "Right Command",
};

export function DictationShortcutRecorder({
  value,
  onChange,
}: {
  value: string;
  onChange: (key: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  const recording = draft !== null;
  const latestCheck = useRef(0);

  function cancel() {
    setDraft(null);
    setError("");
  }

  function keyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (!recording || event.key === "Tab") return;
    event.stopPropagation();
    event.preventDefault();
    if (event.key === "Escape") return cancel();
    if (event.repeat || (draft && !draft.includes(" "))) return;
    setError("");
    const modifier = modifierNames[event.code];
    if (modifier) {
      setDraft(draft ? draft + "+" + modifier : modifier);
      return;
    }
    // Use the physical key even when Option produces a special character.
    const key = event.code.replace(/^(Key|Digit)/, "");
    const shortcut = [
      event.ctrlKey && "Control",
      event.altKey && "Option",
      event.shiftKey && "Shift",
      event.metaKey && "Command",
      key,
    ]
      .filter(Boolean)
      .join("+");
    if (!isDictationKey(shortcut)) {
      setDraft("");
      setError("Use a modifier, an F-key, or combine Control, Option or Command with a key.");
      return;
    }
    setDraft(shortcut);
  }

  async function finish() {
    if (!draft) return;
    setDraft(null);
    if (draft === value) return;
    const check = ++latestCheck.current;
    const available = await window.desktopBridge
      ?.dictation?.({ type: "check", key: draft })
      .catch(() => false);
    if (check !== latestCheck.current) return;
    if (available) {
      onChange(draft);
    } else {
      setError("That shortcut is unavailable. Choose another.");
    }
  }

  return (
    <>
      <Button
        size="sm"
        variant={recording ? "secondary" : "outline"}
        data-keybinding-capture=""
        aria-label={"Change dictation shortcut, currently " + value.replaceAll("+", " plus ")}
        aria-pressed={recording}
        onClick={() => {
          latestCheck.current++;
          setError("");
          setDraft(recording ? null : "");
        }}
        onKeyDown={keyDown}
        onKeyUp={() => void finish()}
        onBlur={cancel}
      >
        {draft === ""
          ? "Press shortcut…"
          : (draft ?? value).split("+").map((key) => <Kbd key={key}>{key}</Kbd>)}
      </Button>
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      ) : recording ? (
        <span className="text-xs text-muted-foreground">Release to save. Esc cancels.</span>
      ) : value !== DEFAULT_DICTATION_KEY ? (
        <Button
          size="xs"
          variant="ghost-muted"
          onClick={() => {
            latestCheck.current++;
            onChange(DEFAULT_DICTATION_KEY);
          }}
        >
          Reset
        </Button>
      ) : null}
    </>
  );
}
