import assert from "node:assert/strict";
import test from "node:test";
import { buildInsights } from "../dist/insights.js";

const RANGE = { from: "2026-11-20", to: "2026-12-19" };
const src = (id, date, payload) => ({ id, date, payload });
const insight = (result, id, currency) => result.insights.find((i) => i.id === id && (currency === undefined || i.currency === currency));
const day = (groups, label) => groups.find((g) => g.label === label);
const reasons = (i) => Object.fromEntries((i.excluded ?? []).map((e) => [e.reason, e.count]));
const outputs = [];
const run = (sources, options) => {
  const result = buildInsights(sources, { ...RANGE, ...options });
  outputs.push(result);
  return result;
};

test("the range is described by weekday and calendar month", () => {
  const result = run([src("a", "2026-12-18", {}), src("b", "2026-11-20", {})], { topic: "meals" });
  assert.deepEqual(result.range, { ...RANGE, days: 30 });
  assert.equal(result.profile, null);
  assert.equal(result.records, 2);
  assert.deepEqual(
    result.days.by_day_of_week.map((d) => [d.label, d.days_in_range, d.records]),
    [["Monday", 4, 0], ["Tuesday", 4, 0], ["Wednesday", 4, 0], ["Thursday", 4, 0], ["Friday", 5, 2], ["Saturday", 5, 0], ["Sunday", 4, 0]],
  );
  assert.deepEqual(result.days.by_month, [
    { label: "2026-11", days_in_range: 11, records: 1 },
    { label: "2026-12", days_in_range: 19, records: 1 },
  ]);
  for (const i of [...result.insights, ...run([src("x", "2026-12-01", { amount: 5, currency: "USD" })], { topic: "expenses" }).insights.slice(0, 2)]) {
    assert.equal(i.by_day_of_week.length, 7);
    assert.deepEqual(i.by_month.map((m) => m.label), ["2026-11", "2026-12"]);
  }
});

test("meals: serving times, completed meals per time and the share completed", () => {
  const result = run(
    [
      src("e3", "2026-12-01", { meals: [{ time: "07:30", ate_well: true }, { time: "12:05", ate_well: false }, { time: "07:10" }] }),
      src("e2", "2026-11-30", { meals: [{ time: "07:45", ate_well: true }, { ate_well: true }] }),
      src("e1", "2026-11-24", { meals: [{ time: "18:00", ate_well: false }] }),
    ],
    { topic: "meals" },
  );
  const times = insight(result, "meal_times");
  assert.equal(times.categories.length, 24);
  assert.equal(times.categories[7], "07:00");
  assert.deepEqual(times.all, {
    values: [
      { label: "07:00", value: 3, entries: 2 },
      { label: "12:00", value: 1, entries: 1 },
      { label: "18:00", value: 1, entries: 1 },
    ],
    entries: 3,
  });
  assert.deepEqual(day(times.by_day_of_week, "Tuesday").values.map((v) => [v.label, v.value]), [["07:00", 2], ["12:00", 1], ["18:00", 1]]);
  assert.deepEqual(day(times.by_day_of_week, "Sunday"), { label: "Sunday", values: [], entries: 0 });
  assert.deepEqual(day(times.by_month, "2026-11").values.map((v) => [v.label, v.value]), [["07:00", 1], ["18:00", 1]]);
  assert.deepEqual(reasons(times), { "no time": 1 });

  const byTime = insight(result, "completed_meals_by_time");
  assert.deepEqual(byTime.all.values, [
    { label: "07:00", value: 2, out_of: 2, entries: 2 },
    { label: "12:00", value: 0, out_of: 1, entries: 1 },
    { label: "18:00", value: 0, out_of: 1, entries: 1 },
  ]);
  assert.deepEqual(reasons(byTime), { "no time": 1, "no ate_well answer": 1 });

  const share = insight(result, "completed_meals_share");
  assert.equal(share.unit, "%");
  assert.deepEqual(share.all, { value: 60, completed: 3, out_of: 5, entries: 3 });
  assert.deepEqual(day(share.by_day_of_week, "Monday"), { label: "Monday", value: 100, completed: 2, out_of: 2, entries: 1 });
  assert.deepEqual(day(share.by_day_of_week, "Tuesday"), { label: "Tuesday", value: 33.3, completed: 1, out_of: 3, entries: 2 });
  assert.deepEqual(day(share.by_day_of_week, "Wednesday"), { label: "Wednesday", value: null, completed: 0, out_of: 0, entries: 0 });
  assert.deepEqual(reasons(share), { "no ate_well answer": 1 });
});

