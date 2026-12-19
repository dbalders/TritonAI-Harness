import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MicOffIcon } from "lucide-react";
import { useEffect, useRef, type RefObject } from "react";

import { ComposerSpeechButton, ComposerSpeechRecordingPill } from "../chat/ComposerSpeechButton";
import { Button } from "../ui/button";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useDictationShortcut } from "~/speech/useDictationShortcut";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";

const OWNER_KEY = "live-bar";

/**
 * Dictation for the Live bar, on the composer's voice input session. Only the finished
 * transcript is handed to `onFinished`; partial speech never leaves this component.
 */
export function LiveBarSpeech(props: {
  readonly environmentId: EnvironmentId;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly text: string;
  readonly onTextChange: (text: string) => void;
  readonly onFinished: (text: string) => void;
  readonly onNotice: (notice: string | null) => void;
}) {
  const gt = useGT();
  const latest = useRef(props);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed callbacks to the asynchronous recording session
  useEffect(() => {
    latest.current = props;
  });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const speech = useEnvironmentSpeechInput({
    environmentId: props.environmentId,
    ownerKey: OWNER_KEY,
    offerSetup: false,
    // A Live command goes to campus-hosted models only; it is not sent for transcript cleanup.
    cleanup: false,
    readDraft: () => {
      const field = latest.current.inputRef.current;
      const text = field?.value ?? latest.current.text;
      return {
        text,
        selection: {
          start: field?.selectionStart ?? text.length,
          end: field?.selectionEnd ?? text.length,
        },
      };
    },
    commitDraft: (text) => latest.current.onTextChange(text),
  });
  const finish = () => {
    speech.submitAfterDictation((text) => latest.current.onFinished(text));
    return Promise.resolve();
  };
  const shortcutLabel = useDictationShortcut({
    keybindings,
    speech: { ...speech, stop: finish },
    disabled: false,
    terminalOpen: false,
    modelPickerOpen: false,
  });
  const setupOpen = speech.setup.open;
  const setupNotice = gt("Download a voice model in Settings > Voice to dictate here.");
  const unavailableNotice = gt(
    "Voice input isn't set up. Choose how to transcribe in Settings > Voice, or type instead.",
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the composer's model setup dialog does not fit this bar, so its request becomes a one-line notice
  useEffect(() => {
    if (!setupOpen) return;
    latest.current.onNotice(setupNotice);
    speech.setup.setOpen(false);
  }, [setupOpen, setupNotice, speech.setup]);

  const idle = speech.state.phase === "idle";
  return (
    <>
      {speech.preview ? (
        <p
          className="order-last w-full truncate px-1 text-sm text-foreground"
          aria-live="off"
          data-testid="live-bar-dictation-preview"
        >
          {speech.preview.committed}
          <span className="text-muted-foreground">{speech.preview.tentative}</span>
        </p>
      ) : null}
      <ComposerSpeechRecordingPill
        size="compact"
        state={speech.state}
        progress={null}
        level={speech.level}
        recordingStartedAt={speech.recordingStartedAt}
        finishShortcutLabel={shortcutLabel}
        cancelShortcutLabel="Esc"
        onStart={() => void speech.start()}
        onStop={() => void finish()}
        onCancel={speech.cancel}
        onSkipPostProcessing={speech.skipPostProcessing}
      />
      {idle && speech.available ? (
        <ComposerSpeechButton
          state={speech.state}
          size="compact"
          shortcutLabel={shortcutLabel}
          onStart={() => {
            props.onNotice(null);
            void speech.start();
          }}
        />
      ) : idle ? (
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={unavailableNotice}
          onClick={() => props.onNotice(unavailableNotice)}
        >
          <MicOffIcon />
        </Button>
      ) : null}
    </>
  );
}
