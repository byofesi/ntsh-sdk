/**
 * Record handling that never loses data by accident: additive merges with
 * explicit overwrite, remove and clear, plus matching, money and dates.
 */

import { isDeepStrictEqual } from "node:util";

export type Obj = Record<string, unknown>;
type Segment = string | number;

export function isObject(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a value holds nothing: missing, null, "", [] or an object of such values. */
export function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isObject(value)) return Object.values(value).every(isEmpty);
  return false;
}

/** Short JSON rendering for messages. */
export function preview(value: unknown, max = 160): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// ---------------------------------------------------------------------------
// Field paths: "dossier.other", "learning.lessons[0].notes"
// ---------------------------------------------------------------------------

export function parsePath(path: string): Segment[] | undefined {
  const segments: Segment[] = [];
  for (const part of path.trim().replace(/^payload\./, "").split(".")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)((?:\[\d+\])*)$/.exec(part);
    if (!match) return undefined;
    segments.push(match[1]);
    for (const index of match[2].matchAll(/\[(\d+)\]/g)) segments.push(Number(index[1]));
  }
  return segments;
}

export function formatPath(segments: readonly Segment[]): string {
  return segments.map((s, i) => (typeof s === "number" ? `[${s}]` : i === 0 ? s : `.${s}`)).join("");
}

function getAt(root: unknown, segments: readonly Segment[]): unknown {
  let node = root;
  for (const s of segments) {
    if (typeof s === "number") node = Array.isArray(node) ? node[s] : undefined;
    else node = isObject(node) ? node[s] : undefined;
  }
  return node;
}

// ---------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------

export interface Change {
  path: string;
  kind: "added" | "changed" | "removed" | "kept";
  before?: unknown;
  after?: unknown;
}

export interface MergeOptions {
  /** Fields whose existing values the caller means to replace. */
  overwrite?: readonly string[];
  /** List items to take out, keyed by field path. */
  remove?: Obj;
  /** Fields to empty completely. */
  clear?: readonly string[];
}

export interface MergeResult {
  value: Obj;
  changes: Change[];
  problems: string[];
}

/** Whether any change replaces or deletes something that was stored. */
export function isDestructive(changes: readonly Change[]): boolean {
  return changes.some((c) => c.kind === "changed" || c.kind === "removed");
}

function itemMatches(item: unknown, wanted: unknown): boolean {
  if (isObject(wanted) && isObject(item)) {
    const keys = Object.keys(wanted);
    return keys.length > 0 && keys.every((k) => isDeepStrictEqual(item[k], wanted[k]));
  }
  return isDeepStrictEqual(item, wanted);
}

/**
 * Applies changes to a copy of a stored record. Nothing stored is replaced or
 * removed unless the caller names it: new fields and list items are added,
 * identical list items are skipped, `overwrite` allows replacing named values,
 * `remove` takes out list items that each match exactly one stored item, and
 * `clear` empties named fields. Every refused step is reported as a problem;
 * callers must save nothing when there are problems.
 */