test("sleep: a stop at or before the start time is on the next day", () => {
  const result = run(
    [
      src("s2", "2026-12-02", { sleep: [{ start: "21:00", stop: "01:00" }, { start: "13:00", stop: "14:30" }] }),
      src("s1", "2026-12-01", { sleep: [{ start: "22:30", stop: "06:45" }, { start: "23:00" }, { stop: "07:00" }, { start: "08:00", stop: "08:00" }, {}] }),
    ],
    { topic: "sleep" },
  );
  const intervals = insight(result, "sleep_intervals");
  assert.deepEqual(intervals.all, { value: 6, entries: 2 });
  assert.equal(intervals.categories, undefined);
  assert.deepEqual(day(intervals.by_day_of_week, "Tuesday"), { label: "Tuesday", value: 4, entries: 1 });
  assert.deepEqual(reasons(intervals), { "no start or stop time": 1 });

  const starts = insight(result, "sleep_start_times");
  assert.equal(starts.categories[0], "12:00");
  assert.equal(starts.categories[23], "11:00");
  assert.deepEqual(starts.all.values.map((v) => [v.label, v.value]), [["13:00", 1], ["21:00", 1], ["22:00", 1], ["23:00", 1], ["08:00", 1]]);
  assert.deepEqual(reasons(starts), { "no start time": 2 });

  const durations = insight(result, "sleep_durations");
  assert.equal(durations.categories[8], "8–9 h");
  assert.deepEqual(durations.all.values.map((v) => [v.label, v.value]), [["1–2 h", 1], ["4–5 h", 1], ["8–9 h", 1]]);
  assert.deepEqual(reasons(durations), { "no stop time": 1, "no start time": 1, "same start and stop time": 1, "no start or stop time": 1 });

  const hours = insight(result, "hours_slept");
  assert.deepEqual(hours.all, { value: 13.75, intervals: 3, entries: 2 });
  assert.deepEqual(day(hours.by_day_of_week, "Wednesday"), { label: "Wednesday", value: 5.5, intervals: 2, entries: 1 });
  assert.deepEqual(day(hours.by_day_of_week, "Tuesday"), { label: "Tuesday", value: 8.25, intervals: 1, entries: 1 });
  assert.deepEqual(day(hours.by_day_of_week, "Friday"), { label: "Friday", value: 0, intervals: 0, entries: 0 });
  assert.deepEqual(reasons(hours), reasons(durations));
});

const LEARNING = [
  src("l3", "2026-12-03", {
    learning: { lessons: [{ subject: "math ", attitude: "engaged", aptitude: "capable" }, { subject: "Art", attitude: "unfocused", aptitude: "prodigy" }] },
  }),
  src("l2", "2026-12-02", {
    learning: { lessons: [{ subject: "Math", attitude: "defiant", aptitude: "struggling" }, { subject: "MATH", attitude: "engaged" }, { subject: "Science" }] },
    grades: [{ subject: "Biology", grade: "A" }],
  }),
  src("l1", "2026-11-25", { learning: { lessons: [{ attitude: ["engaged"] }, { attitude: "bogus" }] }, grades: [{ subject: "Math", grade: "B" }] }),
  // Learning that is not an object holds no lessons.
  src("l0", "2026-11-24", { learning: [{ lessons: [{ subject: "History", attitude: "engaged" }] }] }),
];

