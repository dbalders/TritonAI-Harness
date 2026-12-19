import type { LiveStepKey } from "@t3tools/contracts";

/** A control in the newest read of a window. Indexes do not survive the next read. */
export type LiveActorElement = {
  readonly pid: number;
  readonly windowId: bigint;
  readonly elementIndex: number;
};

export type LiveActorWindow = { readonly pid: number; readonly windowId: bigint };

/**
 * The hands Live acts with, one implementation per platform. Each call does one thing in
 * another app and resolves when it has been delivered, or rejects when it could not be.
 * Nothing here decides whether an action is allowed: the session does that before it calls.
 */
export type LiveActor = {
  /** Activates a control: a button, link, tab, menu item, checkbox or radio button. */
  readonly press: (element: LiveActorElement) => Promise<void>;
  /** Replaces what a text field holds with `text`, and presses Enter after it when asked. */
  readonly type: (
    element: LiveActorElement,
    text: string,
    options: { readonly submit: boolean },
  ) => Promise<void>;
  /** Presses one named key in the window. */
  readonly key: (window: LiveActorWindow, key: LiveStepKey) => Promise<void>;
  /** Scrolls the window's content by about a page. */
  readonly scroll: (window: LiveActorWindow, direction: "up" | "down") => Promise<void>;
  /** Brings another open window to the front. */
  readonly focusWindow: (window: LiveActorWindow) => Promise<void>;
  /**
   * Starts an installed app by the name a person would use. Resolves with the name of the
   * app it started, or undefined when no installed app matches.
   */
  readonly openApp: (
    name: string,
    /** `stillWanted` is asked just before the launch: a task stopped meanwhile starts nothing. */
    options?: { readonly stillWanted?: () => boolean },
  ) => Promise<string | undefined>;
};
