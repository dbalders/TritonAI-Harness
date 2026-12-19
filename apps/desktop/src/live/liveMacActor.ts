import type { LiveStepKey } from "@t3tools/contracts";
import type {
  ActionResult,
  AppInfo,
  CuaDriverLike,
  ToolResult,
  WindowStateOutput,
} from "@trycua/cua-driver";
import * as Schema from "effect/Schema";

import { isBlockedAppName } from "./liveAct.ts";
import type { LiveActor, LiveActorElement, LiveActorWindow } from "./liveActor.ts";

/** The driver tools Live needs that the SDK client has no typed method for. */
export type LiveMacTool = "set_value" | "press_key" | "launch_app" | "bring_to_front";

/** The driver calls the macOS actor makes, and no others. */
export type LiveMacClient = Pick<
  CuaDriverLike,
  "click" | "pressKey" | "hotkey" | "scroll" | "listApps" | "getWindowState"
> & {
  readonly callTool: (name: LiveMacTool, argumentsJson: string) => Promise<ToolResult>;
};

/** The SDK's own constructors. The package is ESM-only, so its loader passes them in. */
export type LiveMacSdk = Pick<
  typeof import("@trycua/cua-driver"),
  | "ActionEffect"
  | "ActionTarget"
  | "ClickPosition"
  | "InputDeliveryMode"
  | "ScrollBy"
  | "ScrollDirection"
>;

/**
 * The driver addresses a control by a token bound to one read, not by its index. This keeps
 * the tokens of the newest read of each window, so an index from an older read finds nothing.
 */
export type LiveMacReads = {
  readonly remember: (state: WindowStateOutput) => void;
  readonly tokenOf: (element: LiveActorElement) => string | undefined;
};

const MAX_REMEMBERED_WINDOWS = 8;

export const makeLiveMacReads = (): LiveMacReads => {
  const newest = new Map<string, ReadonlyMap<number, string>>();
  const keyOf = (window: LiveActorWindow) => `${window.pid}:${window.windowId}`;
  return {
    remember: (state) => {
      const key = keyOf(state);
      newest.delete(key);
      // A read without the element list, or a diff, replaced the snapshot these tokens name.
      if (state.elements === undefined || state.since !== undefined) return;
      newest.set(
        key,
        new Map(
          state.elements.flatMap((element) =>
            element.elementToken === undefined
              ? []
              : [[Number(element.elementIndex), element.elementToken] as const],
          ),
        ),
      );
      for (const oldest of newest.keys()) {
        if (newest.size <= MAX_REMEMBERED_WINDOWS) break;
        newest.delete(oldest);
      }
    },
    tokenOf: (element) => newest.get(keyOf(element))?.get(element.elementIndex),
  };
};

type MacKeyPress = { readonly key: string } | { readonly keys: ReadonlyArray<string> };

/** `backspace` is the driver's name for the Delete key that erases backward. */
export const LIVE_MAC_KEYS = {
  enter: { key: "return" },
  escape: { key: "escape" },
  tab: { key: "tab" },
  "shift+tab": { keys: ["shift", "tab"] },
  space: { key: "space" },
  backspace: { key: "backspace" },
  up: { key: "up" },
  down: { key: "down" },
  left: { key: "left" },
  right: { key: "right" },
  pageup: { key: "pageup" },
  pagedown: { key: "pagedown" },
  home: { key: "home" },
  end: { key: "end" },
  back: { keys: ["cmd", "["] },
  forward: { keys: ["cmd", "]"] },
  find: { keys: ["cmd", "f"] },
  reload: { keys: ["cmd", "r"] },
  selectall: { keys: ["cmd", "a"] },
  undo: { keys: ["cmd", "z"] },
  zoomin: { keys: ["cmd", "="] },
  zoomout: { keys: ["cmd", "-"] },
} as const satisfies Record<LiveStepKey, MacKeyPress>;

const DETAIL_MAX_LENGTH = 300;

const failure = (action: string, code: string | undefined, detail: string | undefined) =>
  new Error(
    [
      `Cua Driver could not ${action}`,
      code === undefined ? "" : ` (${code})`,
      detail ? `: ${detail.slice(0, DETAIL_MAX_LENGTH)}` : "",
    ].join(""),
  );

const words = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/\.app$/u, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);

const containsRun = (haystack: ReadonlyArray<string>, run: ReadonlyArray<string>) =>
  haystack.some((_, start) => run.every((word, offset) => haystack[start + offset] === word));

/**
 * Finds the installed app a person means. The whole name wins; otherwise the shortest name
 * holding those words in order, so "chrome" is Google Chrome and not Google Chrome Canary.
 */
export const findApp = (apps: ReadonlyArray<AppInfo>, name: string): AppInfo | undefined => {
  const wanted = words(name);
  if (wanted.length === 0) return undefined;
  const named = apps.map((app) => ({ app, words: words(app.name) }));
  const exact = named.find(
    (candidate) => candidate.words.length === wanted.length && containsRun(candidate.words, wanted),
  );
  if (exact !== undefined) return exact.app;
  return named
    .filter((candidate) => containsRun(candidate.words, wanted))
    .map(({ app }) => app)
    .toSorted(
      (left, right) =>
        left.name.length - right.name.length || left.name.localeCompare(right.name, "en"),
    )[0];
};