test("learning: each lesson's attitude, and a subject's history from lesson subjects only", () => {
  const result = run(LEARNING, { topic: "learning", subject: "  MATH" });
  assert.deepEqual(result.subjects, ["Art", "math", "Science"]);

  const distribution = insight(result, "attitude_distribution");
  assert.equal(distribution.unit, "lessons");
  assert.deepEqual(distribution.categories, ["engaged", "unmotivated", "unfocused", "uninterested", "disruptive", "defiant"]);
  assert.deepEqual(distribution.all, {
    values: [
      { label: "engaged", value: 2, entries: 2 },
      { label: "unfocused", value: 1, entries: 1 },
      { label: "defiant", value: 1, entries: 1 },
    ],
    entries: 2,
  });
  // Science on 2026-12-02 has no attitude; on 2026-11-25 one attitude is a list and one is not a known value.
  assert.deepEqual(reasons(distribution), { "no attitude": 3 });

  // The grade for Math on 2026-11-25 has no lesson, so that day is not part of the history.
  const attitudes = insight(result, "attitude_history");
  assert.equal(attitudes.subject, "math");
  assert.deepEqual(attitudes.all, { values: [{ label: "engaged", value: 2, entries: 2 }, { label: "defiant", value: 1, entries: 1 }], entries: 2 });
  assert.deepEqual(
    attitudes.by_date.map((d) => [d.label, d.values.map((v) => [v.label, v.value])]),
    [["2026-12-02", [["engaged", 1], ["defiant", 1]]], ["2026-12-03", [["engaged", 1]]]],
  );
  assert.deepEqual(reasons(attitudes), {});

  const aptitudes = insight(result, "aptitude_history");
  assert.deepEqual(aptitudes.categories, ["prodigy", "capable", "struggling", "incapable"]);
  assert.deepEqual(aptitudes.all, {
    values: [
      { label: "capable", value: 1, entries: 1 },
      { label: "struggling", value: 1, entries: 1 },
    ],
    entries: 2,
  });
  assert.deepEqual(aptitudes.by_date.map((d) => [d.label, d.values[0].label]), [["2026-12-02", "struggling"], ["2026-12-03", "capable"]]);
  assert.deepEqual(reasons(aptitudes), { "no aptitude": 1 });
});

test("learning: without a subject the histories say what they need", () => {
  const result = run(LEARNING, { topic: "learning" });
  for (const id of ["attitude_history", "aptitude_history"]) {
    const i = insight(result, id);
    assert.match(i.needs, /subject/);
    assert.equal(i.all, undefined);
  }
  const unknown = insight(run(LEARNING, { topic: "learning", subject: "History" }), "attitude_history");
  assert.equal(unknown.subject, "History");
  assert.deepEqual(unknown.all, { values: [], entries: 0 });
  assert.deepEqual(unknown.by_date, []);
});

test("symptoms: most common first, counted once per entry, and one symptom's history", () => {
  const sources = [
    src("y3", "2026-12-03", { symptoms: ["Cough", "fever", "cough "] }),
    src("y2", "2026-12-02", { symptoms: ["headache", "Fever"] }),
    src("y1", "2026-11-27", { symptoms: ["fever"] }),
  ];
  const result = run(sources, { topic: "symptoms", symptom: "FEVER" });
  const common = insight(result, "most_common_symptoms");
  assert.deepEqual(common.categories, ["fever", "Cough", "headache"]);
  assert.deepEqual(common.all.values.map((v) => [v.label, v.value, v.entries]), [["fever", 3, 3], ["Cough", 1, 1], ["headache", 1, 1]]);
  assert.deepEqual(day(common.by_day_of_week, "Friday").values, [{ label: "fever", value: 1, entries: 1 }]);

  const history = insight(result, "symptom_history");
  assert.equal(history.symptom, "fever");
  assert.deepEqual(history.all, { value: 3, entries: 3 });
  assert.deepEqual(history.by_date, [
    { label: "2026-11-27", value: 1, entries: 1 },
    { label: "2026-12-02", value: 1, entries: 1 },
    { label: "2026-12-03", value: 1, entries: 1 },
  ]);
  assert.deepEqual(history.by_month.map((m) => [m.label, m.value]), [["2026-11", 1], ["2026-12", 2]]);

  assert.match(insight(run(sources, { topic: "symptoms" }), "symptom_history").needs, /symptom/);
});

