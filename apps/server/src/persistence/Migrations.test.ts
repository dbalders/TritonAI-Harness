import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const POST_032_MIGRATION_IDENTITIES: Array<readonly [number, string]> = [
  [33, "BackfillProjectionThreadSessionInstanceId"],
  [34, "ProjectionThreadsSettled"],
  [35, "ProjectionThreadsSnoozed"],
  [36, "ProjectionThreadsPinned"],
  [37, "ProjectionTurnsKeysetIndex"],
  [38, "ProjectionThreadsPinOrderKey"],
  [39, "ProjectionProjectsDefaultThreadEnvMode"],
  [40, "ProjectionProjectFaviconPath"],
  [41, "ProjectionThreadTitleRegeneration"],
  [42, "AuthSessionClientConnection"],
  [43, "ProjectionThreadLinkedPullRequest"],
  [44, "ProjectionThreadsUnsettledAt"],
  [45, "ProjectionThreadGoals"],
  [46, "ProjectionThreadGoalRevisionSequence"],
  [47, "ClearAutomaticProjectModelDefaults"],
  [48, "ProjectionProjectsAutoPull"],
  [49, "RepairAutomaticSettlementTimestamps"],
  [50, "ProjectionProjectIcon"],
  [51, "ProjectionThreadBranchPullRequest"],
  [52, "ProjectionThreadsActiveOrderKey"],
  [53, "ProjectionThreadPullRequests"],
  [54, "ProjectionThreadMessageContext"],
  [55, "ProjectionThreadTitleState"],
  [56, "PullRequestFilesViewed"],
  [57, "ProjectionThreadsAutoSettleDisabledAt"],
  [58, "Ideas"],
  [59, "OrchestrationV2"],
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
  // Upstream v0.1.4-v0.1.6 migrations 70-76, appended after Harness's shipped 79.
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
  // Upstream v0.1.7-v0.1.13 migrations 82-119, appended after Harness's shipped 91.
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
];

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "migration upgrade from shipped Harness 072",
  (it) => {
    it.effect(
      "preserves dismissed suggestions and thread history while appending upstream migrations",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: 72 });
          const timestamp = "2026-10-22T12:00:00.000Z";
          yield* sql`INSERT INTO project_next_step_dismissals (project_id, step_id, title, kind, created_at) VALUES ('project-upgrade', 'dismissed-step', 'Keep this dismissed', 'done', ${timestamp})`;
          const payload = JSON.stringify({
            title: "Preserved conversation",
            messages: ["Keep the history"],
          });
          yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json) VALUES ('thread-upgrade', 'project-upgrade', 'Preserved conversation', 'codex', 'full-access', 'default', ${timestamp}, ${timestamp}, ${payload})`;

          assert.deepStrictEqual(
            yield* runMigrations(),
            POST_032_MIGRATION_IDENTITIES.filter(([id]) => id > 72),
          );
          assert.deepStrictEqual(
            yield* sql`SELECT step_id, title, kind FROM project_next_step_dismissals WHERE project_id = 'project-upgrade'`,
            [{ step_id: "dismissed-step", title: "Keep this dismissed", kind: "done" }],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = 'thread-upgrade'`,
            [{ payload_json: payload }],
          );
          assert.deepStrictEqual(yield* runMigrations(), []);
        }),
    );
  },
);

it("keeps the migration registry unique and preserves shipped downstream identities", () => {
  const identities = migrationManifest.map(([id, name]) => [id, name] as const);
  const ids = identities.map(([id]) => id);

  assert.deepStrictEqual(
    ids,
    [...ids].sort((left, right) => left - right),
  );
  assert.strictEqual(new Set(ids).size, ids.length);
  assert.deepStrictEqual(identities.slice(32), POST_032_MIGRATION_IDENTITIES);
});

