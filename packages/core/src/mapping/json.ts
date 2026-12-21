import { defineMapping, many, one, state } from "./index.js";
import type { Mapping, Row, RowKey, Scalar } from "./index.js";

export interface ProjectionSource {
  from: string;
  transform?: string;
}

export interface ProjectionField extends ProjectionSource {
  type: string;
}

interface ProjectionTarget {
  table: string;
  key: Record<string, string>;
  jsonColumn?: string;
  fields: Record<string, ProjectionField>;
}

export interface ProjectionDefinition {
  documentType: string;
  projections: Array<
    | (ProjectionTarget & ({ kind: "one" } | { kind: "many"; rows: ProjectionSource }))
    | { kind: "state"; fields: Record<string, ProjectionField> }
  >;
}

export interface ProjectionIdentity {
  name: string;
  version: number;
}

/** Approved field reads: `null` allows a direct read, strings allow named transforms. */
export type ProjectionSources = Readonly<Record<string, readonly (string | null)[]>>;

export interface ProjectionTargetPolicy {
  /** Exact logical key bindings. Exactly one binding must be `$documentId`. */
  key: Readonly<Record<string, string>>;
  columns?: readonly string[];
  /** Allowed keys per JSON column; `true` explicitly allows any valid JSON key. */
  jsonColumns?: Readonly<Record<string, readonly string[] | true>>;
  /** For `one`, the approved paths into the document. */
  sources?: ProjectionSources;
  /** For `many`, the approved collection rule and paths relative to each item. */
  rows?: ProjectionSource & { sources: ProjectionSources };
}

export interface ProjectionDefinitionPolicy {
  /** Target policies indexed by canonical document type, then destination table. */
  documents: Readonly<Record<string, Readonly<Record<string, ProjectionTargetPolicy>>>>;
  /** Trusted pure functions; each receives only its approved source value. */
  transforms?: Readonly<Record<string, (value: unknown) => unknown>>;
  states?: Readonly<
    Record<
      string,
      {
        fields?: readonly string[];
        sources: ProjectionSources;
      }
    >
  >;
}

const DOCUMENT_ID = "$documentId";
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const TOKEN = /^[A-Za-z0-9_-]+$/;
const FORBIDDEN = new Set([...Object.getOwnPropertyNames(Object.prototype), "prototype"]);

function invalid(at: string, reason: string): never {
  throw new Error(`Invalid projection definition at ${at}: ${reason}`);
}

function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

// Inspect data properties only; do not evaluate accessors from a definition or document.
function dataAt(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor?.enumerable && Object.hasOwn(descriptor, "value")
    ? descriptor.value
    : undefined;
}

function record(value: unknown, at: string, allowed?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    invalid(at, "expected a JSON object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(at, "expected a plain object");
  for (const key of Reflect.ownKeys(value)) {
    if (
      typeof key !== "string" ||
      FORBIDDEN.has(key) ||
      dataAt(value, key) === undefined ||
      (allowed && !allowed.includes(key))
    ) {
      invalid(at, `unexpected property ${String(key)}`);
    }
  }
  return value as Record<string, unknown>;
}

function name(value: unknown, at: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value) || FORBIDDEN.has(value)) {
    invalid(at, "invalid name");
  }
  return value;
}

function path(value: unknown, at: string): string {
  if (typeof value !== "string") invalid(at, "expected a dot-separated source path");
  for (const segment of value.split(".")) name(segment, at, TOKEN);
  return value;
}

function source(rule: Record<string, unknown>, at: string): ProjectionSource {
  const from = path(dataAt(rule, "from"), `${at}.from`);
  const transform = dataAt(rule, "transform");
  return transform === undefined
    ? { from }
    : { from, transform: name(transform, `${at}.transform`, TOKEN) };
}

