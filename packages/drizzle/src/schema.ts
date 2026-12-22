/**
 * YORM system tables (Drizzle sqlite-core definitions).
 *
 * Dialect-specific by nature; the store implementations keep their logic
 * dialect-agnostic by only depending on these table objects and on raw SQL
 * built from validated identifiers. (Outbox table deferred — PLAN Decision #3.)
 */
import { blob, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** Canonical document snapshots. One row per (type, id). */
export const yormDocument = sqliteTable(
  "yorm_document",
  {
    documentId: text("document_id").notNull(),
    documentType: text("document_type").notNull(),
    /** Encoded Yjs document state (opaque bytes). */
    encodedState: blob("encoded_state", { mode: "buffer" }).notNull(),
    documentVersion: integer("document_version").notNull(),
    /** Milliseconds since epoch. */
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.documentType, table.documentId] }),
  }),
);

/** Append-only incremental document update log. */
export const yormUpdate = sqliteTable("yorm_update", {
  updateId: integer("update_id").primaryKey({ autoIncrement: true }),
  documentId: text("document_id").notNull(),
  /** Nullable only for legacy entries with unknown document type. */
  documentType: text("document_type"),
  documentVersion: integer("document_version").notNull(),
  encodedUpdate: blob("encoded_update", { mode: "buffer" }).notNull(),
  actor: text("actor"),
  origin: text("origin").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/** Per-document, per-mapping-version projection checkpoint and JSON result. */
export const yormProjectionState = sqliteTable(
  "yorm_projection_state",
  {
    documentType: text("document_type").notNull(),
    documentId: text("document_id").notNull(),
    mappingName: text("mapping_name").notNull(),
    mappingVersion: integer("mapping_version").notNull(),
    sourceDocumentVersion: integer("source_document_version").notNull(),
    attemptedDocumentVersion: integer("attempted_document_version"),
    sourceHash: text("source_hash"),
    status: text("status", { enum: ["ok", "error"] }).notNull(),
    resultJson: text("result_json", { mode: "json" }).$type<Record<string, unknown> | null>(),
    projectedAt: integer("projected_at", { mode: "timestamp_ms" }).notNull(),
    error: text("error"),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.documentId, table.mappingName, table.mappingVersion, table.documentType] }),
  }),
);

/** Reusable generation/workflow state for a versioned projection. */
export const yormProjectionGeneration = sqliteTable(
  "yorm_projection_generation",
  {
    scopeName: text("scope_name").notNull(),
    mappingName: text("mapping_name").notNull(),
    mappingVersion: integer("mapping_version").notNull(),
    status: text("status").notNull(),
    stateJson: text("state_json", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.scopeName, table.mappingName, table.mappingVersion],
    }),
  }),
);
