import * as Schema from "effect/Schema";
import { PortSchema, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { DesktopComputerUseStateSchema } from "./ipc.ts";

export const DesktopMcpServerConfiguration = Schema.Struct({
  command: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String),
  environment: Schema.Record(Schema.String, Schema.String),
});
export type DesktopMcpServerConfiguration = typeof DesktopMcpServerConfiguration.Type;

// A supervisor must not restart a server refused by the state-directory owner.
export const SERVER_EXIT_CODE_STATE_DIR_OWNED = 78;
// A server the managed policy refused, so the desktop app blames the policy rather than the release.
export const SERVER_EXIT_CODE_MANAGED_POLICY = 77;

export const DesktopBackendBootstrap = Schema.Struct({
  // The first key encrypts new server-secret envelopes. Any remaining keys
  // are rotation fallbacks and are used only to decrypt and lazily re-encrypt
  // existing values. Desktop sends this through the inherited bootstrap pipe,
  // never argv or the process environment.
  secretStoreKeys: Schema.Array(Schema.String),
  // Keyed fingerprints captured before the first encrypted write are the only
  // values the server may recognize as legacy plaintext.
  legacySecretFingerprints: Schema.Record(Schema.String, Schema.String),
  mode: Schema.Literal("desktop"),
  noBrowser: Schema.Boolean,
  port: PortSchema,
  // Omit in WSL to use the Linux home instead of the mapped Windows directory.
  t3Home: Schema.optional(Schema.String),
  host: Schema.String,
  desktopBootstrapToken: Schema.String,
  // Derives rotating tokens instead of trusting desktopBootstrapToken indefinitely; see @t3tools/shared/desktopBootstrapToken.
  desktopBootstrapSecret: Schema.optionalKey(Schema.String),
  // Fresh per launch. A backend without a control channel proves it holds this before it counts as ready; see @t3tools/shared/desktopReadinessProof.
  desktopReadinessSecret: Schema.optionalKey(Schema.String),
  // Absent means the backend must hydrate PATH, as WSL and older desktops require.
  shellEnvironmentPrepared: Schema.optionalKey(Schema.Boolean),
  tailscaleServeEnabled: Schema.Boolean,
  tailscaleServePort: PortSchema,
  otlpTracesUrl: Schema.optional(Schema.String),
  otlpMetricsUrl: Schema.optional(Schema.String),
  otlpLogsUrl: Schema.optional(Schema.String),
  desktopTelemetryFd: Schema.optionalKey(PositiveInt),
  desktopTelemetryControlFd: Schema.optionalKey(PositiveInt),
  // Whether the spawning desktop app can install updates when the server requests one.
  desktopAppUpdate: Schema.optionalKey(Schema.Boolean),
  desktopBrowserFd: Schema.optionalKey(PositiveInt),
  desktopBrowserControlFd: Schema.optionalKey(PositiveInt),
  resourceMonitorPath: Schema.optionalKey(TrimmedNonEmptyString),
  // Local-only process details supplied over the inherited bootstrap pipe.
  // This is intentionally omitted for WSL and non-desktop server launches.
  computerUseMcp: Schema.optionalKey(DesktopMcpServerConfiguration),
  computerUseState: Schema.optionalKey(DesktopComputerUseStateSchema),
  // Path to the private local-only Chrome extension bridge pointer file written by desktop.
  // Omitted for WSL and non-desktop launches so remote backends never reach local Chrome.
  chromeBrowserBridgeFile: Schema.optionalKey(TrimmedNonEmptyString),
});

export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;

/** Written to `<t3Home>/runtime` before update shutdown so the backend retains its managed tunnel. */
export const DESKTOP_UPDATE_RESTART_MARKER_FILE = "desktop-update-restart";

export const DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE = "desktop-update-in-progress";
export const DESKTOP_UPDATE_IN_PROGRESS_TTL_MS = 60_000;