function converter(type: unknown, at: string): (value: unknown) => Scalar {
  const varchar = typeof type === "string" && /^VARCHAR\(([1-9][0-9]{0,4})\)$/.exec(type);
  if (varchar && Number(varchar[1]) <= 65535) {
    const max = Number(varchar[1]);
    return (value) => {
      if (typeof value === "string" && Array.from(value).length <= max) return value;
      throw new Error(`${at}: expected a string of at most ${max} characters`);
    };
  }
  switch (type) {
    case "TEXT":
      return (value) => {
        if (typeof value === "string") return value;
        throw new Error(`${at}: expected a string`);
      };
    case "DATE":
      return (value) => {
        if (typeof value === "string" && /^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/.test(value)) {
          const date = new Date(`${value}T00:00:00.000Z`);
          if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value)
            return value;
        }
        throw new Error(`${at}: expected a calendar date (YYYY-MM-DD)`);
      };
    case "BOOLEAN":
      return (value) => {
        if (typeof value === "boolean") return value;
        throw new Error(`${at}: expected a boolean`);
      };
    case "INT":
    case "DOUBLE":
      return (value) => {
        if (
          typeof value === "number" &&
          Number.isFinite(value) &&
          (type === "DOUBLE" ||
            (Number.isInteger(value) && value >= -2147483648 && value <= 2147483647))
        )
          return value;
        throw new Error(
          `${at}: expected a ${type === "INT" ? "signed 32-bit integer" : "finite number"}`,
        );
      };
    default:
      return invalid(at, "unsupported conversion type");
  }
}

function sameColumns(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((column) => right.includes(column));
}

function checkTransform(rule: ProjectionSource, policy: ProjectionDefinitionPolicy, at: string) {
  const transform =
    rule.transform === undefined ? undefined : own(policy.transforms, rule.transform);
  if (rule.transform !== undefined && typeof transform !== "function")
    invalid(at, "unknown transform");
  return transform;
}

function readPath(from: string): (value: unknown) => unknown {
  const segments = from.split(".");
  return (value) => segments.reduce(dataAt, value);
}

function reader(rule: ProjectionSource, policy: ProjectionDefinitionPolicy, at: string) {
  const transform = checkTransform(rule, policy, at);
  const read = readPath(rule.from);
  return (object: unknown) => {
    const value = read(object);
    return value == null || !transform ? value : transform(value);
  };
}

