import Migration0067 from "./Migrations/067_HarnessActivityViews.ts";
import Migration0068 from "./Migrations/068_ProjectBriefs.ts";
import Migration0069 from "./Migrations/069_ProjectBriefDispatches.ts";
import Migration0070 from "./Migrations/070_ProjectBriefArchives.ts";
import Migration0071 from "./Migrations/071_ProjectOverviews.ts";
import Migration0072 from "./Migrations/072_ProjectNextStepDismissals.ts";
/**
 * Statically import migrations and run the inline loader before SQLite startup completes.
 */

import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";

import * as SqlClient from "effect/sql/SqlClient";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import { reconcileV2PreviewMigration } from "./reconcileV2PreviewMigration.ts";
import V2Migration0055 from "./Migrations/055_OrchestrationV2.ts";
import V2Migration0056 from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import V2Migration0057 from "./Migrations/057_ScheduledTaskWebhooks.ts";
import V2Migration0058 from "./Migrations/058_WebhookRelayDeliveries.ts";
import V2Migration0059 from "./Migrations/059_McpAppModelContext.ts";
import V2Migration0060 from "./Migrations/060_ThreadSnapshotWindowIndexes.ts";
import V2Migration0061 from "./Migrations/061_PullRequestReviewGuides.ts";
import V2Migration0062 from "./Migrations/062_ThreadFailureLookupIndex.ts";

import Migration0001 from "./Migrations/001_OrchestrationEvents.ts";
import Migration0002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import Migration0003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import Migration0004 from "./Migrations/004_ProviderSessionRuntime.ts";
import Migration0005 from "./Migrations/005_Projections.ts";
import Migration0006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import Migration0007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import Migration0008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import Migration0009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import Migration0010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import Migration0011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import Migration0012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import Migration0013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import Migration0014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import Migration0015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import Migration0016 from "./Migrations/016_CanonicalizeModelSelections.ts";
import Migration0017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import Migration0018 from "./Migrations/018_ProjectionThreadsArchivedAtIndex.ts";
import Migration0019 from "./Migrations/019_ProjectionSnapshotLookupIndexes.ts";
import Migration0020 from "./Migrations/020_AuthAccessManagement.ts";
import Migration0021 from "./Migrations/021_AuthSessionClientMetadata.ts";
import Migration0022 from "./Migrations/022_AuthSessionLastConnectedAt.ts";
import Migration0023 from "./Migrations/023_ProjectionThreadShellSummary.ts";
import Migration0024 from "./Migrations/024_BackfillProjectionThreadShellSummary.ts";
import Migration0025 from "./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts";
import Migration0026 from "./Migrations/026_CanonicalizeModelSelectionOptions.ts";
import Migration0027 from "./Migrations/027_ProviderSessionRuntimeInstanceId.ts";
import Migration0028 from "./Migrations/028_ProjectionThreadSessionInstanceId.ts";
import Migration0029 from "./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts";
import Migration0030 from "./Migrations/030_ProjectionThreadShellArchiveIndexes.ts";
import Migration0031 from "./Migrations/031_AuthAuthorizationScopes.ts";
import Migration0032 from "./Migrations/032_AuthPairingProofKeyThumbprint.ts";
import Migration0033 from "./Migrations/033_BackfillProjectionThreadSessionInstanceId.ts";
import Migration0034 from "./Migrations/034_ProjectionThreadsSettled.ts";
import Migration0035 from "./Migrations/035_ProjectionThreadsSnoozed.ts";
import Migration0036 from "./Migrations/036_ProjectionThreadsPinned.ts";
import Migration0037 from "./Migrations/037_ProjectionTurnsKeysetIndex.ts";
import Migration0038 from "./Migrations/038_ProjectionThreadsPinOrderKey.ts";
import Migration0039 from "./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts";
import Migration0040 from "./Migrations/040_ProjectionProjectFaviconPath.ts";
import Migration0041 from "./Migrations/035_ProjectionThreadTitleRegeneration.ts";
import Migration0042 from "./Migrations/042_AuthSessionClientConnection.ts";
import Migration0043 from "./Migrations/043_ProjectionThreadLinkedPullRequest.ts";
import Migration0044 from "./Migrations/044_ProjectionThreadsUnsettledAt.ts";
import Migration0045 from "./Migrations/045_ProjectionThreadGoals.ts";
import Migration0046 from "./Migrations/046_ProjectionThreadGoalRevisionSequence.ts";
import UpstreamMigration0044 from "./Migrations/044_ClearAutomaticProjectModelDefaults.ts";
import UpstreamMigration0045 from "./Migrations/045_ProjectionProjectsAutoPull.ts";
import UpstreamMigration0046 from "./Migrations/046_RepairAutomaticSettlementTimestamps.ts";
import UpstreamMigration0047 from "./Migrations/047_ProjectionProjectIcon.ts";
import UpstreamMigration0048 from "./Migrations/048_ProjectionThreadBranchPullRequest.ts";
import UpstreamMigration0049 from "./Migrations/049_ProjectionThreadsActiveOrderKey.ts";
import UpstreamMigration0050 from "./Migrations/050_ProjectionThreadPullRequests.ts";
import UpstreamMigration0051 from "./Migrations/051_ProjectionThreadMessageContext.ts";
import UpstreamMigration0052 from "./Migrations/052_ProjectionThreadTitleState.ts";
import UpstreamMigration0053 from "./Migrations/053_PullRequestFilesViewed.ts";
import UpstreamMigration0054 from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";
import Migration0058 from "./Migrations/058_Ideas.ts";

