# YORM Architecture — what exists today

This document maps the implemented system (the SQLite vertical slice,
[PLAN.md](../PLAN.md) milestones M0–M8) against the design vision in the
[root README](../README.md). The README describes where YORM is going; this
document describes what is built, tested, and runnable right now. Per DRY,
package details live in the package READMEs — this page links rather than
restates.

## System diagram (as implemented)

```mermaid
graph TB
  subgraph Clients
    BrowserA["Browser A (editor)<br/>React + Zustand + eSheet"]
    BrowserB["Browser B (proposer)"]
    NodeClient["Node client<br/>(seed / demo scripts)"]
  end

  subgraph Transport["@yorm/server — REST + WebSocket protocol<br/>mounted by @yorm/hono, @yorm/fastify or @yorm/express"]
    HttpApi["HTTP API<br/>GET/PUT/PATCH /docs, projection-state,<br/>flush, proposals routes"]
    WsEndpoint["WS /ws/:type/:id<br/>y-protocols sync + awareness,<br/>role guard + optional pre-apply validation"]
  end

  subgraph Engine["@yorm/yjs — canonical document runtime"]
    Runtime["memoryRuntime<br/>live Y.Doc ownership, update fan-out,<br/>persist + version per update"]
    Scheduler["ProjectionScheduler<br/>every-change / on-blur / idle / explicit,<br/>maxLag safety flush"]
    Codec["jsonCodec / fhirResource codec<br/>(canonical subtree only)"]
    Proposals["proposalsApi<br/>yorm:proposals subtree,<br/>propose / accept / reject"]
    Replay["replayProjections /<br/>retryFailedProjections"]
  end

  Planner["@yorm/core — ProjectionPlanner<br/>mapping DSL, deterministic plans,<br/>provenance, store contracts"]

  subgraph Persistence["@yorm/drizzle — SQLite (better-sqlite3)"]
    DocStore["drizzleDocumentStore<br/>yorm_document + yorm_update"]
    ProjStore["drizzleProjectionStore<br/>transactional applyPlan,<br/>yorm_projection_state"]
    Tables[("contact* tables,<br/>yorm_proposal")]
  end

  Fhir["@yorm/fhir<br/>Patient codec, element identity,<br/>extension helpers"]

  BrowserA -->|y-websocket| WsEndpoint
  BrowserB -->|y-websocket + proposals REST| WsEndpoint
  NodeClient --> HttpApi
  HttpApi --> Runtime
  WsEndpoint --> Runtime
  Runtime --> Scheduler
  Scheduler --> Codec
  Scheduler --> Proposals
  Codec --> Planner
  Proposals --> Planner
  Replay --> Planner
  Runtime --> DocStore
  Planner --> ProjStore
  ProjStore --> Tables
  Replay --> DocStore
  Fhir -.->|codec + identity| Codec

  classDef pkg fill:#e8f0fe,stroke:#4285f4;
  classDef db fill:#fef7e0,stroke:#f9ab00;
  classDef client fill:#e8f5e9,stroke:#2e7d32;
  class HttpApi,WsEndpoint,Runtime,Scheduler,Codec,Proposals,Replay,Planner,DocStore,ProjStore,Fhir pkg;
  class Tables db;
  class BrowserA,BrowserB,NodeClient client;
```

Fixtures live in [fixtures/](../fixtures/README.md) (FHIR R4 Patient +
contacts examples); the two runnable examples are
[examples/fhir-patient-contacts](../examples/fhir-patient-contacts/README.md)
(lossless Contacts ⇄ FHIR Patient POC) and
[examples/patient-collab-demo](../examples/patient-collab-demo/README.md)
(two-browser collaborative editor with live SQL rows and suggestion mode).

