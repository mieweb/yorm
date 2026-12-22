# @yorm/core

The deterministic object→rows projection engine of [YORM](../../README.md). Pure functions and types — **zero runtime dependencies** (no Hono, Drizzle, or Yjs imports).

What lives here:

- **`mapping/`** — the mapping DSL: `defineMapping`, `one(...)`, `many(...)`, versioned and frozen mapping contracts.
- **`planner/`** — `planProjection(mapping, input)`: turns a materialized object into a deterministic `ProjectionPlan` of upserts and scoped reconciliation deletes, plus a checkpoint.
- **`provenance/`** — the `Origin` tag (`yjs`, `sql`, `replay`, …) carried by every plan and update.
- **`stores/`** — the `DocumentStore`, `ProjectionStore`, and `Runtime` contracts that adapters implement.

## Usage

```ts
import { defineMapping, many, one, planProjection } from "@yorm/core";

const patientMapping = defineMapping<{ id: string; active?: boolean }>({
  name: "fhir.Patient",
  version: 1,
  documentType: "Patient",
  projections: [
    one("patient", {
      key: ({ object }) => ({ id: object.id }),
      values: ({ object }) => ({ active: object.active ?? null }),
    }),
  ],
});

const plan = planProjection(patientMapping, {
  object: { id: "p1", active: true },
  documentId: "p1",
  documentVersion: 1,
  origin: "yjs",
});
// → { operations: [{ kind: "upsert", table: "patient", ... }], checkpoint: { ... } }
```

Adapters apply plans transactionally; core never performs I/O. See the root [README](../../README.md) for the full design (stable identity, column ownership, reconciliation semantics).

## JSON projection definitions

`validateProjectionDefinition(input, policy)` validates a parsed JSON object against the schema and the host policy and returns a detached `ProjectionDefinition`. `compileProjectionDefinition<T>(identity, input, policy)` performs the same validation and returns a forward-only `Mapping<T>` for `planProjection` and the existing runtime. The identity is `{ name, version }` (a case-sensitive, 1–191 character ASCII name using letters, digits, `_`, `-`, `.`, or `:`, and a positive signed 32-bit integer).

For example:

```ts
const definition = {
  documentType: "invoice",
  projections: [
    {
      kind: "one",
      table: "invoice_report",
      key: { invoice_id: "$documentId" },
      jsonColumn: "values_json",
      fields: { due_date: { from: "payment.dueDate", type: "DATE" } },
    },
  ],
};
const policy = {
  documents: {
    invoice: {
      invoice_report: {
        key: { invoice_id: "$documentId" },
        jsonColumns: { values_json: ["due_date"] },
        sources: { "payment.dueDate": [null] },
      },
    },
  },
};
const mapping = compileProjectionDefinition(
  { name: "invoice.report", version: 1 },
  definition,
  policy,
);
```

- Without `jsonColumn`, `fields` names approved SQL `columns`. With `jsonColumn`, `fields` names keys in that column's complete JSON object, serialized as a string by the planner. The host can explicitly opt into arbitrary valid keys for that column with `true`. A missing value writes SQL `NULL` or omits the JSON key; explicit `null` writes SQL `NULL` or JSON `null`. The entire JSON column is replaced, including with `{}`, so old keys cannot linger.
- Each table has one writer per definition and its logical key bindings must exactly match the host policy. One binding is always `$documentId`; other bindings read paths in the document (`one`) or item (`many`). A `many` target has an approved `rows: { from, transform? }` (and `rows.sources` in the policy for item-relative field reads). It needs at least one stable item key in addition to the document ID. Missing, null, or empty collections clear that document's row set. Use `[]` for intentionally empty results; malformed row values or invalid/duplicate keys fail planning.
- Field paths and transforms are allowed per destination and document type. Each source lists allowed transform names or `null` for a direct read. `policy.transforms` supplies pure functions that receive only the selected source value. Null and missing values bypass transforms. Keep transform behavior and the policy compatible with a published version if it must remain reproducible.
- Conversion types are `DATE` (valid `YYYY-MM-DD`, years 1000–9999), `VARCHAR(n)` (1–65535 characters), `TEXT`, `BOOLEAN`, `INT` (signed 32-bit), and `DOUBLE` (finite number). Values must already be of the appropriate type after any named transform. Types do not produce DDL or SQL expressions.

The host provides the policy, chooses the canonical document type/version, provisions matching destination keys and columns, and ensures no competing writers share those rows. This API does not grant access to data or coordinate activation, backfills, or version switching. See [MySQL definition storage](../drizzle/README.md#mysql-projection-definitions).
