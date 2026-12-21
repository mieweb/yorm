/**
 * The adapter conformance suite against MySQL 8.
 *
 * MySQL needs a live server, so the suite runs only when `YORM_MYSQL_URL`
 * points at one:
 *
 *   YORM_MYSQL_URL=mysql://user:pass@127.0.0.1:3306/mysql pnpm test:adapters
 *
 * The account needs CREATE/DROP DATABASE: each test gets a fresh schema
 * (`yorm_conf_<pid>_<n>`) so runs never share state.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import {
  compileProjectionDefinition,
  planProjection,
  type ProjectionDefinitionPolicy,
} from "@yorm/core";
import type { AdapterFactory } from "../src/conformance.js";
import { yormDocumentMysql } from "../src/schema-mysql.js";
import { adapterConformanceTests } from "../src/conformance.js";
import { createMysqlAdapter, upgradeProjectionState, YORM_MYSQL_DDL } from "../src/mysql.js";
import { drizzleMysqlProjectionDefinitionStore } from "../src/projection-store/definitions-mysql.js";

const url = process.env.YORM_MYSQL_URL;

/** The SQLite sample DDL retyped for MySQL: TEXT cannot carry a primary key. */
const MYSQL_SAMPLE_DDL = [
  `CREATE TABLE IF NOT EXISTS sample_root (
    document_id VARCHAR(191) PRIMARY KEY,
    full_name TEXT,
    nickname TEXT,
    note TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sample_child (
    document_id VARCHAR(191) NOT NULL,
    element_id VARCHAR(191) NOT NULL,
    property TEXT,
    value TEXT,
    PRIMARY KEY (document_id, element_id)
  )`,
];

let schemaCounter = 0;

async function createTestAdapter() {
  const schema = `yorm_conf_${process.pid}_${schemaCounter++}`;
  const admin = await mysql.createConnection(url!);
  await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
  await admin.query(`CREATE DATABASE \`${schema}\``);
  await admin.end();
  const adapter = createMysqlAdapter({ url: new URL(`/${schema}`, url!).toString() });
  const close = async () => {
    await adapter.close();
    const cleanup = await mysql.createConnection(url!);
    await cleanup.query(`DROP DATABASE IF EXISTS \`${schema}\``);
    await cleanup.end();
  };
  return { ...adapter, close };
}

const factory: AdapterFactory = {
  name: "mysql (mysql2)",
  sampleDdl: MYSQL_SAMPLE_DDL,
  async create() {
    const adapter = await createTestAdapter();
    await adapter.migrate();
    return {
      documents: adapter.documents,
      projections: adapter.projections,
      async queryRows(table: string) {
        const [rows] = await adapter.pool.query(`SELECT * FROM \`${table}\``);
        return rows as Record<string, unknown>[];
      },
      async setup(statements: string[]) {
        for (const statement of statements) await adapter.pool.query(statement);
      },
      close: adapter.close,
    };
  },
};

if (url) {
  adapterConformanceTests(factory, { describe, it, expect, beforeEach });
} else {
  describe.skip("adapter conformance: mysql (mysql2) — set YORM_MYSQL_URL to run", () => {
    it("is skipped", () => {});
  });
}

it.skipIf(!url)(
  "applies a stored JSON mapping repeatedly and clears only its document's rows",
  async () => {
    const adapter = await createTestAdapter();
    try {
      await adapter.migrate();
      await adapter.pool.query(
        "create table summary (id varchar(32) primary key, values_json json)",
      );
      await adapter.pool.query(
        "create table detail (id varchar(32), item_id varchar(32), value text, primary key (id, item_id))",
      );
      const identity = { name: "test.report", version: 1 };
      const policy: ProjectionDefinitionPolicy = {
        documents: {
          sample: {
            summary: {
              key: { id: "$documentId" },
              jsonColumns: { values_json: ["opened"] },
              sources: { opened: [null] },
            },
            detail: {
              key: { id: "$documentId", item_id: "id" },
              columns: ["value"],
              rows: { from: "items", sources: { value: [null] } },
            },
          },
        },
      };
      const definition = {
        documentType: "sample",
        projections: [
          {
            kind: "one",
            table: "summary",
            key: { id: "$documentId" },
            jsonColumn: "values_json",
            fields: { opened: { from: "opened", type: "DATE" } },
          },
          {
            kind: "many",
            table: "detail",
            key: { id: "$documentId", item_id: "id" },
            rows: { from: "items" },
            fields: { value: { from: "value", type: "TEXT" } },
          },
        ],
      };
      await adapter.db.transaction(async (tx) => {
        await drizzleMysqlProjectionDefinitionStore(tx, policy).insert(identity, definition);
      });
      const store = drizzleMysqlProjectionDefinitionStore(adapter.db, policy);
      await expect(store.insert(identity, definition)).rejects.toThrow();
      const mapping = compileProjectionDefinition(identity, await store.load(identity), policy);
      const object = {
        opened: "2026-01-05",
        items: [
          { id: "a", value: "A" },
          { id: "b", value: "B" },
        ],
      };
      const apply = (documentId: string, documentVersion: number, object: unknown) =>
        adapter.projections.applyPlan(
          planProjection(mapping, { documentId, documentVersion, object, origin: "replay" }),
        );
      await apply("case1", 1, object);
      await apply("case2", 1, object);
      await apply("case1", 1, object);
      const [before] = await adapter.pool.query(
        "select id, item_id from detail order by id, item_id",
      );
      expect(before).toEqual([
        { id: "case1", item_id: "a" },
        { id: "case1", item_id: "b" },
        { id: "case2", item_id: "a" },
        { id: "case2", item_id: "b" },
      ]);
      await apply("case1", 2, { opened: null, items: [] });
      const [remaining] = await adapter.pool.query(
        "select id, item_id from detail order by id, item_id",
      );
      const [summaries] = await adapter.pool.query<
        (mysql.RowDataPacket & { id: string; value: string })[]
      >("select id, cast(values_json as char) as value from summary order by id");
      expect(remaining).toEqual([
        { id: "case2", item_id: "a" },
        { id: "case2", item_id: "b" },
      ]);
      expect(summaries.map(({ id, value }) => ({ id, value: JSON.parse(value) }))).toEqual([
        { id: "case1", value: { opened: null } },
        { id: "case2", value: { opened: "2026-01-05" } },
      ]);
    } finally {
      await adapter.close();
    }
  },
);

