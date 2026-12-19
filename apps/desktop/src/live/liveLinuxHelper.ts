/**
 * Live's Linux accessibility helper, run as `python3 -I -c <this> <json>`: no file to ship.
 * It prints one JSON object. It reads roles, names, states and boxes over AT-SPI, never a
 * control's text or value, and nothing about a password field. Asked to, it presses one
 * control or gives one the keyboard, and refuses a password field. It types nothing.
 */
export const LIVE_ATSPI_HELPER = String.raw`import json
import sys
import time

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, Gio, GLib

R = Atspi.Role
S = Atspi.StateType
ACCESSIBLE = "org.a11y.atspi.Accessible"
ACTION = "org.a11y.atspi.Action"
COMPONENT = "org.a11y.atspi.Component"
ROOT = "/org/a11y/atspi/accessible/root"


def roles(*names):
    return {int(getattr(R, name)) for name in names if hasattr(R, name)}


CONTROLS = roles(
    "PUSH_BUTTON", "BUTTON", "TOGGLE_BUTTON", "CHECK_BOX", "RADIO_BUTTON", "MENU", "MENU_ITEM",
    "CHECK_MENU_ITEM", "RADIO_MENU_ITEM", "PAGE_TAB", "ENTRY", "PASSWORD_TEXT", "COMBO_BOX",
    "LINK", "LIST_ITEM", "TREE_ITEM", "TABLE_CELL", "SLIDER", "SPIN_BUTTON", "PUSH_BUTTON_MENU",
    "SWITCH",
)
PLACES = roles(
    "FRAME", "WINDOW", "DIALOG", "ALERT", "FILE_CHOOSER", "PANEL", "TOOL_BAR", "MENU_BAR",
    "PAGE_TAB_LIST", "LIST", "LIST_BOX", "TREE", "TREE_TABLE", "TABLE", "STATUS_BAR",
    "SCROLL_PANE", "FORM", "LANDMARK", "GROUPING", "DOCUMENT_WEB", "POPUP_MENU", "HEADER",
    "FOOTER", "SECTION", "HEADING",
)
WINDOWS = roles("FRAME", "WINDOW", "DIALOG", "ALERT", "FILE_CHOOSER")
# Their names are what they say on screen. That is content, so they are walked and not read.
WORDS = roles(
    "LABEL", "STATIC", "PARAGRAPH", "TEXT", "TERMINAL", "DOCUMENT_TEXT", "DOCUMENT_EMAIL",
    "CAPTION", "BLOCK_QUOTE", "COMMENT", "CONTENT_INSERTION", "CONTENT_DELETION", "MARK",
)
PASSWORD = int(R.PASSWORD_TEXT)
TERMINAL = int(R.TERMINAL)
ENTRY = int(R.ENTRY)
FOCUS_CHECKS = 4
TEXT = int(R.TEXT)
NAME_LENGTH = 200
ACTIONS = 4
CALL_TIMEOUT_MS = 800
ACT_TIMEOUT_MS = 1500
# How many levels in a row may be off screen before the walk stops going down.
HIDDEN_LEVELS = 1
# What pressing a control is called, by toolkit. The first one a control has is used.
PRESSES = (
    "click", "press", "activate", "jump", "toggle", "check", "uncheck", "select", "open",
    "expand", "collapse", "dodefault",
)
# Never chosen: a context menu is not what pressing a control means.
NOT_PRESSES = ("showcontextmenu", "menu", "popup")


def out(value):
    sys.stdout.write(json.dumps(value))
    sys.stdout.flush()


def clip(text):
    return text.strip()[:NAME_LENGTH] if isinstance(text, str) else ""


def has(states, state):
    bit = int(state)
    word = states[bit // 32] if isinstance(states, (list, tuple)) and len(states) > bit // 32 else 0
    return bool(word & (1 << (bit % 32)))


class Bus:
    def __init__(self, deadline):
        session = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        address = session.call_sync(
            "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress", None, None,
            Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, None,
        ).unpack()[0]
        self.connection = Gio.DBusConnection.new_for_address_sync(
            address,
            Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT
            | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
            None, None,
        )
        self.deadline = deadline
        self.late = False

    def gather(self, calls):
        """Sends every call at once and waits for all of them, or for the deadline."""
        results = [None] * len(calls)
        left = self.deadline - time.monotonic()
        if not calls or left <= 0:
            self.late = self.late or bool(calls)
            return results
        loop = GLib.MainLoop()
        waiting = [len(calls)]

        def done(connection, answer, position):
            try:
                results[position] = connection.call_finish(answer).unpack()
            except Exception:
                results[position] = None
            waiting[0] -= 1
            if waiting[0] == 0:
                loop.quit()

        for position, (name, path, interface, method, arguments) in enumerate(calls):
            self.connection.call(
                name, path, interface, method, arguments, None, Gio.DBusCallFlags.NO_AUTO_START,
                CALL_TIMEOUT_MS, None, done, position,
            )

        def overdue():
            self.late = True
            loop.quit()
            return False

        timer = GLib.timeout_add(max(1, int(left * 1000)), overdue)
        loop.run()
        if not self.late:
            GLib.source_remove(timer)
        return results


def get(name, path, prop):
    return (
        name, path, "org.freedesktop.DBus.Properties", "Get",
        GLib.Variant("(ss)", (ACCESSIBLE, prop)),
    )


def call(name, path, method, interface=ACCESSIBLE, arguments=None):
    return (name, path, interface, method, arguments)


def first(result):
    return result[0] if isinstance(result, tuple) and len(result) > 0 else None


def find_window(bus, pid, title):
    apps = first(bus.gather([call("org.a11y.atspi.Registry", ROOT, "GetChildren")])[0]) or []
    pids = bus.gather(
        [
            call(
                "org.freedesktop.DBus", "/org/freedesktop/DBus", "GetConnectionUnixProcessID",
                "org.freedesktop.DBus", GLib.Variant("(s)", (name,)),
            )
            for name, _ in apps
        ]
    )
    mine = [ref for ref, owner in zip(apps, pids) if first(owner) == pid]
    if not mine:
        return "", None
    answers = bus.gather(
        [request for name, path in mine for request in (get(name, path, "Name"), call(name, path, "GetChildren"))]
    )
    app_name = clip(first(answers[0]))
    windows = [tuple(ref) for position in range(len(mine)) for ref in (first(answers[position * 2 + 1]) or [])]
    if not windows:
        return app_name, None
    facts = bus.gather(
        [
            request
            for name, path in windows
            for request in (call(name, path, "GetRole"), call(name, path, "GetState"), get(name, path, "Name"))
        ]
    )
    ranked = []
    for position, ref in enumerate(windows):
        role = first(facts[position * 3])
        states = first(facts[position * 3 + 1]) or []
        name = clip(first(facts[position * 3 + 2]))
        if role not in WINDOWS:
            continue
        shown = has(states, S.SHOWING)
        if title and name == title:
            rank = 0 if shown else 1
        elif title and name and (name in title or title in name):
            rank = 2 if shown else 3
        elif len(windows) == 1:
            rank = 4
        else:
            # With several windows and no title to tell them apart, a guess could point
            # into the wrong one.
            rank = 5 if shown and has(states, S.ACTIVE) else 9
        ranked.append((rank, position, ref))
    ranked.sort()
    if not ranked or ranked[0][0] > 5:
        return app_name, None
    return app_name, ranked[0][2]


def read(pid, title, max_elements, timeout_ms):
    started = time.monotonic()
    bus = Bus(started + timeout_ms / 1000)
    app_name, window = find_window(bus, pid, title)
    if window is None:
        return {"ok": True, "found": False, "app": app_name, "elements": [], "truncated": bus.late}
    root = {"ref": window, "depth": 0, "hidden": 0, "kids": []}
    level = [root]
    visited = 0
    truncated = False
    node_budget = max_elements * 6
    extents = GLib.Variant("(u)", (int(Atspi.CoordType.WINDOW),))
    while level and not bus.late:
        if visited + len(level) > node_budget:
            level = level[: max(0, node_budget - visited)]
            truncated = True
        visited += len(level)
        # A long web page is mostly off screen, and walking all of it takes seconds.
        # But a page's outer wrapper is called off screen once the page is scrolled,
        # while what it holds is in view. So the walk goes one level below a control
        # that is off screen and stops at the next. The top of the tree is walked
        # regardless: some toolkits leave the showing state off their outer containers.
        # States are asked for first, so nothing more is asked about what is dropped.
        kept = []
        for node, answer in zip(level, bus.gather([call(*node["ref"], "GetState") for node in level])):
            states = first(answer)
            if states is None:
                continue
            showing = has(states, S.SHOWING)
            if not showing and (not has(states, S.VISIBLE) or node["hidden"] >= HIDDEN_LEVELS):
                continue
            node["states"] = states
            node["showing"] = showing
            kept.append(node)
        facts = bus.gather(
            [
                request
                for node in kept
                for request in (call(*node["ref"], "GetRole"), call(*node["ref"], "GetChildren"))
            ]
        )
        details = []
        for position, node in enumerate(kept):
            role = first(facts[position * 2])
            if role is None:
                continue
            states = node["states"]
            showing = node["showing"]
            hidden = 0 if showing or node["depth"] <= 2 else node["hidden"] + 1
            node["role"] = role
            # A password field is listed so it can be refused. Nothing about it is read
            # and nothing inside it is visited.
            if role == PASSWORD:
                continue
            node["kids"] = [
                {"ref": tuple(ref), "depth": node["depth"] + 1, "hidden": hidden, "kids": []}
                for ref in (first(facts[position * 2 + 1]) or [])
            ]
            if showing and role not in WORDS:
                details.append(node)
            elif showing and role == TEXT and has(states, S.EDITABLE):
                details.append(node)
        more = bus.gather(
            [
                request
                for node in details
                for request in (
                    get(*node["ref"], "Name"),
                    get(*node["ref"], "Description"),
                    call(*node["ref"], "GetActions", "org.a11y.atspi.Action"),
                )
            ]
        )
        for position, node in enumerate(details):
            node["name"] = clip(first(more[position * 3]))
            node["description"] = clip(first(more[position * 3 + 1]))
            actions = first(more[position * 3 + 2]) or []
            # GTK lists a widget's menu and shortcut actions ("win.close") beside the real
            # ones. Only a plain name such as "click" says the control can be pressed.
            node["actions"] = [
                entry[0]
                for entry in actions
                if isinstance(entry, tuple) and entry and entry[0] and "." not in entry[0]
            ][:ACTIONS]
        level = [kid for node in level for kid in node["kids"]]
    truncated = truncated or bus.late

    elements = []
    emitted = []
    stack = [(root, None)]
    while stack:
        node, parent = stack.pop()
        mine = parent
        role = node.get("role")
        if role is not None and node.get("showing"):
            states = node["states"]
            secret = role == PASSWORD
            actions = node.get("actions", [])
            control = secret or role in CONTROLS or bool(actions) or (role == TEXT and "name" in node)
            name = node.get("name", "") or (node.get("description", "") if control else "")
            if secret or ("name" in node and (control or (role in PLACES and name))):
                if len(elements) >= max_elements:
                    truncated = True
                    break
                element = {
                    "index": len(elements),
                    "role": Atspi.role_get_name(R(role)) or "",
                    "depth": node["depth"],
                    "enabled": has(states, S.ENABLED) or has(states, S.SENSITIVE),
                    "ref": list(node["ref"]),
                }
                if parent is not None:
                    element["parent"] = parent
                if secret:
                    element["password"] = True
                else:
                    if name:
                        element["name"] = name
                    if has(states, S.SELECTED) or has(states, S.CHECKED):
                        element["selected"] = True
                    if actions:
                        element["actions"] = actions
                mine = element["index"]
                elements.append(element)
                emitted.append(node)
        for kid in reversed(node["kids"]):
            stack.append((kid, mine))

    bus.deadline += 0.25
    bus.late = False
    boxes = bus.gather(
        [
            call(*node["ref"], "GetExtents", COMPONENT, extents)
            for node in [root] + emitted
        ]
    )
    for element, box in zip(elements, boxes[1:]):
        box = first(box)
        if box is not None and len(box) == 4 and box[2] > 0 and box[3] > 0:
            element["frame"] = list(box)
    result = {
        "ok": True,
        "found": True,
        "app": app_name,
        "elements": elements,
        "truncated": truncated,
    }
    box = first(boxes[0])
    if box is not None and len(box) == 4:
        result["window"] = list(box)
    return result


def plain(name):
    return "".join(letter for letter in name.lower() if letter.isalpha())


def act(mode, pid, ref):
    """Presses one control, or gives it the keyboard. The ref comes from an earlier read."""
    bus = Bus(time.monotonic() + 2)
    name, path = str(ref[0]), str(ref[1])
    owner = bus.gather(
        [
            call(
                "org.freedesktop.DBus", "/org/freedesktop/DBus", "GetConnectionUnixProcessID",
                "org.freedesktop.DBus", GLib.Variant("(s)", (name,)),
            )
        ]
    )[0]
    # The control must still belong to the app that was read, whatever the caller says.
    if first(owner) != pid:
        return {"ok": True, "done": False, "why": "gone"}
    facts = bus.gather(
        [
            call(name, path, "GetRole"),
            call(name, path, "GetState"),
            (name, path, "org.freedesktop.DBus.Properties", "Get", GLib.Variant("(ss)", (ACTION, "NActions"))),
        ]
    )
    role = first(facts[0])
    states = first(facts[1])
    if role is None or states is None or not has(states, S.SHOWING):
        return {"ok": True, "done": False, "why": "gone"}
    if role == PASSWORD:
        return {"ok": True, "done": False, "why": "secret"}
    # A terminal runs what is typed, and pressing a text box can do what Enter does.
    if role == TERMINAL or (mode == "press" and role == ENTRY):
        return {"ok": True, "done": False, "why": "field"}
    if not (has(states, S.ENABLED) or has(states, S.SENSITIVE)):
        return {"ok": True, "done": False, "why": "disabled"}
    if mode == "focus":
        if first(bus.gather([call(name, path, "GrabFocus", COMPONENT)])[0]) is not True:
            return {"ok": True, "done": False, "why": "refused"}
        # Typing follows, and it lands wherever the keyboard is: this control must have it.
        for _ in range(FOCUS_CHECKS):
            bus.deadline = time.monotonic() + 1
            now = first(bus.gather([call(name, path, "GetState")])[0])
            if now is not None and has(now, S.FOCUSED):
                return {"ok": True, "done": True}
            time.sleep(0.05)
        return {"ok": True, "done": False, "why": "unfocused"}
    count = first(facts[2])
    count = min(count, ACTIONS * 2) if isinstance(count, int) else 0
    # Asked for one by one: the list call gives a browser's actions translated names, or none.
    named = bus.gather(
        [call(name, path, "GetName", ACTION, GLib.Variant("(i)", (position,))) for position in range(count)]
    )
    usable = [
        (position, plain(first(answer)))
        for position, answer in enumerate(named)
        if isinstance(first(answer), str) and first(answer) and "." not in first(answer)
    ]
    usable = [(position, action) for position, action in usable if action and action not in NOT_PRESSES]
    chosen = next(
        (position for wanted in PRESSES for position, action in usable if action == wanted),
        usable[0][0] if usable else None,
    )
    if chosen is None:
        return {"ok": True, "done": False, "why": "no-action"}
    try:
        answer = bus.connection.call_sync(
            name, path, ACTION, "DoAction", GLib.Variant("(i)", (chosen,)), None,
            Gio.DBusCallFlags.NO_AUTO_START, ACT_TIMEOUT_MS, None,
        )
        done = first(answer.unpack()) is True
        return {"ok": True, "done": done} if done else {"ok": True, "done": False, "why": "refused"}
    except GLib.Error as error:
        # A press that opens a dialog may not be answered until the dialog closes.
        if error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.TIMED_OUT):
            return {"ok": True, "done": True}
        return {"ok": True, "done": False, "why": "refused"}


def main():
    try:
        request = json.loads(sys.argv[1])
        if request["mode"] == "probe":
            bus = Bus(time.monotonic() + 1)
            apps = first(bus.gather([call("org.a11y.atspi.Registry", ROOT, "GetChildren")])[0])
            out({"ok": apps is not None, "apps": len(apps or [])})
            return
        if request["mode"] in ("press", "focus"):
            out(act(request["mode"], int(request["pid"]), request["ref"]))
            return
        out(
            read(
                int(request["pid"]),
                str(request.get("title", "")),
                int(request["maxElements"]),
                int(request["timeoutMs"]),
            )
        )
    except Exception as error:
        out({"ok": False, "error": type(error).__name__})


main()
`;