The shared WebSocket transport supports opt-in read-only connections when
read authorization succeeds but write authorization does not. See the
[server write-mode contract](../packages/server/README.md#write-modes--the-canonical-write-guard-planmd-m7)
for sync and mutation enforcement.

Hosts can also opt into [versioned JSON projection definitions](../packages/core/README.md#json-projection-definitions).
The JSON compiler produces ordinary mappings for the same planner, and the optional
[MySQL definition store](../packages/drizzle/README.md#mysql-projection-definitions)
keeps immutable definitions separate from per-document checkpoints.

## Implemented packages

All vitest counts from the current suite (218 tests total, plus 5 Playwright
e2e specs in the collab demo).

| Package                                                                      | Public API (main entry points)                                                                                                                                                                                            | Tests        |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| [@yorm/core](../packages/core/README.md)                                     | `defineMapping`, `one`, `many`, `planProjection`, store contracts (`DocumentStore`, `ProjectionStore` incl. optional `listFailures`), `Origin` provenance                                                                 | 26           |
| [@yorm/yjs](../packages/yjs/README.md)                                       | `createYorm`, `memoryRuntime`, `jsonCodec`, `applyJsonPatchLike`, `ProjectionScheduler`, `proposalsApi`, `proposalTrackingMapping`, `defineRolePolicy`, `createPolicyLens`, `replayProjections`, `retryFailedProjections` | 74           |
| [@yorm/server](../packages/server/README.md)                                 | `createYormServer` (framework-neutral routes + `/ws` endpoint: docs CRUD, projection-state, flush, proposals, `onAuthorize`/`onAuthorizeWrite` hooks, `rolePolicies` lens rooms), `transportConformanceTests`             | via adapters |
| [@yorm/hono](../packages/hono/README.md)                                     | `createHonoYorm`, `createHonoYormWebSocket` (Hono adapter)                                                                                                                                                                | 39           |
| [@yorm/fastify](../packages/fastify/README.md)                               | `yormFastify` (Fastify plugin adapter)                                                                                                                                                                                    | 11           |
| [@yorm/express](../packages/express/README.md)                               | `createExpressYorm` (Express router + `attachWebSocket`)                                                                                                                                                                  | 11           |
| [@yorm/drizzle](../packages/drizzle/README.md)                               | `createSqliteAdapter`, `drizzleDocumentStore`, `drizzleProjectionStore`, `adapterConformanceTests`, `resolveBackend` (`YORM_DB`)                                                                                          | 20           |
| [@yorm/fhir](../packages/fhir/README.md)                                     | `fhirResource` codec, `fhirElementId`, `ensureElementIds`, extension helpers                                                                                                                                              | 27           |
| [example-fhir-patient-contacts](../examples/fhir-patient-contacts/README.md) | POC server/seed/demo, `fhir.Patient@1` mapping, contacts import codec, round-trip + replay suites                                                                                                                         | 10           |
| [patient-collab-demo](../examples/patient-collab-demo/README.md)             | Vite + React + Zustand + eSheet demo (roles, policies, proposals, live rows panel)                                                                                                                                        | 5 e2e        |

## Publishing

The eight `packages/*` are published to npm under the `@yorm` scope; both
`examples/*` packages stay `private`. Versioning is **fixed** while pre-1.0 —
one changeset bumps the entire surface to the same version — so the peer matrix
in the README's install section stays trivially correct.

```mermaid
flowchart LR
  PR["PR with a changeset<br/>(.changeset/*.md)"] --> Main["merge to main"]
  Main --> VersionPR["changesets/action opens<br/>&quot;Version Packages&quot; PR"]
  VersionPR --> MergeVersion["merge it:<br/>bumps + CHANGELOGs"]
  MergeVersion --> Release["release.yml → scripts/release.sh"]
  Release --> Npm[("npm registry<br/>@yorm/* with provenance")]
```

`scripts/release.sh` is the only sanctioned publish path and runs locally too
(`./scripts/release.sh --dry-run`): it refuses a dirty tree, deletes and
rebuilds every `packages/*/dist` (the stale-`dist` guard), runs the full `ci`
gate including `publint` and `attw`, then publishes `./packages/*` in
topological order. See [scripts/README.md](../scripts/README.md) and
[release-plan.md](../release-plan.md).

## README vision vs. current state

The root README is intentionally the long-range design document. Honest map:

| README feature                                            | Current state                                                                                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Reverse sync (outbox, `editable(...)`, DB triggers)       | **Deferred** by [PLAN Decision #3](../PLAN.md#decisions-finalized-2026-07-15); lossless thesis proven via import + forward projection |
| Queued / batch projection modes                           | **Replay implemented** (`replayProjections`); durable queue mode deferred                                                             |
| XML codec                                                 | Roadmap (JSON + FHIR JSON codecs implemented)                                                                                         |
| `@yorm/cli` (`yorm inspect/plan/verify/repair`)           | Roadmap (replay/retry available as library APIs in `@yorm/yjs`)                                                                       |
| Cloudflare Durable Objects / Redis / NATS runtimes        | Roadmap (`memoryRuntime` only; the `Runtime` contract is the seam)                                                                    |
| Multi-backend persistence (PGlite/Postgres/MariaDB/Mongo) | Planned as [PLAN.md Milestone 9](../PLAN.md#milestone-9--horizontal-additional-backends); the conformance suite is ready              |
| FHIR validation / terminology                             | Out of scope by design (README "Non-goals")                                                                                           |
| Proposed changes (suggestion mode)                        | **Implemented** (M7): intents subtree, accept/reject/stale handling, role enforcement, `yorm_proposal` tracking projection            |
| Per-role redaction & write rules (policy lens)            | **POC** (role-security branch): `defineRolePolicy`/`createPolicyLens` + `rolePolicies` WS lens rooms; HTTP routes not policy-aware    |
| Projection trigger policies                               | **Implemented** (Decision #10): see summary below                                                                                     |

## Adapter contract

The persistence contract is core's `DocumentStore` + `ProjectionStore`
([packages/core/src/stores](../packages/core/src/stores/index.ts)):

- **DocumentStore** — snapshot load/save, append-only update log
  (`listUpdates` since a version), `listDocuments` per type for replay.
- **ProjectionStore** — `applyPlan` MUST be transactional (all upserts,
  reconciliation deletes, and the checkpoint advance commit together or not
  at all) and idempotent for the same document/mapping version;
  `recordFailure` quarantines a checkpoint as `status: "error"` without
  touching projection tables; optional `listFailures()` enumerates the
  quarantine set for retry.

Semantics, table requirements (key columns need a `PRIMARY KEY`/`UNIQUE`
covering), SQL-injection guards, and the **adapter conformance suite** that
every M9 backend must pass are documented in
[packages/drizzle/README.md](../packages/drizzle/README.md) — new backends
implement an `AdapterFactory` and register `adapterConformanceTests`.

## Projection trigger policies

Yjs updates always persist immediately; only the SQL projection commit is
gated per session (PLAN Decision #10, details in
[packages/yjs/README.md](../packages/yjs/README.md)):

| Policy         | Projection runs                                  |
| -------------- | ------------------------------------------------ |
| `every-change` | after every persisted update (coalescing bursts) |
| `on-blur`      | on the client's blur signal                      |
| `idle`         | after a quiet period (default 30 s)              |
| `explicit`     | only on flush (Save button)                      |

A server-side `maxLagMs` cap force-flushes so `explicit` sessions cannot
defer projection indefinitely. Deferred state is observable via the
projection-state endpoint.

## Proposed changes (suggestion mode)

Proposals are semantic change intents in a `yorm:proposals` subtree of the
same `Y.Doc`; the codec materializes only the canonical subtree, so SQL
reflects accepted state only. Accept = one atomic Yjs transaction (apply +
mark accepted). See the
[README design section](../README.md#proposed-changes-suggestion-mode) and
the [engine documentation](../packages/yjs/README.md#proposed-changes-suggestion-mode).