import UpstreamMigration0063 from "./Migrations/063_DropUnusedV1Projections.ts";
import UpstreamMigration0064 from "./Migrations/064_CanonicalizeThreadPullRequestLinks.ts";
import UpstreamMigration0065 from "./Migrations/065_CodexUsageNativeTurnIndex.ts";
import UpstreamMigration0066 from "./Migrations/066_RepairClientSettlementTimestamps.ts";
import UpstreamMigration0067 from "./Migrations/067_WebhookDedupe.ts";
import UpstreamMigration0068 from "./Migrations/068_ShellStopRequestIndex.ts";
import UpstreamMigration0069 from "./Migrations/069_ThreadMessageSearch.ts";
import UpstreamMigration0070 from "./Migrations/070_PeerLinks.ts";
import UpstreamMigration0071 from "./Migrations/071_PeerLinkFence.ts";
import UpstreamMigration0072 from "./Migrations/072_WaitingLinkRequestIndex.ts";
import UpstreamMigration0073 from "./Migrations/073_ActiveTurnItemIndexes.ts";
import UpstreamMigration0074 from "./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts";
import UpstreamMigration0075 from "./Migrations/075_SubagentDeliveryState.ts";
import UpstreamMigration0076 from "./Migrations/076_ProjectionProjectsPinArchive.ts";

