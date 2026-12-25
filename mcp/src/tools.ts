/**
 * The tools and resources: search, write and delete records, insights, and
 * account details. Every change is checked against the stored record first.
 */

import { statSync, unlinkSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  ApiError,
  appendHistory,
  Client,
  envelopeSize,
  MAX_ENVELOPE_CHARS,
  MAX_PAGE_SIZE,
  TABLES,
  validateColumns,
  validatePayload,
  type Columns,
  type JournalEntry,
  type RecordTable,
  type StoredRecord,
} from "@ntsh.fyi/sdk";
import { COMMAND, describeFailure, NotSetUp, problemsMessage, ToolFailure, tooLarge, type Action } from "./errors.js";
import { buildInsights, TOPICS, type Source, type Topic } from "./insights.js";
import {
  addDays,
  describeChanges,
  fromMinorUnits,
  isDestructive,
  isEmpty,
  isObject,
  localToday,
  matchCount,
  mergeRecord,
  nameKey,
  recordWords,
  sameName,
  searchTerms,
  summarizeChanges,
  toMinorUnits,
  withWeekday,
  type Change,
  type Obj,
} from "./records.js";
import { apiBaseUrl, KeysError, keyringPath, readKeyringState, saveRecoveryCopy } from "./store.js";
import { CONFIG_BY_TABLE, CONFIGS, present, recordColumns, searchSchema, writeSchema, type TableConfig } from "./tables.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_LIMIT = 10;
/** Characters of full records per search result; the rest are listed in one line each. */
const OUTPUT_BUDGET = 20_000;
const RESOURCE_LINES = 200;

type Rec = StoredRecord<Obj>;

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const failed = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

// ---------------------------------------------------------------------------
// Session: the client for the keys file, reloaded when the file changes
// ---------------------------------------------------------------------------

export class Session {
  private current?: { mtimeMs: number; client: Client };

  async client(): Promise<Client> {
    const path = keyringPath();
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      throw new NotSetUp();
    }
    if (this.current?.mtimeMs !== mtimeMs) {
      let state;
      try {
        state = readKeyringState(path);
      } catch (err) {
        throw new NotSetUp(err instanceof KeysError ? `the keys file at ${path} cannot be used: ${err.message}` : String(err));
      }
      if (!state) throw new NotSetUp();
      this.current = { mtimeMs, client: await Client.fromState(state, { baseUrl: apiBaseUrl() }) };
    }
    return this.current.client;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function allRecords(client: Client, table: RecordTable, filters: Record<string, string> = {}): Promise<Rec[]> {
  const out: Rec[] = [];
  for await (const record of client.collection<Obj>(table).iterate({ filters, limit: MAX_PAGE_SIZE })) out.push(record);
  return out;
}

interface ProfileRef {
  id: string;
  name: string;
  first: string;
  last: string;
}

async function loadProfiles(client: Client): Promise<ProfileRef[]> {
  return (await allRecords(client, "profiles")).map((p) => {
    const first = typeof p.payload.first_name === "string" ? p.payload.first_name : "";
    const last = typeof p.payload.last_name === "string" ? p.payload.last_name : "";
    return { id: p.id, first, last, name: [first, last].filter(Boolean).join(" ") || "(no name)" };
  });
}

const nameMap = (profiles: ProfileRef[]) => new Map(profiles.map((p) => [p.id, p.name]));

function resolveProfile(ref: unknown, profiles: ProfileRef[]): { id: string } | { problem: string } {
  if (typeof ref !== "string" || !ref.trim()) return { problem: "profile: give a profile's name or id" };
  const value = ref.trim();
  const known = profiles.length
    ? ` The profiles are: ${profiles.map((p) => `${p.name} (${p.id})`).join("; ")}.`
    : " There are no profiles yet; create one with write_profile.";
  if (UUID_RE.test(value)) {
    const hit = profiles.find((p) => p.id === value.toLowerCase());
    return hit ? { id: hit.id } : { problem: `profile: no profile has the id ${value}.${known}` };
  }
  const hits = profiles.filter(
    (p) => sameName(p.name, value) || sameName(p.first, value) || sameName(p.last, value) || sameName(`${p.last} ${p.first}`, value),
  );
  if (hits.length === 1) return { id: hits[0].id };
  if (hits.length > 1) {
    return { problem: `profile: "${value}" matches ${hits.length} profiles; use the id of the right one: ${hits.map((p) => `${p.name} (${p.id})`).join("; ")}` };
  }
  return { problem: `profile: no profile is called "${value}".${known}` };
}

function matchesType(type: unknown, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isObject(value);
    default:
      return true;
  }
}

/** Checks top-level arguments against a tool's schema; payload details are validated later. */
function checkParams(schema: Obj, args: Obj): string[] {
  const properties = schema.properties as Record<string, Obj>;
  const problems: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    const spec = properties[key];
    if (!spec) {
      problems.push(`${key}: is not a parameter of this tool. The parameters are: ${Object.keys(properties).join(", ")}`);
      continue;
    }
    if (value === undefined || value === null) continue;
    const types = Array.isArray(spec.type) ? spec.type : [spec.type];
    if (!types.some((t) => matchesType(t, value))) {
      problems.push(`${key}: must be ${types.map((t) => (t === "array" ? "a list" : t === "object" ? "an object" : `a ${t}`)).join(" or ")}`);
      continue;
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(value)) problems.push(`${key}: must be one of: ${spec.enum.join(", ")}`);
    if (typeof spec.pattern === "string" && typeof value === "string" && !new RegExp(spec.pattern).test(value)) {
      problems.push(`${key}: ${typeof spec.description === "string" ? spec.description : "has the wrong format"}`);
    }
    if (typeof value === "number") {
      if (typeof spec.minimum === "number" && value < spec.minimum) problems.push(`${key}: must be at least ${spec.minimum}`);
      if (typeof spec.maximum === "number" && value > spec.maximum) problems.push(`${key}: must be at most ${spec.maximum}`);
    }
  }
  return problems;
}

