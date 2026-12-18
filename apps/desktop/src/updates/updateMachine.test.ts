import { describe, expect, it } from "vite-plus/test";

import {
  createInitialDesktopUpdateState,
  DESKTOP_UPDATE_SIGNATURE_FAILURE_MESSAGE,
  isDesktopUpdateSignatureError,
  reduceDesktopUpdateStateOnCheckFailure,
  reduceDesktopUpdateStateOnCheckStart,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadFailure,
  reduceDesktopUpdateStateOnInstallFailure,
  reduceDesktopUpdateStateOnNoUpdate,
  reduceDesktopUpdateStateOnSignatureFailure,
  reduceDesktopUpdateStateOnUpdateAvailable,
} from "./updateMachine.ts";

const runtimeInfo = {
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
} as const;

describe("updateMachine", () => {
  it("preserves an already-downloaded update while checking the feed", () => {
    const downloadedState = {
      ...createInitialDesktopUpdateState("1.0.0", runtimeInfo, "latest"),
      enabled: true,
      status: "downloaded" as const,
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
      releaseNotes: [{ version: "1.1.0", items: ["fix: queued update"], totalItems: 1 }],
      omittedReleaseCount: 2,
      downloadPercent: 100,
    };
    const checking = reduceDesktopUpdateStateOnCheckStart(
      downloadedState,
      "2026-03-04T00:00:00.000Z",
    );
    const failed = reduceDesktopUpdateStateOnCheckFailure(
      checking,
      "network unavailable",
      "2026-03-04T00:00:01.000Z",
    );

    expect(checking.status).toBe("checking");
    expect(checking.downloadedVersion).toBe("1.1.0");
    expect(checking.releaseNotes).toEqual(downloadedState.releaseNotes);
    expect(checking.omittedReleaseCount).toBe(2);
    expect(failed.status).toBe("downloaded");
    expect(failed.downloadedVersion).toBe("1.1.0");
    expect(failed.releaseNotes).toEqual(downloadedState.releaseNotes);
    expect(failed.omittedReleaseCount).toBe(2);
    expect(failed.message).toBeNull();
  });

  it("preserves available version on download failure for retry", () => {
    const state = reduceDesktopUpdateStateOnDownloadFailure(
      {
        ...createInitialDesktopUpdateState("1.0.0", runtimeInfo, "latest"),
        enabled: true,
        status: "downloading",
        availableVersion: "1.1.0",
        downloadPercent: 43,
      },
      "checksum mismatch",
    );

    expect(state.status).toBe("available");
    expect(state.availableVersion).toBe("1.1.0");
    expect(state.errorContext).toBe("download");
    expect(state.canRetry).toBe(true);
  });

  it("transitions to downloaded and then preserves install retry state", () => {
    const downloaded = reduceDesktopUpdateStateOnDownloadComplete(
      {
        ...createInitialDesktopUpdateState("1.0.0", runtimeInfo, "latest"),
        enabled: true,
        status: "downloading",
        availableVersion: "1.1.0",
      },
      "1.1.0",
    );
    const failedInstall = reduceDesktopUpdateStateOnInstallFailure(
      downloaded,
      "backend shutdown timed out",
    );

    expect(downloaded.status).toBe("downloaded");
    expect(downloaded.downloadedVersion).toBe("1.1.0");
    expect(failedInstall.status).toBe("downloaded");
    expect(failedInstall.errorContext).toBe("install");
    expect(failedInstall.canRetry).toBe(true);
  });

  it("clears stale available state when no update is available", () => {
    const state = reduceDesktopUpdateStateOnNoUpdate(
      {
        ...createInitialDesktopUpdateState("1.0.0", runtimeInfo, "latest"),
        enabled: true,
        status: "error",
        availableVersion: "1.1.0",
        releaseNotes: [{ version: "1.1.0", items: ["fix: stale update"], totalItems: 1 }],
        omittedReleaseCount: 2,
        message: "old failure",
        errorContext: "download",
        canRetry: true,
      },
      "2026-03-04T00:00:00.000Z",
    );

    expect(state.status).toBe("up-to-date");
    expect(state.availableVersion).toBeNull();
    expect(state.downloadedVersion).toBeNull();
    expect(state.releaseNotes).toEqual([]);
    expect(state.omittedReleaseCount).toBe(0);
    expect(state.message).toBeNull();
    expect(state.errorContext).toBeNull();
  });

  it("classifies macOS Squirrel and Windows NSIS code-signature rejections without false positives", () => {
    expect(
      isDesktopUpdateSignatureError(
        Object.assign(new Error("validation failed"), { domain: "SQRLCodeSignatureErrorDomain" }),
      ),
    ).toBe(true);
    expect(
      isDesktopUpdateSignatureError(
        new Error(
          "Code signature at URL file:///tmp/TritonAI%20Harness.app did not pass validation: code failed to satisfy specified code requirement(s)",
        ),
      ),
    ).toBe(true);
    expect(
      isDesktopUpdateSignatureError(
        Object.assign(new Error("New version 0.4.5 is not signed by the application owner"), {
          code: "ERR_UPDATER_INVALID_SIGNATURE",
        }),
      ),
    ).toBe(true);
    expect(isDesktopUpdateSignatureError({ cause: new Error("net::ERR_TIMED_OUT") })).toBe(false);
    expect(isDesktopUpdateSignatureError(new Error("sha512 checksum mismatch"))).toBe(false);
  });

  it("marks signature failures as reinstall-required, blocks re-offering the same version, and clears on a newer release", () => {
    const downloading = {
      ...createInitialDesktopUpdateState("0.4.4", runtimeInfo, "latest"),
      enabled: true,
      status: "downloading" as const,
      availableVersion: "0.4.5",
      downloadedVersion: "0.4.5",
      downloadPercent: 90,
    };
    const rejected = reduceDesktopUpdateStateOnSignatureFailure(downloading, "download");
    expect(rejected.status).toBe("error");
    expect(rejected.downloadedVersion).toBeNull();
    expect(rejected.canRetry).toBe(false);
    expect(rejected.message).toBe(DESKTOP_UPDATE_SIGNATURE_FAILURE_MESSAGE);
    expect(rejected.reinstallRequired).toEqual({ version: "0.4.5" });

    const checking = reduceDesktopUpdateStateOnCheckStart(rejected, "2026-12-18T00:00:00.000Z");
    const offlineCheck = reduceDesktopUpdateStateOnCheckFailure(
      checking,
      "network offline",
      "2026-12-18T00:00:01.000Z",
    );
    expect(offlineCheck.reinstallRequired).toEqual({ version: "0.4.5" });
    expect(offlineCheck.canRetry).toBe(false);

    const sameRelease = reduceDesktopUpdateStateOnUpdateAvailable(
      checking,
      "0.4.5",
      "2026-12-18T00:00:02.000Z",
    );
    expect(sameRelease.status).toBe("error");
    expect(sameRelease.reinstallRequired).toEqual({ version: "0.4.5" });
    expect(sameRelease.canRetry).toBe(false);

    const rescueRelease = reduceDesktopUpdateStateOnUpdateAvailable(
      sameRelease,
      "0.4.6",
      "2026-12-18T00:00:03.000Z",
    );
    expect(rescueRelease.status).toBe("available");
    expect(rescueRelease.availableVersion).toBe("0.4.6");
    expect(rescueRelease.reinstallRequired).toBeUndefined();
  });
});
