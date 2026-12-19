import { LIVE_STEP_KEYS, type LiveAnswer, type LiveStepKey } from "@t3tools/contracts";
import { nameOf, roleKind } from "@t3tools/shared/liveTargetMatch";
import type { Snapshot, SnapshotElement } from "@t3tools/shared/liveTargetModel";

/**
 * What Live may do when it acts, decided here and never by the model. App names, window
 * titles and control names come from the screen, so they are matched as data and can only
 * make these rules stricter.
 */

export type LiveStep = Extract<LiveAnswer, { readonly kind: "step" }>;

/** One task takes at most this many steps and this long. */
export const LIVE_MAX_STEPS = 12;
export const LIVE_TASK_LIFETIME_MS = 180_000;

const TERMINALS =
  /\b(terminal|alacritty|ghostty|kitty|foot|wezterm|iterm2?|konsole|xterm|u?rxvt|warp|hyper|tabby|tilix|terminator|guake|yakuake|tilda|black ?box|contour|sakura|terminology|rio|console|kgx|ptyxis|tmux|zellij|powershell|command prompt|\w*term)\b/i;
/** Apps that run whatever is typed into them: a script, a command, a shortcut. */
const CODE_RUNNERS =
  /\b(script editor|applescript|automator|shortcuts|hammerspoon|keyboard maestro|alfred|raycast|run command|krunner|walker|rofi|wofi|dmenu|fuzzel|tofi|ulauncher)\b/i;
const PASSWORD_MANAGERS =
  /\b(1password|bitwarden|keepass\w*|lastpass|dashlane|keychain access|passwords|proton pass|enpass|nordpass|seahorse|kwallet\w*|secrets|authenticator|authy)\b/i;
/** The system's own prompts for a password or a permission. */
const SECURITY_AGENTS =
  /\b(securityagent|coreautha\w*|polkit\S*|pinentry\S*|gcr-prompter|usernotificationcenter|authentication (required|agent))\b/i;
const SYSTEM_SETTINGS = /^(system settings|system preferences|settings|control center)$/i;
const SECURITY_TITLES =
  /privacy|security|password|passkey|touch id|face id|login|users|accounts|keychain|firewall|filevault|authenticat/i;
const OWN_APP = /\b(tritonai harness|t3 code)\b/i;

export type LiveSurface = { readonly pid: number; readonly app: string; readonly title: string };

/** True for a window Live never acts in: guidance still works there. */
export const isBlockedSurface = (window: LiveSurface, ownPid: number) => {
  const app = window.app.trim();
  const title = window.title.trim();
  return (
    window.pid === ownPid ||
    OWN_APP.test(app) ||
    TERMINALS.test(app) ||
    CODE_RUNNERS.test(app) ||
    PASSWORD_MANAGERS.test(app) ||
    SECURITY_AGENTS.test(app) ||
    SECURITY_AGENTS.test(title) ||
    (SYSTEM_SETTINGS.test(app) && SECURITY_TITLES.test(title))
  );
};

/** An app name Live will not start: the same kinds of app it will not act in. */
export const isBlockedAppName = (name: string) =>
  OWN_APP.test(name) ||
  TERMINALS.test(name) ||
  CODE_RUNNERS.test(name) ||
  PASSWORD_MANAGERS.test(name) ||
  SECURITY_AGENTS.test(name);

const isSecret = (element: SnapshotElement) =>
  element.isPassword === true || /secure|password/i.test(element.role);

/** A field that asks for something Live must not enter, whatever kind of field it is. */
const SECRET_NAMES =
  /\b(password|passcode|passphrase|pin|cvv2?|cvc2?|(enter|digit|sms|text|emailed) code|security (code|answer|question)|card (number|no)|(credit|debit|payment) card|social security|ssn|one[- ]time (code|password|passcode)|otp|(verification|authentication|auth|login|sign[- ]in|access|backup|recovery) code|2fa|two[- ]factor|recovery (key|phrase)|seed phrase|secret|api key|private key|access token)\b|^\s*code\s*$/i;

