import type {
  DesktopRuntimeInfo,
  DesktopUpdateChannel,
  DesktopUpdateReleaseNote,
  DesktopUpdateState,
} from "@t3tools/contracts";

export const DESKTOP_UPDATE_SIGNATURE_FAILURE_MESSAGE =
  "Harness could not verify this update, so it was not installed. Reinstall from the TritonAI site; your threads and settings stay.";

const SIGNATURE_FAILURE_PATTERNS = [
  /SQRLCodeSignatureErrorDomain/i,
  /\bERR_UPDATER_INVALID_SIGNATURE\b/i,
  /code signature\b.*\bdid not pass validation/i,
  /is not signed by the application owner/i,
] as const;

function matchesSignatureFailureMessage(message: string): boolean {
  return SIGNATURE_FAILURE_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Recognizes macOS Squirrel.Mac and Windows NSIS code-signature verification rejections across
 * wrapped Error / Effect Cause chains without matching transient network or checksum failures.
 */
export function isDesktopUpdateSignatureError(cause: unknown): boolean {
  const seen = new Set<unknown>();
  const inspect = (value: unknown, depth: number): boolean => {
    if (depth > 6 || value == null) return false;
    if (typeof value === "string") return matchesSignatureFailureMessage(value);
    if (typeof value !== "object") return false;
    if (seen.has(value)) return false;
    seen.add(value);

    const record = value as {
      readonly code?: unknown;
      readonly domain?: unknown;
      readonly message?: unknown;
      readonly cause?: unknown;
      readonly error?: unknown;
      readonly defect?: unknown;
      readonly reasons?: unknown;
    };
    if (record.code === "ERR_UPDATER_INVALID_SIGNATURE") return true;
    if (record.domain === "SQRLCodeSignatureErrorDomain") return true;
    if (typeof record.message === "string" && matchesSignatureFailureMessage(record.message)) {
      return true;
    }
    if (Array.isArray(record.reasons)) {
      for (const reason of record.reasons) {
        if (inspect(reason, depth + 1)) return true;
      }
    }
    return (
      inspect(record.cause, depth + 1) ||
      inspect(record.error, depth + 1) ||
      inspect(record.defect, depth + 1)
    );
  };
  return inspect(cause, 0);
}

function nextStatusAfterDownloadFailure(
  currentState: DesktopUpdateState,
): DesktopUpdateState["status"] {
  return currentState.availableVersion ? "available" : "error";
}

// A mismatch describes only the check that found it.
function withoutTrackMismatch({
  trackMismatch: _trackMismatch,
  ...state
}: DesktopUpdateState): DesktopUpdateState {
  return state;
}

function withoutReinstallRequired({
  reinstallRequired: _reinstallRequired,
  ...state
}: DesktopUpdateState): DesktopUpdateState {
  return state;
}

function withoutTransientFailureHints(state: DesktopUpdateState): DesktopUpdateState {
  return withoutReinstallRequired(withoutTrackMismatch(state));
}

function getCanRetryAfterDownloadFailure(currentState: DesktopUpdateState): boolean {
  return currentState.availableVersion !== null;
}

export function createInitialDesktopUpdateState(
  currentVersion: string,
  runtimeInfo: DesktopRuntimeInfo,
  channel: DesktopUpdateChannel,
): DesktopUpdateState {
  return {
    enabled: false,
    status: "disabled",
    channel,
    currentVersion,
    hostArch: runtimeInfo.hostArch,
    appArch: runtimeInfo.appArch,
    runningUnderArm64Translation: runtimeInfo.runningUnderArm64Translation,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnCheckStart(
  state: DesktopUpdateState,
  checkedAt: string,
): DesktopUpdateState {
  const hasDownloadedUpdate = state.downloadedVersion !== null;
  return {
    ...withoutTrackMismatch(state),
    status: "checking",
    checkedAt,
    releaseNotes: hasDownloadedUpdate ? state.releaseNotes : [],
    omittedReleaseCount: hasDownloadedUpdate ? state.omittedReleaseCount : 0,
    message: null,
    downloadPercent: hasDownloadedUpdate ? 100 : null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnCheckFailure(
  state: DesktopUpdateState,
  message: string,
  checkedAt: string,
  trackMismatch?: DesktopUpdateState["trackMismatch"],
): DesktopUpdateState {
  if (state.reinstallRequired !== undefined) {
    return {
      ...withoutTrackMismatch(state),
      status: "error",
      downloadedVersion: null,
      downloadPercent: null,
      checkedAt,
      message: state.message ?? DESKTOP_UPDATE_SIGNATURE_FAILURE_MESSAGE,
      errorContext: state.errorContext ?? "download",
      canRetry: false,
      reinstallRequired: state.reinstallRequired,
    };
  }

  if (state.downloadedVersion !== null) {
    return {
      ...withoutTrackMismatch(state),
      status: "downloaded",
      message: null,
      checkedAt,
      downloadPercent: 100,
      errorContext: null,
      canRetry: true,
    };
  }

  return {
    ...withoutTrackMismatch(state),
    status: "error",
    message,
    checkedAt,
    downloadPercent: null,
    errorContext: "check",
    canRetry: true,
    ...(trackMismatch === undefined ? {} : { trackMismatch }),
  };
}

export function reduceDesktopUpdateStateOnUpdateAvailable(
  state: DesktopUpdateState,
  version: string,
  checkedAt: string,
  releaseNotes: ReadonlyArray<DesktopUpdateReleaseNote> = [],
  omittedReleaseCount = 0,
): DesktopUpdateState {
  // Keep blocking the same signature-rejected release; a different release clears the block.
  if (state.reinstallRequired !== undefined && state.reinstallRequired.version === version) {
    return {
      ...withoutTrackMismatch(state),
      status: "error",
      availableVersion: version,
      downloadedVersion: null,
      releaseNotes: releaseNotes.length > 0 ? releaseNotes : state.releaseNotes,
      omittedReleaseCount:
        releaseNotes.length > 0 ? omittedReleaseCount : state.omittedReleaseCount,
      downloadPercent: null,
      checkedAt,
      message: state.message ?? DESKTOP_UPDATE_SIGNATURE_FAILURE_MESSAGE,
      errorContext: state.errorContext ?? "download",
      canRetry: false,
      reinstallRequired: state.reinstallRequired,
    };
  }

  const isDownloadedVersion = state.downloadedVersion === version;
  const preserveReleaseNotes = isDownloadedVersion && releaseNotes.length === 0;
  return {
    ...withoutTransientFailureHints(state),
    status: isDownloadedVersion ? "downloaded" : "available",
    availableVersion: version,
    downloadedVersion: isDownloadedVersion ? version : null,
    releaseNotes: preserveReleaseNotes ? state.releaseNotes : releaseNotes,
    omittedReleaseCount: preserveReleaseNotes ? state.omittedReleaseCount : omittedReleaseCount,
    downloadPercent: isDownloadedVersion ? 100 : null,
    checkedAt,
    message: null,
    errorContext: null,
    canRetry: isDownloadedVersion,
  };
}

export function reduceDesktopUpdateStateOnNoUpdate(
  state: DesktopUpdateState,
  checkedAt: string,
): DesktopUpdateState {
  if (state.downloadedVersion !== null) {
    return {
      ...withoutTransientFailureHints(state),
      status: "downloaded",
      availableVersion: state.downloadedVersion,
      downloadPercent: 100,
      checkedAt,
      message: null,
      errorContext: null,
      canRetry: true,
    };
  }

  return {
    ...withoutTransientFailureHints(state),
    status: "up-to-date",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadStart(
  state: DesktopUpdateState,
): DesktopUpdateState {
  return {
    ...withoutTransientFailureHints(state),
    status: "downloading",
    downloadPercent: 0,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadFailure(
  state: DesktopUpdateState,
  message: string,
): DesktopUpdateState {
  return {
    ...withoutTransientFailureHints(state),
    status: nextStatusAfterDownloadFailure(state),
    message,
    downloadPercent: null,
    errorContext: "download",
    canRetry: getCanRetryAfterDownloadFailure(state),
  };
}

export function reduceDesktopUpdateStateOnSignatureFailure(
  state: DesktopUpdateState,
  errorContext: "download" | "install",
  checkedAt?: string,
): DesktopUpdateState {
  const rejectedVersion = state.availableVersion ?? state.downloadedVersion;
  return {
    ...withoutTrackMismatch(state),
    status: "error",
    availableVersion: rejectedVersion,
    downloadedVersion: null,
    downloadPercent: null,
    ...(checkedAt === undefined ? {} : { checkedAt }),
    message: DESKTOP_UPDATE_SIGNATURE_FAILURE_MESSAGE,
    errorContext,
    canRetry: false,
    reinstallRequired: { version: rejectedVersion },
  };
}

export function reduceDesktopUpdateStateOnDownloadProgress(
  state: DesktopUpdateState,
  percent: number,
): DesktopUpdateState {
  return {
    ...withoutTransientFailureHints(state),
    status: "downloading",
    downloadPercent: percent,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadComplete(
  state: DesktopUpdateState,
  version: string,
): DesktopUpdateState {
  return {
    ...withoutTransientFailureHints(state),
    status: "downloaded",
    availableVersion: version,
    downloadedVersion: version,
    downloadPercent: 100,
    message: null,
    errorContext: null,
    canRetry: true,
  };
}

export function reduceDesktopUpdateStateOnDownloadLost(
  state: DesktopUpdateState,
): DesktopUpdateState {
  if (state.downloadedVersion === null) return state;
  return {
    ...withoutTransientFailureHints(state),
    status: "available",
    availableVersion: state.downloadedVersion,
    downloadedVersion: null,
    downloadPercent: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnInstallFailure(
  state: DesktopUpdateState,
  message: string,
): DesktopUpdateState {
  return {
    ...withoutTransientFailureHints(state),
    status: "downloaded",
    message,
    errorContext: "install",
    canRetry: true,
  };
}

export interface DesktopUpdateInstallRecord {
  readonly fromVersion: string;
  readonly targetVersion: string;
}

export function resolveNotAppliedInstallVersion(
  record: DesktopUpdateInstallRecord,
  appVersion: string,
): string | null {
  return record.fromVersion === appVersion && record.targetVersion !== appVersion
    ? record.targetVersion
    : null;
}