const decodeLaunched = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Int })),
);

const launchedPid = (result: ToolResult): number | undefined => {
  const launched = decodeLaunched(result.structuredJson);
  return launched._tag === "Some" && launched.value.pid > 0 ? launched.value.pid : undefined;
};

// The driver's tools take a window id as a JSON number; the SDK hands it over as a bigint.
const toolWindowId = (windowId: bigint): number => {
  if (windowId < 0n || windowId > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("That window's id is outside what Cua Driver's tools accept.");
  }
  return Number(windowId);
};

export const makeLiveMacActor = (
  client: LiveMacClient,
  context: { readonly sdk: LiveMacSdk; readonly reads: LiveMacReads },
): LiveActor => {
  const { sdk, reads } = context;

  const windowTarget = (window: LiveActorWindow) =>
    sdk.ActionTarget.Window.new({ pid: window.pid, windowId: window.windowId });

  const tokenOf = (element: LiveActorElement): string => {
    const token = reads.tokenOf(element);
    if (token === undefined) {
      throw new Error("That control is not in the newest read of its window.");
    }
    return token;
  };

  const checkAction = (action: string, result: ActionResult | undefined) => {
    if (result?.effect !== sdk.ActionEffect.Refused) return;
    throw failure(action, result.error?.code, result.error?.hint ?? result.summary);
  };

  const checkTool = (action: string, result: ToolResult) => {
    if (result.isError) {
      const refused = result.action?.error;
      throw failure(action, result.errorCode ?? refused?.code, refused?.hint ?? result.text);
    }
    checkAction(action, result.action);
  };

  const callTool = async (action: string, tool: LiveMacTool, input: Record<string, unknown>) =>
    checkTool(action, await client.callTool(tool, JSON.stringify(input)));

  return {
    // Background delivery only: the driver refuses instead of raising the app or taking the
    // pointer, and its own rule is that a refusal is never retried in the foreground unasked.
    press: async (element) => {
      const result = await client.click({
        target: windowTarget(element),
        position: sdk.ClickPosition.Element.new({ elementToken: tokenOf(element) }),
        deliveryMode: sdk.InputDeliveryMode.Background,
      });
      checkAction("press that control", result);
    },

    type: async (element, text, options) => {
      const elementToken = tokenOf(element);
      await callTool("fill in that field", "set_value", {
        element_token: elementToken,
        value: text,
      });
      if (!options.submit) return;
      // Sent to the field itself: the window's focus may be somewhere else.
      await callTool("press Return in that field", "press_key", {
        element_token: elementToken,
        key: LIVE_MAC_KEYS.enter.key,
      });
    },

    key: async (window, key) => {
      if (!Object.hasOwn(LIVE_MAC_KEYS, key)) throw new Error(`Live does not press "${key}".`);
      const press: MacKeyPress = LIVE_MAC_KEYS[key];
      const target = windowTarget(window);
      const result =
        "key" in press
          ? await client.pressKey({ key: press.key, target })
          : await client.hotkey({ keys: [...press.keys], target });
      checkTool(`press ${key}`, result);
    },

    scroll: async (window, direction) => {
      // The driver scrolls at a point in the window's screenshot, so one is taken to size it.
      const view = await client.getWindowState({
        pid: window.pid,
        windowId: window.windowId,
        includeAccessibilityTree: false,
        includeScreenshot: true,
      });
      if (view.screenshotWidth === undefined || view.screenshotHeight === undefined) {
        throw new Error("Cua Driver did not say how large that window is, so it was not scrolled.");
      }
      const result = await client.scroll({
        x: view.screenshotWidth / 2,
        y: view.screenshotHeight / 2,
        direction: direction === "up" ? sdk.ScrollDirection.Up : sdk.ScrollDirection.Down,
        target: windowTarget(window),
        by: sdk.ScrollBy.Page,
        amount: 1n,
        deliveryMode: sdk.InputDeliveryMode.Background,
      });
      checkTool(`scroll ${direction}`, result);
    },

    focusWindow: async (window) => {
      await callTool("bring that window forward", "bring_to_front", {
        pid: window.pid,
        window_id: toolWindowId(window.windowId),
      });
    },

    openApp: async (name, options) => {
      const { apps } = await client.listApps({});
      const app = findApp(apps, name);
      if (app === undefined) return undefined;
      // The name asked for was checked. This is the app it turned out to mean.
      if (isBlockedAppName(app.name) || isBlockedAppName(app.bundleId ?? "")) return undefined;
      if (options?.stillWanted?.() === false) return undefined;
      // Only what the driver itself listed is launched. The name asked for never reaches it.
      const launched = await client.callTool(
        "launch_app",
        JSON.stringify(
          app.bundleId === undefined ? { name: app.name } : { bundle_id: app.bundleId },
        ),
      );
      checkTool(`open ${app.name}`, launched);
      const pid = launchedPid(launched) ?? (app.running && app.pid > 0 ? app.pid : undefined);
      if (pid === undefined) {
        throw new Error(`Cua Driver opened ${app.name} without saying which process it is.`);
      }
      // The driver launches hidden. The person asked to open the app, so it is shown.
      await callTool(`show ${app.name}`, "bring_to_front", { pid });
      return app.name;
    },
  };
};
