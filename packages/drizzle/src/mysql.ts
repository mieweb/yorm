/**
 * MySQL wire-up — the twin of `sqlite.ts` for deployments that project into
 * MySQL 8 or MariaDB (eCase, PLAN M9).
 *
 * `createMysqlAdapter` bundles an mysql2 pool, both stores, and a `migrate()`
 * that creates the `yorm_*` system tables. Unlike SQLite's, `migrate()` and
 * `close()` are asynchronous because the driver is.
 */
import { createRequire } from "node:module";
import type { MySql2Database, drizzle as mysqlDrizzle } from "drizzle-orm/mysql2";
import type mysql from "mysql2/promise";
import type { DocumentStore, ProjectionStore } from "@yorm/core";
import { drizzleMysqlDocumentStore } from "./document-store/mysql.js";
import { drizzleMysqlProjectionStore } from "./projection-store/mysql.js";
import type { DrizzleProjectionStoreOptions } from "./projection-store/shared.js";

/** DDL for the YORM system tables (idempotent; exported for reuse in tests and tooling). */
export const YORM_MYSQL_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS yorm_document (
    document_id VARBINARY(764) NOT NULL,
    document_type VARBINARY(764) NOT NULL,
    encoded_state LONGBLOB NOT NULL,
    document_version INT NOT NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (document_type, document_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS yorm_update (
    update_id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    document_id VARBINARY(764) NOT NULL,
    document_type VARBINARY(764),
    document_version INT NOT NULL,
    encoded_update LONGBLOB NOT NULL,
    actor VARCHAR(191),
    origin VARCHAR(32) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    INDEX yorm_update_document (document_id, document_version)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS yorm_projection_state (
    document_type VARBINARY(764) NOT NULL,
    document_id VARBINARY(764) NOT NULL,
    mapping_name VARBINARY(764) NOT NULL,
    mapping_version INT NOT NULL,
    source_document_version INT NOT NULL,
    attempted_document_version INT,
    source_hash VARCHAR(64),
    status VARCHAR(8) NOT NULL,
    result_json JSON,
    projected_at DATETIME(3) NOT NULL,
    error TEXT,
    PRIMARY KEY (document_id, mapping_name, mapping_version, document_type),
    INDEX yorm_projection_state_mapping (mapping_name, mapping_version, document_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS yorm_projection (
    mapping_name VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    mapping_version INT NOT NULL,
    definition_json JSON NOT NULL,
    PRIMARY KEY (mapping_name, mapping_version)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS yorm_projection_generation (
    scope_name VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    mapping_name VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    mapping_version INT NOT NULL,
    status VARCHAR(16) NOT NULL,
    state_json JSON NOT NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (scope_name, mapping_name, mapping_version)
  ) ENGINE=InnoDB`,
];

export interface MysqlAdapterOptions {
  /** `mysql://user:pass@host:port/db`. Takes precedence over the discrete fields. */
  url?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  /** Forwarded to {@link drizzleMysqlProjectionStore}. */
  projections?: DrizzleProjectionStoreOptions;
}

export interface MysqlAdapter {
  db: MySql2Database;
  pool: mysql.Pool;
  documents: DocumentStore;
  projections: ProjectionStore;
  /** Creates the `yorm_*` system tables (CREATE TABLE IF NOT EXISTS). */
  migrate(): Promise<void>;
  close(): Promise<void>;
}

export async function upgradeProjectionState(pool: mysql.Pool): Promise<void> {
  for (const [table, columns] of [
    ["yorm_document", ["document_id", "document_type"]],
    ["yorm_update", ["document_id", "document_type"]],
    ["yorm_projection_state", ["document_id", "mapping_name", "document_type"]],
  ] as const) {
    const [tables] = await pool.query<mysql.RowDataPacket[]>(
      "SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",
      [table],
    );
    if (tables[0]?.ENGINE !== "InnoDB") {
      await pool.query(`ALTER TABLE ${table} ENGINE=InnoDB`);
    }
    const [metadata] = await pool.query<mysql.RowDataPacket[]>(
      "SELECT COLUMN_NAME, COLUMN_TYPE, CHARACTER_SET_NAME, IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",
      [table],
    );
    for (const column of columns) {
      const info = metadata.find((row) => row.COLUMN_NAME === column);
      if (info?.COLUMN_TYPE === "varbinary(764)" || (!info && column === "document_type" && table === "yorm_projection_state")) continue;
      const nullable = column === "document_type" && (table === "yorm_update" || info?.IS_NULLABLE === "YES")
        ? "NULL"
        : "NOT NULL";
      const modify = `ALTER TABLE ${table} MODIFY ${column}`;
      // VARBINARY preserves bytes, so transcode legacy non-UTF columns first.
      if (info?.CHARACTER_SET_NAME && !["utf8mb4", "ascii", "utf8mb3", "utf8"].includes(info.CHARACTER_SET_NAME)) {
        await pool.query(`${modify} VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin ${nullable}`);
      }
      await pool.query(`${modify} VARBINARY(764) ${nullable}`);
    }
  }
  const [columns] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='yorm_projection_state'",
  );
  const names = new Set(columns.map((row) => String(row.COLUMN_NAME)));
  for (const [column, ddl] of [
    ["attempted_document_version", "ALTER TABLE yorm_projection_state ADD COLUMN attempted_document_version INT NULL"],
    ["document_type", "ALTER TABLE yorm_projection_state ADD COLUMN document_type VARBINARY(764) NULL"],
    ["source_hash", "ALTER TABLE yorm_projection_state ADD COLUMN source_hash VARCHAR(64) NULL"],
    ["result_json", "ALTER TABLE yorm_projection_state ADD COLUMN result_json JSON NULL"],
  ] as const) {
    if (!names.has(column)) await pool.query(ddl);
  }
  const [keys] = await pool.query<mysql.RowDataPacket[]>(
    "SHOW INDEX FROM yorm_projection_state WHERE Key_name='PRIMARY'",
  );
  const primary = keys
    .sort((left, right) => Number(left.Seq_in_index) - Number(right.Seq_in_index))
    .map((row) => String(row.Column_name));
  if (primary.join(",") !== "document_id,mapping_name,mapping_version,document_type") {
    const [unresolved] = await pool.query<mysql.RowDataPacket[]>(`
      SELECT 1 FROM yorm_projection_state AS s
      WHERE s.document_type IS NULL AND
        (SELECT COUNT(*) FROM yorm_document AS d WHERE d.document_id = s.document_id) <> 1
      LIMIT 1
    `);
    if (unresolved.length) throw new Error("Assign document types to ambiguous or orphaned projection checkpoints before migrating");
    await pool.query(`
      UPDATE yorm_projection_state AS s JOIN yorm_document AS d ON d.document_id = s.document_id
      SET s.document_type = d.document_type WHERE s.document_type IS NULL
    `);
    await pool.query(
      "ALTER TABLE yorm_projection_state MODIFY document_type VARBINARY(764) NOT NULL, DROP PRIMARY KEY, ADD PRIMARY KEY (document_id, mapping_name, mapping_version, document_type)",
    );
  }
  const [mappingIndex] = await pool.query<mysql.RowDataPacket[]>(
    "SHOW INDEX FROM yorm_projection_state WHERE Key_name='yorm_projection_state_mapping'",
  );
  if (!mappingIndex.length) {
    await pool.query(
      "ALTER TABLE yorm_projection_state ADD INDEX yorm_projection_state_mapping (mapping_name, mapping_version, document_id)",
    );
  }
}

/** Creates a ready-to-use MySQL adapter (await `migrate()` before first use). */
export function createMysqlAdapter(options: MysqlAdapterOptions): MysqlAdapter {
  const require = createRequire(import.meta.url);
  const driver: typeof mysql = require("mysql2/promise");
  const { drizzle }: { drizzle: typeof mysqlDrizzle } = require("drizzle-orm/mysql2");
  // Dates are stored as DATETIME(3) and read back as UTC strings by Drizzle, so
  // the pool must not re-interpret them in the server's local zone.
  const connection = options.url
    ? { uri: options.url, timezone: "Z" }
    : {
        host: options.host ?? "127.0.0.1",
        port: options.port ?? 3306,
        user: options.user ?? "root",
        password: options.password ?? "",
        database: options.database ?? "yorm",
        timezone: "Z",
      };
  const pool = driver.createPool({
    ...connection,
    multipleStatements: false,
    // The server's wait_timeout kills idle connections; without these each
    // stale one fails its next query with PROTOCOL_CONNECTION_LOST before
    // the pool replaces it. Retire idles client-side first and keep the
    // survivors alive.
    idleTimeout: 60_000,
    maxIdle: 2,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
  });
  const db = drizzle(pool);
  return {
    db,
    pool,
    documents: drizzleMysqlDocumentStore(db),
    projections: drizzleMysqlProjectionStore(db, options.projections),
    async migrate() {
      for (const ddl of YORM_MYSQL_DDL) await pool.query(ddl);
      await upgradeProjectionState(pool);
    },
    async close() {
      await pool.end();
    },
  };
}
