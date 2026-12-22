// Randomized checks: hundreds of generated households, including malformed
// fields, must give insights whose parts add up to their totals, match an
// independent count, and do not depend on record order or time zone.
import assert from "node:assert/strict";
import test from "node:test";
import { APTITUDES, LEARNING_ATTITUDES } from "@ntsh.fyi/sdk";
import { buildInsights } from "../dist/insights.js";

const CASES = 300;
const TOPICS = ["meals", "sleep", "learning", "symptoms", "expenses"];

function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n) => String(n).padStart(2, "0");
const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const secs = (t) => {
  const m = typeof t === "string" ? TIME_RE.exec(t) : null;
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0) : undefined;
};
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/** A household's records in a random range, newest first, with some fields of the wrong type or format. */
function household(seed) {
  const r = random(seed);
  const int = (n) => Math.floor(r() * n);
  const pick = (xs) => xs[int(xs.length)];
  const maybe = (p, make) => (r() < p ? make() : undefined);
  const time = () => (r() < 0.12 ? pick(["25:00", "7:30", 730, null, "12:60", ""]) : `${pad(int(24))}:${pad(int(60))}${r() < 0.15 ? `:${pad(int(60))}` : ""}`);
  const list = (max, make) => (r() < 0.05 ? pick(["x", 5, null, {}]) : Array.from({ length: int(max + 1) }, () => (r() < 0.05 ? pick([null, 5, "meal"]) : make())));

  const from = addDays("2020-01-01", int(4000));
  const days = 1 + int(r() < 0.2 ? 1830 : 120);
  const to = addDays(from, days - 1);
  const journal = [];
  const expenses = [];
  for (let i = 0, n = int(r() < 0.1 ? 0 : 150); i < n; i++) {
    const date = addDays(from, int(days));
    journal.push({
      id: `j${i}`,
      date,
      payload: {
        meals: list(4, () => ({ time: maybe(0.9, time), ate_well: maybe(0.8, () => pick([true, false, true, "yes"])) })),
        sleep: list(3, () => ({ start: maybe(0.9, time), stop: maybe(0.85, time) })),
        learning: r() < 0.05 ? pick([[], "x", { lessons: "x" }]) : {
          lessons: list(3, () => ({
            subject: pick(["Math", " math", "MATH ", "Art", "art", "", 7, undefined]),
            attitude: pick([...LEARNING_ATTITUDES, "bogus", ["engaged"], undefined]),
            aptitude: pick([...APTITUDES, "genius", undefined]),
          })),
        },
        grades: list(2, () => ({ subject: pick(["Biology", "Math"]), grade: "A" })),
        symptoms: list(3, () => pick(["cough", "Cough ", "fever", "FEVER", "rash", "", 3])),
      },
    });
    expenses.push({
      id: `x${i}`,
      date,
      payload: {
        amount: r() < 0.08 ? pick([undefined, "12", 1.5]) : int(60000) - 500,
        currency: pick(["USD", "usd", " EUR", "JPY", "EUR", undefined, "US"]),
        category: pick(["Food", "food ", "Travel", undefined, ""]),
        merchant: pick(["Konbini", "konbini", "JR", "Cafe", undefined]),
      },
    });
  }
  const newestFirst = (a, b) => b.date.localeCompare(a.date);
  return { from, to, days, journal: journal.sort(newestFirst), expenses: expenses.sort(newestFirst), r };
}

function build(h, topic, extra = {}) {
  return buildInsights(topic === "expenses" ? h.expenses : h.journal, { topic, from: h.from, to: h.to, ...extra });
}