it.skipIf(!url)("keeps Unicode checkpoint names and trailing spaces distinct", async () => {
  const adapter = await createTestAdapter();
  try {
    await adapter.migrate();
    const mappingName = "rapports.médical";
    for (const documentId of ["case1", "case1 "]) {
      await adapter.projections.recordFailure({
        documentId, documentType: "sample", mappingName, mappingVersion: 1, sourceDocumentVersion: 1,
      }, documentId);
    }
    await adapter.migrate();
    const failures = await adapter.projections.listFailures!();
    expect(failures.map((row) => row.documentId).sort()).toEqual(["case1", "case1 "]);
    expect(failures.every((row) => row.mappingName === mappingName)).toBe(true);
  } finally {
    await adapter.close();
  }
});

it.skipIf(!url)("preserves legacy checkpoints and refuses ambiguous type assignments", async () => {
  const adapter = await createTestAdapter();
  try {
    await adapter.migrate();
    await adapter.pool.query(`ALTER TABLE yorm_projection_state
      DROP PRIMARY KEY, DROP COLUMN document_type,
      ADD PRIMARY KEY (document_id, mapping_name, mapping_version)`);
    await adapter.pool.query(`INSERT INTO yorm_projection_state
      (document_id, mapping_name, mapping_version, source_document_version, status, result_json, projected_at)
      VALUES ('shared', 'report', 1, 2, 'ok', '{"count":3}', NOW(3))`);
    for (const documentType of ["Contact", "Other"]) {
      await adapter.documents.saveSnapshot({
        documentType, documentId: "shared", documentVersion: 2,
        encodedState: new Uint8Array(), createdAt: new Date(), updatedAt: new Date(),
      });
    }
    await expect(adapter.migrate()).rejects.toThrow(/ambiguous/);
    await adapter.pool.query("DELETE FROM yorm_document WHERE document_type = 'Other'");
    await adapter.migrate();
    expect(await adapter.projections.getState("Contact", "shared", "report", 1))
      .toMatchObject({ resultJson: { count: 3 }, sourceDocumentVersion: 2 });
  } finally {
    await adapter.close();
  }
});

