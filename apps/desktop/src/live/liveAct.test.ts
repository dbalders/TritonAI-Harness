import { assert, describe, it } from "@effect/vitest";
import { LIVE_STEP_KEYS } from "@t3tools/contracts";
import type { Snapshot, SnapshotElement } from "@t3tools/shared/liveTargetModel";

import {
  LIVE_MAX_STEPS,
  LIVE_TASK_LIFETIME_MS,
  NO_CHANGE,
  changeBetween,
  describeStep,
  isBlockedAppName,
  isBlockedSurface,
  isSearchField,
  isUnsafeText,
  judgeStep,
  stepKey,
  typedText,
  type LiveStep,
} from "./liveAct.ts";

const OWN_PID = 4_242;

const surface = (app: string, title = "") => ({ pid: 300, app, title });

const element = (
  role: string,
  label: string,
  extra: Partial<SnapshotElement> = {},
): SnapshotElement => ({ index: 1, role, depth: 2, label, ...extra });

const step = (
  action: LiveStep["action"],
  rest: { readonly target?: string; readonly text?: string; readonly submit?: boolean } = {},
): LiveStep => ({ kind: "step", action, say: "", ...rest });

describe("the limits on one task", () => {
  it("are twelve steps and three minutes", () => {
    assert.strictEqual(LIVE_MAX_STEPS, 12);
    assert.strictEqual(LIVE_TASK_LIFETIME_MS, 180_000);
  });
});

describe("the windows Live never acts in", () => {
  it("keeps out of this app's own windows, whatever they are called", () => {
    assert.strictEqual(
      isBlockedSurface({ pid: OWN_PID, app: "Mail", title: "Inbox" }, OWN_PID),
      true,
    );
    assert.strictEqual(isBlockedSurface({ pid: OWN_PID, app: "Mail", title: "Inbox" }, 1), false);
  });

  it.each([["TritonAI Harness (Nightly)"], ["TritonAI Harness"], ["T3 Code"]] as const)(
    "keeps out of an app named like the Harness: %s",
    (app) => {
      assert.strictEqual(isBlockedSurface(surface(app, "New thread"), OWN_PID), true);
    },
  );

  it.each([
    ["Alacritty"],
    ["Ghostty"],
    ["kitty"],
    ["Foot"],
    ["Terminal"],
    ["GNOME Terminal"],
    ["iTerm2"],
    ["Console"],
    ["WezTerm"],
    ["Konsole"],
  ] as const)("keeps out of a terminal: %s", (app) => {
    assert.strictEqual(isBlockedSurface(surface(app, "~"), OWN_PID), true);
  });

  it.each([
    ["1Password"],
    ["Bitwarden"],
    ["KeePassXC"],
    ["Passwords"],
    ["Keychain Access"],
  ] as const)("keeps out of a password manager: %s", (app) => {
    assert.strictEqual(isBlockedSurface(surface(app, "Vault"), OWN_PID), true);
  });

  it.each([
    ["SecurityAgent", ""],
    ["polkit-gnome-authentication-agent-1", ""],
    ["PolicyKit Authentication Agent", "Authenticate"],
    ["", "Authentication Required"],
    ["Software", "Authentication Required"],
  ] as const)("keeps out of a password or permission prompt: %s, %s", (app, title) => {
    assert.strictEqual(isBlockedSurface(surface(app, title), OWN_PID), true);
  });

  it.each([
    ["Privacy & Security"],
    ["Passwords"],
    ["Touch ID & Password"],
    ["Users & Groups"],
    ["Login Items & Extensions"],
  ] as const)("keeps out of System Settings on %s", (title) => {
    assert.strictEqual(isBlockedSurface(surface("System Settings", title), OWN_PID), true);
    assert.strictEqual(isBlockedSurface(surface("System Preferences", title), OWN_PID), true);
  });

  it.each([
    ["Mail", "Inbox"],
    ["Google Chrome", "Tide pools - Wikipedia"],
    ["Document Viewer", "report.pdf"],
    ["System Settings", "Displays"],
    ["System Settings", "Wi-Fi"],
    ["Settings", "Appearance"],
    // A page may say anything in its title. Only the system's own settings are judged by it.
    ["Google Chrome", "Reset your password - Example"],
    ["Notes", "Privacy and security checklist"],
  ] as const)("acts in an ordinary window: %s, %s", (app, title) => {
    assert.strictEqual(isBlockedSurface(surface(app, title), OWN_PID), false);
  });

  it("reads an app name with spaces around it the same way", () => {
    assert.strictEqual(isBlockedSurface(surface("  Ghostty  ", "~"), OWN_PID), true);
    assert.strictEqual(
      isBlockedSurface(surface(" System Settings ", " Privacy & Security "), OWN_PID),
      true,
    );
  });
});