/** A field that runs what is typed into it, inside an app that is otherwise ordinary. */
const COMMAND_FIELDS = /\b(terminal|console|shell|command line|command prompt|repl)\b/i;

/**
 * Text that a browser's address bar would run or open instead of searching for. Script is
 * refused however it is spaced. The browser's own pages and local files are refused when
 * written as an address, and any `scheme://` that is not a web address.
 */
const SCRIPT_TEXT = /^(javascript|vbscript)\s*:/i;
const BROWSER_TEXT =
  /^(data|file|chrome|chrome-extension|chrome-untrusted|devtools|about|edge|brave|opera|vivaldi|view-source|blob|filesystem|resource|moz-extension):\S/i;
const OTHER_SCHEME = /^(?!https?:)[a-z][a-z0-9+.-]*:\/\//i;
/** In an address bar these open something too: a spaced-out scheme, and a path to a file. */
const SPACED_BROWSER_TEXT =
  /^(data|file|chrome|chrome-extension|chrome-untrusted|devtools|about|edge|brave|opera|vivaldi|view-source|blob|filesystem|resource|moz-extension)\s*:/i;
const PATH_TEXT = /^(\/|~[/\w]|\\\\|[a-z]:[\\/])/i;
/** What a browser drops from the front of an address before reading it. */
const LEADING = /^[\p{Cf}\p{Z}\p{Cc}\s]+/u;

/**
 * Judged as it will be typed, and again with look-alike letters folded to plain ones.
 * `addressLike`: the field is an address bar or a search field, where Enter goes somewhere.
 */
export const isUnsafeText = (text: string, addressLike = false) => {
  const typed = typedText(text);
  return [typed, typed.normalize("NFKC")].some((form) => {
    const start = form.replace(LEADING, "");
    return (
      SCRIPT_TEXT.test(start) ||
      BROWSER_TEXT.test(start) ||
      OTHER_SCHEME.test(start) ||
      (addressLike && (SPACED_BROWSER_TEXT.test(start) || PATH_TEXT.test(start)))
    );
  });
};

