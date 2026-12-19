import {
  DesktopLiveConfirmInput,
  DesktopLiveLocateResult,
  DesktopLiveResolveInput,
  DesktopLiveShown,
  DesktopLiveState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLive from "../../live/DesktopLive.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const getLiveState = makeIpcMethod({
  channel: IpcChannels.GET_LIVE_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopLiveState,
  handler: Effect.fn("desktop.ipc.live.getState")(function* () {
    return yield* (yield* DesktopLive.DesktopLive).getState;
  }),
});

export const setLiveEnabled = makeIpcMethod({
  channel: IpcChannels.SET_LIVE_ENABLED_CHANNEL,
  payload: Schema.Boolean,
  result: DesktopLiveState,
  handler: Effect.fn("desktop.ipc.live.setEnabled")(function* (enabled) {
    return yield* (yield* DesktopLive.DesktopLive).setEnabled(enabled);
  }),
});

export const liveLocate = makeIpcMethod({
  channel: IpcChannels.LIVE_LOCATE_CHANNEL,
  payload: Schema.String,
  result: DesktopLiveLocateResult,
  handler: Effect.fn("desktop.ipc.live.locate")(function* (command) {
    return yield* (yield* DesktopLive.DesktopLive).locate(command);
  }),
});

export const liveResolve = makeIpcMethod({
  channel: IpcChannels.LIVE_RESOLVE_CHANNEL,
  payload: DesktopLiveResolveInput,
  result: DesktopLiveLocateResult,
  handler: Effect.fn("desktop.ipc.live.resolve")(function* ({ requestId, answer }) {
    return yield* (yield* DesktopLive.DesktopLive).resolve(requestId, answer);
  }),
});

export const liveAct = makeIpcMethod({
  channel: IpcChannels.LIVE_ACT_CHANNEL,
  payload: Schema.String,
  result: DesktopLiveLocateResult,
  handler: Effect.fn("desktop.ipc.live.act")(function* (command) {
    return yield* (yield* DesktopLive.DesktopLive).act(command);
  }),
});

export const liveConfirm = makeIpcMethod({
  channel: IpcChannels.LIVE_CONFIRM_CHANNEL,
  payload: DesktopLiveConfirmInput,
  result: DesktopLiveLocateResult,
  handler: Effect.fn("desktop.ipc.live.confirm")(function* ({ requestId, allow }) {
    return yield* (yield* DesktopLive.DesktopLive).confirm(requestId, allow);
  }),
});

export const liveChoose = makeIpcMethod({
  channel: IpcChannels.LIVE_CHOOSE_CHANNEL,
  payload: Schema.Int,
  result: DesktopLiveShown,
  handler: Effect.fn("desktop.ipc.live.choose")(function* (number) {
    return yield* (yield* DesktopLive.DesktopLive).choose(number);
  }),
});

export const liveClear = makeIpcMethod({
  channel: IpcChannels.LIVE_CLEAR_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.live.clear")(function* () {
    yield* (yield* DesktopLive.DesktopLive).clear;
  }),
});

export const liveClose = makeIpcMethod({
  channel: IpcChannels.LIVE_CLOSE_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.live.close")(function* () {
    yield* (yield* DesktopLive.DesktopLive).close;
  }),
});
