/**
 * Insights: chart-ready counts and totals from journal entries and expenses.
 * Each value is given for the whole date range, by day of week and by
 * calendar month, with the number of records behind it. No averages or
 * medians are calculated.
 */

import { APTITUDES, LEARNING_ATTITUDES } from "@ntsh.fyi/sdk";
import { addDays, fromMinorUnits, isObject, nameKey, type Obj } from "./records.js";

export const TOPICS = ["meals", "sleep", "learning", "symptoms", "expenses"] as const;
export type Topic = (typeof TOPICS)[number];

/** A journal entry or expense: its id, date and payload. */
export interface Source {
  id: string;
  date: string;
  payload: Obj;
}

export interface InsightOptions {
  topic: Topic;
  from: string;
  to: string;
  /** The profile the records were limited to, or null for every record. */
  profile?: { id: string; name: string } | null;
  /** Learning: the lesson subject whose attitude and aptitude history is wanted. */
  subject?: string;
  /** Symptoms: the symptom whose observation history is wanted. */
  symptom?: string;
}

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const HOURS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`);
/** Sleep usually starts in the evening, so its hours run from noon to noon. */
const NOON_HOURS = [...HOURS.slice(12), ...HOURS.slice(0, 12)];
const DURATIONS = Array.from({ length: 24 }, (_, h) => `${h}–${h + 1} h`);
const HOUR_SECONDS = 3600;
const DAY_SECONDS = 24 * HOUR_SECONDS;
/** Category key for expenses without a category or merchant; shown with the label null. */
const NONE = "";

const weekday = (date: string) => WEEKDAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7];
const month = (date: string) => date.slice(0, 7);
const objects = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObject) : []);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.trim() !== "") : []);
const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

/** Seconds after midnight for "HH:MM" or "HH:MM:SS"; whole seconds keep sums exact in any order. */
function seconds(time: unknown): number | undefined {
  const m = typeof time === "string" ? /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(time) : null;
  return m ? Number(m[1]) * HOUR_SECONDS + Number(m[2]) * 60 + Number(m[3] ?? 0) : undefined;
}

const hourOf = (secs: number) => HOURS[Math.floor(secs / HOUR_SECONDS)];

// ---------------------------------------------------------------------------
// Tallies: values per group (all, a weekday, a month or a date) and category
// ---------------------------------------------------------------------------

interface Cell {
  value: number;
  ids: Set<string>;
  counts: Record<string, number>;
}

class Tally {
  readonly cells = new Map<string, Map<string, Cell>>();
  readonly excluded = new Map<string, number>();

  /**
   * With history, values are also given per date. Without splits, values are
   * given for the whole range only, not by day of week or month.
   */
  constructor(
    readonly history = false,
    readonly splits = true,
  ) {}

  /** Adds an observation from one record to every group its date belongs to. */
  add(source: Source, category: string, value = 1, counts: Record<string, number> = {}): void {
    const groups = ["all"];
    if (this.splits) groups.push(`w:${weekday(source.date)}`, `m:${month(source.date)}`);
    if (this.history) groups.push(`d:${source.date}`);
    for (const group of groups) {
      let categories = this.cells.get(group);
      if (!categories) this.cells.set(group, (categories = new Map()));
      let cell = categories.get(category);
      if (!cell) categories.set(category, (cell = { value: 0, ids: new Set(), counts: {} }));
      cell.value += value;
      cell.ids.add(source.id);
      for (const [key, n] of Object.entries(counts)) cell.counts[key] = (cell.counts[key] ?? 0) + n;
    }
  }

  exclude(reason: string): void {
    this.excluded.set(reason, (this.excluded.get(reason) ?? 0) + 1);
  }

  /** Records left out and why, in alphabetical order of the reasons. */
  exclusions(): { reason: string; count: number }[] {
    return [...this.excluded].sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => ({ reason, count }));
  }
}

interface Spec {
  id: string;
  question: string;
  unit: string;
  axes: { category?: string; value: string };
  /** Categories in display order; "ranked" orders them by their value over the whole range, highest first. */
  categories?: readonly string[] | "ranked";
  /** Labels for category keys, when they differ from the keys. */
  labels?: Map<string, string | null>;
  /** The fields of one value; the cell is missing when nothing was recorded. */
  point?: (cell: Cell | undefined) => Obj;
  extra?: Obj;
}

const plain = (cell: Cell | undefined): Obj => ({ value: cell?.value ?? 0 });

function render(spec: Spec, tally: Tally, months: string[]): Obj {
  const point = spec.point ?? plain;
  const whole = tally.cells.get("all") ?? new Map<string, Cell>();
  const categories =
    spec.categories === "ranked"
      ? [...whole.entries()].sort(([a, x], [b, y]) => y.value - x.value || a.localeCompare(b)).map(([key]) => key)
      : spec.categories;
  const label = (key: string) => (spec.labels?.has(key) ? spec.labels.get(key)! : key);

  const group = (name: string): Obj => {
    const cells = tally.cells.get(name);
    const entries = new Set([...(cells?.values() ?? [])].flatMap((c) => [...c.ids])).size;
    if (!categories) return { ...point(cells?.get("")), entries };
    const values = categories
      .filter((key) => cells?.has(key))
      .map((key) => ({ label: label(key), ...point(cells!.get(key)), entries: cells!.get(key)!.ids.size }));
    return { values, entries };
  };

  const out: Obj = { id: spec.id, question: spec.question, ...spec.extra, unit: spec.unit, axes: spec.axes };
  if (categories) out.categories = categories.map(label);
  out.all = group("all");
  if (tally.splits) {
    out.by_day_of_week = WEEKDAYS.map((day) => ({ label: day, ...group(`w:${day}`) }));
    out.by_month = months.map((m) => ({ label: m, ...group(`m:${m}`) }));
  }
  if (tally.history) {
    const dates = [...tally.cells.keys()].filter((g) => g.startsWith("d:")).sort();
    out.by_date = dates.map((g) => ({ label: g.slice(2), ...group(g) }));
  }
  if (tally.excluded.size) out.excluded = tally.exclusions();
  return out;
}

/** The display spelling for each name key: the spelling in the newest record. */
function spellings(names: Iterable<string>, into = new Map<string, string | null>()): Map<string, string | null> {
  for (const name of names) if (!into.has(nameKey(name))) into.set(nameKey(name), name.trim());
  return into;
}

// ---------------------------------------------------------------------------
// Topics
// ---------------------------------------------------------------------------

function meals(sources: Source[], months: string[]): Obj[] {
  const times = new Tally();
  const byTime = new Tally();
  const share = new Tally();
  for (const source of sources) {
    for (const meal of objects(source.payload.meals)) {
      const time = seconds(meal.time);
      const answered = typeof meal.ate_well === "boolean";
      const completed = meal.ate_well === true ? 1 : 0;
      if (time === undefined) {
        times.exclude("no time");
        byTime.exclude("no time");
      } else {
        times.add(source, hourOf(time));
        if (answered) byTime.add(source, hourOf(time), completed, { out_of: 1 });
        else byTime.exclude("no ate_well answer");
      }
      if (answered) share.add(source, "", completed, { out_of: 1 });
      else share.exclude("no ate_well answer");
    }
  }
  const completedOf = (cell: Cell | undefined): Obj => ({ value: cell?.value ?? 0, out_of: cell?.counts.out_of ?? 0 });
  return [
    render({ id: "meal_times", question: "What time are meals served?", unit: "meals", axes: { category: "Hour of day", value: "Meals" }, categories: HOURS }, times, months),
    render(
      {
        id: "completed_meals_by_time",
        question: "Which serving times correspond with most completed meals?",
        unit: "meals",
        axes: { category: "Hour of day", value: "Completed meals" },
        categories: HOURS,
        point: completedOf,
      },
      byTime,
      months,
    ),
    render(
      {
        id: "completed_meals_share",
        question: "What percentage of meals are completed?",
        unit: "%",
        axes: { value: "Meals completed (%)" },
        point: (cell) => {
          const outOf = cell?.counts.out_of ?? 0;
          return { value: outOf ? round((100 * (cell?.value ?? 0)) / outOf, 1) : null, completed: cell?.value ?? 0, out_of: outOf };
        },
      },
      share,
      months,
    ),
  ];
}

function sleep(sources: Source[], months: string[]): Obj[] {
  const intervals = new Tally();
  const starts = new Tally();
  const durations = new Tally();
  const hours = new Tally();
  for (const source of sources) {
    for (const interval of objects(source.payload.sleep)) {
      const start = seconds(interval.start);
      const stop = seconds(interval.stop);
      if (start === undefined && stop === undefined) intervals.exclude("no start or stop time");
      else intervals.add(source, "");
      if (start === undefined) starts.exclude("no start time");
      else starts.add(source, hourOf(start));

      if (start === undefined || stop === undefined) {
        const missing = start === undefined && stop === undefined ? "no start or stop time" : start === undefined ? "no start time" : "no stop time";
        durations.exclude(missing);
        hours.exclude(missing);
        continue;
      }
      // A stop at or before the start time is on the next day.
      const length = (stop - start + DAY_SECONDS) % DAY_SECONDS;
      if (length === 0) {
        durations.exclude("same start and stop time");
        hours.exclude("same start and stop time");
        continue;
      }
      durations.add(source, DURATIONS[Math.floor(length / HOUR_SECONDS)]);
      hours.add(source, "", length, { intervals: 1 });
    }
  }
  return [
    render({ id: "sleep_intervals", question: "What is the number of sleep intervals?", unit: "sleep intervals", axes: { value: "Sleep intervals" } }, intervals, months),
    render(
      { id: "sleep_start_times", question: "What time do sleep intervals begin?", unit: "sleep intervals", axes: { category: "Hour of day", value: "Sleep intervals" }, categories: NOON_HOURS },
      starts,
      months,
    ),
    render(
      { id: "sleep_durations", question: "How long do sleep intervals last?", unit: "sleep intervals", axes: { category: "Duration", value: "Sleep intervals" }, categories: DURATIONS },
      durations,
      months,
    ),
    render(
      {
        id: "hours_slept",
        question: "What is the total number of hours slept across sleep intervals?",
        unit: "hours",
        axes: { value: "Hours slept" },
        point: (cell) => ({ value: round((cell?.value ?? 0) / HOUR_SECONDS, 2), intervals: cell?.counts.intervals ?? 0 }),
      },
      hours,
      months,
    ),
  ];
}

const ATTITUDES: readonly string[] = LEARNING_ATTITUDES;
const LEVELS: readonly string[] = APTITUDES;
const attitudesOf = (item: Obj) => [...new Set(strings(item.attitude).filter((a) => ATTITUDES.includes(a)))];

function learning(sources: Source[], months: string[], subject: string | undefined): { insights: Obj[]; subjects: string[] } {
  const subjects = new Map<string, string | null>();
  const distribution = new Tally();
  const attitudes = new Tally(true);
  const aptitudes = new Tally(true);
  const wanted = subject === undefined ? undefined : nameKey(subject);
  for (const source of sources) {
    for (const item of objects(source.payload.learning)) {
      const lessons = objects(item.lessons);
      const named = lessons.map((l) => l.subject).filter((s): s is string => typeof s === "string" && s.trim() !== "");
      spellings(named, subjects);
      const shown = attitudesOf(item);
      if (shown.length) for (const a of shown) distribution.add(source, a);
      else distribution.exclude("no attitude");

      if (wanted === undefined) continue;
      const mine = lessons.filter((l) => typeof l.subject === "string" && nameKey(l.subject) === wanted);
      if (!mine.length) continue;
      // The attitude of a learning record counts once for each subject among its lessons.
      if (shown.length) for (const a of shown) attitudes.add(source, a);
      else attitudes.exclude("no attitude");
      for (const lesson of mine) {
        if (typeof lesson.aptitude === "string" && LEVELS.includes(lesson.aptitude)) aptitudes.add(source, lesson.aptitude);
        else aptitudes.exclude("no aptitude");
      }
    }
  }
  const listed = [...subjects.values()].filter((s): s is string => s !== null).sort((a, b) => a.localeCompare(b));
  const insights = [
    render(
      {
        id: "attitude_distribution",
        question: "What is the learning attitude distribution for a given time period?",
        unit: "learning records",
        axes: { category: "Attitude", value: "Learning records" },
        categories: ATTITUDES,
      },
      distribution,
      months,
    ),
  ];
  const history = (id: string, question: string, spec: Omit<Spec, "id" | "question">, tally: Tally): Obj =>
    wanted === undefined
      ? { id, question, needs: "Call again with subject set to one of the subjects listed." }
      : render({ id, question, extra: { subject: subjects.get(wanted) ?? subject!.trim() }, ...spec }, tally, months);
  insights.push(
    history(
      "attitude_history",
      "What is the learning attitude history for a given subject?",
      { unit: "learning records", axes: { category: "Attitude", value: "Learning records" }, categories: ATTITUDES },
      attitudes,
    ),
    history("aptitude_history", "What is the aptitude history for a given subject?", { unit: "lessons", axes: { category: "Aptitude", value: "Lessons" }, categories: LEVELS }, aptitudes),
  );
  return { insights, subjects: listed };
}

function symptoms(sources: Source[], months: string[], symptom: string | undefined): Obj[] {
  const labels = new Map<string, string | null>();
  const common = new Tally();
  const history = new Tally(true);
  const wanted = symptom === undefined ? undefined : nameKey(symptom);
  for (const source of sources) {
    const names = strings(source.payload.symptoms);
    spellings(names, labels);
    const keys = new Set(names.map(nameKey));
    for (const key of keys) common.add(source, key);
    if (wanted !== undefined && keys.has(wanted)) history.add(source, "");
  }
  return [
    render(
      {
        id: "most_common_symptoms",
        question: "What are the most common symptoms?",
        unit: "journal entries",
        axes: { category: "Symptom", value: "Journal entries" },
        categories: "ranked",
        labels,
      },
      common,
      months,
    ),
    wanted === undefined
      ? { id: "symptom_history", question: "What is the observation history for a given symptom?", needs: "Call again with symptom set to one of the symptoms in most_common_symptoms." }
      : render(
          {
            id: "symptom_history",
            question: "What is the observation history for a given symptom?",
            extra: { symptom: labels.get(wanted) ?? symptom!.trim() },
            unit: "journal entries",
            axes: { value: "Journal entries" },
          },
          history,
          months,
        ),
  ];
}

function expenses(sources: Source[], months: string[]): Obj[] {
  const byCurrency = new Map<string, { total: Tally; category: Tally; merchant: Tally }>();
  const categoryLabels = new Map<string, string | null>([[NONE, null]]);
  const merchantLabels = new Map<string, string | null>([[NONE, null]]);
  const skipped = new Tally();
  for (const source of sources) {
    const { amount, category, merchant } = source.payload;
    const currency = typeof source.payload.currency === "string" ? source.payload.currency.trim().toUpperCase() : "";
    if (!Number.isInteger(amount)) {
      skipped.exclude("no amount");
      continue;
    }
    if (!/^[A-Z]{3}$/.test(currency)) {
      skipped.exclude("no currency");
      continue;
    }
    let tallies = byCurrency.get(currency);
    // Merchants are many and mostly visited rarely, so their totals cover the whole range only.
    if (!tallies) byCurrency.set(currency, (tallies = { total: new Tally(), category: new Tally(), merchant: new Tally(false, false) }));
    const cat = typeof category === "string" && category.trim() ? category : undefined;
    const shop = typeof merchant === "string" && merchant.trim() ? merchant : undefined;
    if (cat) spellings([cat], categoryLabels);
    if (shop) spellings([shop], merchantLabels);
    tallies.total.add(source, "", amount as number);
    tallies.category.add(source, cat ? nameKey(cat) : NONE, amount as number);
    tallies.merchant.add(source, shop ? nameKey(shop) : NONE, amount as number);
  }
  const out: Obj[] = [];
  for (const currency of [...byCurrency.keys()].sort()) {
    const tallies = byCurrency.get(currency)!;
    for (const tally of [tallies.total, tallies.category, tallies.merchant]) for (const [reason, n] of skipped.excluded) tally.excluded.set(reason, n);
    const money = (cell: Cell | undefined): Obj => ({ value: Number(fromMinorUnits(cell?.value ?? 0, currency)) });
    const base = { extra: { currency }, unit: currency, point: money };
    out.push(
      render({ id: "spending_total", question: "How much was spent?", axes: { value: `Amount spent (${currency})` }, ...base }, tallies.total, months),
      render(
        { id: "spending_by_category", question: "How much was spent per category?", axes: { category: "Category", value: `Amount spent (${currency})` }, categories: "ranked", labels: categoryLabels, ...base },
        tallies.category,
        months,
      ),
      render(
        { id: "spending_by_merchant", question: "How much was spent per merchant?", axes: { category: "Merchant", value: `Amount spent (${currency})` }, categories: "ranked", labels: merchantLabels, ...base },
        tallies.merchant,
        months,
      ),
    );
  }
  if (!out.length) {
    const none: Obj = { id: "spending_total", question: "How much was spent?", needs: "Expenses with an amount and a currency in this date range." };
    if (skipped.excluded.size) none.excluded = skipped.exclusions();
    out.push(none);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

/** Days of each weekday and month in the range, and the records dated on them. */
function calendar(from: string, to: string, sources: Source[]): { by_day_of_week: Obj[]; by_month: Obj[] } {
  const weekdays = new Map(WEEKDAYS.map((day) => [day, { label: day, days_in_range: 0, records: 0 }]));
  const months = new Map<string, { label: string; days_in_range: number; records: number }>();
  for (let date = from; date <= to; date = addDays(date, 1)) {
    weekdays.get(weekday(date))!.days_in_range++;
    const m = month(date);
    if (!months.has(m)) months.set(m, { label: m, days_in_range: 0, records: 0 });
    months.get(m)!.days_in_range++;
  }
  for (const source of sources) {
    weekdays.get(weekday(source.date))!.records++;
    const m = months.get(month(source.date));
    if (m) m.records++;
  }
  return { by_day_of_week: [...weekdays.values()], by_month: [...months.values()] };
}

/**
 * Insights for one topic. Sources must be dated within the range and ordered
 * newest first, so names are shown as they were last spelled.
 */
export function buildInsights(sources: Source[], options: InsightOptions): Obj {
  const days = calendar(options.from, options.to, sources);
  const months = days.by_month.map((m) => String(m.label));
  const out: Obj = {
    topic: options.topic,
    range: { from: options.from, to: options.to, days: days.by_month.reduce((n, m) => n + Number(m.days_in_range), 0) },
    profile: options.profile ?? null,
    records: sources.length,
    days,
  };
  switch (options.topic) {
    case "meals":
      out.insights = meals(sources, months);
      break;
    case "sleep":
      out.insights = sleep(sources, months);
      break;
    case "learning": {
      const { insights, subjects } = learning(sources, months, options.subject);
      out.subjects = subjects;
      out.insights = insights;
      break;
    }
    case "symptoms":
      out.insights = symptoms(sources, months, options.symptom);
      break;
    case "expenses":
      out.insights = expenses(sources, months);
      break;
  }
  return out;
}
