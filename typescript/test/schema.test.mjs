// Checks shared with the Python SDK: the table definitions must match
// ../../schema-shape.json, and validation must report exactly what
// ../../schema-cases.json expects. After changing a table definition, run
// `NTSH_WRITE_SCHEMA_SHAPE=1 npm test` to rewrite the shape, then make the
// Python SDK match it.
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { TABLES, ValidationError, validateColumns, validatePayload } from "../dist/collection.js";

const shapeFile = new URL("../../schema-shape.json", import.meta.url);
const cases = JSON.parse(readFileSync(new URL("../../schema-cases.json", import.meta.url), "utf8"));

function shape(field) {
  switch (field.kind) {
    case "integer":
      return { kind: field.kind, min: field.min ?? null };
    case "pattern":
      return { kind: field.kind, pattern: field.pattern.source, description: field.description };
    case "enum":
      return { kind: field.kind, values: [...field.values] };
    case "array":
      return { kind: field.kind, items: shape(field.items), max_items: field.maxItems ?? null, unique: Boolean(field.unique) };
    case "object":
      return {
        kind: field.kind,
        fields: Object.fromEntries(Object.entries(field.fields).map(([name, f]) => [name, shape(f)])),
        checked: Boolean(field.check),
      };
    default:
      return { kind: field.kind };
  }
}

const column = (spec) => ({
  kind: spec.kind,
  required: Boolean(spec.required),
  nullable: Boolean(spec.nullable),
  create_only: Boolean(spec.createOnly),
  values: [...(spec.values ?? [])],
});

const tablesShape = Object.fromEntries(
  Object.entries(TABLES).map(([table, def]) => [
    table,
    { payload: shape(def.payload), columns: Object.fromEntries(Object.entries(def.columns).map(([name, spec]) => [name, column(spec)])) },
  ]),
);

/** Expands {"$repeat": [text, count]} into the repeated text. */
function expand(value) {
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") {
    if ("$repeat" in value) return value.$repeat[0].repeat(value.$repeat[1]);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
  }
  return value;
}

function problemsOf(check) {
  try {
    check();
    return [];
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    return err.problems;
  }
}

test("the table definitions match the shared shape", () => {
  if (process.env.NTSH_WRITE_SCHEMA_SHAPE === "1") writeFileSync(shapeFile, JSON.stringify(tablesShape, null, 2) + "\n");
  assert.deepEqual(tablesShape, JSON.parse(readFileSync(shapeFile, "utf8")));
});

test("payloads are validated as the shared cases expect", () => {
  const wrong = cases.payloads
    .map((c) => ({ name: c.name, expected: c.problems, got: problemsOf(() => validatePayload(TABLES[c.table], expand(c.payload))) }))
    .filter((r) => JSON.stringify(r.got) !== JSON.stringify(r.expected));
  assert.deepEqual(wrong, []);
});

test("columns are validated as the shared cases expect", () => {
  const wrong = cases.columns
    .map((c) => ({ name: c.name, expected: c.problems, got: problemsOf(() => validateColumns(TABLES[c.table], c.columns, c.mode)) }))
    .filter((r) => JSON.stringify(r.got) !== JSON.stringify(r.expected));
  assert.deepEqual(wrong, []);
});
