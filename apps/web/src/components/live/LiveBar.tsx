import type { LiveAskInput, LiveSelectTargetInput, LiveStepInput } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CrosshairIcon,
  ScanSearchIcon,
  ShieldQuestionIcon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn, isMacPlatform } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { Kbd } from "../ui/kbd";
import { Spinner } from "../ui/spinner";
import {
  acceleratorLabel,
  choiceForKey,
  createLiveBarSession,
  escapeStep,
  LIVE_COMMAND_MAX_LENGTH,
  liveLogLines,
  liveServerAnswer,
  liveUnavailableMessage,
  liveViewAnnouncement,
  type LiveBarView,
  type LiveEscapeStep,
} from "./liveBar.logic";
import { LiveBarSpeech } from "./LiveBarSpeech";
import { readLiveBridge, type DesktopLiveBridge } from "./liveBridge";

/** The contents of the desktop's floating Live window. */
export function LiveBarPage() {
  const [bridge] = useState(readLiveBridge);
  if (!bridge) {
    return (
      <LiveBarFrame>
        <LiveBarMessage>
          <T>Live works in the desktop app.</T>
        </LiveBarMessage>
      </LiveBarFrame>
    );
  }
  return <LiveBar bridge={bridge} />;
}

// The desktop sizes the window; the bar sits at its bottom and the space above stays see-through.
// The card is solid: nothing in this window lies behind it to blur, only another app's text.
function LiveBarFrame({ children }: { children: ReactNode }) {
  return (
    <main className="flex h-full w-full flex-col justify-end p-2" data-live-bar-root="">
      <div className="flex max-h-full min-h-0 flex-col overflow-hidden rounded-2xl border bg-popover text-popover-foreground shadow-lg/10">
        {children}
      </div>
    </main>
  );
}

function LiveBarMessage({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="flex items-start gap-2.5 px-4 py-3 text-sm text-foreground">
      <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

const QUIET_COMMAND = { reportFailure: false, reportDefect: false };

function LiveBar({ bridge }: { bridge: DesktopLiveBridge }) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const selectLiveTarget = useAtomCommand(serverEnvironment.selectLiveTarget, QUIET_COMMAND);
  const askLive = useAtomCommand(serverEnvironment.askLive, QUIET_COMMAND);
  const selectTarget = useStableCallback((input: LiveSelectTargetInput) =>
    liveServerAnswer(environmentId === null ? null : selectLiveTarget({ environmentId, input })),
  );
  const ask = useStableCallback((input: LiveAskInput) =>
    liveServerAnswer(environmentId === null ? null : askLive({ environmentId, input })),
  );
  const stepLive = useAtomCommand(serverEnvironment.stepLive, QUIET_COMMAND);
  const step = useStableCallback((input: LiveStepInput) =>
    liveServerAnswer(environmentId === null ? null : stepLive({ environmentId, input })),
  );
  const [session] = useState(() => createLiveBarSession({ bridge, selectTarget, ask, step }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the desktop's Live state for the life of this window
  useEffect(() => session.connect(), [session]);
  const { state, view } = useSyncExternalStore(session.subscribe, session.getSnapshot);

  const [draft, setDraft] = useState("");
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const active = state?.active ?? true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each activation shows the window again; the field takes the keyboard so typing starts at once
  useEffect(() => {
    if (!active) return;
    const focusField = () => inputRef.current?.focus({ preventScroll: true });
    focusField();
    window.addEventListener("focus", focusField);
    return () => window.removeEventListener("focus", focusField);
  }, [active]);
  const unavailable = state !== null && !state.available;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- with no field to hold the keyboard, Esc still has to close Live
  useEffect(() => {
    if (!unavailable) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) void session.escape("");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [unavailable, session]);
  const [previousActive, setPreviousActive] = useState(active);
  if (previousActive !== active) {
    setPreviousActive(active);
    setDraft("");
    setSubmitted(null);
    setNotice(null);
  }

  if (state && unavailable) {
    return (
      <LiveBarFrame>
        <LiveBarMessage>
          {liveUnavailableMessage(
            state,
            acceleratorLabel(state.shortcut, isMacPlatform(navigator.platform)),
            resolveMessage,
          )}
        </LiveBarMessage>
      </LiveBarFrame>
    );
  }

  const submit = (text: string) => {
    setNotice(null);
    setDraft(text);
    setSubmitted(text);
    void session.submit(text);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (session.escape(notice ? `${draft}${notice}` : draft) === "clear") {
        setDraft("");
        setSubmitted(null);
        setNotice(null);
      }
      return;
    }
    if (view.kind === "confirm" && event.key === "Enter") {
      event.preventDefault();
      // A held key repeats, and a repeat must not allow a step nobody has read.
      const plain = !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey);
      if (plain && !event.repeat) void session.confirm(true);
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // Numbers pick a choice until the person starts a new command.
    const number = draft === (submitted ?? "") ? choiceForKey(view, event.key) : null;
    if (number !== null) {
      event.preventDefault();
      void session.choose(number);
    }
  };

  const target = state?.target?.app;
  return (
    <LiveBarFrame>
      <div className="flex min-h-0 flex-col" onKeyDown={onKeyDown}>
        <p role="status" aria-live="polite" className="sr-only">
          {notice ?? liveViewAnnouncement(view, resolveMessage)}
        </p>
        {/* Above the field, so the field stays put while the result appears in the fixed window. */}
        {notice || view.kind !== "empty" ? (
          <div className="flex min-h-0 flex-col overflow-y-auto border-b border-foreground/[0.07]">
            {notice ? <LiveBarNotice>{notice}</LiveBarNotice> : null}
            <LiveBarResult view={view} onChoose={(number) => void session.choose(number)} />
          </div>
        ) : null}
        <form
          className="flex shrink-0 flex-wrap items-center gap-1.5 px-3 py-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            // While a step waits to be allowed, Enter answers it and is handled as a key.
            if (view.kind !== "confirm") submit(draft);
          }}
        >
          <ScanSearchIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
          <Input
            ref={inputRef}
            unstyled
            nativeInput
            size="lg"
            className="min-w-0 flex-1"
            autoFocus
            maxLength={LIVE_COMMAND_MAX_LENGTH}
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
            placeholder={
              target
                ? gt("Ask about {app}, or tell Live what to do", { app: target })
                : gt("Ask a question, or tell Live what to do")
            }
            aria-label={gt("Question or task for Live")}
            aria-describedby="live-bar-hints"
            autoComplete="off"
            spellCheck={false}
          />
          {environmentId ? (
            <LiveBarSpeech
              environmentId={environmentId}
              inputRef={inputRef}
              text={draft}
              onTextChange={setDraft}
              onFinished={submit}
              onNotice={setNotice}
            />
          ) : null}
        </form>
        <LiveBarHints view={view} escape={escapeStep(view, notice ? `${draft}${notice}` : draft)} />
      </div>
    </LiveBarFrame>
  );
}

