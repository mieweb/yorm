import { describe, expect, it, vi } from "vitest";
import {
  compileProjectionDefinition,
  planProjection,
  validateProjectionDefinition,
  type ProjectionDefinition,
  type ProjectionDefinitionPolicy,
} from "../src/index.js";

const invoice = {
  documentType: "invoice",
  projections: [
    {
      kind: "one",
      table: "invoice_report",
      key: { invoice_id: "$documentId" },
      jsonColumn: "values_json",
      fields: {
        invoice_number: { from: "number", type: "VARCHAR(64)" },
        due_date: { from: "payment.dueDate", type: "DATE" },
      },
    },
  ],
} satisfies ProjectionDefinition;

const caseDefinition = {
  documentType: "case",
  projections: [
    {
      kind: "one",
      table: "case_summary",
      key: { case_id: "$documentId" },
      fields: { opened_date: { from: "responses.opened.answer", type: "DATE" } },
    },
    {
      kind: "many",
      table: "case_absence",
      key: { case_id: "$documentId", absence_id: "id" },
      rows: { from: "responses.absences", transform: "extractAbsences" },
      fields: { start_date: { from: "start", type: "DATE" } },
    },
  ],
} satisfies ProjectionDefinition;

const policy: ProjectionDefinitionPolicy = {
  documents: {
    invoice: {
      invoice_report: {
        key: { invoice_id: "$documentId" },
        jsonColumns: { values_json: ["invoice_number", "due_date", "paid"] },
        sources: { number: [null], "payment.dueDate": [null], "payment.paid": [null] },
      },
    },
    case: {
      case_summary: {
        key: { case_id: "$documentId" },
        columns: ["opened_date"],
        sources: { "responses.opened.answer": [null] },
      },
      case_absence: {
        key: { case_id: "$documentId", absence_id: "id" },
        columns: ["start_date"],
        rows: {
          from: "responses.absences",
          transform: "extractAbsences",
          sources: { start: [null] },
        },
      },
    },
  },
  transforms: {
    extractAbsences: (value) => (value as { answer: unknown }).answer,
  },
};

function plan(definition: ProjectionDefinition, object: unknown, version = 1) {
  return planProjection(
    compileProjectionDefinition({ name: "test.report", version }, definition, policy),
    {
      documentId: "123",
      documentVersion: 4,
      origin: "replay",
      object,
    },
  );
}