import UpstreamMigration0077 from "./Migrations/077_RepairBooleanSettledOverride.ts";
import UpstreamMigration0078 from "./Migrations/078_DropOrchestrationEventCorrelationIndex.ts";
import UpstreamMigration0079 from "./Migrations/079_DelegatedRecoveryIndexes.ts";
import UpstreamMigration0080 from "./Migrations/080_ScheduledTaskThreadMode.ts";
import UpstreamMigration0081 from "./Migrations/081_ProjectionMessageSearchText.ts";
import UpstreamMigration0082 from "./Migrations/082_TurnItemConversationIndex.ts";
import UpstreamMigration0083 from "./Migrations/083_CommandReadIndexes.ts";
import UpstreamMigration0084 from "./Migrations/084_LastExecutedRunIndex.ts";
import UpstreamMigration0085 from "./Migrations/085_TurnItemCounts.ts";
import UpstreamMigration0086 from "./Migrations/086_QueuedTurnInputIndex.ts";
import UpstreamMigration0087 from "./Migrations/087_ProjectionProjectsCustomTitle.ts";
import UpstreamMigration0088 from "./Migrations/088_TurnItemTypeStatusIndex.ts";
import UpstreamMigration0089 from "./Migrations/089_ShellThreadReadIndexes.ts";
import UpstreamMigration0090 from "./Migrations/090_AuthConnectDevices.ts";
import UpstreamMigration0091 from "./Migrations/091_AuthConnectDeniedRequests.ts";
import UpstreamMigration0092 from "./Migrations/092_QueuedTurnInputIndexJsonValid.ts";
import UpstreamMigration0093 from "./Migrations/093_ProviderTurnAttemptIndex.ts";
import UpstreamMigration0094 from "./Migrations/094_TurnItemMessageOrdinalIndex.ts";
import UpstreamMigration0095 from "./Migrations/095_TurnItemInlineWorkOutput.ts";
import UpstreamMigration0096 from "./Migrations/096_RepairStaleTitleRegeneration.ts";
import UpstreamMigration0097 from "./Migrations/097_IssueTrackerBindings.ts";
import UpstreamMigration0098 from "./Migrations/098_ActiveShellIndexIndexes.ts";
import UpstreamMigration0099 from "./Migrations/099_BackgroundRecoveryIndexes.ts";
import UpstreamMigration0100 from "./Migrations/100_TurnStartReadIndexes.ts";
import UpstreamMigration0101 from "./Migrations/101_DelegatedTaskReadIndexes.ts";
import UpstreamMigration0102 from "./Migrations/102_ThreadItemCounts.ts";
import UpstreamMigration0103 from "./Migrations/103_IssueTrackerAdditionalScopes.ts";
import UpstreamMigration0104 from "./Migrations/104_ProjectionProjectsTrackedFolders.ts";
import UpstreamMigration0105 from "./Migrations/105_TaskFolders.ts";
import UpstreamMigration0106 from "./Migrations/106_WorktreePathKeyIndex.ts";
import UpstreamMigration0107 from "./Migrations/107_DeferredSlashCommandIndex.ts";
import UpstreamMigration0108 from "./Migrations/108_AgentFeedback.ts";
import UpstreamMigration0109 from "./Migrations/109_IssueTrackerAccounts.ts";
import UpstreamMigration0110 from "./Migrations/110_Workflows.ts";
import UpstreamMigration0111 from "./Migrations/111_SupersededRunAttemptIndex.ts";
import UpstreamMigration0112 from "./Migrations/112_LayoutCommandApprovals.ts";
import UpstreamMigration0113 from "./Migrations/113_WorkflowSkippedRuns.ts";
import UpstreamMigration0114 from "./Migrations/114_WorkflowRunIndexes.ts";
import UpstreamMigration0115 from "./Migrations/115_WorkflowRunTags.ts";
import UpstreamMigration0116 from "./Migrations/116_ForkHistoryMembership.ts";
import UpstreamMigration0117 from "./Migrations/117_WorkflowMailSender.ts";
import UpstreamMigration0118 from "./Migrations/118_WorkflowPools.ts";
import UpstreamMigration0119 from "./Migrations/119_WorkflowRunSubject.ts";

