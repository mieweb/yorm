import {
  compileProjectionDefinition,
  planProjection,
  type ProjectionDefinitionPolicy,
} from "@yorm/core";
import { drizzle } from "drizzle-orm/mysql2";
import type { Connection } from "mysql2/promise";
import { describe, expect, it, vi } from "vitest";
import { drizzleMysqlProjectionDefinitionStore } from "../src/index.js";

const policy: ProjectionDefinitionPolicy = {
  documents: {
    invoice: {
      invoice_report: {
        key: { id: "$documentId" },
        jsonColumns: { values_json: ["number", "paid"] },
        sources: { number: [null], paid: [null] },
      },
    },
  },
};
const identity = { name: "invoice.report", version: 1 };
const target = {
  kind: "one",
  table: "invoice_report",
  key: { id: "$documentId" },
  jsonColumn: "values_json",
  fields: { number: { from: "number", type: "TEXT" } },
};
const definition = { documentType: "invoice", projections: [target] };
const nextIdentity = { ...identity, version: 2 };
const nextDefinition = {
  ...definition,
  projections: [
    { ...target, fields: { ...target.fields, paid: { from: "paid", type: "BOOLEAN" } } },
  ],
};

function fixture() {
  const query = vi.fn<(options: { sql: string }, params: unknown[]) => Promise<unknown>>();
  const db = drizzle({ client: { query } as unknown as Connection });
  return { query, db, store: drizzleMysqlProjectionDefinitionStore(db, policy) };
}

describe("MySQL projection definition store", () => {
  it("binds exact revision identities, persists one JSON object, and propagates duplicate errors", async () => {
    const { query, store } = fixture();
    const ok = [{ affectedRows: 1 }, []];
    const duplicate = Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY" });
    query
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce(ok)
      .mockRejectedValueOnce(duplicate)
      .mockResolvedValueOnce([[[JSON.stringify(definition)]], []])
      .mockResolvedValueOnce([[[JSON.stringify(nextDefinition)]], []])
      .mockResolvedValueOnce([[], []]);

    await store.insert(identity, definition);
    await store.insert(nextIdentity, nextDefinition);
    await expect(store.insert(identity, nextDefinition)).rejects.toMatchObject({
      cause: duplicate,
    });
    const prior = await store.load(identity);
    const next = await store.load(nextIdentity);
    await expect(store.load({ ...identity, version: 3 })).resolves.toBeNull();
    expect(prior).toEqual(definition);
    expect(next).toEqual(nextDefinition);
    const plan = planProjection(compileProjectionDefinition(identity, prior, policy), {
      documentId: "inv-1",
      documentVersion: 7,
      origin: "replay",
      object: { number: "I-1", paid: true },
    });
    expect(plan.operations[0]).toMatchObject({ values: { values_json: '{"number":"I-1"}' } });

    for (const [i, payload] of [definition, nextDefinition, nextDefinition].entries()) {
      const [options, params] = query.mock.calls[i]!;
      expect(options.sql).toBe(
        "insert into `yorm_projection` (`mapping_name`, `mapping_version`, `definition_json`) values (?, ?, ?)",
      );
      expect(params.slice(0, 2)).toEqual([identity.name, i === 1 ? 2 : 1]);
      expect(JSON.parse(String(params[2]))).toEqual(payload);
    }
    expect(query.mock.calls.slice(3).map(([, params]) => params)).toEqual([
      [identity.name, 1, 1],
      [identity.name, 2, 1],
      [identity.name, 3, 1],
    ]);
  });

  it("leaves transaction ownership to the caller and validates writes and loaded JSON", async () => {
    const { query, db, store } = fixture();
    await expect(store.insert(identity, { ...definition, sql: "unapproved" })).rejects.toThrow(
      "unexpected property sql",
    );
    await expect(store.load({ ...identity, version: 0 })).rejects.toThrow("mapping version");
    expect(query).not.toHaveBeenCalled();

    query.mockResolvedValue([{ affectedRows: 1 }, []]);
    await expect(
      db.transaction(async (tx) => {
        await drizzleMysqlProjectionDefinitionStore(tx, policy).insert(identity, definition);
        throw new Error("abort publication");
      }),
    ).rejects.toThrow("abort publication");
    expect(query.mock.calls.map(([options]) => options.sql)).toEqual([
      "begin",
      expect.stringMatching(/^insert into `yorm_projection` /),
      "rollback",
    ]);

    query.mockResolvedValueOnce([
      [[JSON.stringify({ ...definition, documentType: "private" })]],
      [],
    ]);
    await expect(store.load(identity)).rejects.toThrow("unapproved destination");
    query.mockResolvedValueOnce([[[JSON.stringify(JSON.stringify(definition))]], []]);
    await expect(store.load(identity)).rejects.toThrow("expected a JSON object");
  });
});
