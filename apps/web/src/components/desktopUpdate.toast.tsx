import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import { msg, T } from "gt-react";
import { ArrowRightIcon } from "lucide-react";

import {
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateReleaseUrl,
  HARNESS_REINSTALL_URL,
} from "./desktopUpdate.logic";
import { m } from "../i18n/messages";
import { stackedThreadToast, toastManager } from "./ui/toast";

type DesktopUpdateShell = Pick<DesktopBridge, "openExternal">;

export async function openDesktopUpdateReleaseNotes(
  shell: DesktopUpdateShell | undefined,
  releaseUrl: string,
): Promise<void> {
  try {
    if (shell && (await shell.openExternal(releaseUrl))) return;
  } catch {}
  toastManager.add({ type: "error", title: m(msg("Unable to open release notes")) });
}

function ReleaseNotesLink({
  shell,
  releaseUrl,
}: {
  shell: DesktopUpdateShell;
  releaseUrl: string;
}) {
  return (
    <button
      className="ml-2 inline cursor-pointer text-muted-foreground underline decoration-dotted underline-offset-4 transition-colors hover:text-foreground"
      onClick={() => {
        void openDesktopUpdateReleaseNotes(shell, releaseUrl);
      }}
      type="button"
    >
      <T>Read more</T>
      <ArrowRightIcon
        aria-hidden
        className="ml-1 inline size-3 -rotate-45 align-[-0.125em]"
        strokeWidth={2.25}
      />
    </button>
  );
}

export async function openDesktopUpdateReinstallPage(
  shell: DesktopUpdateShell | undefined,
): Promise<void> {
  try {
    if (shell && (await shell.openExternal(HARNESS_REINSTALL_URL))) return;
  } catch {}
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Unable to open the TritonAI download page")),
    }),
  );
}

export function showDesktopUpdateReinstallToast(shell: DesktopUpdateShell): void {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Reinstall required")),
      description: (
        <>
          <T>
            Harness could not verify this update, so it was not installed. Your threads and settings
            stay.
          </T>
          <span className="mt-1 block">
            <button
              className="inline cursor-pointer text-muted-foreground underline decoration-dotted underline-offset-4 transition-colors hover:text-foreground"
              onClick={() => {
                void openDesktopUpdateReinstallPage(shell);
              }}
              type="button"
            >
              <T>Reinstall Harness</T>
              <ArrowRightIcon
                aria-hidden
                className="ml-1 inline size-3 -rotate-45 align-[-0.125em]"
                strokeWidth={2.25}
              />
            </button>
          </span>
        </>
      ),
    }),
  );
}

export function showDesktopUpdateDownloadedToast(
  shell: DesktopUpdateShell,
  state: DesktopUpdateState,
): void {
  const releaseUrl = getDesktopUpdateReleaseUrl(getDesktopUpdateDownloadedVersion(state));
  toastManager.add({
    type: "success",
    title: m(msg("Update downloaded")),
    description: (
      <>
        <T>Restart the app from the update button to install it.</T>
        {releaseUrl ? <ReleaseNotesLink releaseUrl={releaseUrl} shell={shell} /> : null}
      </>
    ),
  });
}
