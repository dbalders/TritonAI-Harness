// @effect-diagnostics globalTimers:off nodeBuiltinImport:off -- Own a native worker and its short-lived status window.
import { DesktopEnvironment } from "../app/DesktopEnvironment.ts";
import {
  DesktopDictationCommand,
  type DesktopDictationEvent,
  type DictationKey,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import { MAC_PERMISSION_SETTINGS_URLS } from "../permissions/MacPermission.ts";
import { DICTATION_CHANNEL } from "../ipc/channels.ts";
import { DesktopIpc, makeIpcMethod } from "../ipc/DesktopIpc.ts";
import type { WorkerEvent } from "./dictationHold.ts";
import { forkWorker } from "../skillRecording/SkillRecordingProcess.ts";

function indicator() {
  let panel: Electron.BrowserWindow | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function close() {
    clearTimeout(timer);
    panel?.destroy();
    panel = undefined;
  }
  function show(label: string, brief = false) {
    clearTimeout(timer);
    if (!panel) {
      const { x, y, width, height } = Electron.screen.getDisplayNearestPoint(
        Electron.screen.getCursorScreenPoint(),
      ).workArea;
      panel = new Electron.BrowserWindow({
        x: Math.round(x + (width - 300) / 2),
        y: y + height - 92,
        width: 300,
        height: 50,
        show: false,
        frame: false,
        transparent: true,
        focusable: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        hasShadow: false,
        resizable: false,
        webPreferences: { sandbox: true, javascript: false },
      });
      panel.setIgnoreMouseEvents(true);
      panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    const current = panel;
    const html = `<!DOCTYPE html><meta charset="utf-8"><style>
      body{display:grid;place-items:center;margin:0;height:100vh;font:500 14px system-ui;color:white}
      div{display:flex;align-items:center;gap:11px;padding:10px 17px;background:#12243bf5;border:1px solid #ffffff36;border-radius:22px}
      i{background:${brief ? "#ffd56b" : "#6fe4d6"};width:3px;height:16px;border-radius:2px;position:relative;margin:0 6px}
      i:before,i:after{content:"";position:absolute;top:3px;left:-5px;width:3px;height:10px;background:inherit;border-radius:2px}
      i:after{left:5px}
    </style><div><i></i>${label}</div>`;
    void current
      .loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html))
      .then(() => {
        if (panel === current) current.showInactive();
      })
      .catch(() => {});
    if (brief) timer = setTimeout(close, 2200);
  }
  return { show, close };
}

function listen(workerPath: string, owner: Electron.WebContents, key: DictationKey) {
  const worker = forkWorker(workerPath, [key]);
  const popup = indicator();
  let active: string | null = null;
  let released = false;
  let closed = false;
  const notify = (event: DesktopDictationEvent) => {
    if (!owner.isDestroyed()) owner.send(DICTATION_CHANNEL, event);
  };
  function close() {
    if (closed) return;
    closed = true;
    if (active) notify({ type: "cancel", id: active });
    if (!owner.isDestroyed()) {
      owner.off("destroyed", close);
      owner.off("did-navigate", close);
      owner.off("render-process-gone", close);
    }
    worker.kill();
    popup.close();
  }
  owner.once("destroyed", close);
  owner.once("did-navigate", close);
  owner.once("render-process-gone", close);
  worker.once("error", close);
  worker.once("exit", close);
  worker.on("message", (message: WorkerEvent) => {
    if (closed) return;
    const { id, type } = message;
    if (type === "start") {
      active = id;
      released = false;
      popup.show("Starting…");
      notify({ type, id });
    } else if (type === "missed") {
      active = null;
      popup.show("Keep the cursor in an editable field", true);
    } else if (id === active) {
      if (type === "stop") {
        released = true;
        popup.show("Transcribing…");
        notify({ type, id });
      } else {
        active = null;
        popup.close();
        if (type === "cancel") notify({ type, id });
      }
    }
  });
  return {
    close,
    handle(command: DesktopDictationCommand) {
      if (closed || !("id" in command) || command.id !== active) return false;
      if (command.type === "listening") {
        if (!released) popup.show("Listening");
      } else {
        // A recording that hits Voice's duration limit before key-up is abandoned.
        if (command.type === "insert" && !released) command = { type: "cancel", id: active };
        if (command.type === "error") {
          active = null;
          popup.show(
            released ? "Couldn’t transcribe. Check Voice." : "Check microphone access",
            true,
          );
        }
        worker.send(command, (error) => {
          if (error) close();
        });
      }
      return true;
    },
  };
}

export const installDictation = Effect.fn("desktop.dictation.install")(function* () {
  let listener: ReturnType<typeof listen> | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => listener?.close()));
  const ipc = yield* DesktopIpc;
  const environment = yield* DesktopEnvironment;
  yield* ipc.handle(
    makeIpcMethod({
      channel: DICTATION_CHANNEL,
      payload: DesktopDictationCommand,
      result: Schema.Boolean,
      handler: (command, event) =>
        Effect.sync(() => {
          if (!event || environment.platform !== "darwin") return false;
          if (command.type === "access") {
            const granted = Electron.systemPreferences.isTrustedAccessibilityClient(command.prompt);
            // macOS only shows its approval prompt once. Keep the button useful on subsequent tries.
            if (command.prompt && !granted) {
              void Electron.shell
                .openExternal(MAC_PERMISSION_SETTINGS_URLS.accessibility)
                .catch(() => undefined);
            }
            return granted;
          }
          if (command.type !== "configure") return listener?.handle(command) ?? false;
          listener?.close();
          listener = undefined;
          if (!command.key) return true;
          const owner = Electron.webContents.fromId(event.sender.id);
          if (!owner || !Electron.systemPreferences.isTrustedAccessibilityClient(false))
            return false;
          listener = listen(
            environment.path.join(__dirname, "dictation", "DictationWorker.cjs"),
            owner,
            command.key,
          );
          return true;
        }),
    }),
  );
});