describe("the apps Live will not start", () => {
  it.each([
    ["Terminal"],
    ["kitty"],
    ["Ghostty"],
    ["iTerm"],
    ["1Password"],
    ["Keychain Access"],
    ["TritonAI Harness"],
    ["T3 Code"],
    ["SecurityAgent"],
    ["polkit-gnome-authentication-agent-1"],
  ] as const)("refuses %s", (name) => {
    assert.strictEqual(isBlockedAppName(name), true);
  });

  it.each([
    ["Calculator"],
    ["Files"],
    ["Google Chrome"],
    ["Document Viewer"],
    ["System Settings"],
    [""],
  ] as const)("starts %s", (name) => {
    assert.strictEqual(isBlockedAppName(name), false);
  });
});

describe("whether a step may be taken", () => {
  const allow = { kind: "allow" } as const;
  const confirm = { kind: "confirm" } as const;
  const secret = { kind: "refuse", why: "secret" } as const;
  const human = { kind: "refuse", why: "human" } as const;
  const unreadable = { kind: "refuse", why: "unreadable" } as const;
  const judge = (taken: LiveStep, on?: SnapshotElement, afterSearch = false) =>
    judgeStep(taken, { element: on, afterSearch });
  const press = step("press", { target: "c1" });
  const typing = (text: string, submit = false) =>
    step("type", { target: "c1", text, ...(submit ? { submit } : {}) });

  it("presses an ordinary control without asking", () => {
    assert.deepEqual(judge(press, element("AXButton", "Archive")), allow);
    assert.deepEqual(judge(press, element("link", "Tide pools")), allow);
    assert.deepEqual(judge(press, element("radio button", "Large", { selected: false })), allow);
  });

  it.each([
    ["Delete"],
    ["Remove"],
    ["Send"],
    ["Submit"],
    ["Pay now"],
    ["Sign out"],
    ["Log out"],
    ["Install"],
    ["Uninstall"],
    ["Reset"],
    ["Share"],
    ["Empty Trash"],
    ["Don't Save"],
    ["Allow"],
    ["Donate"],
    ["DELETE ALL"],
    ["Move to Trash"],
  ] as const)("asks before pressing %s", (name) => {
    assert.deepEqual(judge(press, element("AXButton", name)), confirm);
    assert.deepEqual(judge(press, element("link", name)), confirm);
  });

  it.each([
    ["Zoom In"],
    ["Bold"],
    ["Next page"],
    ["Forward"],
    ["Back"],
    ["Search"],
    ["Settings"],
    // Part of a longer word is not the word.
    ["Sender"],
    ["Postpone"],
    ["Reformat"],
  ] as const)("does not ask before pressing %s", (name) => {
    assert.deepEqual(judge(press, element("AXButton", name)), allow);
  });

  it("goes by the description or the id of a control that has no label", () => {
    assert.deepEqual(
      judge(press, { index: 1, role: "AXButton", depth: 2, valueDescription: "Delete" }),
      confirm,
    );
    assert.deepEqual(
      judge(press, { index: 1, role: "AXButton", depth: 2, automationId: "send" }),
      confirm,
    );
  });

  it.each([
    ["a secure field on macOS", element("AXSecureTextField", "Password")],
    ["a password field on Linux", element("password text", "")],
    ["a field marked as a password", element("AXTextField", "Code", { isPassword: true })],
  ] as const)("never presses in %s", (_name, field) => {
    assert.deepEqual(judge(press, field), secret);
  });

  it.each([
    ["I'm not a robot"],
    ["I am not a robot"],
    ["reCAPTCHA"],
    ["Enter the captcha"],
    ["Verify you are human"],
    ["Confirm that you're human"],
    ["Human verification"],
    ["Security check"],
  ] as const)("leaves a check that a person is there to the person: %s", (name) => {
    assert.deepEqual(judge(press, element("check box", name)), human);
    assert.deepEqual(judge(press, element("AXButton", name)), human);
    assert.deepEqual(judge(typing("x7k2p"), element("AXTextField", name)), human);
    assert.deepEqual(judge(typing("x7k2p", true), element("entry", name)), human);
  });

  it("does not take an ordinary control for such a check", () => {
    assert.deepEqual(judge(press, element("AXButton", "Verify email")), allow);
    assert.deepEqual(judge(press, element("AXButton", "Human resources")), allow);
    assert.deepEqual(judge(typing("x"), element("AXTextField", "Caption")), allow);
  });

  it("refuses a press or a type that names no control in the window", () => {
    assert.deepEqual(judge(press), unreadable);
    assert.deepEqual(judge(typing("hello")), unreadable);
  });

  it("types into a field without asking", () => {
    assert.deepEqual(judge(typing("hello"), element("AXTextField", "Subject")), allow);
    assert.deepEqual(judge(typing("hello"), element("entry", "Subject")), allow);
    assert.deepEqual(judge(typing("hello"), element("AXTextArea", "Message")), allow);
  });

  it("asks before pressing Enter after typing, since that may send or submit", () => {
    assert.deepEqual(judge(typing("hello", true), element("AXTextField", "Message")), confirm);
    assert.deepEqual(judge(typing("hello", true), element("entry", "Comment")), confirm);
  });

  it.each([
    ["its role on macOS", element("AXSearchField", "")],
    ["its role on Linux", element("search box", "")],
    ["the name Search Wikipedia", element("AXTextField", "Search Wikipedia")],
    ["the name Address and search bar", element("entry", "Address and search bar")],
    ["the name Find", element("AXTextField", "Find")],
    ["the name Filter", element("entry", "Filter")],
  ] as const)("does not ask before Enter in a search field, known by %s", (_name, field) => {
    assert.deepEqual(judge(typing("tide pools", true), field), allow);
  });

  it.each([
    ["Password"],
    ["PIN"],
    ["Card number"],
    ["Verification code"],
    ["Security code"],
  ] as const)("never types into a field named %s, though it is a plain text field", (name) => {
    assert.deepEqual(judge(typing("1234"), element("AXTextField", name)), secret);
    assert.deepEqual(judge(typing("1234", true), element("entry", name)), secret);
  });

  it("never types into a password field, whatever it is named", () => {
    assert.deepEqual(judge(typing("x"), element("AXSecureTextField", "Search")), secret);
    assert.deepEqual(judge(typing("x"), element("password text", "")), secret);
    assert.deepEqual(judge(typing("x"), element("entry", "Search", { isPassword: true })), secret);
  });

  it("does not take a longer word for the name of a secret", () => {
    assert.deepEqual(judge(typing("x"), element("AXTextField", "Shipping notes")), allow);
    assert.deepEqual(judge(typing("x"), element("AXTextField", "Pinned note")), allow);
  });

  it("refuses to type into something that is not a field", () => {
    assert.deepEqual(judge(typing("hello"), element("AXButton", "Archive")), unreadable);
    assert.deepEqual(judge(typing("hello"), element("link", "Tide pools")), unreadable);
    assert.deepEqual(judge(typing("hello"), element("AXGroup", "Toolbar")), unreadable);
  });

  it("refuses a type with no text, and takes empty text as clearing the field", () => {
    const field = element("AXTextField", "Subject");
    assert.deepEqual(judge(step("type", { target: "c1" }), field), unreadable);
    assert.deepEqual(judge(typing(""), field), allow);
  });

  it.each([["ctrl+w"], ["delete"], ["Enter"], ["cmd+q"], [""]] as const)(
    "refuses the key %s, which is not one Live may press",
    (key) => {
      assert.deepEqual(judge(step("key", { text: key })), unreadable);
    },
  );

  it("refuses a key step that names no key", () => {
    assert.deepEqual(judge(step("key")), unreadable);
  });

  it.each([["enter"], ["space"]] as const)(
    "asks before %s, which acts on whatever holds the keyboard",
    (key) => {
      assert.deepEqual(judge(step("key", { text: key })), confirm);
      // Straight after typing into a search field it can only run that search.
      assert.deepEqual(judge(step("key", { text: key }), undefined, true), allow);
    },
  );

  it.each(LIVE_STEP_KEYS.filter((key) => key !== "enter" && key !== "space").map((key) => [key]))(
    "presses %s without asking",
    (key) => {
      assert.deepEqual(judge(step("key", { text: key })), allow);
    },
  );

  it("scrolls without asking", () => {
    assert.deepEqual(judge(step("scroll", { text: "down" })), allow);
    assert.deepEqual(judge(step("scroll", { text: "up" })), allow);
    assert.deepEqual(judge(step("scroll")), allow);
  });

  it("switches only to a window it names", () => {
    assert.deepEqual(judge(step("switch", { target: "w1" })), allow);
    assert.deepEqual(judge(step("switch")), unreadable);
  });

  it("opens only an app it names", () => {
    assert.deepEqual(judge(step("open", { text: "Calculator" })), allow);
    assert.deepEqual(judge(step("open")), unreadable);
    assert.deepEqual(judge(step("open", { text: "" })), unreadable);
    assert.deepEqual(judge(step("open", { text: "   " })), unreadable);
  });

  it("lets a task end", () => {
    assert.deepEqual(judge(step("done")), allow);
    assert.deepEqual(judge(step("stuck")), allow);
  });
});

