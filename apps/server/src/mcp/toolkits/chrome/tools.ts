import {
  ChromeBrowserScreenshotResultSchema,
  ChromeBrowserToolError,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ChromeBrowserService from "../../../chromeBrowser/ChromeBrowserService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ChromeBrowserService.ChromeBrowserService,
];

const ChromeToolFailure = Schema.Union([ChromeBrowserToolError, OrchestratorMcpFailure]);

const TabIdField = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
  description: "Tab ID returned by chrome_tabs or chrome_open.",
});

const FrameIdField = Schema.optional(
  Schema.String.annotate({
    description:
      "Optional frame ID from chrome_snapshot (with includeFrames: true). Omit for the top document; a fresh ref remembers its frame.",
  }),
);

const LocatorSchema = Schema.optional(
  Schema.Struct({
    role: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
    text: Schema.optional(Schema.String),
    label: Schema.optional(Schema.String),
    placeholder: Schema.optional(Schema.String),
    testId: Schema.optional(Schema.String),
    exact: Schema.optional(Schema.Boolean),
  }).annotate({
    description:
      "Semantic target (role/name uses Chrome's accessibility tree; text/label/placeholder/testId match visible elements). Must match uniquely.",
  }),
);

const PointSchema = Schema.Struct({
  locator: LocatorSchema,
  ref: Schema.optional(Schema.String),
  selector: Schema.optional(Schema.String),
  x: Schema.optional(Schema.Number),
  y: Schema.optional(Schema.Number),
});

const chromeTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutChrome) as T;

