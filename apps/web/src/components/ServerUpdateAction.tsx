import type {
  DesktopUpdateChannel,
  ServerInstallation,
  AuthSessionState,
  EnvironmentId,
  ServerSelfUpdateCapability,
} from "@t3tools/contracts";
import type { AsyncResult } from "effect/reactivity";
import {
  serverUpdateFailureText,
  type ServerUpdateStage,
  type ServerUpdateState,
} from "@t3tools/client-runtime/state/server";
import { msg, T, useMessages } from "gt-react";
import { m, type MessageResolver } from "../i18n/messages";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

// The wire "installing" stage is a sub-second launcher handoff, so the UI
// folds it into the download phase; everything after the handoff is the
// restart the user is actually waiting through.
const UPDATE_STAGE_LABELS: Record<ServerUpdateStage, string> = {
  downloading: msg("Downloading…"),
  installing: msg("Downloading…"),
  resuming: msg("Restarting…"),
};

export function serverUpdateStageLabel(
  stage: ServerUpdateStage,
  resolve: MessageResolver = m,
): string {
  return resolve(UPDATE_STAGE_LABELS[stage]);
}

/**
 * One-row status for an in-flight server update: "Downloading…" then
 * "Restarting…". The update is a wait, not a warning: a dot and label, no
 * step rail, no versions. Failure turns the row red with the rollback reason.
 */
export function ServerUpdateProgress({
  state,
}: {
  readonly state: Exclude<ServerUpdateState, { status: "idle" }>;
}) {
  const messages = useMessages();
  if (state.status === "failed") {
    return (
      <div className="mt-1 flex min-w-0 items-center gap-2 text-xs text-destructive" role="alert">
        <span className="size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />
        <SharedTooltipTrigger
          render={
            <span className="min-w-0 truncate">{serverUpdateFailureText(state, messages)}</span>
          }
          label={serverUpdateFailureText(state, messages)}
        />
      </div>
    );
  }
  return (
    <div className="mt-1 flex items-center gap-2 text-xs font-medium text-foreground">
      <span className="size-1.5 shrink-0 rounded-full bg-foreground" aria-hidden="true" />
      <span>{serverUpdateStageLabel(state.stage, messages)}</span>
    </div>
  );
}

/**
 * Harness: servers update through their approved host distribution, so a
 * version-skewed server only gets guidance here, never an update control.
 */
export function ServerUpdateAction({
  selfUpdate,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
  readonly selfUpdate: ServerSelfUpdateCapability | null;
  readonly installation?: ServerInstallation | undefined;
  readonly targetVersion: string;
  readonly label?: string;
  readonly desktopAppUpdate?: boolean;
  readonly threadContinuation?: boolean;
  readonly appearance?: "button" | "icon";
  readonly variant?: string;
  readonly size?: string;
  readonly className?: string;
}) {
  return (
    <span className="text-muted-foreground text-xs">
      {selfUpdate === "desktop-managed" ? (
        <T>Update the TritonAI Harness desktop app on that machine to update this server.</T>
      ) : (
        <T>Automatic server updates are unavailable in TritonAI Harness.</T>
      )}
    </span>
  );
}

export interface ServerUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
  readonly selfUpdate: ServerSelfUpdateCapability | null;
  readonly installation?: ServerInstallation | undefined;
  readonly targetVersion: string;
  readonly desktopAppUpdate?: boolean;
  /** Set only by a track switch; the host's desktop app moves to this track. */
  readonly channel?: DesktopUpdateChannel;
  /** A track switch's checked release migration; the host re-checks its own database. */
  readonly targetDatabaseMigration?: number;
  /** The host already runs its track's newest build and only saves the track. */
  readonly trackOnly?: boolean;
}

/** Managed distributions are updated on the host through the approved Harness updater. */
export function ServerUpdatesAction(_props: {
  readonly targets: ReadonlyArray<ServerUpdateTarget>;
  readonly label?: string;
  readonly variant?: string;
  readonly size?: string;
  readonly className?: string;
}) {
  return (
    <span className="text-muted-foreground text-xs">
      <T>Update each machine through its approved TritonAI Harness distribution.</T>
    </span>
  );
}

export type ServerUpdateOutcome =
  | { readonly status: "updated" | "skipped" }
  | { readonly status: "failed"; readonly message: string };

/** Harness servers update through the approved host distribution. */
export function canUpdateServer(
  _result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
): boolean {
  return false;
}

export function createServerUpdate() {
  return async (
    _target: ServerUpdateTarget,
    _options?: { readonly quiet?: boolean },
  ): Promise<ServerUpdateOutcome> => ({ status: "skipped" });
}

export function OutdatedServerUpdateAction(_props: {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
  readonly fromVersion: string | undefined;
  readonly targetVersion: string;
  readonly label?: string;
}) {
  return (
    <span className="text-xs text-muted-foreground">
      <T>Update this machine through its approved TritonAI Harness distribution.</T>
    </span>
  );
}
