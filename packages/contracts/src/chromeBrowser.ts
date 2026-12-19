import * as Schema from "effect/Schema";
import { PortSchema, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DesktopChromeBrowserStateSchema = Schema.Struct({
  enabled: Schema.Boolean,
  running: Schema.Boolean,
  connected: Schema.Boolean,
  browser: Schema.NullOr(Schema.String),
  profile: Schema.NullOr(Schema.String),
  port: Schema.NullOr(PortSchema),
  extensionAvailable: Schema.Boolean,
  extensionPath: Schema.NullOr(Schema.String),
  activeSessionCount: Schema.Int,
  pendingAccessCount: Schema.Int,
  error: Schema.NullOr(Schema.String),
});
export type DesktopChromeBrowserState = typeof DesktopChromeBrowserStateSchema.Type;

export const DesktopChromeBrowserPairingDetailsSchema = Schema.Struct({
  port: PortSchema,
  token: TrimmedNonEmptyString,
  extensionPath: Schema.NullOr(Schema.String),
});
export type DesktopChromeBrowserPairingDetails =
  typeof DesktopChromeBrowserPairingDetailsSchema.Type;

export const DesktopChromeBrowserTestResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  connected: Schema.Boolean,
  browser: Schema.NullOr(Schema.String),
  tabCount: Schema.NullOr(Schema.Int),
  message: Schema.String,
});
export type DesktopChromeBrowserTestResult = typeof DesktopChromeBrowserTestResultSchema.Type;

export class ChromeBrowserToolError extends Schema.TaggedError<ChromeBrowserToolError>()(
  "ChromeBrowserToolError",
  {
    code: Schema.String,
    message: Schema.String,
  },
) {}

export const ChromeBrowserScreenshotMetadataSchema = Schema.Struct({
  mimeType: Schema.Literals(["image/png", "image/jpeg"]),
  width: Schema.Number,
  height: Schema.Number,
  data: Schema.String,
});

export const ChromeBrowserScreenshotResultSchema = Schema.Struct({
  tabId: Schema.Number,
  url: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  viewport: Schema.optional(Schema.Unknown),
  page: Schema.optional(Schema.Unknown),
  screenshot: ChromeBrowserScreenshotMetadataSchema,
});
export type ChromeBrowserScreenshotResult = typeof ChromeBrowserScreenshotResultSchema.Type;
