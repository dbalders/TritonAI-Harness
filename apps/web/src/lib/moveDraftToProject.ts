import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { DEFAULT_SERVER_SETTINGS, type RuntimeMode } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import {
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings } from "../hooks/useSettings";
import { readEnvironment } from "../state/environments";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Harness: a moved draft keeps a mode the user picked in its composer, then the remembered
 * composer choice, then the destination project's default, never the old project's default.
 */
function movedDraftRuntimeMode(draftId: DraftId, project: EnvironmentProject): RuntimeMode {
  const store = useComposerDraftStore.getState();
  return (
    store.getComposerDraft(draftId)?.runtimeMode ??
    store.stickyRuntimeMode ??
    resolveProjectSettings(
      readEnvironment(project.environmentId)?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
      project.id,
      project,
    ).settings.defaultRuntimeMode
  );
}

/**
 * Moves an unsent draft the user wrote in to `project`, keeping its content. Returns false for an
 * empty draft, which the caller should leave alone and open the project's own draft instead:
 * moving it would replace that draft and strand browser tabs on it.
 */
export function moveDraftToProject(draftId: DraftId, project: EnvironmentProject): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    !composerDraftHasUserContent(store.getComposerDraft(draftId))
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  store.setLogicalProjectDraftThreadId(
    deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    ),
    projectRef,
    draftId,
    { runtimeMode: movedDraftRuntimeMode(draftId, project) },
  );
  if (session.environmentId !== project.environmentId || session.projectId !== project.id) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    // A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((workspace) => ({
        ...current,
        ...workspace,
      })),
    );
  }
  seedDraftModelSelection(draftId, projectRef);
  return true;
}
