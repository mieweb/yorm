import {
  assertProjectionIdentity,
  validateProjectionDefinition,
  type ProjectionDefinition,
  type ProjectionDefinitionPolicy,
  type ProjectionIdentity,
} from "@yorm/core";
import { and, eq, sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { yormProjectionMysql } from "../schema-mysql.js";

export interface MysqlProjectionDefinitionStore {
  /** Insert a new revision. Duplicate identities reject, even for an identical payload. */
  insert(identity: ProjectionIdentity, definition: unknown): Promise<void>;
  /** Read and validate an exact revision, or return null if it does not exist. */
  load(identity: ProjectionIdentity): Promise<ProjectionDefinition | null>;
}

/** Use a database or caller-owned transaction. Does not start or commit a transaction. */
export function drizzleMysqlProjectionDefinitionStore<TSchema extends Record<string, unknown>>(
  db: Pick<MySql2Database<TSchema>, "insert" | "select">,
  policy: ProjectionDefinitionPolicy,
): MysqlProjectionDefinitionStore {
  const table = yormProjectionMysql;
  return {
    async insert(identity, input) {
      assertProjectionIdentity(identity);
      const definitionJson = validateProjectionDefinition(input, policy);
      await db.insert(table).values({
        mappingName: identity.name,
        mappingVersion: identity.version,
        definitionJson,
      });
    },
    async load(identity) {
      assertProjectionIdentity(identity);
      // Fetch JSON as text on both MySQL and MariaDB, independent of mysql2's JSON mode.
      const [row] = await db
        .select({
          definition: sql<string>`cast(${table.definitionJson} as char character set utf8mb4)`,
        })
        .from(table)
        .where(
          and(eq(table.mappingName, identity.name), eq(table.mappingVersion, identity.version)),
        )
        .limit(1);
      return row ? validateProjectionDefinition(JSON.parse(row.definition), policy) : null;
    },
  };
}
