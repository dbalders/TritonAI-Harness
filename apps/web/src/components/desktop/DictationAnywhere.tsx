import { useEffect, useRef } from "react";
import type { DesktopDictationEvent, DictationKey, EnvironmentId } from "@t3tools/contracts";
import { useClientSettings } from "~/hooks/useSettings";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  useEnvironmentSpeechInput,
  useVoiceTranscriptionDestination,
} from "~/speech/useEnvironmentSpeechInput";

export function useDictationDestination() {
  const primary = usePrimaryEnvironmentId();
  const voice = useVoiceTranscriptionDestination();
  return voice.prepared && voice.cloudProvider === "tritonai" && voice.environmentId === primary
    ? primary
    : null;
}

export function DictationAnywhere() {
  const enabled = useClientSettings((s) => s.dictationAnywhere);
  const key = useClientSettings((s) => s.dictationKey);
  return enabled ? <ConnectedDictation shortcut={key} /> : null;
}

function ConnectedDictation({ shortcut }: { shortcut: DictationKey }) {
  const environmentId = useDictationDestination();
  return environmentId ? (
    <Recorder key={shortcut} environmentId={environmentId} shortcut={shortcut} />
  ) : null;
}

function Recorder({
  environmentId,
  shortcut,
}: {
  environmentId: EnvironmentId;
  shortcut: DictationKey;
}) {
  const session = useRef<string | null>(null);
  const bridge = window.desktopBridge;
  const {
    available,
    cancel,
    start,
    stop,
    state: { phase },
  } = useEnvironmentSpeechInput({
    environmentId,
    ownerKey: "dictation-anywhere",
    draftText: "",
    offerSetup: false,
    cleanup: false,
    continuousDictation: true,
    readDraft: () => ({ text: "", selection: { start: 0, end: 0 } }),
    commitDraft(text) {
      const id = session.current;
      if (id) void bridge?.dictation?.({ type: "insert", id, text });
      session.current = null;
    },
  });

  const receive = useStableCallback(({ type, id }: DesktopDictationEvent) => {
    if (type === "start") {
      session.current = id;
      void start();
    } else if (session.current === id) {
      if (type === "stop" && phase === "recording") {
        void stop();
      } else {
        session.current = null;
        cancel();
        if (type === "stop") void bridge?.dictation?.({ type: "cancel", id });
      }
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publish actual microphone readiness and errors to the native indicator
  useEffect(() => {
    const id = session.current;
    if (!id) return;
    if (phase === "recording") void bridge?.dictation?.({ type: "listening", id });
    if (phase === "error" || phase === "idle") {
      session.current = null;
      cancel();
      void bridge?.dictation?.({ type: phase === "error" ? "error" : "cancel", id });
    }
  }, [phase, bridge, cancel]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- own the global shortcut only while this desktop can transcribe
  useEffect(() => {
    if (!bridge?.dictation || !bridge.onDictation || !available) return;
    const off = bridge.onDictation(receive);
    const configure = () => void bridge.dictation?.({ type: "configure", key: shortcut });
    configure();
    window.addEventListener("focus", configure);
    return () => {
      window.removeEventListener("focus", configure);
      off();
      session.current = null;
      cancel();
      void bridge.dictation?.({ type: "configure", key: null });
    };
  }, [bridge, shortcut, receive, available, cancel]);
  return null;
}