/** Profile names for the profiles that records point to. */
async function namesFor(client: Client, records: Rec[], loaded?: ProfileRef[]): Promise<Map<string, string>> {
  if (loaded) return nameMap(loaded);
  if (!records.some((r) => typeof r.profile_id === "string")) return new Map();
  return nameMap(await loadProfiles(client));
}

/** Full JSON for as many records as fit the budget, then one line each. */
function renderRecords(c: TableConfig, items: Obj[], budget = OUTPUT_BUDGET): string {
  const full: string[] = [];
  const brief: string[] = [];
  let used = 0;
  for (const item of items) {
    const json = JSON.stringify(item);
    if (!brief.length && (used + json.length <= budget || !full.length && budget === Infinity)) {
      full.push(json);
      used += json.length;
    } else {
      brief.push(`- ${c.label(item)} · id ${String(item.id)}`);
    }
  }
  if (brief.length) {
    full.push(`\nNot shown in full to keep this short (fetch one with id, or narrow the search):`, ...brief);
  }
  return full.join("\n");
}

/** Micro-credits as credits with 2 to 6 decimal places. */
export const credits = (micro: number) => (micro / 1_000_000).toFixed(6).replace(/0{1,4}$/, "");

// ---------------------------------------------------------------------------
// Finding records: newest first, reading no more than needed
// ---------------------------------------------------------------------------

interface Found {
  record: Rec;
  shown: Obj;
  score: number;
}

interface FindOptions {
  filters?: Record<string, string>;
  test?: (payload: Obj) => boolean;
  terms?: string[];
  /** Stop once this many full matches are found; undefined reads everything. */
  limit?: number;
  from?: string;
  to?: string;
  profiles?: ProfileRef[];
}

interface FindResult {
  found: Found[];
  checked: number;
  /** Records dated before this were not read. */
  stoppedBefore?: string;
}

function dateWindows(from?: string, to?: string): { from?: string; to?: string }[] {
  const today = localToday();
  const recent = addDays(today, -30);
  const year = addDays(today, -365);
  const later = (a?: string, b?: string) => (a === undefined ? b : b === undefined ? a : a > b ? a : b);
  const earlier = (a?: string, b?: string) => (a === undefined ? b : b === undefined ? a : a < b ? a : b);
  const out: { from?: string; to?: string }[] = [];
  for (const w of [{ from: recent }, { from: year, to: addDays(recent, -1) }, { to: addDays(year, -1) }] as { from?: string; to?: string }[]) {
    const f = later(w.from, from);
    const t = earlier(w.to, to);
    if (f && t && f > t) continue;
    out.push({ from: f, to: t });
  }
  return out;
}

async function findRecords(client: Client, c: TableConfig, options: FindOptions): Promise<FindResult> {
  const terms = options.terms ?? [];
  const found: Found[] = [];
  let checked = 0;
  let profileNames: Map<string, string> | undefined = options.profiles ? nameMap(options.profiles) : undefined;

  const consider = async (batch: Rec[]) => {
    checked += batch.length;
    // Names are loaded once, for the first batch that has records of a profile.
    if (!profileNames && c.hasProfile && batch.some((r) => typeof r.profile_id === "string")) profileNames = await namesFor(client, batch);
    for (const record of batch) {
      if (options.test && !options.test(record.payload)) continue;
      const shown = present(c, record, profileNames ?? new Map());
      const score = terms.length ? matchCount(recordWords(shown), terms) : 0;
      if (terms.length && score === 0) continue;
      found.push({ record, shown, score });
    }
  };
  const enough = () =>
    options.limit !== undefined && (terms.length ? found.filter((f) => f.score === terms.length).length : found.length) >= options.limit;

  let stoppedBefore: string | undefined;
  if (!c.dateColumn) {
    await consider(await allRecords(client, c.table, options.filters));
  } else {
    const windows = dateWindows(options.from, options.to);
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i];
      const filters = { ...options.filters };
      if (w.from) filters[`${c.dateColumn}_from`] = w.from;
      if (w.to) filters[`${c.dateColumn}_to`] = w.to;
      await consider(await allRecords(client, c.table, filters));
      if (enough() && i < windows.length - 1) {
        stoppedBefore = w.from;
        break;
      }
    }
  }

  const dateOf = (f: Found) => String((c.dateColumn && f.record[c.dateColumn]) ?? "");
  found.sort(
    (a, b) =>
      b.score - a.score ||
      (c.dateColumn ? dateOf(b).localeCompare(dateOf(a)) : c.label(a.shown).localeCompare(c.label(b.shown))) ||
      String(b.record.created_at).localeCompare(String(a.record.created_at)),
  );
  return { found, checked, stoppedBefore };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

