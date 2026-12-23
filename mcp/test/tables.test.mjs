import assert from "node:assert/strict";
import test from "node:test";
import { addDays, localToday } from "../dist/records.js";
import { CONFIG_BY_TABLE,CONFIGS, present, recordColumns } from "../dist/tables.js";

const predictions = CONFIG_BY_TABLE.get("predictions");

test("every writable column, and only those, is kept outside the payload", () => {
  assert.deepEqual(recordColumns(predictions).sort(), ["outcome", "profile_id", "resolution_date"]);
  // Apart from the outcome, the columns are the dates and the profile, as before.
  for (const c of CONFIGS) {
    const expected = [...c.dateColumns, ...(c.hasProfile ? ["profile_id"] : []), ...(c.table === "predictions" ? ["outcome"] : [])];
    assert.deepEqual(recordColumns(c).sort(), expected.sort(), c.table);
  }
});

test("a prediction shows its outcome column, null until settled; other tables gain nothing", () => {
  const record = (outcome) => ({ id: "x", updated_at: "u", created_at: "c", resolution_date: "2026-01-01", profile_id: null, outcome, payload: { prediction: "Rain" } });
  assert.equal(present(predictions, record("refuted"), new Map()).outcome, "refuted");
  assert.equal(present(predictions, record(null), new Map()).outcome, null);
  assert.equal(present(predictions, record(undefined), new Map()).outcome, null);
  const shown = present(CONFIG_BY_TABLE.get("journal"), { id: "x", date: "2026-01-01", payload: { other: "y" } }, new Map());
  assert.equal("outcome" in shown, false);
});

test("a resource is marked expired from the day after its expiry, in searches and in its label", () => {
  const resources = CONFIG_BY_TABLE.get("resources");
  const description = "Evacuation plan";
  const show = (expiry) => {
    const shown = present(resources, { id: "x", updated_at: "u", created_at: "c", payload: { description, expiry } }, new Map());
    return [shown.expired, resources.label(shown)];
  };
  const day = (n) => addDays(localToday(), n);
  assert.deepEqual(show(day(-1)), [true, `${description} · expired ${day(-1)}`]);
  assert.deepEqual(show(day(0)), [undefined, `${description} · expires ${day(0)}`]);
  assert.deepEqual(show(day(1)), [undefined, `${description} · expires ${day(1)}`]);
  assert.deepEqual(show(undefined), [undefined, description]);
  assert.deepEqual(show(null), [undefined, description]);
});