export function mergeRecord(existing: Obj, incoming: Obj, options: MergeOptions = {}): MergeResult {
  const value = structuredClone(existing);
  const changes: Change[] = [];
  const problems: string[] = [];

  const paths = (list: readonly string[] | undefined, label: string): Set<string> => {
    const out = new Set<string>();
    for (const p of list ?? []) {
      const segments = typeof p === "string" ? parsePath(p) : undefined;
      if (!segments) problems.push(`${label}: ${preview(p)} is not a field name`);
      else out.add(formatPath(segments));
    }
    return out;
  };
  const overwrite = paths(options.overwrite, "overwrite");

  for (const path of paths(options.clear, "clear")) {
    const segments = parsePath(path)!;
    const parent = getAt(value, segments.slice(0, -1));
    const key = segments[segments.length - 1];
    if (typeof key === "number" || !isObject(parent)) {
      problems.push(`clear: ${path} is not a field of this record; to take out one list item, use remove`);
      continue;
    }
    if (isEmpty(parent[key])) continue;
    changes.push({ path, kind: "removed", before: parent[key] });
    delete parent[key];
  }

  for (const [path, items] of Object.entries(options.remove ?? {})) {
    const segments = parsePath(path);
    if (!segments) {
      problems.push(`remove: ${preview(path)} is not a field name`);
      continue;
    }
    const name = formatPath(segments);
    if (!Array.isArray(items) || items.length === 0) {
      problems.push(`remove.${name}: give a list of the items to take out`);
      continue;
    }
    const list = getAt(value, segments);
    if (!Array.isArray(list) || list.length === 0) {
      problems.push(`remove.${name}: this record has no list items there`);
      continue;
    }
    const picked = new Set<number>();
    for (const wanted of items) {
      const hits = list.flatMap((item, i) => (itemMatches(item, wanted) ? [i] : []));
      if (hits.length === 0) {
        problems.push(`remove.${name}: nothing matches ${preview(wanted)}. The stored items are: ${preview(list, 800)}`);
      } else if (hits.length > 1) {
        problems.push(
          `remove.${name}: ${preview(wanted)} matches ${hits.length} items; add details so it matches exactly one: ${preview(hits.map((i) => list[i]), 800)}`,
        );
      } else if (picked.has(hits[0])) {
        problems.push(`remove.${name}: ${preview(wanted)} matches an item already being removed`);
      } else {
        picked.add(hits[0]);
      }
    }
    for (const i of [...picked].sort((a, b) => b - a)) {
      changes.push({ path: name, kind: "removed", before: list[i] });
      list.splice(i, 1);
    }
  }

  const mergeInto = (target: Obj, source: Obj, at: Segment[]) => {
    for (const [key, next] of Object.entries(source)) {
      if (next === undefined) continue;
      const segments = [...at, key];
      const path = formatPath(segments);
      const current = target[key];
      if (next === null) {
        if (!isEmpty(current)) problems.push(`${path}: to empty this field, name it in clear instead of sending null`);
        continue;
      }
      if (isEmpty(current)) {
        if (isEmpty(next)) continue;
        target[key] = structuredClone(next);
        if (Array.isArray(next)) for (const item of next) changes.push({ path, kind: "added", after: item });
        else changes.push({ path, kind: "added", after: next });
        continue;
      }
      if (Array.isArray(current)) {
        if (!Array.isArray(next)) {
          problems.push(`${path}: is a list; send a list with the items to add`);
        } else if (overwrite.has(path)) {
          problems.push(
            `${path}: a whole list is never replaced. Send only the items to add, use remove to take out items, or clear to empty the list`,
          );
        } else {
          for (const item of next) {
            if (current.some((c) => isDeepStrictEqual(c, item))) {
              changes.push({ path, kind: "kept", after: item });
            } else {
              current.push(structuredClone(item));
              changes.push({ path, kind: "added", after: item });
            }
          }
        }
        continue;
      }
      if (isObject(current) && isObject(next)) {
        mergeInto(current, next, segments);
        continue;
      }
      if (isDeepStrictEqual(current, next)) continue;
      if (!overwrite.has(path)) {
        problems.push(
          `${path}: already contains ${preview(current)}. To replace it with ${preview(next)}, name "${path}" in overwrite; to keep both, send one value that combines them`,
        );
        continue;
      }
      target[key] = structuredClone(next);
      changes.push({ path, kind: "changed", before: current, after: next });
    }
  };
  mergeInto(value, incoming, []);
  return { value, changes, problems };
}

/** Human-readable lines describing changes. */
export function describeChanges(changes: readonly Change[]): string[] {
  const lines: string[] = [];
  const group = (kind: Change["kind"], heading: string, show: (c: Change) => string) => {
    const items = changes.filter((c) => c.kind === kind);
    if (items.length) lines.push(`${heading}:`, ...items.map((c) => `  - ${show(c)}`));
  };
  group("added", "Added", (c) => `${c.path}: ${preview(c.after)}`);
  group("changed", "Changed", (c) => `${c.path}: ${preview(c.before)} → ${preview(c.after)}`);
  group("removed", "Removed", (c) => `${c.path}: ${preview(c.before)}`);
  group("kept", "Already there, not added again", (c) => `${c.path}: ${preview(c.after)}`);
  return lines;
}