/** Every split of an insight adds up to its value for the whole range. */
function checkParts(i) {
  const close = (a, b, slack) => assert.ok(Math.abs(a - b) <= slack + 1e-9, `${i.id}: ${a} vs ${b}`);
  const splits = [i.by_day_of_week, i.by_month, i.by_date].filter(Boolean);
  assert.equal(splits.length === 0, i.id === "spending_by_merchant", `${i.id}: which insights have splits`);
  const rounding = i.unit === "hours" ? 0.005 : i.currency ? 1e-6 : 0;
  for (const groups of splits) {
    assert.equal(sum(groups.map((g) => g.entries)), i.all.entries, `${i.id} entries`);
    if (i.categories) {
      for (const v of i.all.values) {
        const parts = groups.flatMap((g) => g.values.filter((x) => x.label === v.label));
        close(sum(parts.map((p) => p.value)), v.value, rounding * groups.length);
        assert.equal(sum(parts.map((p) => p.entries)), v.entries);
        if ("out_of" in v) assert.equal(sum(parts.map((p) => p.out_of)), v.out_of);
      }
      for (const g of groups) for (const x of g.values) assert.ok(i.all.values.some((v) => v.label === x.label));
    } else if (i.unit === "%") {
      assert.equal(sum(groups.map((g) => g.completed)), i.all.completed);
      assert.equal(sum(groups.map((g) => g.out_of)), i.all.out_of);
    } else {
      close(sum(groups.map((g) => g.value)), i.all.value, rounding * groups.length);
      if ("intervals" in i.all) assert.equal(sum(groups.map((g) => g.intervals)), i.all.intervals);
    }
  }
  if (i.categories) {
    for (const g of [i.all, ...splits.flat()]) {
      const at = g.values.map((v) => i.categories.indexOf(v.label));
      assert.ok(at.every((x, k) => x >= 0 && (k === 0 || x > at[k - 1])), `${i.id}: values follow the categories`);
      for (const v of g.values) assert.ok(v.entries > 0 && v.value !== undefined);
    }
  }
  for (const g of [i.all, ...splits.flat()]) {
    if (i.unit === "%") assert.ok(g.value === null ? g.out_of === 0 : g.value >= 0 && g.value <= 100);
  }
}

function walkNumbers(value) {
  if (Array.isArray(value)) value.forEach(walkNumbers);
  else if (value && typeof value === "object") {
    for (const [key, v] of Object.entries(value)) {
      assert.doesNotMatch(key, /average|mean|median/i);
      walkNumbers(v);
    }
  } else if (typeof value === "number") assert.ok(Number.isFinite(value));
}

test(`${CASES} random households: parts add up, the calendar covers the range, nothing averaged`, () => {
  for (let seed = 1; seed <= CASES; seed++) {
    const h = household(seed);
    for (const topic of TOPICS) {
      const result = build(h, topic, topic === "learning" ? { subject: "math" } : topic === "symptoms" ? { symptom: "Fever" } : {});
      assert.equal(result.range.days, h.days);
      assert.equal(sum(result.days.by_day_of_week.map((d) => d.days_in_range)), h.days);
      assert.equal(sum(result.days.by_month.map((d) => d.days_in_range)), h.days);
      assert.equal(sum(result.days.by_day_of_week.map((d) => d.records)), result.records);
      assert.ok(result.days.by_day_of_week.every((d) => Math.abs(d.days_in_range - h.days / 7) < 1));
      walkNumbers(result);
      for (const i of result.insights) if (i.all) checkParts(i);
    }
  }
});