async function search(session: Session, c: TableConfig, args: Obj): Promise<ToolResult> {
  const problems = checkParams(searchSchema(c), args);
  if (problems.length) return failed(problemsMessage(problems, "read"));
  try {
    const client = await session.client();
    const loaded = c.hasProfile ? await loadProfiles(client) : undefined;

    if (typeof args.id === "string") {
      if (!UUID_RE.test(args.id)) return failed(problemsMessage(["id: must be an id from a search result"], "read"));
      const record = await client.collection<Obj>(c.table).get(args.id);
      return ok(renderRecords(c, [present(c, record, await namesFor(client, [record], loaded))], Infinity));
    }

    const filters: Record<string, string> = {};
    if (args.profile !== undefined && loaded) {
      const resolved = resolveProfile(args.profile, loaded);
      if ("problem" in resolved) return failed(problemsMessage([resolved.problem], "read"));
      filters.profile_id = resolved.id;
    }
    // A filter sent as null is treated as left out, like every other null parameter.
    const active = Object.entries(c.filters).filter(([name]) => args[name] !== undefined && args[name] !== null);
    for (const [name, f] of active) if (f.query) Object.assign(filters, f.query(args[name]));
    const tests = active.flatMap(([name, f]) => (f.test ? [(payload: Obj) => f.test!(payload, args[name])] : []));
    const show = c.table === "expenses" && typeof args.show === "string" ? args.show : "records";
    const limit = typeof args.limit === "number" ? args.limit : DEFAULT_LIMIT;
    const result = await findRecords(client, c, {
      filters,
      test: tests.length ? (payload) => tests.every((t) => t(payload)) : undefined,
      terms: typeof args.text === "string" ? searchTerms(args.text) : [],
      limit: show === "records" ? limit : undefined,
      from: args.date_from as string | undefined,
      to: args.date_to as string | undefined,
      profiles: loaded,
    });

    const scope = `Checked ${result.checked} ${result.checked === 1 ? c.noun : c.plural}` +
      (result.stoppedBefore
        ? `; ${c.plural} dated before ${result.stoppedBefore} were not read. To look further back, pass date_to or date_from.`
        : ".");
    if (show !== "records") {
      const values = new Map<string, string>();
      for (const f of result.found) {
        const raw = show === "categories" ? [f.record.payload.category] : f.record.payload.tags;
        for (const v of Array.isArray(raw) ? raw : []) {
          if (typeof v === "string" && v.trim() && !values.has(nameKey(v))) values.set(nameKey(v), v.trim());
        }
      }
      const list = [...values.values()].sort((a, b) => a.localeCompare(b));
      return ok(list.length ? `${show === "categories" ? "Categories" : "Tags"} in use: ${list.join(", ")}.\n${scope}` : `No ${show} in use yet. ${scope}`);
    }
    if (!result.found.length) {
      return ok(`No ${c.plural} matched. ${scope} Try fewer or different words, fewer filters, or other dates.`);
    }
    const shown = result.found.slice(0, limit);
    const more = result.found.length > shown.length ? ` (${result.found.length} matched; raise limit or narrow the search to see others)` : "";
    return ok(`Found ${shown.length} ${shown.length === 1 ? c.noun : c.plural}${more}. ${scope}\n${renderRecords(c, shown.map((f) => f.shown))}`);
  } catch (err) {
    return failed(describeFailure(err, "read", c.noun));
  }
}

/** Uppercases codes models often send in lowercase. */
function normalizeCodes(fields: Obj): void {
  for (const key of ["currency", "country"]) {
    if (typeof fields[key] === "string") fields[key] = (fields[key] as string).trim().toUpperCase();
  }
}

function futureDateNotes(c: TableConfig, incoming: Obj): string[] {
  const today = localToday();
  return c.pastDates
    .filter((f) => typeof incoming[f] === "string" && DATE_RE.test(incoming[f] as string) && (incoming[f] as string) > today)
    .map((f) => `Note: ${f} ${withWeekday(incoming[f])} is in the future (today is ${withWeekday(today)} on this computer). If that is a mistake, correct it with overwrite.`);
}

/** Columns a record keeps outside its encrypted payload. */
const columnNames = recordColumns;

function readable(change: Change, currency: string | undefined): Change {
  if (change.path !== "amount") return change;
  const fmt = (v: unknown) => (typeof v === "number" ? fromMinorUnits(v, currency) : v);
  return { ...change, before: fmt(change.before), after: fmt(change.after) };
}

