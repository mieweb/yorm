# @yorm/drizzle

Drizzle-backed persistence adapters for YORM (PLAN.md Milestone 4): a
`DocumentStore` + `ProjectionStore` on SQLite, plus the **adapter conformance
suite** that every future backend (M9: PGlite, Postgres, MariaDB, MongoDB)
must pass.

```mermaid
graph LR
  Core["@yorm/core<br/>ProjectionPlan"] --> ProjectionStoreImpl["drizzleProjectionStore"]
  Core --> DocumentStoreImpl["drizzleDocumentStore"]
  ProjectionStoreImpl --> Sqlite[("SQLite<br/>better-sqlite3")]
  DocumentStoreImpl --> Sqlite
  Conformance["adapterConformanceTests"] -. "verifies any adapter" .-> ProjectionStoreImpl
  Conformance -.-> DocumentStoreImpl

  classDef pkg fill:#e8f0fe,stroke:#4285f4;
  classDef db fill:#fef7e0,stroke:#f9ab00;
  class Core,ProjectionStoreImpl,DocumentStoreImpl,Conformance pkg;
  class Sqlite db;
```

## Layout

| Module                  | Contents                                                                   |
| ----------------------- | -------------------------------------------------------------------------- |
| `src/schema.ts`         | Drizzle sqlite-core definitions of the `yorm_*` system tables              |
| `src/document-store/`   | `drizzleDocumentStore(db)` — snapshots + update log                        |
| `src/projection-store/` | `drizzleProjectionStore(db, options?)` — transactional plan application    |
| `src/conformance.ts`    | Reusable adapter conformance suite (framework-agnostic, vitest-compatible) |
| `src/sqlite.ts`         | `createSqliteAdapter`, `YORM_SQLITE_DDL`, `resolveBackend` (`YORM_DB`)     |

## Quick start (SQLite)

```ts
import { createSqliteAdapter } from "@yorm/drizzle";

const adapter = createSqliteAdapter({ file: "yorm.db" }); // default ":memory:"
adapter.migrate(); // CREATE TABLE IF NOT EXISTS yorm_document / yorm_update / yorm_projection_state

await adapter.documents.saveSnapshot(doc);
await adapter.projections.applyPlan(plan); // all operations + checkpoint in ONE transaction
adapter.close();
```

## Stores

### `drizzleDocumentStore(db)`

Implements the core `DocumentStore` contract on `yorm_document` /
`yorm_update`: snapshot upsert (`createdAt` preserved on replace), append-only
update log, `listUpdates` ordered by version with `sinceVersion` filtering,
and `listDocuments` for replay.

Updates require `documentType` and `documentId`. Legacy rows with a NULL
`document_type` are retained but excluded from typed history. Backfill them
only when an authoritative source identifies their type; IDs can be shared.

Checkpoint lookups use `getState(documentType, documentId, mappingName, mappingVersion?)`.
Before upgrading an existing schema, stop writers and back up the database.
Legacy checkpoints are assigned a type only when exactly one stored document
has that ID. If an ID is missing or shared, the upgrade stops without deleting
the checkpoint: assign its type using an authoritative source before retrying.
Projection destination keys must also distinguish types if mappings for
multiple types write to the same table.

### `drizzleProjectionStore(db, options?)`

Implements the core `ProjectionStore` contract:

- **`applyPlan(plan)`** runs every upsert and reconcile plus the checkpoint
  advance in one synchronous better-sqlite3 transaction — a partially applied
  plan is never observable.
- **Upserts** are `INSERT … ON CONFLICT (key columns) DO UPDATE SET` limited
  to the plan's `ownedColumns` — unowned columns are never touched (column
  ownership). Projection tables must therefore cover the mapping's key
  columns with a `PRIMARY KEY` or `UNIQUE` constraint.
- **Reconciles** are scoped deletes: `DELETE … WHERE <scope> AND (key…) NOT IN
(VALUES …)`; with zero `keepKeys` the whole scope is cleared (never an
  unconstrained delete).
- **Raw-SQL with validated identifiers** is the core mechanism: application
  projection tables are dynamic and user-owned, so table and column names are
  validated against `/^[A-Za-z_][A-Za-z0-9_]*$/` (anything else throws — SQL
  injection guard) and all values are bound as placeholders (booleans become
  `0`/`1`). Optionally register Drizzle table objects via
  `options.tables[tableName] = { table }` to resolve trusted table names from
  the table object instead.
