import {
  DesktopChromeBrowserPairingDetailsSchema,
  DesktopChromeBrowserStateSchema,
  DesktopChromeBrowserTestResultSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopChromeBridge from "../../chromeBrowser/DesktopChromeBridge.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

const readChromeBrowserState = Effect.gen(function* () {
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
  const settings = yield* appSettings.get;
  return yield* chromeBridge.getState(settings.chromeBrowserEnabled);
});

export const getChromeBrowserState = makeIpcMethod({
  channel: IpcChannels.GET_CHROME_BROWSER_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopChromeBrowserStateSchema,
  handler: Effect.fn("desktop.ipc.chromeBrowser.getState")(function* () {
    return yield* readChromeBrowserState;
  }),
});

export const setChromeBrowserEnabled = makeIpcMethod({
  channel: IpcChannels.SET_CHROME_BROWSER_ENABLED_CHANNEL,
  payload: Schema.Boolean,
  result: DesktopChromeBrowserStateSchema,
  handler: Effect.fn("desktop.ipc.chromeBrowser.setEnabled")(function* (enabled) {
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    yield* appSettings.setChromeBrowserEnabled(enabled);
    if (enabled) {
      yield* chromeBridge.start.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not start Chrome background browser bridge", error),
        ),
      );
    } else {
      yield* chromeBridge.stop.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not stop Chrome background browser bridge", error),
        ),
      );
    }
    return yield* readChromeBrowserState;
  }),
});

export const getChromeBrowserPairingDetails = makeIpcMethod({
  channel: IpcChannels.GET_CHROME_BROWSER_PAIRING_DETAILS_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DesktopChromeBrowserPairingDetailsSchema),
  handler: Effect.fn("desktop.ipc.chromeBrowser.getPairingDetails")(function* () {
    const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    return yield* chromeBridge.getPairingDetails;
  }),
});

export const revealChromeBrowserExtension = makeIpcMethod({
  channel: IpcChannels.REVEAL_CHROME_BROWSER_EXTENSION_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.chromeBrowser.revealExtension")(function* () {
    const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    const shell = yield* ElectronShell.ElectronShell;
    const extensionPath = yield* chromeBridge.getExtensionPath;
    if (extensionPath === null) return false;
    return yield* shell.openPath(extensionPath);
  }),
});

export const stopChromeBrowserTasks = makeIpcMethod({
  channel: IpcChannels.STOP_CHROME_BROWSER_TASKS_CHANNEL,
  payload: Schema.Void,
  result: DesktopChromeBrowserStateSchema,
  handler: Effect.fn("desktop.ipc.chromeBrowser.stopTasks")(function* () {
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    const settings = yield* appSettings.get;
    return yield* chromeBridge.stopAllTasks(settings.chromeBrowserEnabled);
  }),
});

export const testChromeBrowserConnection = makeIpcMethod({
  channel: IpcChannels.TEST_CHROME_BROWSER_CONNECTION_CHANNEL,
  payload: Schema.Void,
  result: DesktopChromeBrowserTestResultSchema,
  handler: Effect.fn("desktop.ipc.chromeBrowser.testConnection")(function* () {
    const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    return yield* chromeBridge.testConnection;
  }),
});