function LiveBarNotice({ children }: { children: ReactNode }) {
  return <p className="shrink-0 px-4 py-2 text-sm text-muted-foreground">{children}</p>;
}

/**
 * What Live said at each step, oldest first. `current` marks the last line as the one under
 * way. `pinned` gives the log its own scroll area that keeps the newest line in view.
 */
function LiveBarLog({
  lines,
  current = false,
  pinned = false,
  className,
}: {
  lines: readonly string[];
  current?: boolean;
  pinned?: boolean;
  className?: string;
}) {
  const gt = useGT();
  if (lines.length === 0) return null;
  const list = (
    <ol
      aria-label={gt("Steps Live took")}
      className={cn("flex shrink-0 flex-col gap-0.5", className)}
    >
      {lines.map((line, index) => (
        <li
          // oxlint-disable-next-line react/no-array-index-key -- the log only grows at its end and may repeat a sentence, so a line's place is its identity
          key={index}
          className={cn(
            "wrap-break-word leading-snug",
            current && index === lines.length - 1
              ? "font-medium text-foreground"
              : "text-muted-foreground",
          )}
        >
          {line}
        </li>
      ))}
    </ol>
  );
  // A reversed column scrolls from its end, so the newest line stays in view as the log grows.
  return pinned ? (
    <div className="flex min-h-0 flex-col-reverse overflow-y-auto">{list}</div>
  ) : (
    list
  );
}

