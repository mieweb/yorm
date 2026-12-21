/**
 * Store contracts — the persistence interfaces the rest of YORM programs
 * against. Core defines the contracts only; adapters (e.g. `@yorm/drizzle`)
 * implement them.
 */
import type { ProjectionCheckpoint, ProjectionPlan } from "../planner/index.js";
import type { Origin } from "../provenance/index.js";

/** A persisted canonical document snapshot (encoded Yjs state). */
export interface StoredDocument {
  documentId: string;
  documentType: string;
  /** Encoded Yjs document state (opaque to core). */
  encodedState: Uint8Array;
  /** Monotonically increasing version, bumped per persisted update. */
  documentVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

/** One persisted incremental document update. */
export interface DocumentUpdate {
  documentId: string;
  documentType: string;
  /** The document version this update produced. */
  documentVersion: number;
  /** Encoded incremental Yjs update (opaque to core). */
  encodedUpdate: Uint8Array;
  /** Where the change came from. */
  origin: Origin;
  /** Optional actor (user/service) responsible for the change. */
  actor?: string;
  createdAt: Date;
}

/** Persistence for canonical documents: snapshots plus an update log. */
export interface DocumentStore {
  /** Loads the latest snapshot, or `null` if the document does not exist. */
  loadDocument(type: string, id: string): Promise<StoredDocument | null>;
  /** Persists (creates or replaces) a document snapshot. */
  saveSnapshot(doc: StoredDocument): Promise<void>;
  /** Appends one incremental update to the document's log. */
  appendUpdate(update: DocumentUpdate): Promise<void>;
  /** Lists updates for a document, optionally only those after `sinceVersion`. */
  listUpdates(type: string, id: string, sinceVersion?: number): Promise<DocumentUpdate[]>;
  /** Lists all documents of a type (for replay and migration). */
  listDocuments(type: string): Promise<Array<{ documentId: string; documentType: string }>>;
}

/** Per-document, per-mapping-version projection status and optional JSON result. */
export interface ProjectionStateRecord {
  documentType: string;
  documentId: string;
  mappingName: string;
  mappingVersion: number;
  /** Source of the retained JSON result, or the latest attempt if no result is stored. */
  sourceDocumentVersion: number;
  /** Hash of the exact source snapshot, when the caller can supply it. */
  sourceHash?: string | null;
  status: "ok" | "error";
  /** Optional JSON result for projections whose durable output is state itself. */
  resultJson?: Record<string, unknown> | null;
  projectedAt: Date;
  error?: string | null;
}

/** Applies projection plans to relational tables and tracks checkpoints. */
export interface ProjectionStore {
  /**
   * Applies every operation of the plan and advances the plan's checkpoint.
   *
   * MUST be transactional: either all upserts, reconciliation deletes, and
   * the checkpoint advance commit together, or none do. A partially applied
   * plan must never be observable.
   * A plan older than the current checkpoint for its document and mapping
   * revision must not modify the projection.
   */
  applyPlan(plan: ProjectionPlan): Promise<void>;
  /** Reads a mapping generation; omitted version selects the newest generation. */
  getState(
    documentType: string,
    documentId: string,
    mappingName: string,
    mappingVersion?: number,
  ): Promise<ProjectionStateRecord | null>;
  /** Records a failed projection attempt without touching projection tables. */
  recordFailure(checkpoint: ProjectionCheckpoint, error: string): Promise<void>;
  /**
   * OPTIONAL: lists every projection state with `status: "error"` (the
   * quarantine set that `retryFailedProjections` in `@yorm/yjs` re-runs).
   * Backwards-compatible optional member — adapters that predate it keep
   * working; helpers that need it must check for support.
   */
  listFailures?(): Promise<ProjectionStateRecord[]>;
}

/**
 * Owns live documents (e.g. active `Y.Doc` instances). Opaque to core: the
 * concrete runtime (see `@yorm/yjs`) defines what an open document is.
 */
export interface Runtime {
  openDocument(type: string, id: string): Promise<unknown>;
}