const ChromeStatusTool = chromeTool(
  Tool.make("chrome_status", {
    description:
      "Check the local Chrome extension connection, active browser profile, pending website access approvals, and tabs owned by this thread.",
    parameters: Schema.Struct({
      includeTabs: Schema.optional(
        Schema.Boolean.annotate({
          description: "Include this thread's owned tabs (default true).",
        }),
      ),
    }),
    success: Schema.Unknown,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Check Chrome status")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

const ChromeTabsTool = chromeTool(
  Tool.make("chrome_tabs", {
    description:
      "List open HTTP/HTTPS tabs in the user's connected Chrome profile and their ownership. Filter with query when searching for an existing tab, then claim one with chrome_use.",
    parameters: Schema.Struct({
      query: Schema.optional(
        Schema.String.annotate({ description: "Case-insensitive filter on title or URL." }),
      ),
      limit: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
          description: "Maximum tabs to return (default 100).",
        }),
      ),
    }),
    success: Schema.Unknown,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "List Chrome tabs")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

const ChromeOpenTool = chromeTool(
  Tool.make("chrome_open", {
    description:
      "Open a new tab in this thread's Chrome task group using the user's signed-in profile. Defaults to background=true so it never steals focus or interrupts the user. Multiple background tabs can work concurrently.",
    parameters: Schema.Struct({
      url: Schema.String.annotate({ description: "HTTP or HTTPS URL to open." }),
      background: Schema.optional(
        Schema.Boolean.annotate({
          description: "Keep the tab in the background in a collapsed group (default true).",
        }),
      ),
    }),
    success: Schema.Unknown,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Open Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false),
);

const ChromeUseTool = chromeTool(
  Tool.make("chrome_use", {
    description:
      "Claim an existing Chrome tab returned by chrome_tabs so this thread can read or interact with it without disturbing the user. Existing user tabs are released (never closed) on chrome_finish.",
    parameters: Schema.Struct({
      tabId: TabIdField,
    }),
    success: Schema.Unknown,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Claim Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false),
);

const ChromeNavigateTool = chromeTool(
  Tool.make("chrome_navigate", {
    description:
      "Navigate a claimed Chrome tab to an HTTP/HTTPS URL, or move through browser history (back, forward, reload). Take a fresh chrome_snapshot after navigation.",
    parameters: Schema.Struct({
      tabId: TabIdField,
      url: Schema.optional(Schema.String.annotate({ description: "HTTP/HTTPS URL to load." })),
      history: Schema.optional(
        Schema.Literals(["back", "forward", "reload"]).annotate({
          description: "History action instead of url.",
        }),
      ),
    }),
    success: Schema.Unknown,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Navigate Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false),
);

const ChromeSnapshotTool = chromeTool(
  Tool.make("chrome_snapshot", {
    description:
      "Read a claimed Chrome tab's accessibility tree and fresh element refs (use refs with chrome_act). Pass includeFrames=true to also list embedded iframes, or frameId to inspect a specific frame.",
    parameters: Schema.Struct({
      tabId: TabIdField,
      frameId: FrameIdField,
      includeFrames: Schema.optional(
        Schema.Boolean.annotate({ description: "Also include the tab's frame tree." }),
      ),
    }),
    success: Schema.Unknown,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Snapshot Chrome page")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

const ChromeReadTool = chromeTool(
  Tool.make("chrome_read", {
    description:
      "Read bounded rendered text and current form values/options from a claimed Chrome tab or specific element (including open shadow roots). Password and hidden input values are omitted.",
    parameters: Schema.Struct({
      tabId: TabIdField,
      frameId: FrameIdField,
      ref: Schema.optional(Schema.String),
      selector: Schema.optional(Schema.String),
      locator: LocatorSchema,
      maxLength: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    }),
    success: Schema.Unknown,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Read Chrome page")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

const ChromeActTool = chromeTool(
  Tool.make("chrome_act", {
    description:
      "Interact with a claimed Chrome tab in the background without stealing focus. Pass action plus a unique target (ref from chrome_snapshot, semantic locator, CSS selector, or viewport CSS x/y from chrome_screenshot). Actions: click, fill, type, press, select, check, hover, scroll, drag, upload, dialog.",
    parameters: Schema.Struct({
      tabId: TabIdField,
      action: Schema.Literals([
        "click",
        "fill",
        "type",
        "press",
        "select",
        "check",
        "hover",
        "scroll",
        "drag",
        "upload",
        "dialog",
      ]),
      frameId: FrameIdField,
      ref: Schema.optional(Schema.String),
      selector: Schema.optional(Schema.String),
      locator: LocatorSchema,
      x: Schema.optional(Schema.Number),
      y: Schema.optional(Schema.Number),
      button: Schema.optional(Schema.Literals(["left", "right", "middle"])),
      clickCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
      text: Schema.optional(Schema.String),
      key: Schema.optional(Schema.String),
      values: Schema.optional(Schema.Array(Schema.String)),
      checked: Schema.optional(Schema.Boolean),
      from: Schema.optional(PointSchema),
      to: Schema.optional(PointSchema),
      files: Schema.optional(Schema.Array(Schema.String)),
      accept: Schema.optional(Schema.Boolean),
      promptText: Schema.optional(Schema.String),
    }),
    success: Schema.Unknown,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Act in Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true),
);

const ChromeWaitTool = chromeTool(
  Tool.make("chrome_wait", {
    description:
      "Wait up to 30 seconds for a claimed Chrome tab to match URL, readiness (domcontentloaded/load), rendered text, or target state (visible/hidden/attached/detached/enabled/disabled).",
    parameters: Schema.Struct({
      tabId: TabIdField,
      frameId: FrameIdField,
      ref: Schema.optional(Schema.String),
      selector: Schema.optional(Schema.String),
      locator: LocatorSchema,
      state: Schema.optional(
        Schema.Literals(["visible", "hidden", "attached", "detached", "enabled", "disabled"]),
      ),
      text: Schema.optional(Schema.String),
      url: Schema.optional(Schema.String),
      urlIncludes: Schema.optional(Schema.String),
      loadState: Schema.optional(Schema.Literals(["domcontentloaded", "load"])),
      timeoutMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(100))),
    }),
    success: Schema.Unknown,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Wait in Chrome tab")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

export const ChromeScreenshotTool = chromeTool(
  Tool.make("chrome_screenshot", {
    description:
      "Capture a claimed Chrome tab as an image without bringing it forward, along with CSS viewport geometry for coordinate clicks. Prefer chrome_snapshot/chrome_read when visuals are not needed.",
    parameters: Schema.Struct({
      tabId: TabIdField,
      format: Schema.optional(Schema.Literals(["png", "jpeg"])),
      fullPage: Schema.optional(Schema.Boolean),
    }),
    success: ChromeBrowserScreenshotResultSchema,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Screenshot Chrome tab")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

const ChromeShowTool = chromeTool(
  Tool.make("chrome_show", {
    description:
      "Bring a claimed Chrome tab forward for the user. Use only when showing a finished deliverable, handing off for login/MFA, or when the user asked to see the tab.",
    parameters: Schema.Struct({
      tabId: TabIdField,
    }),
    success: Schema.Unknown,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Show Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false),
);

const ChromeFinishTool = chromeTool(
  Tool.make("chrome_finish", {
    description:
      "Finish this thread's Chrome browser task: preserve any tabs listed in keepTabs (deliverable or handoff), release existing user tabs without closing them, and close all temporary background scratch tabs.",
    parameters: Schema.Struct({
      keepTabs: Schema.optional(
        Schema.Array(
          Schema.Struct({
            tabId: TabIdField,
            disposition: Schema.Literals(["deliverable", "handoff", "temporary"]),
          }),
        ),
      ),
      releaseTabIds: Schema.optional(Schema.Array(TabIdField)),
      closeTabIds: Schema.optional(Schema.Array(TabIdField)),
    }),
    success: Schema.Unknown,
    failure: ChromeToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Finish Chrome task")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false),
);

export const ChromeStandardToolkit = Toolkit.make(
  ChromeStatusTool,
  ChromeTabsTool,
  ChromeOpenTool,
  ChromeUseTool,
  ChromeNavigateTool,
  ChromeSnapshotTool,
  ChromeReadTool,
  ChromeActTool,
  ChromeWaitTool,
  ChromeShowTool,
  ChromeFinishTool,
);

export const ChromeScreenshotToolkit = Toolkit.make(ChromeScreenshotTool);