function LiveBarResult({
  view,
  onChoose,
}: {
  view: LiveBarView;
  onChoose: (number: number) => void;
}) {
  switch (view.kind) {
    case "empty":
      return null;
    case "looking":
      return (
        <div className="flex items-center gap-2 px-4 py-2 text-sm text-muted-foreground">
          <Spinner aria-hidden size="sm" tone="muted" />
          {view.thinking ? <T>Thinking…</T> : <T>Looking…</T>}
        </div>
      );
    case "highlight":
      return (
        <div className="flex items-start gap-2.5 px-4 py-2.5 text-sm">
          <CrosshairIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
          <div className="min-w-0">
            <p className="truncate font-medium text-foreground">{view.name}</p>
            {view.where ? <p className="text-muted-foreground">{view.where}</p> : null}
          </div>
        </div>
      );
    case "choices":
      return (
        <ol className="p-1.5">
          {view.options.map((option) => (
            <li key={option.number}>
              <button
                type="button"
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-start text-sm hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.09] focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() => onChoose(option.number)}
              >
                <Kbd variant="outline">{option.number}</Kbd>
                <span className="min-w-0 flex-1 truncate text-foreground">{option.name}</span>
                {option.where ? (
                  <span className="max-w-[45%] shrink-0 truncate text-muted-foreground">
                    {option.where}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ol>
      );
    case "reply":
      return (
        <div className="flex flex-col gap-1.5 px-4 py-2 text-sm">
          <p className="wrap-break-word text-foreground leading-snug">{view.text}</p>
          {view.steps.length > 0 ? (
            <ol className="flex flex-wrap gap-1">
              {view.steps.map((step) => (
                <li
                  key={step.number}
                  className="flex max-w-full items-center gap-1.5 rounded-md bg-foreground/[0.05] py-0.5 ps-0.5 pe-2 text-muted-foreground text-xs"
                >
                  <Badge size="sm">{step.number}</Badge>
                  <span className="min-w-0 truncate">{step.name}</span>
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      );
    case "acting":
      return (
        <div className="flex min-h-0 flex-col">
          <LiveBarLog lines={liveLogLines(view)} current pinned className="px-4 pt-2 text-sm" />
          <div className="flex shrink-0 items-center gap-2 px-4 py-2 text-sm text-muted-foreground">
            <Spinner aria-hidden size="sm" tone="muted" />
            <T>Working…</T>
          </div>
        </div>
      );
    case "confirm":
      return (
        <div className="flex min-h-0 flex-col gap-1.5 py-2.5 text-sm">
          <div className="flex shrink-0 items-start gap-2.5 px-4">
            <ShieldQuestionIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
            <div className="min-w-0">
              <p className="wrap-break-word font-medium text-foreground leading-snug">
                {view.action}
              </p>
              <p className="text-muted-foreground">
                <T>Allow this step?</T>
              </p>
            </div>
          </div>
          <LiveBarLog lines={view.log} pinned className="ps-10.5 pe-4 text-xs" />
        </div>
      );
    case "done":
      return (
        <div className="flex shrink-0 flex-col gap-1.5 px-4 py-2.5 text-sm">
          <div className="flex items-start gap-2.5">
            {view.finished ? (
              <CircleCheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
            ) : (
              <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
            )}
            <p
              className={cn(
                "min-w-0 wrap-break-word leading-snug",
                view.finished ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {view.text}
            </p>
          </div>
          <LiveBarLog lines={view.log} className="ps-6.5 text-xs" />
        </div>
      );
    case "nothing":
    case "failed":
      return (
        <p
          className={cn(
            "px-4 py-2 text-sm",
            view.kind === "failed" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {view.reason}
        </p>
      );
  }
}

function enterHint(view: LiveBarView): ReactNode {
  switch (view.kind) {
    case "choices":
      return (
        <T>
          <Kbd>1</Kbd>–<Kbd>9</Kbd> to choose
        </T>
      );
    case "confirm":
      return (
        <T>
          <Kbd>Enter</Kbd> to allow
        </T>
      );
    case "reply":
    case "acting":
    case "done":
      return null;
    default:
      return (
        <T>
          <Kbd>Enter</Kbd> to find
        </T>
      );
  }
}

function escapeHint(view: LiveBarView, escape: LiveEscapeStep): ReactNode {
  if (view.kind === "acting") {
    return (
      <T>
        <Kbd>Esc</Kbd> to stop
      </T>
    );
  }
  switch (escape) {
    case "deny":
      return (
        <T>
          <Kbd>Esc</Kbd> to decline
        </T>
      );
    case "close":
      return (
        <T>
          <Kbd>Esc</Kbd> to close
        </T>
      );
    case "clear":
      return (
        <T>
          <Kbd>Esc</Kbd> to clear
        </T>
      );
  }
}

function LiveBarHints({ view, escape }: { view: LiveBarView; escape: LiveEscapeStep }) {
  const enter = enterHint(view);
  return (
    <p
      id="live-bar-hints"
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-foreground/[0.07] bg-foreground/[0.025] px-4 py-1.5 text-xs text-muted-foreground"
    >
      {enter ? <span>{enter}</span> : null}
      <span>{escapeHint(view, escape)}</span>
    </p>
  );
}