test("random households: totals match an independent count", () => {
  for (let seed = 1; seed <= CASES; seed++) {
    const h = household(seed);
    const items = (key) => h.journal.flatMap((e) => (Array.isArray(e.payload[key]) ? e.payload[key].filter((x) => x && typeof x === "object" && !Array.isArray(x)) : []));
    const meals = build(h, "meals").insights;
    const timed = items("meals").filter((m) => secs(m.time) !== undefined);
    assert.equal(sum(meals[0].all.values.map((v) => v.value)), timed.length);
    assert.equal(timed.length + (meals[0].excluded?.find((e) => e.reason === "no time")?.count ?? 0), items("meals").length);
    const answered = items("meals").filter((m) => typeof m.ate_well === "boolean");
    assert.equal(meals[2].all.out_of, answered.length);
    assert.equal(meals[2].all.completed, answered.filter((m) => m.ate_well).length);

    const sleep = build(h, "sleep").insights;
    const lengths = items("sleep")
      .map((s) => [secs(s.start), secs(s.stop)])
      .filter(([a, b]) => a !== undefined && b !== undefined && a !== b)
      .map(([a, b]) => (b - a + 86400) % 86400);
    assert.equal(sleep[3].all.value, Math.round((sum(lengths) / 3600) * 100) / 100);
    assert.equal(sleep[3].all.intervals, lengths.length);
    assert.ok(lengths.every((l) => l > 0 && l < 86400));

    const expected = new Map();
    for (const { payload: p } of h.expenses) {
      const currency = typeof p.currency === "string" ? p.currency.trim().toUpperCase() : "";
      if (Number.isInteger(p.amount) && /^[A-Z]{3}$/.test(currency)) expected.set(currency, (expected.get(currency) ?? 0) + p.amount);
    }
    const totals = build(h, "expenses").insights.filter((i) => i.id === "spending_total" && i.currency);
    assert.deepEqual(totals.map((i) => i.currency), [...expected.keys()].sort());
    for (const i of totals) assert.equal(i.all.value, expected.get(i.currency) / (i.currency === "JPY" ? 1 : 100));

    const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);
    const lessons = h.journal.flatMap((e) => (isObj(e.payload.learning) && Array.isArray(e.payload.learning.lessons) ? e.payload.learning.lessons.filter(isObj) : []));
    const learning = build(h, "learning", { subject: "math" }).insights;
    const withAttitude = lessons.filter((l) => LEARNING_ATTITUDES.includes(l.attitude));
    assert.equal(sum(learning[0].all.values.map((v) => v.value)), withAttitude.length);
    assert.equal(withAttitude.length + (learning[0].excluded?.find((e) => e.reason === "no attitude")?.count ?? 0), lessons.length);
    const math = lessons.filter((l) => typeof l.subject === "string" && l.subject.trim().toLowerCase() === "math");
    assert.equal(sum(learning[1].all.values.map((v) => v.value)), math.filter((l) => LEARNING_ATTITUDES.includes(l.attitude)).length);
    assert.equal(sum(learning[2].all.values.map((v) => v.value)), math.filter((l) => APTITUDES.includes(l.aptitude)).length);

    const history = build(h, "symptoms", { symptom: "fever" }).insights[1];
    const withFever = h.journal.filter((e) => Array.isArray(e.payload.symptoms) && e.payload.symptoms.some((s) => typeof s === "string" && s.trim().toLowerCase() === "fever"));
    assert.equal(history.all.value, withFever.length);
  }
});

test("random households: record order, time zone and repeated runs change nothing", () => {
  const lower = (value) => JSON.parse(JSON.stringify(value), (_, v) => (typeof v === "string" ? v.toLowerCase() : v));
  const shuffle = (xs, r) => {
    const out = [...xs];
    for (let k = out.length - 1; k > 0; k--) {
      const j = Math.floor(r() * (k + 1));
      [out[k], out[j]] = [out[j], out[k]];
    }
    return out;
  };
  const zone = process.env.TZ;
  try {
    for (let seed = 1; seed <= 60; seed++) {
      const h = household(seed);
      const before = JSON.stringify([h.journal, h.expenses]);
      for (const topic of TOPICS) {
        const extra = topic === "learning" ? { subject: "Math" } : {};
        process.env.TZ = "UTC";
        const base = build(h, topic, extra);
        assert.deepEqual(build(h, topic, extra), base);
        for (const tz of ["America/Los_Angeles", "Pacific/Kiritimati", "Asia/Kolkata"]) {
          process.env.TZ = tz;
          assert.deepEqual(build(h, topic, extra), base, `${topic} in ${tz}`);
        }
        const mixed = { ...h, journal: shuffle(h.journal, h.r), expenses: shuffle(h.expenses, h.r) };
        const reordered = build(mixed, topic, extra);
        // Only the chosen spelling of a name may depend on which record is newest.
        assert.deepEqual(lower({ ...reordered, subjects: undefined }), lower({ ...base, subjects: undefined }), `${topic} reordered`);
      }
      assert.equal(JSON.stringify([h.journal, h.expenses]), before, "records are not changed");
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