/** Pressing one of these may lose something, cost something, or reach someone else. */
const RISKY_NAMES =
  /\b(delete|remove|erase|discard|trash|bin|send|submit|post|publish|pay|buy|purchase|order|checkout|check out|donate|subscribe|unsubscribe|sign out|log out|signout|logout|sign in|log in|sign up|register|create (an )?account|enroll|unenroll|withdraw|book|reserve|install|uninstall|update|upgrade|reset|format|wipe|transfer|share|upload|empty|overwrite|replace|deactivate|disconnect|unlink|close account|shut down|restart|reboot|power off|quit|leave|revoke|approve|accept|agree|confirm|allow|grant|authori[sz]e|deny|decline|reject|merge|deploy|commit|push|release|comment|reply|apply|invite|run|execute|don['’]?t save|without saving|permanently|clear (history|data|all|browsing))\b/i;

/** A bare answer to a question Live cannot read, so the person gives it. */
const DIALOG_ANSWERS = /^(ok|okay|yes|continue|proceed|i agree)$/i;

const isRisky = (name: string) => RISKY_NAMES.test(name) || DIALOG_ANSWERS.test(name.trim());

/** A check that a person is there. Only the person may answer it. */
const HUMAN_CHECKS =
  /captcha|turnstile|not a robot|are you (a )?(human|robot)|(verify|verifying|confirm|prove) (that )?(you are|you're|you’re|i am|i'm|i’m) (a )?human|human verification|security check|unusual traffic|press (and|&) hold/i;

/** Enter in one of these runs a search. Anywhere else it may send or submit something. */
const SEARCH_NAMES =
  /\b(search|find|filter|address (bar|and search)|url|location bar|look ?up|go to|query|page number)\b|^(address|location|page)$/i;

/** A field a person types into, as against one they pick a value from. */
const isTextEntry = (role: string) =>
  roleKind(role) === "field" &&
  !/combo|spin|pop ?up|select|slider|stepper|incrementor|date|time|colou?r/i.test(role);

export const isSearchField = (element: SnapshotElement) =>
  /search/i.test(element.role) || SEARCH_NAMES.test(nameOf(element).trim());

export type LiveVerdict =
  | { readonly kind: "allow" }
  /** The person is asked first. */
  | { readonly kind: "confirm" }
  /**
   * `secret`, `human` and `unsafe` end the task: a password field, a check that a person is
   * there, and text or a field that would run something. `unreadable` is a step that names
   * nothing it can use, and `field` a press on a text field. Those two are only skipped.
   */
  | {
      readonly kind: "refuse";
      readonly why: "secret" | "human" | "unsafe" | "unreadable" | "field";
    };

const isKey = (text: string | undefined): text is LiveStepKey =>
  (LIVE_STEP_KEYS as ReadonlyArray<string | undefined>).includes(text);

/** These act on whatever holds the keyboard, which Live cannot see. */
const BLIND_KEYS: ReadonlyArray<LiveStepKey> = ["enter", "space"];

export type LiveStepContext = {
  /** The control a press or type names, when the window still has it. */
  readonly element?: SnapshotElement | undefined;
  /** The step before typed into a search field. */
  readonly afterSearch: boolean;
  /** The names of what the control sits in, nearest first. */
  readonly ancestors?: ReadonlyArray<string> | undefined;
  /** The nearest of those inside the same page or window: not the page, not the window. */
  readonly containers?: ReadonlyArray<string> | undefined;
  readonly windowTitle?: string | undefined;
};

/** Whether one step may be taken. */
export const judgeStep = (step: LiveStep, context: LiveStepContext): LiveVerdict => {
  const { element } = context;
  const within = (context.ancestors ?? []).join("\n");
  // The frame around a check names it, and so may the page. Its own buttons do not.
  const humanCheck =
    HUMAN_CHECKS.test(within) ||
    HUMAN_CHECKS.test(context.windowTitle ?? "") ||
    (element !== undefined && HUMAN_CHECKS.test(nameOf(element)));
  switch (step.action) {
    case "press":
      if (element === undefined) return { kind: "refuse", why: "unreadable" };
      if (isSecret(element)) return { kind: "refuse", why: "secret" };
      if (humanCheck) return { kind: "refuse", why: "human" };
      // Pressing a text field gives it the keyboard, and in some apps does what Enter does.
      if (isTextEntry(element.role))
        return { kind: "refuse", why: SECRET_NAMES.test(nameOf(element)) ? "secret" : "field" };
      if (SECRET_NAMES.test(nameOf(element)) && roleKind(element.role) === "field")
        return { kind: "refuse", why: "secret" };
      return isRisky(nameOf(element)) ? { kind: "confirm" } : { kind: "allow" };
    case "type":
      if (element === undefined || step.text === undefined)
        return { kind: "refuse", why: "unreadable" };
      if (isSecret(element) || SECRET_NAMES.test(nameOf(element)))
        return { kind: "refuse", why: "secret" };
      if (humanCheck) return { kind: "refuse", why: "human" };
      if (roleKind(element.role) !== "field") return { kind: "refuse", why: "unreadable" };
      if (
        isUnsafeText(step.text, isSearchField(element)) ||
        COMMAND_FIELDS.test(nameOf(element)) ||
        COMMAND_FIELDS.test((context.containers ?? []).join("\n"))
      )
        return { kind: "refuse", why: "unsafe" };
      return step.submit === true && !isSearchField(element)
        ? { kind: "confirm" }
        : { kind: "allow" };
    case "key":
      if (!isKey(step.text)) return { kind: "refuse", why: "unreadable" };
      if (humanCheck) return { kind: "refuse", why: "human" };
      return BLIND_KEYS.includes(step.text) && !context.afterSearch
        ? { kind: "confirm" }
        : { kind: "allow" };
    case "scroll":
      return { kind: "allow" };
    case "switch":
      return step.target === undefined ? { kind: "refuse", why: "unreadable" } : { kind: "allow" };
    case "open":
      return (step.text ?? "").trim().length === 0
        ? { kind: "refuse", why: "unreadable" }
        : { kind: "allow" };
    case "done":
    case "stuck":
      return { kind: "allow" };
  }
};

export const stepKey = (step: LiveStep): LiveStepKey | undefined =>
  step.action === "key" && isKey(step.text) ? step.text : undefined;

/** Typed text is one line: a line break would press Enter where none was asked for. */
export const typedText = (text: string) => text.replace(/\p{Cc}+/gu, " ");

const quoted = (text: string, length = 80) =>
  `"${text.length > length ? `${text.slice(0, length - 1)}…` : text}"`;

/** One earlier step in plain English, for the model. */
export const describeStep = (
  step: LiveStep,
  names: { readonly control?: string | undefined; readonly window?: string | undefined },
) => {
  switch (step.action) {
    case "press":
      return `pressed ${quoted(names.control ?? "a control")}`;
    case "type":
      return (
        `typed ${quoted(step.text ?? "", 120)} into ${quoted(names.control ?? "a field")}` +
        (step.submit === true ? " and pressed Enter" : "")
      );
    case "key":
      return `pressed the ${step.text ?? "unknown"} key`;
    case "scroll":
      return `scrolled ${step.text === "up" ? "up" : "down"}`;
    case "switch":
      return `switched to the window ${quoted(names.window ?? "unknown")}`;
    case "open":
      return `opened the app ${quoted(step.text ?? "")}`;
    case "done":
      return "finished";
    case "stuck":
      return "gave up";
  }
};

const NAMED_CHANGES = 4;
/** What `changeBetween` says when it finds no difference. */
export const NO_CHANGE = "nothing in the list of controls changed";

/**
 * What a step changed, for the model: it cannot see the screen, so this is how it learns
 * whether a press did anything. `moved` counts a control in a new place as changed.
 */
export const changeBetween = (
  before: Snapshot,
  after: Snapshot,
  options: { readonly moved?: boolean } = {},
) => {
  const sign = (element: SnapshotElement) =>
    [
      roleKind(element.role) ?? element.role,
      nameOf(element),
      element.selected === true ? "selected" : "",
      element.enabled === false ? "disabled" : "",
      options.moved === true && element.frame !== undefined ? Math.round(element.frame.y) : "",
    ].join("\n");
  const count = (snapshot: Snapshot) => {
    const counts = new Map<string, number>();
    for (const element of snapshot.elements)
      counts.set(sign(element), (counts.get(sign(element)) ?? 0) + 1);
    return counts;
  };
  const was = count(before);
  const is = count(after);
  // Counted, so a second control of the same name and kind is seen arriving or leaving.
  const more = new Map(
    [...is].flatMap(([key, now]) =>
      now > (was.get(key) ?? 0) ? [[key, now - (was.get(key) ?? 0)]] : [],
    ),
  );
  const appeared = [...more.values()].reduce((sum, extra) => sum + extra, 0);
  const gone = [...was].reduce(
    (sum, [key, then]) => sum + Math.max(0, then - (is.get(key) ?? 0)),
    0,
  );
  const parts: Array<string> = [];
  const title = after.windowTitle?.trim() ?? "";
  if (title.length > 0 && title !== (before.windowTitle?.trim() ?? ""))
    parts.push(`the window title became ${quoted(title)}`);
  const names = [
    ...new Set(
      after.elements
        .filter((element) => more.has(sign(element)))
        .map(nameOf)
        .filter((name) => name.length > 0),
    ),
  ];
  if (appeared > 0)
    parts.push(
      `${appeared} ${appeared === 1 ? "control" : "controls"} appeared or changed` +
        (names.length === 0
          ? ""
          : ` (such as ${names
              .slice(0, NAMED_CHANGES)
              .map((name) => quoted(name, 40))
              .join(", ")})`),
    );
  if (gone > 0) parts.push(`${gone} went away or changed`);
  return parts.length === 0 ? NO_CHANGE : parts.join("; ");
};