function prepareTarget(
  value: unknown,
  policy: ProjectionDefinitionPolicy,
  documentType: string,
  at: string,
) {
  if (dataAt(value, "kind") === "state") {
    const input = record(value, at, ["kind", "fields"]);
    const target = own(policy.states, documentType);
    if (!target) invalid(at, "unapproved state projection");
    const fields: Record<string, ProjectionField> = {};
    const readers = new Map<string, (object: unknown) => Scalar>();
    const fieldsInput = record(input.fields, `${at}.fields`);
    if (!Object.keys(fieldsInput).length) invalid(`${at}.fields`, "expected at least one field");
    for (const column of Object.keys(fieldsInput).sort()) {
      const fieldAt = `${at}.fields.${column}`;
      name(column, fieldAt, TOKEN);
      if (target.fields && !target.fields.includes(column)) {
        invalid(fieldAt, "unapproved state field");
      }
      const field = record(fieldsInput[column], fieldAt, ["from", "transform", "type"]);
      const rule = source(field, fieldAt);
      if (!own(target.sources, rule.from)?.includes(rule.transform ?? null)) {
        invalid(fieldAt, "unapproved source path or transform");
      }
      const type = dataAt(field, "type");
      const convert = converter(type, `${fieldAt}.type`);
      fields[column] = { ...rule, type: type as string };
      const read = reader(rule, policy, fieldAt);
      readers.set(column, (object) => {
        const value = read(object);
        return value == null ? null : convert(value);
      });
    }
    return {
      definition: { kind: "state" as const, fields },
      projection: state({
        values: ({ object }) =>
          Object.fromEntries(
            [...readers].map(([column, read]) => [column, read(object)]),
          ),
      }),
    };
  }
  const input = record(value, at, ["kind", "table", "key", "jsonColumn", "fields", "rows"]);
  const kind = input.kind;
  if (kind !== "one" && kind !== "many") invalid(`${at}.kind`, "expected one or many");
  const table = name(input.table, `${at}.table`, IDENTIFIER);
  const target = own(own(policy.documents, documentType), table);
  if (!target || table.toLowerCase().startsWith("yorm_"))
    invalid(at, "unapproved destination table");

  const keyInput = record(input.key, `${at}.key`);
  if (!sameColumns(Object.keys(keyInput), Object.keys(target.key)))
    invalid(`${at}.key`, "unapproved key columns");
  const key = Object.fromEntries(
    Object.entries(keyInput).map(([column, binding]) => {
      name(column, `${at}.key`, IDENTIFIER);
      if (binding !== own(target.key, column))
        invalid(`${at}.key.${column}`, "unapproved key binding");
      return [column, binding === DOCUMENT_ID ? binding : path(binding, `${at}.key.${column}`)];
    }),
  );
  const keyColumns = Object.keys(key);
  const documentKeys = keyColumns.filter((column) => key[column] === DOCUMENT_ID);
  if (
    documentKeys.length !== 1 ||
    new Set(keyColumns.map((column) => column.toLowerCase())).size !== keyColumns.length
  ) {
    invalid(`${at}.key`, "expected distinct key columns and exactly one $documentId binding");
  }
  const documentKey = documentKeys[0]!;
  const itemKeys = Object.entries(key)
    .filter(([column]) => column !== documentKey)
    .map(([column, from]) => [column, readPath(from)] as const);

  let rows: ProjectionSource | undefined;
  let readRows: ReturnType<typeof reader> | undefined;
  const allowedSources = kind === "one" ? target.sources : target.rows?.sources;
  if (kind === "many") {
    rows = source(record(input.rows, `${at}.rows`, ["from", "transform"]), `${at}.rows`);
    if (
      !target.rows ||
      rows.from !== target.rows.from ||
      rows.transform !== target.rows.transform ||
      itemKeys.length === 0
    ) {
      invalid(`${at}.rows`, "expected an approved collection rule and at least one item key");
    }
    readRows = reader(rows, policy, `${at}.rows`);
  } else if (Object.hasOwn(input, "rows") || target.rows) {
    invalid(at, "one projection cannot use a repeating destination");
  } else if (itemKeys.length) {
    invalid(`${at}.key`, "one projection requires only the $documentId key");
  }

  const jsonColumn = Object.hasOwn(input, "jsonColumn")
    ? name(input.jsonColumn, `${at}.jsonColumn`, IDENTIFIER)
    : undefined;
  const jsonKeys = jsonColumn ? own(target.jsonColumns, jsonColumn) : undefined;
  const owned = new Set(keyColumns.map((column) => column.toLowerCase()));
  if (jsonColumn && (!jsonKeys || owned.has(jsonColumn.toLowerCase()))) {
    invalid(`${at}.jsonColumn`, "unapproved JSON column or key column overlap");
  }
  const fields: Record<string, ProjectionField> = {};
  const readers = new Map<string, (object: unknown) => Scalar | undefined>();
  const fieldsInput = record(input.fields, `${at}.fields`);
  if (!Object.keys(fieldsInput).length) invalid(`${at}.fields`, "expected at least one field");
  for (const column of Object.keys(fieldsInput).sort()) {
    const fieldAt = `${at}.fields.${column}`;
    name(column, fieldAt, jsonColumn ? TOKEN : IDENTIFIER);
    if (
      jsonColumn
        ? jsonKeys !== true && !jsonKeys?.includes(column)
        : !target.columns?.includes(column) || owned.has(column.toLowerCase())
    ) {
      invalid(fieldAt, "unapproved destination field or key column overlap");
    }
    if (!jsonColumn) owned.add(column.toLowerCase());
    const field = record(fieldsInput[column], fieldAt, ["from", "transform", "type"]);
    const rule = source(field, fieldAt);
    if (!own(allowedSources, rule.from)?.includes(rule.transform ?? null)) {
      invalid(fieldAt, "unapproved source path or transform");
    }
    const type = dataAt(field, "type");
    const convert = converter(type, `${fieldAt}.type`);
    fields[column] = { ...rule, type: type as string };
    const read = reader(rule, policy, fieldAt);
    readers.set(column, (object) => {
      const value = read(object);
      return value == null ? value : convert(value);
    });
  }

  const values = (object: unknown): Row => {
    const result: Row = {};
    for (const [column, read] of readers) {
      const value = read(object);
      if (value !== undefined || !jsonColumn) result[column] = value ?? null;
    }
    return jsonColumn ? { [jsonColumn]: JSON.stringify(result) } : result;
  };
  const scope = (documentId: string): RowKey => ({ [documentKey]: requiredKey(documentId, table) });
  const rowKey = (documentId: string, object: unknown): RowKey => ({
    ...scope(documentId),
    ...Object.fromEntries(
      itemKeys.map(([column, read]) => [column, requiredKey(read(object), table)]),
    ),
  });
  const projectionTarget = { table, key, fields, ...(jsonColumn ? { jsonColumn } : {}) };
  if (rows && readRows) {
    const read = readRows;
    return {
      definition: { ...projectionTarget, kind: "many" as const, rows },
      projection: many<unknown>(table, {
        scope: ({ documentId }) => scope(documentId),
        rows: ({ object, documentId }) => {
          const items = read(object);
          if (items == null) return [];
          if (!Array.isArray(items))
            throw new Error(`${table}: expected an array of projection rows`);
          const seen = new Set<string>();
          return Array.from({ length: items.length }, (_, i) => {
            const item = dataAt(items, String(i));
            const key = rowKey(documentId, item);
            const signature = JSON.stringify(Object.values(key).map(String));
            if (seen.has(signature)) throw new Error(`${table}: duplicate projection row key`);
            seen.add(signature);
            return { key, values: values(item) };
          });
        },
      }),
    };
  }
  return {
    definition: { ...projectionTarget, kind: "one" as const },
    projection: one<unknown>(table, {
      key: ({ documentId, object }) => rowKey(documentId, object),
      values: ({ object }) => values(object),
    }),
  };
}

