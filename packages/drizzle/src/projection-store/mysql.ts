/**
 * `ProjectionStore` on Drizzle (mysql2 driver; MySQL 8 and MariaDB).
 *
 * The dialect-agnostic parts live in `./shared.js`; what differs here is the
 * upsert (`INSERT … ON DUPLICATE KEY UPDATE`), the reconcile row list (MySQL
 * takes a bare row-constructor list after `NOT IN`, with no `VALUES` keyword),
 * and the transaction, which is asynchronous.
 */
import type {
  ProjectionCheckpoint,
  ProjectionPlan,
  ProjectionStateRecord,
  ProjectionStore,
  ReconcileOperation,
  UpsertOperation,
} from "@yorm/core";
import type { SQL } from "drizzle-orm";
import { and, desc, eq, sql } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { yormProjectionStateMysql } from "../schema-mysql.js";
import type { DrizzleProjectionStoreOptions, ProjectionStatement } from "./shared.js";
import {
  COMMA,
  assertIdentifier,
  bindable,
  buildKeepRows,
  buildScopeCondition,
  cell,
  tableResolver,
  toStateRecord,
} from "./shared.js";

function buildUpsert(op: UpsertOperation, table: string): SQL {
  const keyColumns = Object.keys(op.key);
  const ownedColumns = op.ownedColumns.map((column) => assertIdentifier(column, "column"));
  for (const column of keyColumns) assertIdentifier(column, "column");

  const insertColumns = [...keyColumns, ...ownedColumns];
  const columnList = sql.join(
    insertColumns.map((column) => sql.identifier(column)),
    COMMA,
  );
  const valueList = sql.join(
    insertColumns.map((column) =>
      column in op.key
        ? sql`${bindable(cell(op.key, column, "key", table))}`
        : sql`${bindable(cell(op.values, column, "owned", table))}`,
    ),
    COMMA,
  );

  // `VALUES(col)` rather than MySQL 8.0.19's `AS new` row alias: MariaDB has no
  // row alias, and the deprecated function still works on every MySQL 8.
  // MySQL has no "do nothing" clause either; assigning a key column to itself is
  // the conflict-free equivalent, and unlike INSERT IGNORE it swallows no errors.
  const setList =
    ownedColumns.length === 0
      ? sql.join(
          keyColumns.map((column) => sql`${sql.identifier(column)} = ${sql.identifier(column)}`),
          COMMA,
        )
      : sql.join(
          ownedColumns.map(
            (column) => sql`${sql.identifier(column)} = values(${sql.identifier(column)})`,
          ),
          COMMA,
        );
  return sql`insert into ${sql.identifier(table)} (${columnList}) values (${valueList}) on duplicate key update ${setList}`;
}

// Numeric parameters coerce binary IDs like "01" to numbers during comparisons.
function bindKey(value: Parameters<typeof bindable>[0]): string | null {
  return value === null ? null : String(bindable(value));
}

function buildReconcile(op: ReconcileOperation, table: string): SQL {
  if (Object.keys(op.scope).length === 0) {
    throw new Error(
      `drizzleProjectionStore: reconcile for table "${table}" has an empty scope; refusing an unconstrained delete`,
    );
  }
  const scopeCondition = buildScopeCondition(op.scope, bindKey);
  if (op.keepKeys.length === 0) {
    return sql`delete from ${sql.identifier(table)} where ${scopeCondition}`;
  }

  const keyColumns = op.keyColumns.map((column) => assertIdentifier(column, "column"));
  const keyTuple = sql.join(
    keyColumns.map((column) => sql.identifier(column)),
    COMMA,
  );
  const keepRows = buildKeepRows(op.keepKeys, keyColumns, table, bindKey);
  return sql`delete from ${sql.identifier(table)} where ${scopeCondition} and (${keyTuple}) not in (${keepRows})`;
}

/**
 * Creates a {@link ProjectionStore} that applies plans to MySQL projection
 * tables and tracks checkpoints in `yorm_projection_state`.
 *
 * Requirements on projection tables: the plan's key columns must be covered by
 * a `PRIMARY KEY` or `UNIQUE` constraint — and by *only* that constraint, since
 * `ON DUPLICATE KEY UPDATE` fires on any unique-key collision.
 */