describe("the key a step presses", () => {
  it("is the key it names when Live may press it", () => {
    for (const key of LIVE_STEP_KEYS) assert.strictEqual(stepKey(step("key", { text: key })), key);
  });

  it("is none for any other key, and for a step that is not a key press", () => {
    assert.strictEqual(stepKey(step("key", { text: "ctrl+w" })), undefined);
    assert.strictEqual(stepKey(step("key")), undefined);
    assert.strictEqual(stepKey(step("scroll", { text: "down" })), undefined);
    assert.strictEqual(stepKey(step("type", { target: "c1", text: "enter" })), undefined);
  });
});

describe("the text a step types", () => {
  it.each([
    ["a line break", "first\nsecond", "first second"],
    ["a Windows line break", "first\r\nsecond", "first second"],
    ["a tab", "first\tsecond", "first second"],
    ["several in a row", "first\n\n\t\rsecond", "first second"],
    ["a line break at the end", "search this\n", "search this "],
    ["an escape character", "first\u001Bsecond", "first second"],
    ["a null character", "first\u0000second", "first second"],
    ["a next-line character", "first\u0085second", "first second"],
  ] as const)("is one line: %s becomes one space", (_name, text, typed) => {
    assert.strictEqual(typedText(text), typed);
  });

  it("is otherwise left as it is", () => {
    assert.strictEqual(typedText("tide pools"), "tide pools");
    assert.strictEqual(typedText("  -rf   café 日本 "), "  -rf   café 日本 ");
    assert.strictEqual(typedText(""), "");
  });
});

