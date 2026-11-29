import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import RemoveRedundantProjectionIndexes from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import OrchestrationV2 from "./Migrations/055_OrchestrationV2.ts";

const seedPreview = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 55 });
  yield* Migrator.make({})({
    loader: Migrator.fromRecord({ "56_OrchestrationV2": OrchestrationV2 }),
  });
  yield* sql`
    INSERT INTO orchestration_v2_legacy_imports
      (thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count)
    VALUES ('preview-thread', '2026-09-15', '2026-09-15', '2026-09-16', 42)
  `;
  yield* sql`
    UPDATE effect_sql_migrations SET created_at = '2026-09-15 00:00:00' WHERE migration_id = 56
  `;
});

describe("V2 preview upgrade", () => {
  it.effect("upgrades a published preview without replaying V2 or losing import progress", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      const imports = yield* sql`SELECT * FROM orchestration_v2_legacy_imports`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [56, "PullRequestFilesViewed"],
        [57, "ProjectionThreadsAutoSettleDisabledAt"],
        [58, "Ideas"],
        [60, "RemoveRedundantProjectionIndexes"],
        [61, "ScheduledTaskWebhooks"],
        [62, "WebhookRelayDeliveries"],
        [63, "McpAppModelContext"],
        [64, "ThreadSnapshotWindowIndexes"],
        [65, "PullRequestReviewGuides"],
        [66, "ThreadFailureLookupIndex"],
        [67, "HarnessActivityViews"],
        [68, "ProjectBriefs"],
        [69, "ProjectBriefDispatches"],
        [70, "ProjectBriefArchives"],
        [71, "ProjectOverviews"],
        [72, "ProjectNextStepDismissals"],
        [73, "DropUnusedV1Projections"],
        [74, "CanonicalizeThreadPullRequestLinks"],
        [75, "CodexUsageNativeTurnIndex"],
        [76, "RepairClientSettlementTimestamps"],
        [77, "WebhookDedupe"],
        [78, "ShellStopRequestIndex"],
        [79, "ThreadMessageSearch"],
        [80, "PeerLinks"],
        [81, "PeerLinkFence"],
        [82, "WaitingLinkRequestIndex"],
        [83, "ActiveTurnItemIndexes"],
        [84, "ExcludeAttachmentPlaceholdersFromSearch"],
        [85, "SubagentDeliveryState"],
        [86, "ProjectionProjectsPinArchive"],
        [87, "RepairBooleanSettledOverride"],
        [88, "DropOrchestrationEventCorrelationIndex"],
        [89, "DelegatedRecoveryIndexes"],
        [90, "ScheduledTaskThreadMode"],
        [91, "ProjectionMessageSearchText"],
        [92, "TurnItemConversationIndex"],
        [93, "CommandReadIndexes"],
        [94, "LastExecutedRunIndex"],
        [95, "TurnItemCounts"],
        [96, "QueuedTurnInputIndex"],
        [97, "ProjectionProjectsCustomTitle"],
        [98, "TurnItemTypeStatusIndex"],
        [99, "ShellThreadReadIndexes"],
        [100, "AuthConnectDevices"],
        [101, "AuthConnectDeniedRequests"],
        [102, "QueuedTurnInputIndexJsonValid"],
        [103, "ProviderTurnAttemptIndex"],
        [104, "TurnItemMessageOrdinalIndex"],
        [105, "TurnItemInlineWorkOutput"],
        [106, "RepairStaleTitleRegeneration"],
        [107, "IssueTrackerBindings"],
        [108, "ActiveShellIndexIndexes"],
        [109, "BackgroundRecoveryIndexes"],
        [110, "TurnStartReadIndexes"],
        [111, "DelegatedTaskReadIndexes"],
        [112, "ThreadItemCounts"],
        [113, "IssueTrackerAdditionalScopes"],
        [114, "ProjectionProjectsTrackedFolders"],
        [115, "TaskFolders"],
        [116, "WorktreePathKeyIndex"],
        [117, "DeferredSlashCommandIndex"],
        [118, "AgentFeedback"],
        [119, "IssueTrackerAccounts"],
        [120, "Workflows"],
        [121, "SupersededRunAttemptIndex"],
        [122, "LayoutCommandApprovals"],
        [123, "WorkflowSkippedRuns"],
        [124, "WorkflowRunIndexes"],
        [125, "WorkflowRunTags"],
        [126, "ForkHistoryMembership"],
        [127, "WorkflowMailSender"],
        [128, "WorkflowPools"],
        [129, "WorkflowRunSubject"],
      ]);
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_v2_legacy_imports`, imports);
      const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        history.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT created_at FROM effect_sql_migrations WHERE migration_id = 59`,
        [{ created_at: "2026-09-15 00:00:00" }],
      );
      yield* sql`
        INSERT INTO pull_request_files_viewed
          (provider, host, repository, number, viewer, path, revision, viewed_at)
        VALUES ('github', 'github.com', 'owner/repo', 1, 'viewer', 'file.ts', 'revision', '2026-09-17')
      `;
      assert.strictEqual((yield* sql`SELECT * FROM pull_request_files_viewed`).length, 1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([false, true])(
    "upgrades preview migration 57 with index cleanup %s",
    (withIndexes) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 55 });
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({
            "56_PullRequestFilesViewed": PullRequestFilesViewed,
            "57_OrchestrationV2": OrchestrationV2,
            ...(withIndexes
              ? { "58_RemoveRedundantProjectionIndexes": RemoveRedundantProjectionIndexes }
              : {}),
          }),
        });
        yield* runMigrations();
        assert.deepStrictEqual(yield* runMigrations(), []);
        const history = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
        assert.deepStrictEqual(
          history.map((row) => [row.migration_id, row.name] as const),
          migrationManifest,
        );
        const columns = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(projection_threads)`;
        assert.ok(columns.some((column) => column.name === "auto_settle_disabled_at"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rolls back schema and ledger together on failure and can retry", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      yield* sql`
        CREATE TRIGGER fail_preview_upgrade BEFORE INSERT ON effect_sql_migrations
        WHEN NEW.name = 'PullRequestFilesViewed'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END
      `;
      assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 56`,
        [{ migration_id: 56, name: "OrchestrationV2" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'pull_request_files_viewed'`,
        [],
      );
      assert.strictEqual((yield* sql`SELECT * FROM orchestration_v2_legacy_imports`).length, 1);
      yield* sql`DROP TRIGGER fail_preview_upgrade`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [56, "PullRequestFilesViewed"],
        [57, "ProjectionThreadsAutoSettleDisabledAt"],
        [58, "Ideas"],
        [60, "RemoveRedundantProjectionIndexes"],
        [61, "ScheduledTaskWebhooks"],
        [62, "WebhookRelayDeliveries"],
        [63, "McpAppModelContext"],
        [64, "ThreadSnapshotWindowIndexes"],
        [65, "PullRequestReviewGuides"],
        [66, "ThreadFailureLookupIndex"],
        [67, "HarnessActivityViews"],
        [68, "ProjectBriefs"],
        [69, "ProjectBriefDispatches"],
        [70, "ProjectBriefArchives"],
        [71, "ProjectOverviews"],
        [72, "ProjectNextStepDismissals"],
        [73, "DropUnusedV1Projections"],
        [74, "CanonicalizeThreadPullRequestLinks"],
        [75, "CodexUsageNativeTurnIndex"],
        [76, "RepairClientSettlementTimestamps"],
        [77, "WebhookDedupe"],
        [78, "ShellStopRequestIndex"],
        [79, "ThreadMessageSearch"],
        [80, "PeerLinks"],
        [81, "PeerLinkFence"],
        [82, "WaitingLinkRequestIndex"],
        [83, "ActiveTurnItemIndexes"],
        [84, "ExcludeAttachmentPlaceholdersFromSearch"],
        [85, "SubagentDeliveryState"],
        [86, "ProjectionProjectsPinArchive"],
        [87, "RepairBooleanSettledOverride"],
        [88, "DropOrchestrationEventCorrelationIndex"],
        [89, "DelegatedRecoveryIndexes"],
        [90, "ScheduledTaskThreadMode"],
        [91, "ProjectionMessageSearchText"],
        [92, "TurnItemConversationIndex"],
        [93, "CommandReadIndexes"],
        [94, "LastExecutedRunIndex"],
        [95, "TurnItemCounts"],
        [96, "QueuedTurnInputIndex"],
        [97, "ProjectionProjectsCustomTitle"],
        [98, "TurnItemTypeStatusIndex"],
        [99, "ShellThreadReadIndexes"],
        [100, "AuthConnectDevices"],
        [101, "AuthConnectDeniedRequests"],
        [102, "QueuedTurnInputIndexJsonValid"],
        [103, "ProviderTurnAttemptIndex"],
        [104, "TurnItemMessageOrdinalIndex"],
        [105, "TurnItemInlineWorkOutput"],
        [106, "RepairStaleTitleRegeneration"],
        [107, "IssueTrackerBindings"],
        [108, "ActiveShellIndexIndexes"],
        [109, "BackgroundRecoveryIndexes"],
        [110, "TurnStartReadIndexes"],
        [111, "DelegatedTaskReadIndexes"],
        [112, "ThreadItemCounts"],
        [113, "IssueTrackerAdditionalScopes"],
        [114, "ProjectionProjectsTrackedFolders"],
        [115, "TaskFolders"],
        [116, "WorktreePathKeyIndex"],
        [117, "DeferredSlashCommandIndex"],
        [118, "AgentFeedback"],
        [119, "IssueTrackerAccounts"],
        [120, "Workflows"],
        [121, "SupersededRunAttemptIndex"],
        [122, "LayoutCommandApprovals"],
        [123, "WorkflowSkippedRuns"],
        [124, "WorkflowRunIndexes"],
        [125, "WorkflowRunTags"],
        [126, "ForkHistoryMembership"],
        [127, "WorkflowMailSender"],
        [128, "WorkflowPools"],
        [129, "WorkflowRunSubject"],
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses unexpected later migrations without modifying their history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (57, 'UnknownFork')`;
      const history = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        history,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