/** Earlier values of the top-level fields a change replaced or removed, for journal history. */
function previousValues(existing: Obj, changes: Change[]): Record<string, unknown>[] {
  const fields = new Set(changes.filter((ch) => ch.kind === "changed" || ch.kind === "removed").map((ch) => ch.path.split(/[.[]/)[0]));
  return [...fields].filter((f) => f !== "history" && existing[f] !== undefined).map((f) => ({ [f]: existing[f] }));
}

/**
 * Leaves out the oldest history versions, one at a time, until the payload is
 * within the size limit or no history is left. History is in version order,
 * oldest first.
 */
export function fitHistory(payload: Obj): Obj {
  let out = payload;
  while (envelopeSize(out) > MAX_ENVELOPE_CHARS && Array.isArray(out.history) && out.history.length) {
    out = { ...out, history: out.history.slice(1) };
  }
  return out;
}

/** The refusal for a payload over the size limit, or undefined when it fits. */
function oversize(payload: Obj): string | undefined {
  const size = envelopeSize(payload);
  return size > MAX_ENVELOPE_CHARS ? tooLarge(`encoded size ${size} exceeds ${MAX_ENVELOPE_CHARS} characters`) : undefined;
}

async function write(session: Session, c: TableConfig, args: Obj): Promise<ToolResult> {
  const schemaProblems = checkParams(writeSchema(c), args);
  if (schemaProblems.length) return failed(problemsMessage(schemaProblems));
  const { id, updated_at: seen, overwrite, remove, clear, profile, ...fields } = args;
  normalizeCodes(fields);
  const asProfileId = (list: unknown) => (Array.isArray(list) ? list.map((p) => (p === "profile" ? "profile_id" : p)) : undefined);
  const mergeOptions = { overwrite: asProfileId(overwrite), remove: remove as Obj | undefined, clear: asProfileId(clear) };

  try {
    const client = await session.client();
    const problems: string[] = [];
    const incoming: Obj = { ...fields };
    let profiles: ProfileRef[] | undefined;
    if (profile !== undefined && c.hasProfile) {
      profiles = await loadProfiles(client);
      const resolved = resolveProfile(profile, profiles);
      if ("problem" in resolved) problems.push(resolved.problem);
      else incoming.profile_id = resolved.id;
    }
    const toMinor = (currency: unknown) => {
      if (incoming.amount === undefined || incoming.amount === null) return;
      if (typeof currency !== "string" || !currency) {
        problems.push("amount: also give the currency, e.g. currency: \"USD\"");
        return;
      }
      const minor = toMinorUnits(incoming.amount, currency);
      if (typeof minor === "string") problems.push(minor);
      else incoming.amount = minor;
    };

    if (id === undefined) {
      if (seen !== undefined) problems.push("updated_at was given without id: to update a record also pass its id; to create one, leave updated_at out");
      if ([overwrite, clear].some((v) => Array.isArray(v) && v.length) || (isObject(remove) && Object.keys(remove).length)) {
        problems.push("overwrite, remove and clear only apply when updating a record (with id); leave them out when creating");
      }
      toMinor(incoming.currency);
      const payload: Obj = {};
      const columns: Columns = {};
      for (const [key, value] of Object.entries(incoming)) {
        if (value === null || value === undefined) continue;
        if (columnNames(c).includes(key)) columns[key] = value as string;
        else payload[key] = value;
      }
      if (problems.length) return failed(problemsMessage(problems));
      const refusal = oversize(payload);
      if (refusal) return failed(refusal);
      const ref = await client.collection<Obj>(c.table).create(payload, columns);
      const shown = present(c, { ...ref, ...columns, payload }, profiles ? nameMap(profiles) : await namesFor(client, [{ ...columns } as Rec]));
      return ok(
        [
          `Saved a new ${c.noun}: ${c.label(shown)}.`,
          JSON.stringify(shown),
          `To change it later, use id "${ref.id}" with updated_at "${ref.updated_at}".`,
          ...futureDateNotes(c, incoming),
        ].join("\n"),
      );
    }

    if (typeof id !== "string" || !UUID_RE.test(id)) problems.push(`id: must be the id of a ${c.noun} from a search result`);
    if (typeof seen !== "string" || !seen) {
      problems.push(`updated_at: is required with id; pass the updated_at from your latest search or write of this ${c.noun}`);
    }
    if (problems.length) return failed(problemsMessage(problems));
    return await update(client, c, id as string, seen as string, incoming, mergeOptions, toMinor, problems, profiles);
  } catch (err) {
    return failed(describeFailure(err, "write", c.noun));
  }
}

async function update(
  client: Client,
  c: TableConfig,
  id: string,
  seen: string,
  incoming: Obj,
  mergeOptions: { overwrite?: unknown[]; remove?: Obj; clear?: unknown[] },
  toMinor: (currency: unknown) => void,
  problems: string[],
  profiles: ProfileRef[] | undefined,
): Promise<ToolResult> {
  const collection = client.collection<Obj>(c.table);
  const columns = columnNames(c);
  const originalAmount = incoming.amount;
  // Retries only additive changes that raced with another edit.
  for (let attempt = 0; ; attempt++) {
    const current = await collection.get(id);
    const existing: Obj = { ...current.payload };
    for (const column of columns) if (current[column] !== null && current[column] !== undefined) existing[column] = current[column];

    problems.length = 0;
    incoming.amount = originalAmount;
    toMinor(incoming.currency ?? existing.currency);
    const merged = mergeRecord(existing, incoming, {
      overwrite: mergeOptions.overwrite as string[] | undefined,
      remove: mergeOptions.remove,
      clear: mergeOptions.clear as string[] | undefined,
    });
    problems.push(...merged.problems);
    const names = profiles ? nameMap(profiles) : await namesFor(client, [current]);
    const changes = merged.changes.filter((ch) => ch.kind !== "kept");
    const destructive = isDestructive(changes);
    const stale = current.updated_at !== seen;

    if (stale && (destructive || problems.length)) {
      return failed(
        `Nothing was saved: this ${c.noun} changed after you read it (your updated_at is ${seen}; it is now ${current.updated_at}). It now contains:\n` +
          `${JSON.stringify(present(c, current, names))}\n` +
          `Check that your change still makes sense, then call again with updated_at "${current.updated_at}".`,
      );
    }
    if (problems.length) return failed(problemsMessage(problems));

    const currency = typeof merged.value.currency === "string" ? merged.value.currency : undefined;
    const report = describeChanges(merged.changes.map((ch) => readable(ch, currency)));
    if (!changes.length) {
      return ok([`No changes were needed: the ${c.noun} already contains everything you sent.`, ...report, `id "${current.id}", updated_at "${current.updated_at}".`].join("\n"));
    }

    let payload: Obj = {};
    const nextColumns: Columns = {};
    for (const [key, value] of Object.entries(merged.value)) if (!columns.includes(key)) payload[key] = value;
    for (const column of columns) {
      const before = current[column] ?? null;
      const after = merged.value[column] ?? null;
      if (!isDeepStrictEqual(before, after)) nextColumns[column] = after as string | null;
    }
    if (c.table === "journal") {
      payload = fitHistory(appendHistory(payload as JournalEntry, summarizeChanges(changes), previousValues(existing, changes)) as Obj);
    }
    const payloadChanged = !isDeepStrictEqual(payload, current.payload);
    const refusal = payloadChanged ? oversize(payload) : undefined;
    if (refusal) return failed(refusal);
    if (payloadChanged) validatePayload(TABLES[c.table], payload);
    validateColumns(TABLES[c.table], nextColumns, "update");

    let copy: string | undefined;
    if (destructive) {
      try {
        copy = await saveRecoveryCopy(client.keyring, c.table, current, "changed");
      } catch (err) {
        return failed(
          `Nothing was saved: a recovery copy of the ${c.noun} could not be written on this computer (${err instanceof Error ? err.message : String(err)}), so the change was not made.`,
        );
      }
    }
    try {
      const ref = await collection.update(current, {
        ...(payloadChanged ? { payload } : {}),
        ...(Object.keys(nextColumns).length ? { columns: nextColumns } : {}),
      });
      const shown = present(c, { ...current, ...nextColumns, ...ref, payload }, names);
      return ok(
        [
          `Saved changes to the ${c.noun} ${c.label(shown)}.`,
          ...report,
          ...(stale ? [`It had changed since you read it; your additions were applied to the latest version.`] : []),
          ...(copy ? ["A copy of the previous version is kept on this computer."] : []),
          `For further changes use id "${ref.id}" with updated_at "${ref.updated_at}".`,
          ...futureDateNotes(c, incoming),
        ].join("\n"),
      );
    } catch (err) {
      if (copy && err instanceof ApiError) {
        try {
          unlinkSync(copy);
        } catch {
          // The copy is harmless if it stays.
        }
      }
      if (err instanceof ApiError && err.code === "PF001" && !destructive && attempt < 2) continue;
      throw err;
    }
  }
}

async function deleteRecord(session: Session, args: Obj): Promise<ToolResult> {
  const problems = checkParams(DELETE_SCHEMA, args);
  for (const key of ["table", "id", "updated_at"]) if (args[key] === undefined) problems.push(`${key}: is required`);
  if (typeof args.id === "string" && !UUID_RE.test(args.id)) problems.push("id: must be an id from a search result");
  if (problems.length) return failed(problemsMessage(problems, "delete"));
  const c = CONFIG_BY_TABLE.get(args.table as RecordTable)!;
  const action: Action = "delete";
  try {
    const client = await session.client();
    const current = await client.collection<Obj>(c.table).get(args.id as string);
    const shown = present(c, current, await namesFor(client, [current]));
    if (current.updated_at !== args.updated_at) {
      return failed(
        `Nothing was deleted: this ${c.noun} changed after you read it (it is now updated_at ${current.updated_at}). It now contains:\n${JSON.stringify(shown)}\n` +
          `Make sure the person still wants it deleted, then call again with updated_at "${current.updated_at}".`,
      );
    }
    let copy: string;
    try {
      copy = await saveRecoveryCopy(client.keyring, c.table, current, "deleted");
    } catch (err) {
      return failed(`Nothing was deleted: a recovery copy could not be written on this computer (${err instanceof Error ? err.message : String(err)}).`);
    }
    try {
      await client.collection(c.table).delete(current.id);
    } catch (err) {
      if (err instanceof ApiError) {
        try {
          unlinkSync(copy);
        } catch {
          // The copy is harmless if it stays.
        }
      }
      throw err;
    }
    return ok(
      [
        `Deleted the ${c.noun} ${c.label(shown)}. It contained:`,
        JSON.stringify(shown),
        `A recovery copy is kept on this computer; the person can restore it with \`${COMMAND} recover\`. If this was a mistake, you can also re-create it with ${c.writeTool} (it gets a new id).`,
      ].join("\n"),
    );
  } catch (err) {
    return failed(describeFailure(err, action, c.noun));
  }
}

/** Longest date range for insights, about five years, which keeps the monthly values a readable size. */
const MAX_INSIGHT_DAYS = 1830;

const INSIGHTS_SCHEMA: Obj = {
  type: "object",
  properties: {
    topic: { type: "string", enum: [...TOPICS], description: "meals, sleep, learning or symptoms (from journal entries), or expenses." },
    date_from: {
      type: "string",
      pattern: DATE_RE.source,
      description: `First day, YYYY-MM-DD. Default: 29 days before date_to, so 30 days in all. The range can span at most ${MAX_INSIGHT_DAYS} days (about 5 years).`,
    },
    date_to: { type: "string", pattern: DATE_RE.source, description: "Last day, YYYY-MM-DD. Default: today." },
    profile: { type: "string", description: "Only records of this profile (name or id). Leave out to include every record." },
    subject: { type: "string", description: "Learning only: a lesson subject, for that subject's attitude and aptitude history." },
    symptom: { type: "string", description: "Symptoms only: a symptom, for its observation history." },
  },
  required: ["topic"],
  additionalProperties: false,
};

async function getInsights(session: Session, args: Obj): Promise<ToolResult> {
  const problems = checkParams(INSIGHTS_SCHEMA, args);
  if (args.topic === undefined) problems.push(`topic: is required; one of ${TOPICS.join(", ")}`);
  if (problems.length) return failed(problemsMessage(problems, "read"));
  const topic = args.topic as Topic;
  const to = typeof args.date_to === "string" ? args.date_to : localToday();
  const from = typeof args.date_from === "string" ? args.date_from : addDays(to, -29);
  for (const [key, date] of [["date_from", from], ["date_to", to]]) {
    if (addDays(date, 0) !== date) problems.push(`${key}: ${date} is not a day in the calendar`);
  }
  if (!problems.length && from > to) problems.push("date_from: must not be after date_to");
  if (!problems.length && addDays(from, MAX_INSIGHT_DAYS) <= to) {
    problems.push(`date_from: the dates can span at most ${MAX_INSIGHT_DAYS} days (about 5 years); split longer periods into several calls`);
  }
  for (const [key, only] of [["subject", "learning"], ["symptom", "symptoms"]] as const) {
    if (args[key] === undefined) continue;
    if (topic !== only) problems.push(`${key}: is only for topic ${only}`);
    else if (!String(args[key]).trim()) problems.push(`${key}: must not be empty`);
  }
  if (problems.length) return failed(problemsMessage(problems, "read"));

  try {
    const client = await session.client();
    const filters: Record<string, string> = { date_from: from, date_to: to };
    let profile: { id: string; name: string } | null = null;
    if (args.profile !== undefined) {
      const profiles = await loadProfiles(client);
      const resolved = resolveProfile(args.profile, profiles);
      if ("problem" in resolved) return failed(problemsMessage([resolved.problem], "read"));
      filters.profile_id = resolved.id;
      profile = { id: resolved.id, name: nameMap(profiles).get(resolved.id)! };
    }
    const records = await allRecords(client, topic === "expenses" ? "expenses" : "journal", filters);
    const sources: Source[] = records
      .map((r) => ({ id: r.id, date: String((r as unknown as Obj).date), payload: r.payload, created: String(r.created_at) }))
      .sort((a, b) => b.date.localeCompare(a.date) || b.created.localeCompare(a.created));
    const result = buildInsights(sources, {
      topic,
      from,
      to,
      profile,
      subject: typeof args.subject === "string" ? args.subject : undefined,
      symptom: typeof args.symptom === "string" ? args.symptom : undefined,
    });
    return ok(JSON.stringify(result));
  } catch (err) {
    return failed(describeFailure(err, "read", "record"));
  }
}

async function accountText(session: Session): Promise<string> {
  const account = await (await session.client()).account();
  return [
    `Balance: ${credits(account.balance)} credits.`,
    `Add credits: ${account.payment_url}`,
    `Account id: ${account.id}`,
    `Keys file on this computer: ${keyringPath()}`,
  ].join("\n");
}

async function checkAccount(session: Session): Promise<ToolResult> {
  try {
    return ok(await accountText(session));
  } catch (err) {
    return failed(describeFailure(err, "read", "account"));
  }
}

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

const DELETE_SCHEMA: Obj = {
  type: "object",
  properties: {
    table: { type: "string", enum: CONFIGS.map((c) => c.table), description: "The kind of record." },
    id: { type: "string", description: "The record's id from a search." },
    updated_at: { type: "string", description: "The updated_at from your latest search of the record, so only what you have seen is deleted." },
  },
  required: ["table", "id", "updated_at"],
  additionalProperties: false,
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
const CHANGES = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

/** Said by both forecast tools, so an AI knows what belongs here before it writes one. */
const ABOUT_FORECASTS =
  "Forecasts enable agents to make and track verifiable predictions to improve forecasting capabilities. " +
  "Examples include forecasts about when critical home supplies will run out; predictions about changes in spending, grades, learning attitude, sleep duration, symptoms, travel plans, etc.";

const ABOUT: Record<RecordTable, string> = {
  profiles: "Profiles are the people in the person's household, such as themselves, a partner or children.",
  contacts: "Contacts are people and organisations the person knows.",
  journal: "Journal entries record a profile's day: conversations, meals, sleep, lessons, grades and symptoms.",
  stays: "Stays are trips and relocations.",
  expenses: "Expenses record money spent, with amounts in normal units such as 12.50.",
  maintenance: "Maintenance records log work done on the person's properties: servicing, repairs, inspections, replacements and upgrades.",
  forecasts: ABOUT_FORECASTS,
  resources:
    "Resources are reference material for the whole household: procedures, routines, timetables, checklists, templates, curriculums, instructions, manuals, rules, menus, and preferred brands, products or places. " +
    "Each has a description and usually a link or file path. People and things that happened belong in the other records.",
};

const WRITE_NOTES: Record<RecordTable, string> = {
  profiles: "",
  contacts: "",
  journal: " A new entry needs a date. Entries can be changed for 14 days after they are created; version history is kept automatically.",
  stays: " A new stay needs an arrival_date.",
  expenses: " A new expense needs a date. Give amount in normal units with a currency code.",
  maintenance: " A new record needs a date.",
  forecasts: ` ${ABOUT_FORECASTS} A new forecast needs a resolution_date. Record the outcome once it is known.`,
  resources: " A new resource needs a description.",
};

export interface Tool {
  definition: Obj;
  run: (session: Session, args: Obj) => Promise<ToolResult>;
}

export const TOOLS: Tool[] = [
  {
    definition: {
      name: "check_account",
      title: "Check NTSH account",
      description: "Show the person's NTSH balance, the link for adding credits, and where the keys file is on this computer.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: READ_ONLY,
    },
    run: (session) => checkAccount(session),
  },
  ...CONFIGS.flatMap((c): Tool[] => [
    {
      definition: {
        name: c.searchTool,
        title: `Search ${c.plural}`,
        description:
          `Search the person's private ${c.plural} in NTSH. ${ABOUT[c.table]} ` +
          `Returns full records${c.dateColumn ? ", newest first," : ""} with the id and updated_at needed to change them.` +
          (c.table === "expenses" ? " Use show: categories or tags to list the ones already in use." : ""),
        inputSchema: searchSchema(c),
        annotations: READ_ONLY,
      },
      run: (session, args) => search(session, c, args),
    },
    {
      definition: {
        name: c.writeTool,
        title: `Save a ${c.noun}`,
        description:
          `Create or update a ${c.noun} in the person's private NTSH records. Without id it creates a new ${c.noun}; search first so you do not create a duplicate. ` +
          `With id and updated_at it updates that ${c.noun}: fields you leave out stay as they are and list items are added; ` +
          `stored values change only when named in overwrite, remove takes items out of lists, and clear empties fields.${WRITE_NOTES[c.table]}`,
        inputSchema: writeSchema(c),
        annotations: CHANGES,
      },
      run: (session, args) => write(session, c, args),
    },
  ]),
  {
    definition: {
      name: "get_insights",
      title: "Get insights",
      description:
        "Chart-ready insights from the person's journal or expenses over a date range (default: the last 30 days), for one profile or everyone. " +
        "Returns JSON. Each insight has its question, unit, axis titles, categories in display order, and values for the whole range (all), " +
        "by day of week and by calendar month, and for histories by date; every value comes with entries, the number of records behind it. " +
        "days gives how many of each weekday and month the range contains and how many records fall on them. Counts and totals only: no averages or medians. " +
        "Sleep that stops at or before its start time stopped the next day. Expense amounts are totals per currency in normal units; label null means no category or merchant. " +
        "Topics: meals (times, completion), sleep (intervals, start times, durations, hours slept), learning (attitudes; with subject, its attitude and aptitude history), " +
        "symptoms (most common; with symptom, its history), expenses (total, by category, by merchant; merchant totals cover the whole range only).",
      inputSchema: INSIGHTS_SCHEMA,
      annotations: READ_ONLY,
    },
    run: getInsights,
  },
  {
    definition: {
      name: "delete_record",
      title: "Delete a record",
      description:
        "Permanently delete one record from the person's NTSH records, only when the person asked for it. " +
        "Needs the id and the updated_at from your latest search, so only what you have seen is deleted. A recovery copy is kept on this computer.",
      inputSchema: DELETE_SCHEMA,
      annotations: CHANGES,
    },
    run: deleteRecord,
  },
];

export const TOOL_BY_NAME = new Map(TOOLS.map((t) => [String(t.definition.name), t]));

// ---------------------------------------------------------------------------
// Resources: saved searches the person can attach
// ---------------------------------------------------------------------------

export interface Resource {
  uri: string;
  name: string;
  title: string;
  description: string;
  read: (session: Session) => Promise<string>;
}

const config = (table: RecordTable) => CONFIG_BY_TABLE.get(table)!;

function bullets(lines: string[], empty: string): string {
  if (!lines.length) return empty;
  const extra = lines.length - RESOURCE_LINES;
  return [...lines.slice(0, RESOURCE_LINES), ...(extra > 0 ? [`- …and ${extra} more`] : [])].join("\n");
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

function primaryMethod(methods: unknown, type: string): string {
  if (!Array.isArray(methods)) return "";
  const ofType = methods.filter((m) => isObject(m) && m.type === type) as Obj[];
  return str((ofType.find((m) => m.primary === true) ?? ofType[0])?.value);
}

function contactGroup(slug: string, title: string, relationships: string[]): Resource {
  return {
    uri: `ntsh://contacts/${slug}`,
    name: `contacts-${slug}`,
    title,
    description: `Contacts classified as ${relationships.join(" or ")}, with name, primary phone and primary email.`,
    read: async (session) => {
      const c = config("contacts");
      const { found } = await findRecords(await session.client(), c, {
        test: (p) => Array.isArray(p.relationship) && p.relationship.some((r) => relationships.includes(String(r))),
      });
      const lines = found.map(({ record: { id, payload: p } }) => {
        const name = [str(p.first_name), str(p.last_name)].filter(Boolean).join(" ") || str(p.organization) || "(no name)";
        return `- ${[`**${name}**`, primaryMethod(p.contact_methods, "phone"), primaryMethod(p.contact_methods, "email")].filter(Boolean).join(" · ")} · id ${id}`;
      });
      return `# ${title}\n\n${bullets(lines, "No contacts here yet.")}`;
    },
  };
}

function staysList(type: "trip" | "relocation", title: string): Resource {
  return {
    uri: `ntsh://stays/${type}s`,
    name: `stays-${type}s`,
    title,
    description: `${title}, latest arrival first, with country, city, residence, arrival and departure dates.`,
    read: async (session) => {
      const { found } = await findRecords(await session.client(), config("stays"), { test: (p) => p.type === type });
      const lines = found.map(({ record: r }) => {
        const p = r.payload;
        return `- ${[`${str(r.arrival_date)} → ${str(r.departure_date) || "…"}`, [str(p.city), str(p.country)].filter(Boolean).join(", "), str(p.residence)].filter(Boolean).join(" · ")} · id ${r.id}`;
      });
      return `# ${title}\n\n${bullets(lines, `No ${type}s recorded yet.`)}`;
    },
  };
}

function expenseGap(gap: "receipt" | "category" | "merchant", title: string): Resource {
  const field = gap === "receipt" ? "attachments" : gap;
  return {
    uri: `ntsh://expenses/missing-${gap}`,
    name: `expenses-missing-${gap}`,
    title,
    description: `Expenses with no ${gap === "receipt" ? "receipt attachment" : gap}, newest first.`,
    read: async (session) => {
      const { found } = await findRecords(await session.client(), config("expenses"), { test: (p) => isEmpty(p[field]) });
      const lines = found.map(({ record: r, shown }) => {
        const detail = gap === "merchant" ? str(shown.category) : str(shown.merchant);
        return `- ${[str(r.date), `${str(shown.currency)} ${str(shown.amount)}`.trim(), detail].filter(Boolean).join(" · ")} · id ${r.id}`;
      });
      return `# ${title}\n\n${bullets(lines, "None.")}`;
    },
  };
}

const objects = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObject) : []);

/**
 * A list of the names used in one table's records, in alphabetical order,
 * listing each name once whatever its capitalization.
 */
function valuesList(table: RecordTable, kind: string, title: string, description: string, pick: (payload: Obj) => unknown[]): Resource {
  return {
    uri: `ntsh://${table}/${kind}`,
    name: `${table}-${kind}`,
    title,
    description,
    read: async (session) => {
      const { found } = await findRecords(await session.client(), config(table), {});
      const values = new Map<string, string>();
      for (const v of found.flatMap(({ record }) => pick(record.payload))) {
        if (typeof v === "string" && v.trim() && !values.has(nameKey(v))) values.set(nameKey(v), v.trim());
      }
      const list = [...values.values()].sort((a, b) => a.localeCompare(b)).map((v) => `- ${v}`);
      return `# ${title}\n\n${bullets(list, `No ${kind} used yet.`)}`;
    },
  };
}

const expenseValues = (kind: "categories" | "tags", title: string) =>
  valuesList("expenses", kind, title, `Alphabetical list of the ${kind} used on recorded expenses.`, (p) =>
    kind === "categories" ? [p.category] : Array.isArray(p.tags) ? p.tags : [],
  );

/** One line of text, at most max characters. */
const oneLine = (v: unknown, max = 160) => {
  const s = str(v).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/**
 * Every forecast without an outcome, whatever its resolution date: past,
 * today or future. The server returns only those, so only they are read.
 */
const unresolvedForecasts: Resource = {
  uri: "ntsh://forecasts/unresolved",
  name: "forecasts-unresolved",
  title: "Unresolved forecasts",
  description:
    "Every forecast with no outcome yet, whatever its resolution date (past, today or future), earliest resolution date first, " +
    "with profile, prediction and confidence. Those past their resolution date are marked.",
  read: async (session) => {
    const c = config("forecasts");
    const { found } = await findRecords(await session.client(), c, { filters: { outcome: "null" } });
    const today = localToday();
    const date = (f: Found) => str(f.record.resolution_date);
    const lines = found
      .sort((a, b) => date(a).localeCompare(date(b)) || str(a.record.created_at).localeCompare(str(b.record.created_at)))
      .map((f) => {
        const d = date(f);
        const when = d < today ? `${d} (past its resolution date)` : d === today ? `${d} (today)` : d;
        const p = f.record.payload;
        const who = isObject(f.shown.profile) ? str(f.shown.profile.name) : "";
        const confidence = oneLine(p.confidence, 40);
        return `- ${[`**${when}**`, who, oneLine(p.prediction) || "(no prediction text)", confidence ? `confidence: ${confidence}` : ""].filter(Boolean).join(" · ")} · id ${f.record.id}`;
      });
    return `# Unresolved forecasts\n\n${bullets(lines, "No unresolved forecasts.")}`;
  },
};

export const RESOURCES: Resource[] = [
  {
    uri: "ntsh://account/balance",
    name: "account-balance",
    title: "Current balance",
    description: "The NTSH account balance and the link for adding credits.",
    read: async (session) => `# Current balance\n\n${await accountText(session)}`,
  },
  contactGroup("partners", "Romantic partner/spouse", ["romantic_partner_spouse"]),
  contactGroup("family", "Family", ["relative_family"]),
  contactGroup("friends", "Friends", ["friend"]),
  contactGroup("service-providers", "Service providers", ["vendor_service_provider"]),
  contactGroup("blacklist", "Blacklist", ["leech", "hostile"]),
  {
    uri: "ntsh://profiles",
    name: "profiles",
    title: "Profiles list",
    description: "Profiles with name, birthday and whether they have allergies, vaccinations and attachments.",
    read: async (session) => {
      const { found } = await findRecords(await session.client(), config("profiles"), {});
      const yes = (v: unknown) => (isEmpty(v) ? "no" : "yes");
      const lines = found.map(({ record: { id, payload: p } }) => {
        const d = isObject(p.dossier) ? p.dossier : {};
        const name = [str(p.first_name), str(p.last_name)].filter(Boolean).join(" ") || "(no name)";
        return `- ${[`**${name}**`, p.birthday ? `born ${str(p.birthday)}` : "", `allergies: ${yes(d.allergies)}`, `vaccinations: ${yes(d.vaccinations)}`, `attachments: ${yes(d.attachments)}`].filter(Boolean).join(" · ")} · id ${id}`;
      });
      return `# Profiles\n\n${bullets(lines, "No profiles yet.")}`;
    },
  },
  staysList("trip", "Trips"),
  staysList("relocation", "Relocations"),
  expenseGap("receipt", "Missing receipts"),
  expenseGap("category", "Missing category"),
  expenseGap("merchant", "Missing merchant"),
  expenseValues("categories", "Categories list"),
  expenseValues("tags", "Tags list"),
  {
    uri: "ntsh://journal/recent-communications",
    name: "journal-recent-communications",
    title: "Recent communications",
    description: "Communications from the 3 most recent journal entries that have any, by the date of the events.",
    read: async (session) => {
      const { found } = await findRecords(await session.client(), config("journal"), { test: (p) => !isEmpty(p.communications), limit: 3 });
      const sections = found.slice(0, 3).map(({ record: r, shown }) => {
        const who = isObject(shown.profile) ? ` (${str(shown.profile.name)})` : "";
        const items = (r.payload.communications as Obj[]).map((m) => {
          const persons = Array.isArray(m.persons) ? m.persons.join(", ") : "";
          return `* **Participants:** ${persons}\n   **Summary:** ${str(m.summary)}`;
        });
        return `### Communications: ${str(r.date)}${who}\n${items.join("\n")}`;
      });
      return sections.length ? sections.join("\n\n") : "No journal entries with communications yet.";
    },
  },
  valuesList("journal", "subjects", "Subjects list", "Alphabetical list of the subjects of the lessons recorded in journal entries.", (p) =>
    objects(isObject(p.learning) ? p.learning.lessons : undefined).map((lesson) => lesson.subject),
  ),
  valuesList("journal", "symptoms", "Symptoms list", "Alphabetical list of the symptoms recorded in journal entries.", (p) =>
    Array.isArray(p.symptoms) ? p.symptoms : [],
  ),
  unresolvedForecasts,
];

export const RESOURCE_BY_URI = new Map(RESOURCES.map((r) => [r.uri, r]));

/** Reads a resource, describing failures in the text rather than failing. */
export async function readResource(resource: Resource, session: Session): Promise<string> {
  try {
    return await resource.read(session);
  } catch (err) {
    if (err instanceof ToolFailure) return err.message;
    return describeFailure(err, "read", "record");
  }
}