describe("telling a search field from other fields", () => {
  it.each([
    ["AXSearchField", ""],
    ["search box", ""],
    ["AXTextField", "Search Wikipedia"],
    ["entry", "Address and search bar"],
    ["AXTextField", "Find"],
    ["entry", "Filter"],
    ["AXTextField", "URL"],
    ["AXComboBox", "Go to file"],
  ] as const)("%s named %s is one", (role, label) => {
    assert.strictEqual(isSearchField(element(role, label)), true);
  });

  it.each([
    ["AXTextField", "Subject"],
    ["AXTextArea", "Message"],
    ["entry", "Comment"],
    ["AXTextField", ""],
  ] as const)("%s named %s is not", (role, label) => {
    assert.strictEqual(isSearchField(element(role, label)), false);
  });
});

describe("one step in words, for the model", () => {
  it.each([
    ["a press", step("press", { target: "c1" }), { control: "Archive" }, 'pressed "Archive"'],
    ["a press on nothing known", step("press", { target: "c9" }), {}, 'pressed "a control"'],
    [
      "typing",
      step("type", { target: "c1", text: "tide pools" }),
      { control: "Search" },
      'typed "tide pools" into "Search"',
    ],
    [
      "typing and Enter",
      step("type", { target: "c1", text: "tide pools", submit: true }),
      { control: "Search" },
      'typed "tide pools" into "Search" and pressed Enter',
    ],
    [
      "clearing a field",
      step("type", { target: "c1", text: "" }),
      { control: "Search" },
      'typed "" into "Search"',
    ],
    ["typing into nothing known", step("type", { target: "c9" }), {}, 'typed "" into "a field"'],
    ["a key", step("key", { text: "pagedown" }), {}, "pressed the pagedown key"],
    ["a key that is not named", step("key"), {}, "pressed the unknown key"],
    ["a scroll up", step("scroll", { text: "up" }), {}, "scrolled up"],
    ["a scroll down", step("scroll", { text: "down" }), {}, "scrolled down"],
    ["a scroll with no direction", step("scroll"), {}, "scrolled down"],
    [
      "a switch",
      step("switch", { target: "w1" }),
      { window: "Shopping (Notes)" },
      'switched to the window "Shopping (Notes)"',
    ],
    [
      "a switch to nothing known",
      step("switch", { target: "w9" }),
      {},
      'switched to the window "unknown"',
    ],
    ["an open", step("open", { text: "Calculator" }), {}, 'opened the app "Calculator"'],
    ["an open that names nothing", step("open"), {}, 'opened the app ""'],
    ["the end of a task", step("done"), {}, "finished"],
    ["giving up", step("stuck"), {}, "gave up"],
  ] as const)("puts %s as one short line", (_name, taken, names, words) => {
    assert.strictEqual(describeStep(taken, names), words);
  });

  it("cuts a long control name and a long text short", () => {
    assert.strictEqual(
      describeStep(step("press", { target: "c1" }), { control: "x".repeat(100) }),
      `pressed "${"x".repeat(79)}…"`,
    );
    assert.strictEqual(
      describeStep(step("type", { target: "c1", text: "y".repeat(200) }), { control: "Notes" }),
      `typed "${"y".repeat(119)}…" into "Notes"`,
    );
    // Exactly at the limit nothing is cut.
    assert.strictEqual(
      describeStep(step("press", { target: "c1" }), { control: "x".repeat(80) }),
      `pressed "${"x".repeat(80)}"`,
    );
  });
});