- **`recordFailure(checkpoint, error)`** upserts the state row with
  `status: "error"` without touching projection tables; a later successful
  `applyPlan` recovers it to `ok`.
- **`listFailures()`** (core's optional `ProjectionStore` member) returns every
  state row with `status: "error"` — the quarantine set that
  `retryFailedProjections` in `@yorm/yjs` re-runs.

### MySQL projection definitions

Before applying plans, hosts must ensure destination tables use InnoDB and
preserve exact document identity in both unique keys and reconcile scopes.
Use `VARBINARY(764)` for UTF-8 document keys (as in the system tables) or a
binary, NO PAD collation. `utf8mb4_bin` ignores trailing spaces. Only the
plan's full logical key may trigger a unique-key conflict: a second unique
constraint can redirect a child upsert even within the same document.
Use exact keys for child IDs too. `migrate()` upgrades YORM tables only;
it does not inspect or alter host tables.

JSON `one` targets require `$documentId` as their sole key. For SQLite
upgrades, drop reporting views referencing `yorm_projection_state` before
calling `migrate()` and recreate them afterward. Do the same for custom indexes
and triggers; the migration stops rather than silently dropping them. Migrate inbound foreign keys
to the new revision-aware key before restoring those constraints. The rebuild
refuses inbound references instead of risking cascading deletes.

`YORM_MYSQL_DDL` and `createMysqlAdapter().migrate()` include `yorm_projection` (MySQL JSON with an InnoDB primary key of `(mapping_name, mapping_version)`). It is separate from `yorm_projection_state`, which still tracks runtime progress.

```ts
import { compileProjectionDefinition } from "@yorm/core";
import { drizzleMysqlProjectionDefinitionStore } from "@yorm/drizzle";

await db.transaction(async (tx) => {
  const definitions = drizzleMysqlProjectionDefinitionStore(tx, policy);
  await definitions.insert({ name: "invoice.report", version: 1 }, definition);
  // Persist the host publication pointer using this same transaction.
});

const definitions = drizzleMysqlProjectionDefinitionStore(db, policy);
const identity = { name: "invoice.report", version: 1 };
const definitionV1 = await definitions.load(identity); // null if absent
const mapping = definitionV1 && compileProjectionDefinition(identity, definitionV1, policy);
```

The store validates on both insert and load. It performs a plain insert (duplicates reject, including identical payloads) and exposes no update or delete API. A changed definition needs a new version. The factory accepts a MySQL Drizzle database or transaction and does not manage transactions itself. Migrate before using the store, not inside a publication transaction. Hosts must authorize callers, pick the tenant connection, and keep the system table out of generic write APIs. Existing code-based mappings are unchanged.

## Adapter conformance suite (for M9 backends)

The suite ships **in the package** and takes the test API by injection, so it
has no dependency on any test framework. A new backend only implements an
`AdapterFactory` and registers the suite:

```ts
// packages/drizzle/test/my-backend.test.ts
import { beforeEach, describe, expect, it } from "vitest";
import { adapterConformanceTests, type AdapterFactory } from "@yorm/drizzle";

const factory: AdapterFactory = {
  name: "my-backend",
  async create() {
    // connect, migrate the yorm_* tables, and return:
    return {
      documents, // DocumentStore
      projections, // ProjectionStore
      queryRows: async (table) => /* SELECT * FROM table */,
      setup: async (statements) => /* execute sample-table DDL / seeds */,
      close: async () => /* disconnect */,
    };
  },
};

adapterConformanceTests(factory, { describe, it, expect, beforeEach });
```

Every test creates a fresh adapter via `factory.create()`, runs
`CONFORMANCE_SAMPLE_DDL` through `setup(...)`, and closes it — adapters never
share state. Coverage: snapshot round-trip (bytes equal), missing-doc `null`,
snapshot upsert, update ordering + `sinceVersion`, `listDocuments`, plan
application + idempotent replay, column ownership, reconciliation deletes,
zero-keepKeys scope clearing, checkpoint advance, failure recording, and
transactionality (a failing operation leaves no partial rows and no
checkpoint).

## Backend selection (`YORM_DB`)

```ts
import { resolveBackend } from "@yorm/drizzle";

const backend = resolveBackend(process.env.YORM_DB); // "sqlite"
```

Only `"sqlite"` is wired up in the vertical slice; `pglite`, `postgres`,
`mariadb`, and `mongodb` throw a "planned in Milestone 9" error, and anything
else throws with the supported list. Example code can switch on the resolved
name so M9 backends slot in without touching it.