export const migrationEntries = [
  [1, "OrchestrationEvents", Migration0001],
  [2, "OrchestrationCommandReceipts", Migration0002],
  [3, "CheckpointDiffBlobs", Migration0003],
  [4, "ProviderSessionRuntime", Migration0004],
  [5, "Projections", Migration0005],
  [6, "ProjectionThreadSessionRuntimeModeColumns", Migration0006],
  [7, "ProjectionThreadMessageAttachments", Migration0007],
  [8, "ProjectionThreadActivitySequence", Migration0008],
  [9, "ProviderSessionRuntimeMode", Migration0009],
  [10, "ProjectionThreadsRuntimeMode", Migration0010],
  [11, "OrchestrationThreadCreatedRuntimeMode", Migration0011],
  [12, "ProjectionThreadsInteractionMode", Migration0012],
  [13, "ProjectionThreadProposedPlans", Migration0013],
  [14, "ProjectionThreadProposedPlanImplementation", Migration0014],
  [15, "ProjectionTurnsSourceProposedPlan", Migration0015],
  [16, "CanonicalizeModelSelections", Migration0016],
  [17, "ProjectionThreadsArchivedAt", Migration0017],
  [18, "ProjectionThreadsArchivedAtIndex", Migration0018],
  [19, "ProjectionSnapshotLookupIndexes", Migration0019],
  [20, "AuthAccessManagement", Migration0020],
  [21, "AuthSessionClientMetadata", Migration0021],
  [22, "AuthSessionLastConnectedAt", Migration0022],
  [23, "ProjectionThreadShellSummary", Migration0023],
  [24, "BackfillProjectionThreadShellSummary", Migration0024],
  [25, "CleanupInvalidProjectionPendingApprovals", Migration0025],
  [26, "CanonicalizeModelSelectionOptions", Migration0026],
  [27, "ProviderSessionRuntimeInstanceId", Migration0027],
  [28, "ProjectionThreadSessionInstanceId", Migration0028],
  [29, "ProjectionThreadDetailOrderingIndexes", Migration0029],
  [30, "ProjectionThreadShellArchiveIndexes", Migration0030],
  [31, "AuthAuthorizationScopes", Migration0031],
  [32, "AuthPairingProofKeyThumbprint", Migration0032],
  [33, "BackfillProjectionThreadSessionInstanceId", Migration0033],
  [34, "ProjectionThreadsSettled", Migration0034],
  [35, "ProjectionThreadsSnoozed", Migration0035],
  [36, "ProjectionThreadsPinned", Migration0036],
  [37, "ProjectionTurnsKeysetIndex", Migration0037],
  [38, "ProjectionThreadsPinOrderKey", Migration0038],
  [39, "ProjectionProjectsDefaultThreadEnvMode", Migration0039],
  [40, "ProjectionProjectFaviconPath", Migration0040],
  // TritonAI released its own migrations at IDs 33-35 before upstream added
  // title regeneration at 35. Keep shipped identities stable and append the
  // colliding upstream migrations in release order so existing
  // installations upgrade safely.
  [41, "ProjectionThreadTitleRegeneration", Migration0041],
  [42, "AuthSessionClientConnection", Migration0042],
  [43, "ProjectionThreadLinkedPullRequest", Migration0043],
  [44, "ProjectionThreadsUnsettledAt", Migration0044],
  [45, "ProjectionThreadGoals", Migration0045],
  [46, "ProjectionThreadGoalRevisionSequence", Migration0046],
  [47, "ClearAutomaticProjectModelDefaults", UpstreamMigration0044],
  [48, "ProjectionProjectsAutoPull", UpstreamMigration0045],
  [49, "RepairAutomaticSettlementTimestamps", UpstreamMigration0046],
  [50, "ProjectionProjectIcon", UpstreamMigration0047],
  [51, "ProjectionThreadBranchPullRequest", UpstreamMigration0048],
  [52, "ProjectionThreadsActiveOrderKey", UpstreamMigration0049],
  [53, "ProjectionThreadPullRequests", UpstreamMigration0050],
  [54, "ProjectionThreadMessageContext", UpstreamMigration0051],
  [55, "ProjectionThreadTitleState", UpstreamMigration0052],
  [56, "PullRequestFilesViewed", UpstreamMigration0053],
  [57, "ProjectionThreadsAutoSettleDisabledAt", UpstreamMigration0054],
  [58, "Ideas", Migration0058],
  // IDs through 58 shipped in Harness. V2 must append without reusing them.
  [59, "OrchestrationV2", V2Migration0055],
  [60, "RemoveRedundantProjectionIndexes", V2Migration0056],
  [61, "ScheduledTaskWebhooks", V2Migration0057],
  [62, "WebhookRelayDeliveries", V2Migration0058],
  [63, "McpAppModelContext", V2Migration0059],
  [64, "ThreadSnapshotWindowIndexes", V2Migration0060],
  [65, "PullRequestReviewGuides", V2Migration0061],
  [66, "ThreadFailureLookupIndex", V2Migration0062],
  [67, "HarnessActivityViews", Migration0067],
  [68, "ProjectBriefs", Migration0068],
  [69, "ProjectBriefDispatches", Migration0069],
  [70, "ProjectBriefArchives", Migration0070],
  [71, "ProjectOverviews", Migration0071],
  [72, "ProjectNextStepDismissals", Migration0072],
  [73, "DropUnusedV1Projections", UpstreamMigration0063],
  [74, "CanonicalizeThreadPullRequestLinks", UpstreamMigration0064],
  [75, "CodexUsageNativeTurnIndex", UpstreamMigration0065],
  [76, "RepairClientSettlementTimestamps", UpstreamMigration0066],
  [77, "WebhookDedupe", UpstreamMigration0067],
  [78, "ShellStopRequestIndex", UpstreamMigration0068],
  [79, "ThreadMessageSearch", UpstreamMigration0069],
  // IDs through 79 shipped in Harness. Upstream v0.1.4-v0.1.6 migrations 70-76 append here.
  [80, "PeerLinks", UpstreamMigration0070],
  [81, "PeerLinkFence", UpstreamMigration0071],
  [82, "WaitingLinkRequestIndex", UpstreamMigration0072],
  [83, "ActiveTurnItemIndexes", UpstreamMigration0073],
  [84, "ExcludeAttachmentPlaceholdersFromSearch", UpstreamMigration0074],
  [85, "SubagentDeliveryState", UpstreamMigration0075],
  [86, "ProjectionProjectsPinArchive", UpstreamMigration0076],
  [87, "RepairBooleanSettledOverride", UpstreamMigration0077],
  [88, "DropOrchestrationEventCorrelationIndex", UpstreamMigration0078],
  [89, "DelegatedRecoveryIndexes", UpstreamMigration0079],
  [90, "ScheduledTaskThreadMode", UpstreamMigration0080],
  [91, "ProjectionMessageSearchText", UpstreamMigration0081],
  // IDs through 91 shipped in Harness. Upstream v0.1.7-v0.1.13 migrations 82-119 append here.
  [92, "TurnItemConversationIndex", UpstreamMigration0082],
  [93, "CommandReadIndexes", UpstreamMigration0083],
  [94, "LastExecutedRunIndex", UpstreamMigration0084],
  [95, "TurnItemCounts", UpstreamMigration0085],
  [96, "QueuedTurnInputIndex", UpstreamMigration0086],
  [97, "ProjectionProjectsCustomTitle", UpstreamMigration0087],
  [98, "TurnItemTypeStatusIndex", UpstreamMigration0088],
  [99, "ShellThreadReadIndexes", UpstreamMigration0089],
  [100, "AuthConnectDevices", UpstreamMigration0090],
  [101, "AuthConnectDeniedRequests", UpstreamMigration0091],
  [102, "QueuedTurnInputIndexJsonValid", UpstreamMigration0092],
  [103, "ProviderTurnAttemptIndex", UpstreamMigration0093],
  [104, "TurnItemMessageOrdinalIndex", UpstreamMigration0094],
  [105, "TurnItemInlineWorkOutput", UpstreamMigration0095],
  [106, "RepairStaleTitleRegeneration", UpstreamMigration0096],
  [107, "IssueTrackerBindings", UpstreamMigration0097],
  [108, "ActiveShellIndexIndexes", UpstreamMigration0098],
  [109, "BackgroundRecoveryIndexes", UpstreamMigration0099],
  [110, "TurnStartReadIndexes", UpstreamMigration0100],
  [111, "DelegatedTaskReadIndexes", UpstreamMigration0101],
  [112, "ThreadItemCounts", UpstreamMigration0102],
  [113, "IssueTrackerAdditionalScopes", UpstreamMigration0103],
  [114, "ProjectionProjectsTrackedFolders", UpstreamMigration0104],
  [115, "TaskFolders", UpstreamMigration0105],
  [116, "WorktreePathKeyIndex", UpstreamMigration0106],
  [117, "DeferredSlashCommandIndex", UpstreamMigration0107],
  [118, "AgentFeedback", UpstreamMigration0108],
  [119, "IssueTrackerAccounts", UpstreamMigration0109],
  [120, "Workflows", UpstreamMigration0110],
  [121, "SupersededRunAttemptIndex", UpstreamMigration0111],
  [122, "LayoutCommandApprovals", UpstreamMigration0112],
  [123, "WorkflowSkippedRuns", UpstreamMigration0113],
  [124, "WorkflowRunIndexes", UpstreamMigration0114],
  [125, "WorkflowRunTags", UpstreamMigration0115],
  [126, "ForkHistoryMembership", UpstreamMigration0116],
  [127, "WorkflowMailSender", UpstreamMigration0117],
  [128, "WorkflowPools", UpstreamMigration0118],
  [129, "WorkflowRunSubject", UpstreamMigration0119],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

// V2's schema migrations start at 59 after the legacy schema migrations.
const FIRST_V2_MIGRATION_ID = 59;

export function skippedV2Migrations(
  recorded: ReadonlyArray<{ readonly id: number; readonly name: string }>,
  throughId?: number,
): string[] {
  const latestRecordedId = Math.max(0, ...recorded.map((row) => row.id));
  const recordedNames = new Map(recorded.map((row) => [row.id, row.name]));
  return migrationManifest.flatMap(([id, name]) => {
    if (
      id < FIRST_V2_MIGRATION_ID ||
      id > latestRecordedId ||
      (throughId !== undefined && id > throughId)
    )
      return [];
    const recordedName = recordedNames.get(id);
    return recordedName === name ? [] : [`${id}_${name} (recorded: ${recordedName ?? "nothing"})`];
  });
}

// Migrators skip ids up to the highest recorded; reject collisions that would skip V2 schema.
const assertV2MigrationsCanRun = Effect.fn("assertV2MigrationsCanRun")(function* (
  throughId?: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations`;
  const skipped = skippedV2Migrations(
    recorded.map((row) => ({ id: row.migration_id, name: row.name })),
    throughId,
  );
  const latestRecordedId = Math.max(0, ...recorded.map((row) => row.migration_id));
  if (skipped.length === 0) return;
  return yield* new Migrator.MigrationError({
    kind: "BadState",
    message: `This database's migration history would skip required schema migrations: ${skipped.join(", ")}. The migrator skips every id up to the highest recorded id (${latestRecordedId}), regardless of name. It was probably written by a different build. Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
  });
});