describe("what a step changed, for the model", () => {
  const button = (
    index: number,
    label: string,
    extra: Partial<SnapshotElement> = {},
  ): SnapshotElement => ({ index, role: "AXButton", depth: 2, label, ...extra });
  /** `null`: the window has no title. */
  const snapshot = (
    elements: ReadonlyArray<SnapshotElement>,
    windowTitle: string | null = "Inbox",
  ): Snapshot => ({
    id: "live-1",
    platform: "macos",
    app: "Mail",
    ...(windowTitle === null ? {} : { windowTitle }),
    elements,
  });
  const ARCHIVE = button(1, "Archive", { frame: { x: 400, y: 58, w: 60, h: 24 } });
  const DELETE = button(2, "Delete", { frame: { x: 570, y: 58, w: 60, h: 24 } });
  const before = snapshot([ARCHIVE, DELETE]);

  it("says nothing changed for two reads that show the same controls", () => {
    assert.strictEqual(NO_CHANGE, "nothing in the list of controls changed");
    assert.strictEqual(changeBetween(before, snapshot([ARCHIVE, DELETE])), NO_CHANGE);
    assert.strictEqual(changeBetween(snapshot([]), snapshot([])), NO_CHANGE);
  });

  it("does not count a control's new number or its place in the list", () => {
    const renumbered = snapshot([
      { ...DELETE, index: 7 },
      { ...ARCHIVE, index: 9 },
    ]);
    assert.strictEqual(changeBetween(before, renumbered), NO_CHANGE);
  });

  it("names a new window title", () => {
    assert.strictEqual(
      changeBetween(before, snapshot([ARCHIVE, DELETE], "Sent")),
      'the window title became "Sent"',
    );
    assert.strictEqual(
      changeBetween(snapshot([ARCHIVE], null), snapshot([ARCHIVE], " Sent ")),
      'the window title became "Sent"',
    );
  });

  it("does not report a title that went blank or only gained spaces", () => {
    assert.strictEqual(changeBetween(before, snapshot([ARCHIVE, DELETE], null)), NO_CHANGE);
    assert.strictEqual(changeBetween(before, snapshot([ARCHIVE, DELETE], "  ")), NO_CHANGE);
    assert.strictEqual(changeBetween(before, snapshot([ARCHIVE, DELETE], " Inbox ")), NO_CHANGE);
  });

  it("counts the controls that appeared and names them", () => {
    const after = snapshot([ARCHIVE, DELETE, button(3, "Flag"), button(4, "Print")]);
    assert.strictEqual(
      changeBetween(before, after),
      '2 controls appeared or changed (such as "Flag", "Print")',
    );
  });

  it("names at most four of them, each once, and cuts a long name short", () => {
    const long = "A very long name for a control that goes on and on";
    const added = [long, "Flag", "Flag", "Print", "Move", "Label", "Mute"].map((name, position) =>
      button(10 + position, name, { frame: { x: 10, y: 100 + position * 30, w: 60, h: 24 } }),
    );
    assert.strictEqual(
      changeBetween(before, snapshot([ARCHIVE, DELETE, ...added])),
      `7 controls appeared or changed (such as "${long.slice(0, 39)}…", "Flag", "Print", "Move")`,
    );
  });

  it("counts a control with no name without naming anything", () => {
    assert.strictEqual(
      changeBetween(before, snapshot([ARCHIVE, DELETE, button(3, "")])),
      "1 control appeared or changed",
    );
  });

  it("counts a control that became selected as changed", () => {
    const bold = { index: 3, role: "toggle button", depth: 2, label: "Bold" };
    assert.strictEqual(
      changeBetween(snapshot([bold]), snapshot([{ ...bold, selected: true }])),
      '1 control appeared or changed (such as "Bold"); 1 went away or changed',
    );
    assert.strictEqual(
      changeBetween(snapshot([{ ...bold, selected: false }]), snapshot([bold])),
      NO_CHANGE,
    );
  });

  it("counts a control that became disabled as changed", () => {
    assert.strictEqual(
      changeBetween(before, snapshot([{ ...ARCHIVE, enabled: false }, DELETE])),
      '1 control appeared or changed (such as "Archive"); 1 went away or changed',
    );
    assert.strictEqual(
      changeBetween(before, snapshot([{ ...ARCHIVE, enabled: true }, DELETE])),
      NO_CHANGE,
    );
  });

  it("counts the controls that went away", () => {
    assert.strictEqual(changeBetween(before, snapshot([ARCHIVE])), "1 went away or changed");
    assert.strictEqual(changeBetween(before, snapshot([])), "2 went away or changed");
  });

  it("puts a new title, new controls and lost controls in one line", () => {
    assert.strictEqual(
      changeBetween(before, snapshot([ARCHIVE, button(3, "Undo")], "Trash")),
      'the window title became "Trash"; 1 control appeared or changed (such as "Undo"); 1 went away or changed',
    );
  });

  it("counts a control in a new place only when asked to, as after a scroll", () => {
    const scrolled = snapshot([
      { ...ARCHIVE, frame: { x: 400, y: 358, w: 60, h: 24 } },
      { ...DELETE, frame: { x: 570, y: 358, w: 60, h: 24 } },
    ]);
    assert.strictEqual(changeBetween(before, scrolled), NO_CHANGE);
    assert.strictEqual(changeBetween(before, scrolled, { moved: false }), NO_CHANGE);
    assert.strictEqual(
      changeBetween(before, scrolled, { moved: true }),
      '2 controls appeared or changed (such as "Archive", "Delete"); 2 went away or changed',
    );
  });

  it("does not take a move sideways, or by less than a point, for a scroll", () => {
    const nudged = snapshot([
      { ...ARCHIVE, frame: { x: 900, y: 58.2, w: 60, h: 24 } },
      { ...DELETE, frame: { x: 10, y: 57.8, w: 60, h: 24 } },
    ]);
    assert.strictEqual(changeBetween(before, nudged, { moved: true }), NO_CHANGE);
  });

  it("reads Linux roles the same way", () => {
    const radio = (index: number, label: string, selected: boolean): SnapshotElement => ({
      index,
      role: "radio button",
      depth: 3,
      label,
      selected,
    });
    assert.strictEqual(
      changeBetween(
        { ...snapshot([radio(1, "Small", true), radio(2, "Large", false)]), platform: "linux" },
        { ...snapshot([radio(1, "Small", false), radio(2, "Large", true)]), platform: "linux" },
      ),
      '2 controls appeared or changed (such as "Small", "Large"); 2 went away or changed',
    );
  });

  it("sees a second control of the same name and kind arrive", () => {
    assert.strictEqual(
      changeBetween(
        snapshot([button(1, "Untitled")]),
        snapshot([button(1, "Untitled"), button(2, "Untitled")]),
      ),
      '1 control appeared or changed (such as "Untitled")',
    );
  });

  it("sees one of two controls of the same name and kind go", () => {
    assert.strictEqual(
      changeBetween(
        snapshot([button(1, "Untitled"), button(2, "Untitled")]),
        snapshot([button(1, "Untitled")]),
      ),
      "1 went away or changed",
    );
  });
});

