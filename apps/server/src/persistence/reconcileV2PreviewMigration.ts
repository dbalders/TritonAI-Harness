import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import AutoSettleDisabledAt from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";
import Ideas from "./Migrations/058_Ideas.ts";

type MigrationRow = { readonly id: number; readonly name: string };

// Earlier Harness V2 candidates used 56, then 57. Preserve their schema and
// import progress while keeping the released Harness migration identities.
function v2PreviewId(history: ReadonlyArray<MigrationRow>): number | "invalid" | undefined {
  const legacy = history.find((row) => row.name === "OrchestrationV2" && row.id < 59);
  if (!legacy) return undefined;
  const valid =
    (legacy.id === 56 || legacy.id === 57) &&
    history.some(
      (row) => row.id === 33 && row.name === "BackfillProjectionThreadSessionInstanceId",
    ) &&
    history
      .filter((row) => row.id >= 56)
      .every(
        (row) =>
          row === legacy ||
          (legacy.id === 57 &&
            ((row.id === 56 && row.name === "PullRequestFilesViewed") ||
              (row.id === 58 && row.name === "RemoveRedundantProjectionIndexes"))),
      );
  return valid ? legacy.id : "invalid";
}

/** The history as startup's preview reconciliation leaves it, or null when startup rejects it. */
export function reconciledV2PreviewHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> | null {
  const previewId = v2PreviewId(history);
  if (previewId === undefined) return history;
  if (previewId === "invalid") return null;
  return [
    ...history.filter((row) => row.id < 56),
    { id: 56, name: "PullRequestFilesViewed" },
    { id: 57, name: "ProjectionThreadsAutoSettleDisabledAt" },
    { id: 58, name: "Ideas" },
    { id: 59, name: "OrchestrationV2" },
    ...(history.some((row) => row.id === 58 && row.name === "RemoveRedundantProjectionIndexes")
      ? [{ id: 60, name: "RemoveRedundantProjectionIndexes" }]
      : []),
  ];
}

export const reconcileV2PreviewMigration = Effect.fn("reconcileV2PreviewMigration")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
      if (tables.length === 0) return [];
      const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 33
      `;
      const previewId = v2PreviewId(
        history.map((row) => ({ id: row.migration_id, name: row.name })),
      );
      if (previewId === undefined) return [];
      if (previewId === "invalid") {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message:
            "Cannot upgrade this V2 preview: its migration history does not match a Harness preview.",
        });
      }
      const executed: Array<readonly [number, string]> = [];
      if (previewId === 56) {
        yield* PullRequestFilesViewed;
        executed.push([56, "PullRequestFilesViewed"]);
      }
      yield* AutoSettleDisabledAt;
      executed.push([57, "ProjectionThreadsAutoSettleDisabledAt"]);
      yield* Ideas;
      executed.push([58, "Ideas"]);
      // Move the later entry first to avoid a primary-key collision.
      yield* sql`UPDATE effect_sql_migrations SET migration_id = 60 WHERE migration_id = 58 AND name = 'RemoveRedundantProjectionIndexes'`;
      yield* sql`UPDATE effect_sql_migrations SET migration_id = 59 WHERE migration_id = ${previewId} AND name = 'OrchestrationV2'`;
      if (previewId === 56) {
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (56, 'PullRequestFilesViewed')`;
      }
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (57, 'ProjectionThreadsAutoSettleDisabledAt'), (58, 'Ideas')`;
      return executed;
    }),
  );
});