test("expenses: totals per currency, by category and merchant, never mixed", () => {
  const result = run(
    [
      src("x4", "2026-12-03", { amount: 1250, currency: "USD", category: "Groceries", merchant: "Konbini" }),
      src("x3", "2026-12-02", { amount: 500, currency: "usd", category: "groceries " }),
      src("x2", "2026-12-02", { amount: 1200, currency: "JPY", category: "Travel", merchant: "JR" }),
      src("x1", "2026-11-30", { amount: 999, currency: "USD", merchant: "konbini" }),
      src("x0", "2026-11-29", { currency: "USD" }),
      src("xx", "2026-11-28", { amount: 100 }),
    ],
    { topic: "expenses" },
  );
  assert.deepEqual(result.insights.map((i) => [i.id, i.currency]), [
    ["spending_total", "JPY"], ["spending_by_category", "JPY"], ["spending_by_merchant", "JPY"],
    ["spending_total", "USD"], ["spending_by_category", "USD"], ["spending_by_merchant", "USD"],
  ]);
  const usd = insight(result, "spending_total", "USD");
  assert.equal(usd.unit, "USD");
  assert.deepEqual(usd.all, { value: 27.49, entries: 3 });
  assert.deepEqual(
    usd.by_day_of_week.filter((d) => d.entries).map((d) => [d.label, d.value]),
    [["Monday", 9.99], ["Wednesday", 5], ["Thursday", 12.5]],
  );
  assert.deepEqual(usd.by_month.map((m) => [m.label, m.value]), [["2026-11", 9.99], ["2026-12", 17.5]]);
  assert.deepEqual(reasons(usd), { "no amount": 1, "no currency": 1 });

  const categories = insight(result, "spending_by_category", "USD");
  assert.deepEqual(categories.categories, ["Groceries", null]);
  assert.deepEqual(categories.all.values, [
    { label: "Groceries", value: 17.5, entries: 2 },
    { label: null, value: 9.99, entries: 1 },
  ]);
  assert.equal(categories.by_month.length, 2);
  const merchants = insight(result, "spending_by_merchant", "USD");
  assert.deepEqual(merchants.all.values.map((v) => [v.label, v.value]), [["Konbini", 22.49], [null, 5]]);
  assert.deepEqual([merchants.by_day_of_week, merchants.by_month, merchants.by_date], [undefined, undefined, undefined]);
  assert.deepEqual(insight(result, "spending_total", "JPY").all, { value: 1200, entries: 1 });

  const none = run([src("x0", "2026-11-29", { currency: "USD" })], { topic: "expenses" }).insights;
  assert.equal(none.length, 1);
  assert.match(none[0].needs, /amount and a currency/);
  assert.deepEqual(reasons(none[0]), { "no amount": 1 });
});

test("the profile is reported as given", () => {
  const result = run([], { topic: "sleep", profile: { id: "p1", name: "Mia Doe" } });
  assert.deepEqual(result.profile, { id: "p1", name: "Mia Doe" });
});

test("no insight contains an average or a median, and every number is finite", () => {
  assert.ok(outputs.length >= 8);
  const walk = (value, path) => {
    if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (value && typeof value === "object") {
      for (const [key, v] of Object.entries(value)) {
        assert.doesNotMatch(key, /average|mean|median/i, path);
        walk(v, `${path}.${key}`);
      }
    } else if (typeof value === "number") assert.ok(Number.isFinite(value), path);
  };
  outputs.forEach((o, i) => walk(o, `output ${i}`));
});