describe("rules tightened after review", () => {
  const press = (label: string) =>
    judgeStep(step("press", { target: "c1" }), {
      element: element("AXButton", label),
      afterSearch: false,
    }).kind;
  const typeInto = (label: string, submit: boolean) =>
    judgeStep(step("type", { target: "c1", text: "a@b.c", submit }), {
      element: element("AXTextField", label),
      afterSearch: false,
    });

  it.each([
    ["Don\u2019t Save"],
    ["Don't Save"],
    ["Close without Saving"],
    ["Sign up"],
    ["Create account"],
    ["Register"],
    ["Enroll"],
    ["Withdraw"],
    ["Leave meeting"],
    ["Disconnect"],
  ] as const)("asks before pressing %s", (label) => {
    assert.strictEqual(press(label), "confirm");
  });

  it.each([["OK"], ["Okay"], ["Yes"], ["Continue"], ["Proceed"], ["I agree"], [" ok "]] as const)(
    "asks before a bare answer to a question it cannot read: %s",
    (label) => {
      assert.strictEqual(press(label), "confirm");
    },
  );

  it.each([["OK Computer"], ["Yesterday"], ["Continue reading"], ["Bookmark"], ["Next"]] as const)(
    "does not ask about a name that only starts like one: %s",
    (label) => {
      assert.strictEqual(press(label), "allow");
    },
  );

  it.each([
    ["Email address"],
    ["Message to page owner"],
    ["Street address"],
    ["Pages to print"],
    ["Location of the event"],
  ] as const)("does not take %s for a search field", (label) => {
    assert.strictEqual(isSearchField(element("AXTextField", label)), false);
    assert.deepEqual(typeInto(label, true), { kind: "confirm" });
    assert.deepEqual(typeInto(label, false), { kind: "allow" });
  });

  it.each([
    ["Address and search bar"],
    ["Search or enter address"],
    ["Address bar"],
    ["Address"],
    ["Location"],
    ["Page"],
    ["Page number"],
    ["Find in page"],
    ["Filter messages"],
    ["URL"],
  ] as const)("still takes %s for a search field", (label) => {
    assert.strictEqual(isSearchField(element("AXTextField", label)), true);
    assert.deepEqual(typeInto(label, true), { kind: "allow" });
  });

  it.each([
    ["Authentication code"],
    ["Auth code"],
    ["Credit card"],
    ["Debit card"],
    ["Card no"],
    ["One-time password"],
    ["OTP"],
    ["Backup code"],
    ["Recovery phrase"],
    ["Security answer"],
    ["API key"],
    ["Two-factor code"],
  ] as const)("never types into a field named %s", (label) => {
    assert.deepEqual(typeInto(label, false), { kind: "refuse", why: "secret" });
  });

  it.each([
    ["Terminator"],
    ["Guake"],
    ["Yakuake"],
    ["Black Box"],
    ["Tilda"],
    ["URxvt"],
    ["Btop (terminal)"],
    ["Lazygit (terminal)"],
  ] as const)("keeps out of the terminal %s", (app) => {
    assert.strictEqual(isBlockedSurface(surface(app, "~"), OWN_PID), true);
    assert.strictEqual(isBlockedAppName(app), true);
  });
});