export function drizzleMysqlProjectionStore<TSchema extends Record<string, unknown>>(
  db: MySql2Database<TSchema>,
  options?: DrizzleProjectionStoreOptions,
): ProjectionStore {
  const resolveTable = tableResolver(options?.tables ?? {});
  const onCommit = options?.onCommit;
  const dialect = new MySqlDialect();

  return {
    async applyPlan(plan: ProjectionPlan): Promise<void> {
      const statements: ProjectionStatement[] = [];
      const applied = await db.transaction(async (tx) => {
        const checkpoint = plan.checkpoint;
        const values = {
          sourceDocumentVersion: checkpoint.sourceDocumentVersion,
          attemptedDocumentVersion: checkpoint.sourceDocumentVersion,
          sourceHash: checkpoint.sourceHash ?? null,
          status: "ok" as const,
          resultJson: checkpoint.resultJson ?? null,
          projectedAt: new Date(),
          error: null,
        };
        const key = and(
          eq(yormProjectionStateMysql.documentType, checkpoint.documentType),
          eq(yormProjectionStateMysql.documentId, checkpoint.documentId),
          eq(yormProjectionStateMysql.mappingName, checkpoint.mappingName),
          eq(yormProjectionStateMysql.mappingVersion, checkpoint.mappingVersion),
        );
        // Claim the row even on the first write, so concurrent plans serialize.
        const claim = tx
          .insert(yormProjectionStateMysql)
          .values({
            documentId: checkpoint.documentId,
            documentType: checkpoint.documentType,
            mappingName: checkpoint.mappingName,
            mappingVersion: checkpoint.mappingVersion,
            ...values,
          })
          .onDuplicateKeyUpdate({ set: { documentId: sql`document_id` } });
        if (onCommit) statements.push(claim.toSQL());
        await claim;
        const [existing] = await tx.select({ version: sql<number>`coalesce(attempted_document_version, source_document_version)` })
          .from(yormProjectionStateMysql).where(key).for("update");
        if (existing!.version > checkpoint.sourceDocumentVersion) return false;
        for (const op of plan.operations) {
          const table = resolveTable(op.table);
          const statement =
            op.kind === "upsert" ? buildUpsert(op, table) : buildReconcile(op, table);
          if (onCommit) statements.push(dialect.sqlToQuery(statement));
          await tx.execute(statement);
        }
        const advance = tx.update(yormProjectionStateMysql).set(values).where(key);
        if (onCommit) statements.push(advance.toSQL());
        await advance;
        return true;
      });
      if (!applied) return;
      // After the transaction, so a rollback reports no statements.
      onCommit?.({
        mapping: plan.mapping,
        documentId: plan.documentId,
        documentType: plan.documentType,
        documentVersion: plan.documentVersion,
        origin: plan.origin,
        statements,
      });
    },

    async getState(
      documentType: string,
      documentId: string,
      mappingName: string,
      mappingVersion?: number,
    ): Promise<ProjectionStateRecord | null> {
      const rows = await db
        .select()
        .from(yormProjectionStateMysql)
        .where(
          and(
            eq(yormProjectionStateMysql.documentType, documentType),
            eq(yormProjectionStateMysql.documentId, documentId),
            eq(yormProjectionStateMysql.mappingName, mappingName),
            mappingVersion === undefined
              ? undefined
              : eq(yormProjectionStateMysql.mappingVersion, mappingVersion),
          ),
        )
        .orderBy(desc(yormProjectionStateMysql.mappingVersion))
        .limit(1);
      const row = rows[0];
      return row ? toStateRecord(row) : null;
    },

    async listFailures(): Promise<ProjectionStateRecord[]> {
      const rows = await db
        .select()
        .from(yormProjectionStateMysql)
        .where(eq(yormProjectionStateMysql.status, "error"));
      return rows.map(toStateRecord);
    },

    async recordFailure(checkpoint: ProjectionCheckpoint, error: string): Promise<void> {
      const currentAttempt = sql`values(attempted_document_version) >= coalesce(attempted_document_version, source_document_version)`;
      await db
        .insert(yormProjectionStateMysql)
        .values({
          documentId: checkpoint.documentId,
          documentType: checkpoint.documentType,
          mappingName: checkpoint.mappingName,
          mappingVersion: checkpoint.mappingVersion,
          sourceDocumentVersion: checkpoint.sourceDocumentVersion,
          attemptedDocumentVersion: checkpoint.sourceDocumentVersion,
          sourceHash: checkpoint.sourceHash ?? null,
          status: "error",
          resultJson: null,
          projectedAt: new Date(),
          error,
        })
        .onDuplicateKeyUpdate({
          set: {
            sourceHash: sql`if(${currentAttempt} and result_json is null, values(source_hash), source_hash)`,
            status: sql`if(${currentAttempt}, values(status), status)`,
            projectedAt: sql`if(${currentAttempt}, values(projected_at), projected_at)`,
            error: sql`if(${currentAttempt}, values(error), error)`,
            sourceDocumentVersion: sql`if(${currentAttempt} and result_json is null, values(source_document_version), source_document_version)`,
            // MySQL evaluates assignments in order.
            attemptedDocumentVersion: sql`if(${currentAttempt}, values(attempted_document_version), attempted_document_version)`,
          },
        });
    },
  };
}
