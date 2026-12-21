/**
 * SQLite wire-up — the default backend for the vertical slice (PLAN M4b).
 *
 * `createSqliteAdapter` bundles a better-sqlite3 connection, both stores, and
 * a `migrate()` that creates the `yorm_*` system tables. `resolveBackend`
 * implements the `YORM_DB` plumbing so M9 backends slot in without touching
 * example code.
 */
import { createRequire } from "node:module";
import type Database from "better-sqlite3";
import type { BetterSQLite3Database, drizzle as sqliteDrizzle } from "drizzle-orm/better-sqlite3";
import type { DocumentStore, ProjectionStore } from "@yorm/core";
import { drizzleDocumentStore } from "./document-store/index.js";
import { drizzleProjectionStore } from "./projection-store/index.js";
import type { DrizzleProjectionStoreOptions } from "./projection-store/index.js";

/** DDL for the YORM system tables (idempotent; exported for reuse in tests and tooling). */
export const YORM_SQLITE_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS yorm_document (
    document_id TEXT NOT NULL,
    document_type TEXT NOT NULL,
    encoded_state BLOB NOT NULL,
    document_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (document_type, document_id)
  )`,
  `CREATE TABLE IF NOT EXISTS yorm_update (
    update_id INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id TEXT NOT NULL,
    document_type TEXT,
    document_version INTEGER NOT NULL,
    encoded_update BLOB NOT NULL,
    actor TEXT,
    origin TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS yorm_projection_state (
    document_id TEXT NOT NULL,
    mapping_name TEXT NOT NULL,
    mapping_version INTEGER NOT NULL,
    source_document_version INTEGER NOT NULL,
    source_hash TEXT,
    status TEXT NOT NULL,
    result_json TEXT,
    projected_at INTEGER NOT NULL,
    error TEXT,
    PRIMARY KEY (document_id, mapping_name, mapping_version)
  )`,
  `CREATE TABLE IF NOT EXISTS yorm_projection_generation (
    scope_name TEXT NOT NULL,
    mapping_name TEXT NOT NULL,
    mapping_version INTEGER NOT NULL,
    status TEXT NOT NULL,
    state_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope_name, mapping_name, mapping_version)
  )`,
];

export interface SqliteAdapterOptions {
  /** Database file path. Defaults to `":memory:"`. */
  file?: string;
  /** Forwarded to {@link drizzleProjectionStore}. */
  projections?: DrizzleProjectionStoreOptions;
}

export interface SqliteAdapter {
  db: BetterSQLite3Database;
  documents: DocumentStore;
  projections: ProjectionStore;
  /** Creates the `yorm_*` system tables (CREATE TABLE IF NOT EXISTS). */
  migrate(): void;
  close(): void;
}

function upgradeSqliteProjectionState(sqlite: Database.Database): void {
  sqlite.transaction(() => rebuildProjectionStateIfNeeded(sqlite)).immediate();
}

function rebuildProjectionStateIfNeeded(sqlite: Database.Database): void {
  const columns = sqlite.pragma("table_info(yorm_projection_state)") as Array<{
    name: string;
    pk: number;
  }>;
  const names = new Set(columns.map(column => column.name));
  const generationKeyed = columns
    .filter(column => column.pk > 0)
    .sort((left, right) => left.pk - right.pk)
    .map(column => column.name)
    .join(",");
  if (names.has("source_hash") && names.has("result_json") &&
      generationKeyed === "document_id,mapping_name,mapping_version") return;
  const sourceHash = names.has("source_hash") ? "source_hash" : "NULL";
  const resultJson = names.has("result_json") ? "result_json" : "NULL";
    const attached = sqlite.prepare(`
      SELECT name FROM sqlite_schema WHERE tbl_name = 'yorm_projection_state' COLLATE NOCASE
        AND type IN ('index', 'trigger') AND sql IS NOT NULL LIMIT 1
    `).pluck().get();
    if (attached) {
      throw new Error(`Migrate index or trigger ${attached} before rebuilding checkpoints`);
    }
    const reference = sqlite.prepare(`
      SELECT t.name FROM sqlite_schema AS t, pragma_foreign_key_list(t.name) AS fk
      WHERE t.type = 'table' AND fk."table" = 'yorm_projection_state' COLLATE NOCASE
      LIMIT 1
    `).pluck().get();
    if (reference) {
      throw new Error(`Migrate the foreign key from ${reference} to yorm_projection_state before rebuilding checkpoints`);
    }
    sqlite.exec(`
    CREATE TABLE yorm_projection_state_new (
      document_id TEXT NOT NULL,
      mapping_name TEXT NOT NULL,
      mapping_version INTEGER NOT NULL,
      source_document_version INTEGER NOT NULL,
      source_hash TEXT,
      status TEXT NOT NULL,
      result_json TEXT,
      projected_at INTEGER NOT NULL,
      error TEXT,
      PRIMARY KEY (document_id, mapping_name, mapping_version)
    );
    INSERT INTO yorm_projection_state_new (
      document_id, mapping_name, mapping_version, source_document_version,
      source_hash, status, result_json, projected_at, error
    )
    SELECT document_id, mapping_name, mapping_version, source_document_version,
           ${sourceHash}, status, ${resultJson}, projected_at, error
    FROM yorm_projection_state;
    DROP TABLE yorm_projection_state;
    ALTER TABLE yorm_projection_state_new RENAME TO yorm_projection_state;
  `);
}

/** Creates a ready-to-use SQLite adapter (call `migrate()` before first use). */
export function createSqliteAdapter(options?: SqliteAdapterOptions): SqliteAdapter {
  const require = createRequire(import.meta.url);
  const Driver: typeof Database = require("better-sqlite3");
  const { drizzle }: { drizzle: typeof sqliteDrizzle } = require("drizzle-orm/better-sqlite3");
  const sqlite = new Driver(options?.file ?? ":memory:");
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  const db = drizzle(sqlite);
  return {
    db,
    documents: drizzleDocumentStore(db),
    projections: drizzleProjectionStore(db, options?.projections),
    migrate() {
      for (const ddl of YORM_SQLITE_DDL) sqlite.exec(ddl);
      upgradeSqliteProjectionState(sqlite);
    },
    close() {
      sqlite.close();
    },
  };
}

const PLANNED_BACKENDS = new Set(["pglite", "postgres", "mongodb"]);

/**
 * Resolves the `YORM_DB` environment value to a backend name.
 * `"sqlite"` (vertical slice) and `"mysql"` (M9) are wired up; the remaining
 * M9 backends throw a helpful error until they land.
 */
export function resolveBackend(env?: string): "sqlite" | "mysql" {
  const value = (env ?? "sqlite").toLowerCase();
  if (value === "sqlite") return "sqlite";
  if (value === "mysql" || value === "mariadb") return "mysql";
  if (PLANNED_BACKENDS.has(value)) {
    throw new Error(
      `YORM_DB="${value}" is planned in Milestone 9 and not yet supported; use YORM_DB=sqlite or YORM_DB=mysql`,
    );
  }
  throw new Error(
    `Unknown YORM_DB value "${value}"; supported: sqlite, mysql (pglite, postgres, mongodb planned in M9)`,
  );
}