/** One-line summary for version history, e.g. "added meals; changed other". */
export function summarizeChanges(changes: readonly Change[]): string {
  const verbs: [Change["kind"], string][] = [["added", "added"], ["changed", "changed"], ["removed", "removed"]];
  const parts: string[] = [];
  for (const [kind, verb] of verbs) {
    const fields = [...new Set(changes.filter((c) => c.kind === kind).map((c) => c.path.split(/[.[]/)[0]))];
    if (fields.length) parts.push(`${verb} ${fields.join(", ")}`);
  }
  return parts.join("; ");
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(
  "a an and or the of to in on at for from by with about as my me i is are was were be been it its this that these those what when where who whom which how did do does any all".split(" "),
);

function words(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function stem(word: string): string {
  for (const suffix of ["ies", "ing", "ed", "es", "s", "y"]) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) return word.slice(0, -suffix.length);
  }
  return word;
}

/** Distinct search terms in a query, ignoring case, accents, punctuation and filler words. */
export function searchTerms(text: string): string[] {
  return [...new Set(words(text).filter((w) => w.length > 1 && !STOP_WORDS.has(w)).map(stem))];
}

/** Words in a record's field names and values. */
export function recordWords(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === "string" || typeof value === "number") for (const w of words(String(value))) out.add(w);
  else if (Array.isArray(value)) for (const item of value) recordWords(item, out);
  else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (isEmpty(item)) continue;
      for (const w of words(key)) out.add(w);
      recordWords(item, out);
    }
  }
  return out;
}

/** Number of terms that start some word of the record. */
export function matchCount(recordText: Set<string>, terms: readonly string[]): number {
  let n = 0;
  for (const term of terms) {
    for (const w of recordText) {
      if (w.startsWith(term)) {
        n++;
        break;
      }
    }
  }
  return n;
}

/** Key under which names such as categories, subjects and symptoms are grouped: case and surrounding spaces do not count. */
export const nameKey = (name: string): string => name.trim().toLowerCase();

/** Same name, ignoring case, accents and punctuation. */
export function sameName(a: string, b: string): boolean {
  return words(a).join(" ") === words(b).join(" ");
}

// ---------------------------------------------------------------------------
// Money: tools use normal units, records store integer minor units.
// ---------------------------------------------------------------------------

export function currencyDigits(currency: string): number {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** Converts "12.50" USD to 1250; returns a problem message instead when it cannot. */
export function toMinorUnits(amount: unknown, currency: string): number | string {
  const text = typeof amount === "number" ? String(amount) : typeof amount === "string" ? amount.trim() : "";
  const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return `amount: write it as a plain number such as 12.50, not ${preview(amount)}`;
  const digits = currencyDigits(currency);
  const fraction = match[3] ?? "";
  if (fraction.replace(/0+$/, "").length > digits) {
    return `amount: ${currency} amounts have ${digits === 0 ? "no decimal places" : `at most ${digits} decimal places`}`;
  }
  const minor = BigInt(match[2] + fraction.slice(0, digits).padEnd(digits, "0"));
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) return "amount: is too large";
  return (match[1] ? -1 : 1) * Number(minor);
}

/** Converts 1250 minor units of USD to "12.50". */
export function fromMinorUnits(minor: number, currency?: string): string {
  const digits = currency ? currencyDigits(currency) : 2;
  const digitsText = Math.abs(minor).toString().padStart(digits + 1, "0");
  const whole = digitsText.slice(0, digitsText.length - digits);
  const fraction = digits ? `.${digitsText.slice(digitsText.length - digits)}` : "";
  return `${minor < 0 ? "-" : ""}${whole}${fraction}`;
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

/** Today's date on this computer, YYYY-MM-DD. */
export function localToday(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** "2026-12-18 (Fri)". */
export function withWeekday(date: unknown): string {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return String(date);
  const day = new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
  return `${date} (${day})`;
}