describe("JSON projection definitions", () => {
  it("validates and compiles state-only report definitions", () => {
    const definition = {
      documentType: "invoice",
      projections: [{
        kind: "state",
        fields: {
          invoice_number: { from: "number", type: "VARCHAR(64)" },
        },
      }],
    } satisfies ProjectionDefinition;
    const statePolicy: ProjectionDefinitionPolicy = {
      documents: {},
      states: {
        invoice: {
          fields: ["invoice_number"],
          sources: { number: [null] },
        },
      },
    };
    expect(validateProjectionDefinition(definition, statePolicy)).toEqual(definition);
    const plan = planProjection(
      compileProjectionDefinition({ name: "invoice.report", version: 3 }, definition, statePolicy),
      { object: { number: "INV-1" }, documentId: "123", documentVersion: 4, origin: "replay" },
    );
    expect(plan.operations).toEqual([]);
    expect(plan.checkpoint.resultJson).toEqual({ invoice_number: "INV-1" });
  });

  it("adds a JSON key in a new invoice mapping version and reproduces the old plan", () => {
    const object = { number: "INV-001", payment: { dueDate: "2028-02-29", paid: false } };
    const v1 = plan(invoice, object);
    const [target] = invoice.projections;
    const v2 = plan(
      {
        ...invoice,
        projections: [
          {
            ...target!,
            fields: { ...target!.fields, paid: { from: "payment.paid", type: "BOOLEAN" } },
          },
        ],
      },
      object,
      2,
    );
    expect(v1.operations).toEqual([
      {
        kind: "upsert",
        table: "invoice_report",
        key: { invoice_id: "123" },
        ownedColumns: ["values_json"],
        values: { values_json: '{"due_date":"2028-02-29","invoice_number":"INV-001"}' },
      },
    ]);
    expect(v2.operations[0]).toMatchObject({
      values: { values_json: '{"due_date":"2028-02-29","invoice_number":"INV-001","paid":false}' },
    });
    expect(v2.checkpoint).toMatchObject({ mappingVersion: 2, sourceDocumentVersion: 4 });
    expect(plan(invoice, object)).toEqual(v1);
    expect(
      plan(invoice, { number: "INV-001", payment: { dueDate: null } }).operations[0],
    ).toMatchObject({ values: { values_json: '{"due_date":null,"invoice_number":"INV-001"}' } });
    expect(plan(invoice, { number: "INV-001" }).operations[0]).toMatchObject({
      values: { values_json: '{"invoice_number":"INV-001"}' },
    });
    expect(plan(invoice, {}).operations[0]).toMatchObject({ values: { values_json: "{}" } });
  });

  it("produces stable case keys, writes edited and cleared values, and reconciles empty rows", () => {
    const absences = [
      { id: "b", start: null },
      { id: "a", start: "2026-01-03" },
    ];
    const object = {
      responses: { opened: { answer: "2026-01-05" }, absences: { answer: absences } },
    };
    const initial = plan(caseDefinition, object);
    expect(initial.operations).toMatchObject([
      {
        kind: "upsert",
        table: "case_summary",
        key: { case_id: "123" },
        values: { opened_date: "2026-01-05" },
      },
      {
        kind: "upsert",
        table: "case_absence",
        key: { case_id: "123", absence_id: "a" },
        values: { start_date: "2026-01-03" },
      },
      {
        kind: "upsert",
        table: "case_absence",
        key: { case_id: "123", absence_id: "b" },
        values: { start_date: null },
      },
      {
        kind: "reconcile",
        scope: { case_id: "123" },
        keepKeys: [
          { case_id: "123", absence_id: "a" },
          { case_id: "123", absence_id: "b" },
        ],
      },
    ]);
    expect(plan(caseDefinition, object)).toEqual(initial);
    expect(
      plan(caseDefinition, {
        responses: { opened: { answer: "2026-01-06" }, absences: { answer: [absences[0]] } },
      }).operations,
    ).toMatchObject([
      { values: { opened_date: "2026-01-06" } },
      { values: { start_date: null } },
      { kind: "reconcile", keepKeys: [{ case_id: "123", absence_id: "b" }] },
    ]);
    expect(
      plan(caseDefinition, { responses: { opened: { answer: null }, absences: { answer: [] } } })
        .operations,
    ).toMatchObject([
      { values: { opened_date: null } },
      { kind: "reconcile", scope: { case_id: "123" }, keepKeys: [] },
    ]);
    expect(() =>
      plan(caseDefinition, { responses: { absences: { answer: [absences[0], absences[0]] } } }),
    ).toThrow("duplicate projection row key");
    expect(() =>
      plan(caseDefinition, { responses: { absences: { answer: [{ id: 1 }, { id: "1" }] } } }),
    ).toThrow("duplicate projection row key");
  });

  it("rejects unapproved targets, sources, key bindings, transforms and non-schema rules", () => {
    const [target] = invoice.projections;
    const badTargets = [
      { ...target, table: "private_report" },
      { ...target, key: { invoice_id: "otherDocument" } },
      { ...target, jsonColumn: "invoice_id" },
      { ...target, fields: { private: { from: "number", type: "TEXT" } } },
      { ...target, fields: { invoice_number: { from: "private.number", type: "TEXT" } } },
      {
        ...target,
        fields: { invoice_number: { from: "number", type: "TEXT", transform: "extractAbsences" } },
      },
      {
        ...target,
        fields: { invoice_number: { from: "number", type: "TEXT", transform: (v: unknown) => v } },
      },
      { ...target, fields: { due_date: { from: "payment.dueDate", type: "DATE DEFAULT NOW()" } } },
      { ...target, sql: "SELECT 1" },
    ];
    for (const badTarget of badTargets) {
      expect(() =>
        validateProjectionDefinition({ ...invoice, projections: [badTarget] }, policy),
      ).toThrow("Invalid projection definition");
    }
    expect(() =>
      validateProjectionDefinition({ ...invoice, projections: [target, target] }, policy),
    ).toThrow("only one writer");
    expect(() =>
      validateProjectionDefinition({ ...caseDefinition, documentType: "private-case" }, policy),
    ).toThrow("unapproved destination");
    expect(() => plan(invoice, { payment: { dueDate: "2026-02-29" } })).toThrow(
      "expected a calendar date",
    );
  });

  it("reads only own data properties and snapshots the approved definition and transforms", () => {
    const input = structuredClone(caseDefinition);
    const hostPolicy = { ...policy, transforms: { ...policy.transforms! } };
    const mapping = compileProjectionDefinition(
      { name: "test.report", version: 1 },
      input,
      hostPolicy,
    );
    input.projections[0]!.fields = {};
    hostPolicy.transforms.extractAbsences = () => [];
    const getter = vi.fn(() => "2026-01-01");
    const opened = Object.defineProperty({}, "answer", { enumerable: true, get: getter });
    const result = planProjection(mapping, {
      documentId: "123",
      documentVersion: 1,
      origin: "replay",
      object: { responses: { opened, absences: { answer: [{ id: "a", start: "2026-01-03" }] } } },
    });
    expect(getter).not.toHaveBeenCalled();
    expect(result.operations).toMatchObject([
      { values: { opened_date: null } },
      { values: { start_date: "2026-01-03" } },
      { kind: "reconcile" },
    ]);
  });
});