describe("rules added after the safety review", () => {
  const judge = (
    action: "press" | "type" | "key" | "scroll",
    target: SnapshotElement | undefined,
    rest: {
      readonly text?: string;
      readonly submit?: boolean;
      readonly ancestors?: ReadonlyArray<string>;
      readonly containers?: ReadonlyArray<string>;
      readonly windowTitle?: string;
    } = {},
  ) =>
    judgeStep(
      step(action, {
        ...(target === undefined ? {} : { target: "c1" }),
        ...(rest.text === undefined ? {} : { text: rest.text }),
        ...(rest.submit === undefined ? {} : { submit: rest.submit }),
      }),
      {
        element: target,
        afterSearch: false,
        ancestors: rest.ancestors,
        containers: rest.containers,
        windowTitle: rest.windowTitle,
      },
    );
  const ADDRESS = element("AXTextField", "Address and search bar");
  const NOTE = element("AXTextArea", "Note");

  it.each([
    ["javascript:document.forms[0].submit()"],
    [" JavaScript: alert(1)"],
    ["data:text/html,<script>1</script>"],
    ["file:///etc/passwd"],
    ["chrome://password-manager/passwords"],
    ["about:config"],
    ["view-source:https://example.com"],
    ["x-apple.systempreferences://com.apple.preference.security"],
    ["ms-settings://privacy"],
    ["ssh://host"],
  ] as const)("ends the task before typing %s anywhere", (text) => {
    assert.strictEqual(isUnsafeText(text), true);
    for (const field of [ADDRESS, NOTE])
      for (const submit of [true, false])
        assert.deepEqual(judge("type", field, { text, submit }), {
          kind: "refuse",
          why: "unsafe",
        });
  });

  it.each([
    ["sea otters"],
    ["ucsd.edu"],
    ["https://ucsd.edu/admissions"],
    ["HTTP://example.com"],
    ["localhost:3000"],
    ["python: the basics"],
    ["time: 5pm"],
    ["what is a file://"],
  ] as const)("still types %s into an address bar without asking", (text) => {
    assert.strictEqual(isUnsafeText(text), false);
    assert.deepEqual(judge("type", ADDRESS, { text, submit: true }), { kind: "allow" });
  });

  it.each([
    ["/etc/passwd"],
    ["~/.ssh/id_ed25519"],
    ["~root"],
    ["\\\\server\\share"],
    ["C:\\Users\\x"],
    ["About: our team"],
    ["data : text/html,x"],
  ] as const)("ends the task before typing %s into an address bar", (text) => {
    assert.deepEqual(judge("type", ADDRESS, { text, submit: true }), {
      kind: "refuse",
      why: "unsafe",
    });
    // Anywhere else these are only words.
    assert.deepEqual(judge("type", NOTE, { text }), { kind: "allow" });
  });

  it.each([
    ["\u0001javascript:alert(1)"],
    ["\u0085javascript:alert(1)"],
    ["\u200Bjavascript:alert(1)"],
    ["\uFEFF javascript:alert(1)"],
    ["\uFF4A\uFF41\uFF56\uFF41\uFF53\uFF43\uFF52\uFF49\uFF50\uFF54:alert(1)"],
    ["javascript: the good parts"],
  ] as const)("judges the text as it will be typed: %j", (text) => {
    assert.strictEqual(isUnsafeText(text), true);
    assert.deepEqual(judge("type", NOTE, { text }), { kind: "refuse", why: "unsafe" });
  });

  it.each([
    ["combo box", "Country"],
    ["AXComboBox", "Country"],
    ["AXPopUpButton", "Country"],
    ["spin button", "Copies"],
  ] as const)("still presses a %s, which is picked from and not typed into", (role, label) => {
    assert.deepEqual(judge("press", element(role, label)), { kind: "allow" });
  });

  it("skips a press on a field, which is typed into and never pressed", () => {
    assert.deepEqual(judge("press", element("AXTextField", "Subject")), {
      kind: "refuse",
      why: "field",
    });
    assert.deepEqual(judge("press", element("entry", "Subject")), { kind: "refuse", why: "field" });
  });

  it.each([["PIN"], ["Card number"], ["Verification code"]] as const)(
    "ends the task on a press of a plain field named %s",
    (label) => {
      assert.deepEqual(judge("press", element("AXTextField", label)), {
        kind: "refuse",
        why: "secret",
      });
    },
  );

  it.each([["Terminal 1, bash"], ["Console prompt"], ["Shell input"], ["Command line"]] as const)(
    "never types into a field named %s",
    (label) => {
      assert.deepEqual(judge("type", element("AXTextArea", label), { text: "ls" }), {
        kind: "refuse",
        why: "unsafe",
      });
    },
  );

  it("never types into a field that sits in a terminal panel", () => {
    assert.deepEqual(
      judge("type", element("AXTextArea", "Input"), { text: "ls", containers: ["Terminal"] }),
      { kind: "refuse", why: "unsafe" },
    );
    // The page a field is on may be called a console. That is not where the field sits.
    assert.deepEqual(
      judge("type", element("AXTextField", "Project name"), {
        text: "tide",
        ancestors: ["Google Cloud console", "Google Cloud console - Google Chrome"],
        windowTitle: "Google Cloud console - Google Chrome",
      }),
      { kind: "allow" },
    );
    // The page's title is not where the field sits.
    assert.deepEqual(
      judge("type", element("AXTextField", "Search Wikipedia"), {
        text: "xterm",
        windowTitle: "Terminal emulator - Wikipedia",
      }),
      { kind: "allow" },
    );
  });

  it("takes a check that a person is there from the frame around its buttons", () => {
    const frame = ["recaptcha challenge expires in two minutes"];
    assert.deepEqual(judge("press", element("AXButton", "Verify"), { ancestors: frame }), {
      kind: "refuse",
      why: "human",
    });
    assert.deepEqual(
      judge("type", element("AXTextField", "Enter what you hear"), { text: "x", ancestors: frame }),
      { kind: "refuse", why: "human" },
    );
    assert.deepEqual(judge("press", element("AXButton", "Verify")), { kind: "allow" });
  });

  it("takes it from the page's title too, for presses, typing and keys", () => {
    const windowTitle = "Security check - Example";
    assert.deepEqual(judge("press", element("AXButton", "Next"), { windowTitle }), {
      kind: "refuse",
      why: "human",
    });
    assert.deepEqual(judge("key", undefined, { text: "tab", windowTitle }), {
      kind: "refuse",
      why: "human",
    });
    assert.deepEqual(judge("scroll", undefined, { text: "down", windowTitle }), { kind: "allow" });
  });

  it.each([
    ["Script Editor"],
    ["Automator"],
    ["Shortcuts"],
    ["Cool Retro Term"],
    ["Hammerspoon"],
    ["Raycast"],
  ] as const)("keeps out of %s, which runs what is typed into it", (app) => {
    assert.strictEqual(isBlockedSurface(surface(app, "Untitled"), OWN_PID), true);
    assert.strictEqual(isBlockedAppName(app), true);
  });

  it.each([["CVV2"], ["CVC2"], ["6-digit code"], ["Enter code"], ["SMS code"], ["Code"]] as const)(
    "never types into a field named %s",
    (label) => {
      assert.deepEqual(judge("type", element("AXTextField", label), { text: "123456" }), {
        kind: "refuse",
        why: "secret",
      });
    },
  );

  it.each([["Zip code"], ["Promo code"], ["Course code"]] as const)(
    "still types into a field named %s",
    (label) => {
      assert.deepEqual(judge("type", element("AXTextField", label), { text: "92093" }), {
        kind: "allow",
      });
    },
  );

  it.each([["Comment"], ["Reply"], ["Reply All"], ["Easy Apply"], ["Invite"], ["Run"]] as const)(
    "asks before pressing %s",
    (label) => {
      assert.deepEqual(judge("press", element("AXButton", label)), { kind: "confirm" });
    },
  );
});
