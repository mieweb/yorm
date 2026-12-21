/**
 * YORM system tables, mysql-core edition — the MySQL twin of `schema.ts`.
 *
 * Column names and semantics are identical to the SQLite schema; only the
 * types change. Binary keys fit 191 four-byte Unicode characters without
 * ignoring case or trailing spaces on MySQL or MariaDB, and `datetime(3)`
 * gives the millisecond precision the store contract round-trips (Drizzle
 * reads MySQL `DATETIME` as UTC, so timestamps survive exactly).
 */
import {
  bigint,
  customType,
  datetime,
  index,
  int,
  json,
  mysqlTable,
  primaryKey,
  text,
  varchar,
} from "drizzle-orm/mysql-core";
import type { ProjectionDefinition } from "@yorm/core";

/** mysql-core ships no blob column; encoded Yjs state needs LONGBLOB, not VARBINARY. */
const longblob = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "longblob",
});

const KEY = 191;
const identity = customType<{ data: string; driverData: Buffer }>({
  dataType: () => `varbinary(${KEY * 4})`,
  toDriver: (value) => {
    if (Buffer.byteLength(value, "utf8") > KEY * 4) {
      throw new RangeError(`MySQL identity exceeds ${KEY * 4} UTF-8 bytes`);
    }
    const bytes = Buffer.from(value, "utf8");
    if (bytes.toString("utf8") !== value) throw new TypeError("Invalid Unicode identity");
    return bytes;
  },
  fromDriver: (value) => value.toString("utf8"),
});
const asciiIdentity = customType<{ data: string }>({
  dataType: () => `varchar(${KEY}) character set ascii collate ascii_bin`,
});

/** Canonical document snapshots. One row per (type, id). */
export const yormDocumentMysql = mysqlTable(
  "yorm_document",
  {
    documentId: identity("document_id").notNull(),
    documentType: identity("document_type").notNull(),
    /** Encoded Yjs document state (opaque bytes). */
    encodedState: longblob("encoded_state").notNull(),
    documentVersion: int("document_version").notNull(),
    createdAt: datetime("created_at", { fsp: 3 }).notNull(),
    updatedAt: datetime("updated_at", { fsp: 3 }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.documentType, table.documentId] })],
);

/** Append-only update log, ordered by `document_version` per document. */
export const yormUpdateMysql = mysqlTable("yorm_update", {
  updateId: bigint("update_id", { mode: "number" }).autoincrement().primaryKey(),
  documentId: identity("document_id").notNull(),
  documentType: identity("document_type"),
  documentVersion: int("document_version").notNull(),
  encodedUpdate: longblob("encoded_update").notNull(),
  actor: varchar("actor", { length: KEY }),
  origin: varchar("origin", { length: 32 }).notNull(),
  createdAt: datetime("created_at", { fsp: 3 }).notNull(),
});

/** One projection checkpoint/result per (document, mapping version). */
export const yormProjectionStateMysql = mysqlTable(
  "yorm_projection_state",
  {
    documentType: identity("document_type").notNull(),
    documentId: identity("document_id").notNull(),
    mappingName: identity("mapping_name").notNull(),
    mappingVersion: int("mapping_version").notNull(),
    sourceDocumentVersion: int("source_document_version").notNull(),
    attemptedDocumentVersion: int("attempted_document_version"),
    sourceHash: varchar("source_hash", { length: 64 }),
    status: varchar("status", { length: 8 }).$type<"ok" | "error">().notNull(),
    resultJson: json("result_json").$type<Record<string, unknown> | null>(),
    projectedAt: datetime("projected_at", { fsp: 3 }).notNull(),
    error: text("error"),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.mappingName, table.mappingVersion, table.documentType] }),
    index("yorm_projection_state_mapping").on(table.mappingName, table.mappingVersion, table.documentId),
  ],
);

/** Immutable definitions; distinct from per-document projection checkpoints. */
export const yormProjectionMysql = mysqlTable(
  "yorm_projection",
  {
    mappingName: asciiIdentity("mapping_name").notNull(),
    mappingVersion: int("mapping_version").notNull(),
    definitionJson: json("definition_json").$type<ProjectionDefinition>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.mappingName, table.mappingVersion] })],
);

/** Reusable generation/workflow state for a versioned projection. */
export const yormProjectionGenerationMysql = mysqlTable(
  "yorm_projection_generation",
  {
    scopeName: asciiIdentity("scope_name").notNull(),
    mappingName: asciiIdentity("mapping_name").notNull(),
    mappingVersion: int("mapping_version").notNull(),
    status: varchar("status", { length: 16 }).notNull(),
    stateJson: json("state_json").$type<Record<string, unknown>>().notNull(),
    createdAt: datetime("created_at", { fsp: 3 }).notNull(),
    updatedAt: datetime("updated_at", { fsp: 3 }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeName, table.mappingName, table.mappingVersion],
    }),
  ],
);
