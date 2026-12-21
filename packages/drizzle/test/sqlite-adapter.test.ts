/**
 * SQLite adapter tests: runs the shared adapter conformance suite against
 * `createSqliteAdapter(":memory:")`, plus `resolveBackend` plumbing tests.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { AdapterFactory } from "../src/conformance.js";
import { adapterConformanceTests } from "../src/conformance.js";
import type { ProjectionCommit } from "../src/projection-store/index.js";
import { createSqliteAdapter, resolveBackend, YORM_SQLITE_DDL } from "../src/sqlite.js";

const factory: AdapterFactory = {
  name: "sqlite (better-sqlite3, :memory:)",
  async create() {
    const adapter = createSqliteAdapter();
    adapter.migrate();
    const sqlite = adapter.db.$client;
    return {
      documents: adapter.documents,
      projections: adapter.projections,
      async queryRows(table: string) {
        return sqlite.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
      },
      async setup(statements: string[]) {
        for (const statement of statements) sqlite.exec(statement);
      },
      async close() {
        adapter.close();
      },
    };
  },
};

adapterConformanceTests(factory, { describe, it, expect, beforeEach });

describe("createSqliteAdapter", () => {
  it("migrate() is idempotent and creates the yorm_* tables", () => {
    const adapter = createSqliteAdapter();
    adapter.migrate();
    adapter.migrate();
    const tables = adapter.db.$client
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'yorm_%'`)
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name).sort()).toEqual([
      "yorm_document",
      "yorm_projection_generation",
      "yorm_projection_state",
      "yorm_update",
    ]);
    adapter.close();
  });

  it("exports the system-table DDL", () => {
    expect(YORM_SQLITE_DDL).toHaveLength(4);
    expect(YORM_SQLITE_DDL.every((ddl) => ddl.includes("CREATE TABLE IF NOT EXISTS"))).toBe(true);
    expect(YORM_SQLITE_DDL.join("\n")).toContain("yorm_projection_generation");
  });

  it("upgrades existing projection checkpoints without losing rows", () => {
    const adapter = createSqliteAdapter();
    adapter.migrate();
    const sqlite = adapter.db.$client;
    sqlite.exec(`
      DROP TABLE yorm_projection_state;
      CREATE TABLE yorm_projection_state (
        document_id TEXT NOT NULL,
        mapping_name TEXT NOT NULL,
        mapping_version INTEGER NOT NULL,
        source_document_version INTEGER NOT NULL,
        status TEXT NOT NULL,
        projected_at INTEGER NOT NULL,
        error TEXT,
        PRIMARY KEY (document_id, mapping_name)
      );
      INSERT INTO yorm_projection_state
        (document_id,mapping_name,mapping_version,source_document_version,status,projected_at)
      VALUES ('doc-1','example.mapping',2,7,'ok',1234);
      INSERT INTO yorm_document VALUES ('doc-1', 'Contact', X'', 7, 0, 0);
      CREATE VIEW reports AS SELECT * FROM yorm_projection_state;
    `);
    expect(() => adapter.migrate()).toThrow(/reports/);
    expect(sqlite.inTransaction).toBe(false);
    sqlite.exec("DROP VIEW reports");
    sqlite.exec(`
      CREATE TABLE dependent (id TEXT, mapping TEXT,
        FOREIGN KEY (id, mapping) REFERENCES yorm_projection_state(document_id, mapping_name)
        ON DELETE CASCADE);
      INSERT INTO dependent VALUES ('doc-1', 'example.mapping');
    `);
    expect(() => adapter.migrate()).toThrow(/foreign key from dependent/);
    expect(sqlite.prepare("SELECT id FROM dependent").pluck().get()).toBe("doc-1");
    sqlite.exec("DROP TABLE dependent");
    sqlite.exec("CREATE INDEX report_status ON yorm_projection_state(status)");
    expect(() => adapter.migrate()).toThrow(/report_status/);
    sqlite.exec("DROP INDEX report_status");
    sqlite.exec("CREATE TRIGGER audit_state AFTER INSERT ON yorm_projection_state BEGIN SELECT 1; END");
    expect(() => adapter.migrate()).toThrow(/audit_state/);
    sqlite.exec("DROP TRIGGER audit_state");
    sqlite.exec("ALTER TABLE yorm_projection_state ADD COLUMN audit_note TEXT");
    sqlite.exec("UPDATE yorm_projection_state SET audit_note = 'preserve me'");
    expect(() => adapter.migrate()).toThrow(/custom columns or constraints/);
    expect(sqlite.prepare("SELECT audit_note FROM yorm_projection_state").pluck().get()).toBe("preserve me");
    sqlite.exec("ALTER TABLE yorm_projection_state DROP COLUMN audit_note");
    sqlite.exec("INSERT INTO yorm_document VALUES ('doc-1', 'Other', X'', 7, 0, 0)");
    expect(() => adapter.migrate()).toThrow(/ambiguous/);
    sqlite.exec("DELETE FROM yorm_document WHERE document_type = 'Other'");
    adapter.migrate();
    expect(sqlite.prepare("SELECT * FROM yorm_projection_state").get()).toMatchObject({
      document_id: "doc-1",
      document_type: "Contact",
      mapping_name: "example.mapping",
      mapping_version: 2,
      source_document_version: 7,
      source_hash: null,
      result_json: null,
      status: "ok",
    });
    const key = sqlite.pragma("table_info(yorm_projection_state)") as Array<{ name: string; pk: number }>;
    expect(key.filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => column.name))
      .toEqual(["document_id", "mapping_name", "mapping_version", "document_type"]);
    adapter.close();
  });
});

describe("drizzleProjectionStore.listFailures", () => {
  it("lists only status-'error' states; a later successful plan clears them", async () => {
    const adapter = createSqliteAdapter();
    adapter.migrate();
    const checkpoint = {
      documentId: "c1",
      documentType: "Contact",
      mappingName: "contacts.Contact",
      mappingVersion: 1,
      sourceDocumentVersion: 3,
    };

    await adapter.projections.recordFailure(checkpoint, "kaboom");
    const failures = await adapter.projections.listFailures!();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      documentId: "c1",
      mappingName: "contacts.Contact",
      mappingVersion: 1,
      sourceDocumentVersion: 3,
      status: "error",
      error: "kaboom",
    });

    // A successful projection of the same (document, mapping) leaves quarantine.
    await adapter.projections.applyPlan({
      mapping: "contacts.Contact@1",
      documentId: "c1",
      documentType: "Contact",
      documentVersion: 4,
      origin: "replay",
      operations: [],
      checkpoint: { ...checkpoint, sourceDocumentVersion: 4, sourceHash: "committed", resultJson: { total: 42 } },
    });
    expect(await adapter.projections.listFailures!()).toEqual([]);
    await adapter.projections.recordFailure(
      { ...checkpoint, sourceDocumentVersion: 5, resultJson: { total: 99 } },
      "not committed",
    );
    expect(await adapter.projections.getState("Contact", "c1", "contacts.Contact", 1)).toMatchObject({
      status: "error",
      resultJson: { total: 42 },
      sourceDocumentVersion: 4,
      sourceHash: "committed",
    });
    adapter.close();
  });
});

describe("drizzleProjectionStore onCommit", () => {
  it("reports one commit per plan, carrying that plan's statements", async () => {
    const commits: ProjectionCommit[] = [];
    const adapter = createSqliteAdapter({ projections: { onCommit: (c) => commits.push(c) } });
    adapter.migrate();
    adapter.db.run(sql.raw(`CREATE TABLE contact (contact_id TEXT PRIMARY KEY, last TEXT)`));

    await adapter.projections.applyPlan({
      mapping: "contacts.Contact@1",
      documentId: "c1",
      documentType: "Contact",
      documentVersion: 7,
      origin: "yjs",
      operations: [
        {
          kind: "upsert",
          table: "contact",
          key: { contact_id: "c1" },
          values: { contact_id: "c1", last: "Chalmers" },
          ownedColumns: ["last"],
        },
      ],
      checkpoint: {
        documentId: "c1",
        documentType: "Contact",
        mappingName: "contacts.Contact",
        mappingVersion: 1,
        sourceDocumentVersion: 7,
      },
    });

    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({ documentId: "c1", documentVersion: 7, origin: "yjs" });
    // The upsert plus the checkpoint advance, both from the one transaction.
    expect(commits[0]!.statements).toHaveLength(2);
    expect(commits[0]!.statements[0]).toMatchObject({
      sql: expect.stringContaining(`insert into "contact"`),
      params: ["c1", "Chalmers"],
    });
    expect(commits[0]!.statements[1]?.sql).toContain("yorm_projection_state");
    adapter.close();
  });

  it("reports nothing when the transaction throws", async () => {
    const commits: ProjectionCommit[] = [];
    const adapter = createSqliteAdapter({ projections: { onCommit: (c) => commits.push(c) } });
    adapter.migrate();

    await expect(
      adapter.projections.applyPlan({
        mapping: "contacts.Contact@1",
        documentId: "c1",
        documentType: "Contact",
        documentVersion: 1,
        origin: "yjs",
        operations: [
          {
            kind: "upsert",
            table: "missing_table",
            key: { contact_id: "c1" },
            values: { contact_id: "c1" },
            ownedColumns: [],
          },
        ],
        checkpoint: {
          documentId: "c1",
          documentType: "Contact",
          mappingName: "contacts.Contact",
          mappingVersion: 1,
          sourceDocumentVersion: 1,
        },
      }),
    ).rejects.toThrow();
    expect(commits).toEqual([]);
    adapter.close();
  });
});

describe("resolveBackend", () => {
  it("defaults to sqlite", () => {
    expect(resolveBackend()).toBe("sqlite");
    expect(resolveBackend("sqlite")).toBe("sqlite");
    expect(resolveBackend("SQLite")).toBe("sqlite");
  });

  it("resolves the mysql backend, mariadb included", () => {
    expect(resolveBackend("mysql")).toBe("mysql");
    expect(resolveBackend("MariaDB")).toBe("mysql");
  });

  it("names Milestone 9 for planned backends", () => {
    for (const backend of ["pglite", "postgres", "mongodb"]) {
      expect(() => resolveBackend(backend)).toThrow(/Milestone 9/);
    }
  });

  it("rejects unknown backends with the supported list", () => {
    expect(() => resolveBackend("oracle")).toThrow(/Unknown YORM_DB value "oracle"/);
  });
});
