import assert from "node:assert/strict";
import test from "node:test";
import {
  describeChanges,
  fromMinorUnits,
  isDestructive,
  matchCount,
  mergeRecord,
  parsePath,
  recordWords,
  searchTerms,
  summarizeChanges,
  toMinorUnits,
  withWeekday,
} from "../dist/records.js";

const stored = () => ({
  first_name: "Mia",
  birthday: "2019-04-02",
  dossier: { allergies: ["pollen"], other: "Likes jazz", diagnoses: [{ date: "2025-01-02", diagnosis: ["flu"] }] },
});

test("fields left out stay as they are", () => {
  const r = mergeRecord(stored(), { last_name: "Doe" });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.value, { ...stored(), last_name: "Doe" });
  assert.equal(isDestructive(r.changes), false);
});

test("a partial list adds items instead of replacing the list", () => {
  const r = mergeRecord(stored(), { dossier: { allergies: ["peanuts"] } });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.value.dossier.allergies, ["pollen", "peanuts"]);
});

test("the whole list sent back adds only what is new", () => {
  const r = mergeRecord(stored(), { dossier: { allergies: ["pollen", "peanuts"] } });
  assert.deepEqual(r.value.dossier.allergies, ["pollen", "peanuts"]);
  assert.deepEqual(r.changes.map((c) => c.kind), ["kept", "added"]);
});

test("a stored value is not replaced unless named in overwrite", () => {
  const refused = mergeRecord(stored(), { dossier: { other: "Plays piano" } });
  assert.equal(refused.problems.length, 1);
  assert.match(refused.problems[0], /dossier\.other: already contains "Likes jazz".*overwrite/);
  const allowed = mergeRecord(stored(), { dossier: { other: "Plays piano" } }, { overwrite: ["dossier.other"] });
  assert.deepEqual(allowed.problems, []);
  assert.equal(allowed.value.dossier.other, "Plays piano");
  assert.equal(isDestructive(allowed.changes), true);
});

test("overwrite accepts a payload. prefix", () => {
  const r = mergeRecord(stored(), { first_name: "Mila" }, { overwrite: ["payload.first_name"] });
  assert.deepEqual(r.problems, []);
  assert.equal(r.value.first_name, "Mila");
});

test("a whole list is never replaced, even when named in overwrite", () => {
  const r = mergeRecord(stored(), { dossier: { allergies: ["peanuts"] } }, { overwrite: ["dossier.allergies"] });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /never replaced/);
});

test("null never clears a field", () => {
  const r = mergeRecord(stored(), { birthday: null });
  assert.match(r.problems[0], /birthday: .*clear/);
  assert.equal(r.value.birthday, "2019-04-02");
});

test("clear empties named fields", () => {
  const r = mergeRecord(stored(), {}, { clear: ["birthday", "dossier.other"] });
  assert.deepEqual(r.problems, []);
  assert.equal(r.value.birthday, undefined);
  assert.equal(r.value.dossier.other, undefined);
  assert.equal(r.changes.filter((c) => c.kind === "removed").length, 2);
});

test("remove takes out exactly the matching item", () => {
  const r = mergeRecord(stored(), {}, { remove: { "dossier.allergies": ["pollen"], "dossier.diagnoses": [{ date: "2025-01-02" }] } });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.value.dossier.allergies, []);
  assert.deepEqual(r.value.dossier.diagnoses, []);
});

test("remove refuses items that match nothing or several", () => {
  const record = { meals: [{ time: "12:30", meal: ["soup"] }, { time: "12:30", meal: ["bread"] }] };
  const none = mergeRecord(record, {}, { remove: { meals: [{ time: "08:00" }] } });
  assert.match(none.problems[0], /nothing matches/);
  const many = mergeRecord(record, {}, { remove: { meals: [{ time: "12:30" }] } });
  assert.match(many.problems[0], /matches 2 items/);
  const one = mergeRecord(record, {}, { remove: { meals: [{ time: "12:30", meal: ["soup"] }] } });
  assert.deepEqual(one.problems, []);
  assert.deepEqual(one.value.meals, [{ time: "12:30", meal: ["bread"] }]);
});

test("a correction is remove plus add in one call", () => {
  const r = mergeRecord({ meals: [{ time: "12:30" }] }, { meals: [{ time: "12:45" }] }, { remove: { meals: [{ time: "12:30" }] } });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.value.meals, [{ time: "12:45" }]);
});

test("the stored record is never modified in place", () => {
  const original = stored();
  mergeRecord(original, { dossier: { allergies: ["peanuts"] } }, { remove: { "dossier.allergies": ["pollen"] } });
  assert.deepEqual(original, stored());
});

test("bad paths are reported", () => {
  const r = mergeRecord(stored(), {}, { overwrite: ["dossier..other"], clear: [5] });
  assert.equal(r.problems.length, 2);
});

test("change descriptions and summaries", () => {
  const r = mergeRecord(stored(), { last_name: "Doe", dossier: { other: "x" } }, { overwrite: ["dossier.other"] });
  assert.ok(describeChanges(r.changes).includes("Changed:"));
  assert.equal(summarizeChanges(r.changes), "added last_name; changed dossier");
});

test("paths with list indexes", () => {
  assert.deepEqual(parsePath("learning.lessons[0].notes"), ["learning", "lessons", 0, "notes"]);
  assert.equal(parsePath("a b"), undefined);
});

test("money converts using each currency's decimals", () => {
  assert.equal(toMinorUnits("12.50", "USD"), 1250);
  assert.equal(toMinorUnits(12.5, "USD"), 1250);
  assert.equal(toMinorUnits("-3", "EUR"), -300);
  assert.equal(toMinorUnits("1200", "JPY"), 1200);
  assert.equal(toMinorUnits("1.234", "KWD"), 1234);
  assert.match(String(toMinorUnits("12.505", "USD")), /at most 2 decimal places/);
  assert.match(String(toMinorUnits("12.5", "JPY")), /no decimal places/);
  assert.match(String(toMinorUnits("1,200.00", "USD")), /plain number/);
  assert.equal(fromMinorUnits(1250, "USD"), "12.50");
  assert.equal(fromMinorUnits(-5, "USD"), "-0.05");
  assert.equal(fromMinorUnits(1200, "JPY"), "1200");
});

test("search terms match word starts across keys and values", () => {
  const words = recordWords({ first_name: "Mia", dossier: { allergies: ["Peanuts"] } });
  assert.equal(matchCount(words, searchTerms("Mia's allergy")), 2);
  assert.equal(matchCount(words, searchTerms("peanut")), 1);
  assert.equal(matchCount(words, searchTerms("what is the")), 0);
  assert.deepEqual(searchTerms("the of my"), []);
});

test("weekday labels", () => {
  assert.equal(withWeekday("2026-12-18"), "2026-12-18 (Fri)");
});