function requiredKey(value: unknown, table: string): string | number {
  if (
    (typeof value === "string" && value.length > 0) ||
    (typeof value === "number" && Number.isSafeInteger(value))
  )
    return value;
  throw new Error(`${table}: projection keys require a nonempty string or safe integer`);
}

function prepare(input: unknown, policy: ProjectionDefinitionPolicy) {
  const definition = record(input, "definition", ["documentType", "projections"]);
  const documentType = name(
    dataAt(definition, "documentType"),
    "documentType",
    /^[A-Za-z0-9_.:-]+$/,
  );
  const projections = dataAt(definition, "projections");
  if (!Array.isArray(projections) || !projections.length)
    invalid("projections", "expected a nonempty array");
  if (Reflect.ownKeys(projections).length !== projections.length + 1)
    invalid("projections", "expected a dense JSON array without extra properties");
  const tables = new Set<string>();
  let stateProjection = false;
  const targets = Array.from({ length: projections.length }, (_, i) => {
    const at = `projections[${i}]`;
    const target = prepareTarget(dataAt(projections, String(i)), policy, documentType, at);
    if (target.definition.kind !== "state") {
      const table = target.definition.table.toLowerCase();
      if (tables.has(table))
        invalid(at, "a destination table can have only one writer per definition");
      tables.add(table);
    } else {
      if (stateProjection) invalid(at, "a definition can have only one state projection");
      stateProjection = true;
    }
    return target;
  });
  return { documentType, targets };
}

/** Validates the JSON schema and the host policy, returning a detached definition. */
export function validateProjectionDefinition(
  input: unknown,
  policy: ProjectionDefinitionPolicy,
): ProjectionDefinition {
  const { documentType, targets } = prepare(input, policy);
  return { documentType, projections: targets.map(({ definition }) => definition) };
}

/** Validates the identity shared by stored definitions and their compiled mappings. */
export function assertProjectionIdentity({ name: mappingName, version }: ProjectionIdentity): void {
  name(mappingName, "mapping name", /^[A-Za-z0-9_.:-]{1,191}$/);
  if (!Number.isInteger(version) || version < 1 || version > 2147483647) {
    invalid("mapping version", "expected a positive signed 32-bit integer");
  }
}

/** Validates and compiles a JSON definition into the existing forward-only mapping DSL. */
export function compileProjectionDefinition<T = unknown>(
  identity: ProjectionIdentity,
  input: unknown,
  policy: ProjectionDefinitionPolicy,
): Mapping<T> {
  assertProjectionIdentity(identity);
  const { documentType, targets } = prepare(input, policy);
  return defineMapping({
    ...identity,
    documentType,
    direction: "forward",
    projections: targets.map(({ projection }) => projection),
  });
}