const latestMigrationId = Math.max(...migrationEntries.map(([id]) => id));

// Mirrors the Migrator, which runs only ids above the highest recorded, plus the V2-preview
// reconciliation (Harness V2 previews recorded OrchestrationV2 below FIRST_V2_MIGRATION_ID).
export const hasPendingMigrations = Effect.fn("hasPendingMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return true;
  const rows = yield* sql<{ readonly latestId: number | null; readonly previewRows: number }>`
    SELECT
      MAX(migration_id) AS latestId,
      SUM(name = 'OrchestrationV2' AND migration_id < 59) AS previewRows
    FROM effect_sql_migrations
  `;
  const row = rows[0];
  return (row?.latestId ?? 0) < latestMigrationId || (row?.previewRows ?? 0) > 0;
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  // The desktop waits past its readiness budget until the finished line follows this one.
  const hasPending = yield* hasPendingMigrations();
  if (hasPending) yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  const includesV2 =
    toMigrationInclusive === undefined || toMigrationInclusive >= FIRST_V2_MIGRATION_ID;
  // The reconcile takes the write lock; CLI startup must not contend with the server for a no-op.
  const previewMigrations = includesV2 && hasPending ? yield* reconcileV2PreviewMigration() : [];
  if (includesV2) {
    yield* assertV2MigrationsCanRun(toMigrationInclusive);
  }
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  const [latest] =
    ledger.length === 0
      ? []
      : yield* sql<{
          readonly id: number | null;
        }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
  const latestRecordedId = latest?.id ?? 0;
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  yield* Effect.gen(function* () {
    for (const [index, [id, name]] of pending.entries()) {
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, { current: index + 1, total: pending.length });
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(
          `${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${index + 1} of ${pending.length})`,
        ).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations`;
  const manifestNames = new Map<number, string>(migrationEntries.map(([id, name]) => [id, name]));
  const divergent = recorded.flatMap((row) => {
    const expected = manifestNames.get(row.migration_id);
    if (expected === undefined) {
      return [`${row.migration_id}:${row.name} (unknown to this build)`];
    }
    return expected === row.name
      ? []
      : [`${row.migration_id}:${row.name} (this build: ${expected})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return executedMigrations;
});
