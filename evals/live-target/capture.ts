#!/usr/bin/env node
// An eval script, not server code: it writes snapshot files directly.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { CuaDriver } from "@trycua/cua-driver";
import { toScreenshotFrames } from "./frames.ts";
import { eligible, nameOf, roleKind } from "@t3tools/shared/liveTargetMatch";
import {
  decodeSnapshot,
  type Snapshot,
  type SnapshotElement,
} from "@t3tools/shared/liveTargetModel";

const { values } = NodeUtil.parseArgs({
  options: {
    list: { type: "boolean", default: false },
    show: { type: "string" },
    out: { type: "string" },
    id: { type: "string" },
    app: { type: "string" },
    title: { type: "string" },
    "no-screenshot": { type: "boolean", default: false },
    "max-elements": { type: "string", default: "2000" },
    "timeout-ms": { type: "string", default: "1000" },
  },
});

/** The controls a case can name as a target, as a table to label from. */
const table = (snapshot: Snapshot) =>
  eligible(snapshot)
    .map(
      (element) =>
        `${String(element.index).padStart(5)}  ${(roleKind(element.role) ?? element.role).padEnd(10)}  ${nameOf(element).slice(0, 90)}`,
    )
    .join("\n");

if (values.show !== undefined) {
  process.stdout.write(`${table(decodeSnapshot(NodeFS.readFileSync(values.show, "utf8")))}\n`);
  process.exit(0);
}

const driver = CuaDriver.create(undefined);
const { windows } = await driver.listWindows({ onScreenOnly: true });
if (values.list) {
  for (const window of windows) process.stdout.write(`${window.appName}\t${window.title}\n`);
  await driver.shutdown();
  process.exit(0);
}

const usage =
  "Use --list, --show <snapshot.json>, or --out <case set directory> --id <snapshot id> " +
  "--app <name> [--title <part of the window title>] [--no-screenshot].";
if (!values.out || !values.id || !values.app) throw new Error(usage);
const outDirectory = NodePath.resolve(values.out);
const repo = NodePath.resolve(import.meta.dirname, "../..");
// A capture holds what was on a real screen. It must not end up in a commit.
if (!NodePath.relative(repo, outDirectory).startsWith(".."))
  throw new Error("Write captures outside the repository.");
if (!/^[a-z0-9][a-z0-9-]*$/.test(values.id))
  throw new Error("--id uses lowercase letters, digits and dashes.");

const appName = values.app.toLowerCase();
const titlePart = values.title?.toLowerCase();
const matches = windows
  .filter(
    (window) =>
      window.pid !== undefined &&
      window.kind === undefined &&
      window.appName.toLowerCase().includes(appName) &&
      (titlePart === undefined || window.title.toLowerCase().includes(titlePart)),
  )
  // The frontmost matching window, when the platform reports stacking order.
  .toSorted((left, right) => Number((right.zIndex ?? 0n) - (left.zIndex ?? 0n)));
const window = matches[0];
if (window?.pid === undefined) throw new Error(`No window of ${values.app} is on screen.`);

const started = performance.now();
const state = await driver.getWindowState({
  pid: window.pid,
  windowId: window.windowId,
  treeFormat: "elements",
  includeAccessibilityTree: true,
  includeScreenshot: !values["no-screenshot"],
  maxElements: Number(values["max-elements"]),
  timeoutMs: Number(values["timeout-ms"]),
});
const captureMs = performance.now() - started;
await driver.shutdown();

const snapshotDirectory = NodePath.join(outDirectory, "snapshots");
NodeFS.mkdirSync(snapshotDirectory, { recursive: true });

const picture = state.images[0];
let screenshot: Snapshot["screenshot"];
if (picture !== undefined && state.screenshotWidth && state.screenshotHeight) {
  const file = `${values.id}.${picture.mimeType.includes("png") ? "png" : "jpg"}`;
  NodeFS.writeFileSync(
    NodePath.join(snapshotDirectory, file),
    Buffer.from(picture.dataBase64, "base64"),
  );
  screenshot = { file, width: state.screenshotWidth, height: state.screenshotHeight };
}

const raw = state.elements ?? [];
const framed = raw.flatMap((element) => (element.frame === undefined ? [] : [element.frame]));
const placed =
  screenshot === undefined ? undefined : toScreenshotFrames(framed, state.windowBounds, screenshot);
let nextFrame = 0;
const elements = raw.map((element): SnapshotElement => {
  const frame = element.frame === undefined ? undefined : placed?.frames[nextFrame++];
  return {
    index: Number(element.elementIndex),
    role: element.role,
    depth: element.depth,
    ...(element.parentIndex === undefined ? {} : { parentIndex: Number(element.parentIndex) }),
    ...(element.label === undefined ? {} : { label: element.label }),
    // Field contents are left out: no selector reads them, and they are the person's own text.
    ...(element.valueDescription === undefined
      ? {}
      : { valueDescription: element.valueDescription }),
    ...(element.automationId === undefined ? {} : { automationId: element.automationId }),
    ...(element.enabled === undefined ? {} : { enabled: element.enabled }),
    ...(element.selected === undefined ? {} : { selected: element.selected }),
    ...(element.isPassword === undefined ? {} : { isPassword: element.isPassword }),
    ...(element.inWebContent === undefined ? {} : { inWebContent: element.inWebContent }),
    ...(element.actions === undefined ? {} : { actions: element.actions }),
    ...(frame === undefined ? {} : { frame }),
  };
});

const host = NodeOS.type();
const platform = host === "Darwin" ? "macos" : host === "Windows_NT" ? "windows" : "linux";
const snapshot: Snapshot = {
  id: values.id,
  platform,
  app: state.appName ?? window.appName,
  windowTitle: state.windowTitle ?? window.title,
  captureMs,
  ...(state.truncated === undefined ? {} : { truncated: state.truncated }),
  ...(screenshot === undefined ? {} : { screenshot }),
  elements,
};
NodeFS.writeFileSync(
  NodePath.join(snapshotDirectory, `${snapshot.id}.json`),
  JSON.stringify(snapshot, null, 2),
);

process.stdout.write(
  [
    `${snapshot.app}: ${snapshot.windowTitle ?? ""}`,
    `${elements.length} elements in ${Math.round(captureMs)} ms${state.truncated === true ? `, truncated (${state.truncationReason ?? "no reason given"})` : ""}`,
    placed === undefined
      ? "no screenshot"
      : `screenshot ${screenshot?.width}x${screenshot?.height}; frames read as ${placed.space}, ${Math.round(placed.fit * 100)}% inside the picture`,
    "",
    table(snapshot),
    "",
  ].join("\n"),
);