describe("YORM_MYSQL_DDL", () => {
  it("checks the byte limit before binding variable-width IDs", () => {
    const id = "é".repeat(382);
    expect(yormDocumentMysql.documentId.mapToDriverValue(id)).toEqual(Buffer.from(id));
    expect(() => yormDocumentMysql.documentId.mapToDriverValue(id + "x")).toThrow(/764/);
  });

  it("creates the reusable system tables", () => {
    expect(YORM_MYSQL_DDL).toHaveLength(5);
    expect(YORM_MYSQL_DDL.join("\n")).toMatch(
      /CREATE TABLE IF NOT EXISTS yorm_projection \([\s\S]*definition_json JSON NOT NULL,[\s\S]*PRIMARY KEY \(mapping_name, mapping_version\)/,
    );
    expect(YORM_MYSQL_DDL.join("\n")).toMatch(
      /CREATE TABLE IF NOT EXISTS yorm_projection_generation \([\s\S]*state_json JSON NOT NULL/,
    );
    expect(YORM_MYSQL_DDL.join("\n")).toContain(
      "scope_name VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin",
    );
    expect(
      YORM_MYSQL_DDL.find((sql) =>
        sql.includes("CREATE TABLE IF NOT EXISTS yorm_projection_state"),
      ),
    ).toContain("document_id VARBINARY(764)");
    expect(
      YORM_MYSQL_DDL.find((sql) =>
        sql.includes("CREATE TABLE IF NOT EXISTS yorm_projection_state"),
      ),
    ).toContain("INDEX yorm_projection_state_mapping");
    expect(
      YORM_MYSQL_DDL.find((sql) =>
        sql.includes("CREATE TABLE IF NOT EXISTS yorm_document"),
      ),
    ).toContain("document_type VARBINARY(764)");
  });

  it("uses MariaDB-compatible index inspection and sorts the primary key in JavaScript", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith("SELECT ENGINE")) return [[{ ENGINE: "InnoDB" }], []];
      if (sql.startsWith("SELECT COLUMN_NAME"))
        if (sql.includes("TABLE_NAME=?"))
          return [[
            { COLUMN_NAME: "document_id", COLUMN_TYPE: "varbinary(764)" },
            { COLUMN_NAME: "document_type", COLUMN_TYPE: "varbinary(764)" },
            { COLUMN_NAME: "mapping_name", COLUMN_TYPE: "varbinary(764)" },
          ], []];
        else
        return [
          [
            { COLUMN_NAME: "document_id", COLLATION_NAME: "utf8mb4_bin" },
            {
              COLUMN_NAME: "mapping_name",
              COLLATION_NAME: "ascii_bin",
            },
            { COLUMN_NAME: "source_hash" },
            { COLUMN_NAME: "result_json" },
            { COLUMN_NAME: "attempted_document_version" },
            { COLUMN_NAME: "document_type" },
          ],
          [],
        ];
      if (sql.startsWith("SHOW INDEX"))
        return [
          [
            { Column_name: "mapping_version", Seq_in_index: 3 },
            { Column_name: "document_type", Seq_in_index: 4 },
            { Column_name: "document_id", Seq_in_index: 1 },
            { Column_name: "mapping_name", Seq_in_index: 2 },
          ],
          [],
        ];
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    await upgradeProjectionState({ query } as never);
    expect(
      query.mock.calls.some(
        ([sql]) => sql === "SHOW INDEX FROM yorm_projection_state WHERE Key_name='PRIMARY'",
      ),
    ).toBe(true);
    expect(query.mock.calls.some(([sql]) => sql.includes("DROP PRIMARY KEY"))).toBe(false);
  });

  it("adds the generation lookup index to existing checkpoint tables", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith("SELECT ENGINE")) return [[{ ENGINE: "InnoDB" }], []];
      if (sql.startsWith("SELECT COLUMN_NAME"))
        return [[
          { COLUMN_NAME: "document_id", COLUMN_TYPE: "varbinary(764)" },
          { COLUMN_NAME: "document_type", COLUMN_TYPE: "varbinary(764)" },
          { COLUMN_NAME: "mapping_name", COLUMN_TYPE: "varbinary(764)" },
          { COLUMN_NAME: "source_hash" },
          { COLUMN_NAME: "result_json" },
        ], []];
      if (sql === "SHOW INDEX FROM yorm_projection_state WHERE Key_name='PRIMARY'")
        return [[
          { Column_name: "document_id", Seq_in_index: 1 },
          { Column_name: "mapping_name", Seq_in_index: 2 },
          { Column_name: "mapping_version", Seq_in_index: 3 },
        ], []];
      if (sql.includes("Key_name='yorm_projection_state_mapping'")) return [[], []];
      return [[], []];
    });
    await upgradeProjectionState({ query } as never);
    expect(query).toHaveBeenCalledWith(
      "ALTER TABLE yorm_projection_state ADD INDEX yorm_projection_state_mapping (mapping_name, mapping_version, document_id)",
    );
  });

  it("upgrades legacy identities and nontransactional checkpoints", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith("SELECT ENGINE")) return [[{ ENGINE: "MyISAM" }], []];
      if (sql.startsWith("SELECT COLUMN_NAME"))
        return [[
          { COLUMN_NAME: "document_id", COLLATION_NAME: "utf8mb4_general_ci" },
          { COLUMN_NAME: "document_type", COLLATION_NAME: "utf8mb4_general_ci" },
          { COLUMN_NAME: "mapping_name", COLLATION_NAME: "ascii_bin" },
          { COLUMN_NAME: "source_hash" },
          { COLUMN_NAME: "result_json" },
        ], []];
      if (sql.startsWith("SHOW INDEX"))
        return [[
          { Column_name: "document_id", Seq_in_index: 1 },
          { Column_name: "mapping_name", Seq_in_index: 2 },
          { Column_name: "mapping_version", Seq_in_index: 3 },
        ], []];
      return [[], []];
    });
    await upgradeProjectionState({ query } as never);
    expect(query).toHaveBeenCalledWith(
      "ALTER TABLE yorm_document MODIFY document_id VARBINARY(764) NOT NULL",
    );
    expect(query).toHaveBeenCalledWith(
      "ALTER TABLE yorm_projection_state MODIFY document_id VARBINARY(764) NOT NULL",
    );
    expect(query).toHaveBeenCalledWith("ALTER TABLE yorm_projection_state MODIFY mapping_name VARBINARY(764) NOT NULL");
    expect(query).toHaveBeenCalledWith("ALTER TABLE yorm_projection_state ENGINE=InnoDB");
  });
});
