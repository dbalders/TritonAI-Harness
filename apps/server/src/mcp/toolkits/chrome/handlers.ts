import { ChromeBrowserToolError, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ChromeBrowserService from "../../../chromeBrowser/ChromeBrowserService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ChromeScreenshotToolkit, ChromeStandardToolkit } from "./tools.ts";

const requireChromeAccess = McpInvocationContext.requireThreadMcpCapability("chrome").pipe(
  Effect.mapError(
    () =>
      new ChromeBrowserToolError({
        code: "CHROME_UNAVAILABLE",
        message:
          "Chrome background browser is not enabled for this thread. Ask the user to enable Chrome background browser in Settings > Browser (and ensure Agent browser access is on).",
      }),
  ),
);

const readThreadMeta = (threadId: ThreadId) =>
  ThreadManagementService.ThreadManagementService.pipe(
    Effect.flatMap((threads) => threads.getThreadShell(threadId)),
    Effect.map((thread) => ({
      title: thread?.title,
      runId: thread?.activeRunId ?? undefined,
    })),
    Effect.orElseSucceed(() => ({ title: undefined, runId: undefined })),
  );

function stripUndefined(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

export const layerStandard = McpToolAccess.toLayer(ChromeStandardToolkit, {
  chrome_status: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      return yield* chrome.status(scope.thread.threadId, {
        includeTabs: input.includeTabs,
        runId: meta.runId,
      });
    }),
  ),
  chrome_tabs: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      return yield* chrome.execute({
        threadId: scope.thread.threadId,
        threadTitle: meta.title,
        runId: meta.runId,
        operation: "tabs.list",
        args: stripUndefined({ query: input.query, limit: input.limit }),
      });
    }),
  ),
  chrome_open: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      return yield* chrome.execute({
        threadId: scope.thread.threadId,
        threadTitle: meta.title,
        runId: meta.runId,
        operation: "tabs.open",
        args: {
          url: input.url,
          background: input.background ?? true,
        },
      });
    }),
  ),
  chrome_use: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      return yield* chrome.execute({
        threadId: scope.thread.threadId,
        threadTitle: meta.title,
        runId: meta.runId,
        operation: "tabs.claim",
        args: { tabId: input.tabId },
      });
    }),
  ),
  chrome_navigate: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      if (input.url !== undefined && input.history !== undefined) {
        return yield* new ChromeBrowserToolError({
          code: "INVALID_ARGUMENT",
          message: "Pass either url or history, not both.",
        });
      }
      if (input.history !== undefined) {
        return yield* chrome.execute({
          threadId: scope.thread.threadId,
          threadTitle: meta.title,
          runId: meta.runId,
          operation: "page.history",
          args: { tabId: input.tabId, direction: input.history },
        });
      }
      if (input.url === undefined) {
        return yield* new ChromeBrowserToolError({
          code: "INVALID_ARGUMENT",
          message: "Pass either url or history ('back', 'forward', or 'reload').",
        });
      }
      return yield* chrome.execute({
        threadId: scope.thread.threadId,
        threadTitle: meta.title,
        runId: meta.runId,
        operation: "tabs.navigate",
        args: { tabId: input.tabId, url: input.url },
      });
    }),
  ),
  chrome_snapshot: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      const snapshot = yield* chrome.execute({
        threadId: scope.thread.threadId,
        threadTitle: meta.title,
        runId: meta.runId,
        operation: "page.snapshot",
        args: stripUndefined({ tabId: input.tabId, frameId: input.frameId }),
      });
      if (input.includeFrames !== true) return snapshot;
      const frames = yield* chrome
        .execute({
          threadId: scope.thread.threadId,
          threadTitle: meta.title,
          runId: meta.runId,
          operation: "page.frames",
          args: { tabId: input.tabId },
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (typeof snapshot === "object" && snapshot !== null && !Array.isArray(snapshot)) {
        return { ...snapshot, ...(frames === undefined ? {} : { frames }) };
      }
      return { snapshot, ...(frames === undefined ? {} : { frames }) };
    }),
  ),
  chrome_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      return yield* chrome.execute({
        threadId: scope.thread.threadId,
        threadTitle: meta.title,
        runId: meta.runId,
        operation: "page.read",
        args: stripUndefined({
          tabId: input.tabId,
          frameId: input.frameId,
          ref: input.ref,
          selector: input.selector,
          locator: input.locator,
          maxLength: input.maxLength,
        }),
      });
    }),
  ),
  chrome_act: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      const baseTarget = stripUndefined({
        tabId: input.tabId,
        frameId: input.frameId,
        ref: input.ref,
        selector: input.selector,
        locator: input.locator,
      });
      const operationMap = {
        click: {
          op: "page.click",
          args: stripUndefined({
            ...baseTarget,
            x: input.x,
            y: input.y,
            button: input.button,
            clickCount: input.clickCount,
          }),
        },
        fill: { op: "page.fill", args: stripUndefined({ ...baseTarget, text: input.text }) },
        type: { op: "page.type", args: stripUndefined({ ...baseTarget, text: input.text }) },
        press: { op: "page.press", args: stripUndefined({ ...baseTarget, key: input.key }) },
        select: {
          op: "page.select",
          args: stripUndefined({ ...baseTarget, values: input.values }),
        },
        check: {
          op: "page.check",
          args: stripUndefined({ ...baseTarget, checked: input.checked }),
        },
        hover: {
          op: "page.hover",
          args: stripUndefined({ ...baseTarget, x: input.x, y: input.y }),
        },
        scroll: {
          op: "page.scroll",
          args: stripUndefined({ ...baseTarget, x: input.x, y: input.y }),
        },
        drag: {
          op: "page.drag",
          args: stripUndefined({
            tabId: input.tabId,
            frameId: input.frameId,
            from: input.from,
            to: input.to,
          }),
        },
        upload: {
          op: "page.upload",
          args: stripUndefined({ ...baseTarget, files: input.files }),
        },
        dialog: {
          op: "page.dialog",
          args: stripUndefined({
            tabId: input.tabId,
            accept: input.accept,
            promptText: input.promptText,
          }),
        },
      } as const;
      const selected = operationMap[input.action];
      return yield* chrome.execute({
        threadId: scope.thread.threadId,
        threadTitle: meta.title,
        runId: meta.runId,
        operation: selected.op,
        args: selected.args,
      });
    }),
  ),
  chrome_wait: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      return yield* chrome.execute({
        threadId: scope.thread.threadId,
        threadTitle: meta.title,
        runId: meta.runId,
        operation: "page.wait",
        args: stripUndefined({
          tabId: input.tabId,
          frameId: input.frameId,
          ref: input.ref,
          selector: input.selector,
          locator: input.locator,
          state: input.state,
          text: input.text,
          url: input.url,
          urlIncludes: input.urlIncludes,
          loadState: input.loadState,
          timeoutMs: input.timeoutMs,
        }),
        timeoutMs: Math.min(35_000, (input.timeoutMs ?? 15_000) + 5_000),
      });
    }),
  ),
  chrome_show: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      return yield* chrome.execute({
        threadId: scope.thread.threadId,
        threadTitle: meta.title,
        runId: meta.runId,
        operation: "tabs.show",
        args: { tabId: input.tabId },
      });
    }),
  ),
  chrome_finish: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      return yield* chrome.finishThread({
        threadId: scope.thread.threadId,
        runId: meta.runId,
        ...(input.keepTabs ? { keepTabs: input.keepTabs } : {}),
        ...(input.releaseTabIds ? { releaseTabIds: input.releaseTabIds } : {}),
        ...(input.closeTabIds ? { closeTabIds: input.closeTabIds } : {}),
      });
    }),
  ),
});

export const layerScreenshot = McpToolAccess.toLayer(ChromeScreenshotToolkit, {
  chrome_screenshot: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeBrowserService.ChromeBrowserService;
      const meta = yield* readThreadMeta(scope.thread.threadId);
      return yield* chrome.screenshot({
        threadId: scope.thread.threadId,
        threadTitle: meta.title,
        runId: meta.runId,
        tabId: input.tabId,
        format: input.format,
        fullPage: input.fullPage,
      });
    }),
  ),
});