it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })))(
  "clean migration install",
  (it) => {
    it.effect("executes every registered import under its declared identity", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* runMigrations();

        const recorded = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`
        SELECT migration_id, name
        FROM effect_sql_migrations
        ORDER BY migration_id
      `;

        assert.deepStrictEqual(
          recorded.map(({ migration_id, name }) => [migration_id, name]),
          migrationManifest.map(([id, name]) => [id, name]),
        );
        assert.deepStrictEqual(
          recorded
            .filter(({ migration_id }) => migration_id >= 33)
            .map(({ migration_id, name }) => [migration_id, name] as const),
          POST_032_MIGRATION_IDENTITIES,
        );

        const columns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(projection_threads)
      `;
        assert.deepStrictEqual(
          columns
            .map(({ name }) => name)
            .filter((name) =>
              [
                "settled_override",
                "settled_at",
                "snoozed_until",
                "snoozed_at",
                "unsettled_at",
              ].includes(name),
            ),
          ["settled_override", "settled_at", "snoozed_until", "snoozed_at", "unsettled_at"],
        );

        // A fresh install must create all follow-through stores without inventing work.
        const briefStores = yield* sql<{ readonly store: string; readonly count: number }>`
          SELECT 'briefs' AS store, COUNT(*) AS count FROM project_briefs
          UNION ALL SELECT 'requests', COUNT(*) FROM project_brief_requests
          UNION ALL SELECT 'dispatches', COUNT(*) FROM project_brief_dispatches
          UNION ALL SELECT 'archives', COUNT(*) FROM project_brief_archives
        `;
        assert.deepStrictEqual(briefStores, [
          { store: "briefs", count: 0 },
          { store: "requests", count: 0 },
          { store: "dispatches", count: 0 },
          { store: "archives", count: 0 },
        ]);
      }),
    );
  },
);

// Upgrade the database shape already shipped by Harness before appending upstream IDs.
it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "migration upgrade from shipped Harness 046",
  (it) => {
    it.effect("preserves goals, messages and project choices while backfilling pull requests", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 46 });
        const timestamp = "2026-09-22T12:00:00.000Z";
        const model = '{"instanceId":"codex","model":"managed-model"}';
        const goal =
          '{"objective":"Preserve downstream work","status":"active","tokenBudget":1000}';
        const linked =
          '{"repository":"Citizen-Developer/Harness","number":271,"url":"https://github.com/Citizen-Developer/Harness/pull/271"}';
        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at, default_model_selection_json) VALUES ('project-upgrade', 'Preserved project', '/workspace/project', '[]', ${timestamp}, ${timestamp}, ${model})`;
        yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, created_at, updated_at, goal_json, goal_revision_at, goal_revision_sequence, linked_pull_request_json) VALUES ('thread-upgrade', 'project-upgrade', 'Preserved thread', ${model}, ${timestamp}, ${timestamp}, ${goal}, ${timestamp}, 42, ${linked})`;
        yield* sql`INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at) VALUES ('message-upgrade', 'thread-upgrade', 'user', 'Keep the history', 0, ${timestamp}, ${timestamp})`;
        const applied = yield* runMigrations();
        assert.deepStrictEqual(
          applied,
          POST_032_MIGRATION_IDENTITIES.filter(([id]) => id > 46),
        );
        const threads =
          yield* sql`SELECT goal_json, goal_revision_at, goal_revision_sequence, model_selection_json, title FROM projection_threads WHERE thread_id = 'thread-upgrade'`;
        assert.deepStrictEqual(threads, [
          {
            goal_json: goal,
            goal_revision_at: timestamp,
            goal_revision_sequence: 42,
            model_selection_json: model,
            title: "Preserved thread",
          },
        ]);
        const projects =
          yield* sql`SELECT default_model_selection_json FROM projection_projects WHERE project_id = 'project-upgrade'`;
        assert.deepStrictEqual(projects, [{ default_model_selection_json: model }]);
        const messages =
          yield* sql`SELECT text, context_json FROM projection_thread_messages WHERE message_id = 'message-upgrade'`;
        assert.deepStrictEqual(messages, [{ text: "Keep the history", context_json: null }]);
        const links =
          yield* sql`SELECT repository, number, url FROM projection_thread_pull_requests WHERE thread_id = 'thread-upgrade'`;
        assert.deepStrictEqual(links, [
          {
            repository: "citizen-developer/harness",
            number: 271,
            url: "https://github.com/Citizen-Developer/Harness/pull/271",
          },
        ]);
        assert.deepStrictEqual(yield* runMigrations(), []);
      }),
    );
  },
);

it.effect("upgrades the packaged launch fixture and preserves its seeded conversation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "harness-launch-fixture-" });
      const database = path.join(temp, "statev2.sqlite");
      yield* fs.copyFile(
        path.join(
          import.meta.dirname,
          "../../../../scripts/fixtures/desktop-launch/statev2.sqlite",
        ),
        database,
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const threads = yield* sql<{ readonly title: string }>`
          SELECT json_extract(payload_json, '$.title') AS title
          FROM orchestration_v2_projection_threads
        `;
        const messages = yield* sql<{ readonly text: string }>`
          SELECT json_extract(payload_json, '$.text') AS text
          FROM orchestration_v2_projection_messages
          WHERE thread_id = 'launch-check-thread'
        `;
        assert.equal(threads.length, 2);
        assert.isTrue(threads.some((thread) => thread.title === "Release launch check"));
        assert.isTrue(
          messages.some((message) => message.text === "The release opens and shows this thread."),
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: database })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const v2Migrations = migrationManifest.filter(([id]) => id >= 59);

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations progress and resume", () => {
  it.effect("upgrades a database at exactly 58, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 58 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps,
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 91 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 94),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reapplies peer link migrations whose ledger rows are missing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 82 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN 80 AND 82`;

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id >= 80),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("v0.1.9 appended migrations", (it) => {
  it.effect("drops the unused correlation index and keeps correlation values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 58 });
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        )
        VALUES (
          'event-1', 'thread', 'thread-1', 0, 'thread.created', '2026-01-01T00:00:00.000Z',
          'command-1', NULL, 'correlation-1', 'client', '{}', '{}'
        )
      `;

      yield* runMigrations();

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'orchestration_events' AND sql IS NOT NULL
      `;
      const indexNames = indexes.map((row) => row.name);
      assert.notInclude(indexNames, "idx_orch_events_correlation_id");
      for (const kept of [
        "idx_orch_events_stream_version",
        "idx_orch_events_stream_sequence",
        "idx_orch_events_command_id",
        "idx_orchestration_events_agent_stream_sequence",
      ]) {
        assert.include(indexNames, kept);
      }
      const events = yield* sql<{ readonly correlation_id: string | null }>`
        SELECT correlation_id FROM orchestration_events WHERE event_id = 'event-1'
      `;
      assert.deepStrictEqual(events, [{ correlation_id: "correlation-1" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
