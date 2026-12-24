// End-to-end checks against a test server. Runs only when NTSH_E2E_URL and
// NTSH_E2E_WEBHOOK_SECRET are set; never point it at the live service. Speaks
// the newest MCP version unless NTSH_E2E_MCP_VERSION names another.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Client, Keyring } from "@ntsh.fyi/sdk";
import { listRecoveryCopies, openRecoveryCopy } from "../dist/store.js";
import { ALL_VERSIONS, appOn } from "./versions.mjs";

const URL = process.env.NTSH_E2E_URL;
const SECRET = process.env.NTSH_E2E_WEBHOOK_SECRET;
const MAIN = fileURLToPath(new globalThis.URL("../dist/main.js", import.meta.url));
const APP = appOn(process.env.NTSH_E2E_MCP_VERSION ?? ALL_VERSIONS[0]);

const hex = () => randomUUID().replaceAll("-", "");

async function fund(tag, credits = 100) {
  const body = JSON.stringify({
    type: "order.paid",
    data: {
      id: `ord_${hex()}`,
      status: "paid",
      product: { id: `prod_${credits}`, metadata: { credits } },
      metadata: { deposit_tag: tag },
    },
  });
  const id = `msg_${hex()}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", SECRET).update(`${id}.${ts}.${body}`).digest("base64");
  const res = await fetch(`${URL}/v1/webhooks/payments`, {
    method: "POST",
    body,
    headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` },
  });
  assert.ok(res.ok, `funding failed: ${res.status}`);
}

async function newAccount(credits) {
  let state;
  const { account } = await Client.register({ baseUrl: URL, onKeyringChange: (s) => (state = s) });
  if (credits) await fund(account.deposit_tag, credits);
  const home = mkdtempSync(join(tmpdir(), "ntsh-mcp-e2e-"));
  writeFileSync(join(home, "keyring.json"), JSON.stringify(state));
  return { state, home, account };
}

/** A running plug-in, spoken to over stdio as an AI app would. */
class Plugin {
  constructor(home, api = URL) {
    this.child = spawn(process.execPath, [MAIN, "serve"], {
      env: { ...process.env, NTSH_HOME: home, NTSH_API_URL: api },
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.pending = new Map();
    this.next = 1;
    for (const message of APP.opening) this.child.stdin.write(`${JSON.stringify(message)}\n`);
    let buffer = "";
    this.child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        this.pending.get(message.id)?.(message);
        this.pending.delete(message.id);
      }
    });
  }

  request(method, params = {}) {
    const id = String(this.next++);
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: APP.params(params) })}\n`);
    });
  }

  async call(name, args = {}) {
    const response = await this.request("tools/call", { name, arguments: args });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return { text: response.result.content[0].text, isError: response.result.isError === true };
  }

  async ok(name, args) {
    const r = await this.call(name, args);
    assert.equal(r.isError, false, r.text);
    return r.text;
  }

  async fails(name, args, pattern) {
    const r = await this.call(name, args);
    assert.equal(r.isError, true, `expected a refusal, got: ${r.text}`);
    if (pattern) assert.match(r.text, pattern);
    return r.text;
  }

  async read(uri) {
    const response = await this.request("resources/read", { uri });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result.contents[0].text;
  }

  close() {
    this.child.stdin.end();
    return new Promise((resolve) => this.child.on("exit", resolve));
  }
}

const ref = (text) => {
  const m = text.match(/id "([^"]+)" with updated_at "([^"]+)"/);
  assert.ok(m, `no id in: ${text}`);
  return { id: m[1], updated_at: m[2] };
};
const records = (text) => text.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));

function cli(home, args, input) {
  const r = spawnSync(process.execPath, [MAIN, ...args], {
    env: { ...process.env, NTSH_HOME: home, NTSH_API_URL: URL },
    input,
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

const today = new Date();
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const daysAgo = (n) => ymd(new Date(today.getFullYear(), today.getMonth(), today.getDate() - n));

test("end to end against a test server", { skip: !URL || !SECRET ? "set NTSH_E2E_URL and NTSH_E2E_WEBHOOK_SECRET" : false }, async (t) => {
  const { home, account, state } = await newAccount(0);
  const plugin = new Plugin(home);
  t.after(() => plugin.close());

  await t.test("an empty balance is explained, account details still show", async () => {
    assert.match(await plugin.ok("check_account"), /Balance: 0\.00 credits/);
    await plugin.fails("write_profile", { first_name: "Mia" }, /Nothing was saved\. The NTSH balance has run out/);
    await fund(account.deposit_tag, 100);
    assert.match(await plugin.ok("check_account"), /Balance: 100\.00 credits/);
  });

  let mia;
  let sam;
  await t.test("profiles: create, find by name, refuse ambiguous names", async () => {
    mia = ref(await plugin.ok("write_profile", { first_name: "Mia", last_name: "Doe", birthday: "2019-04-02", dossier: { allergies: ["pollen"], other: "Likes jazz" } }));
    sam = ref(await plugin.ok("write_profile", { first_name: "Sam", last_name: "Doe" }));
    const found = records(await plugin.ok("search_profiles", { text: "pollen" }));
    assert.equal(found.length, 1);
    assert.equal(found[0].first_name, "Mia");
    await plugin.fails("write_expense", { date: daysAgo(1), amount: "5", currency: "USD", profile: "Doe" }, /matches 2 profiles/);
    await plugin.fails("write_expense", { date: daysAgo(1), amount: "5", currency: "USD", profile: "Nobody" }, /no profile is called/);
  });

  await t.test("updates add to lists and never replace stored values silently", async () => {
    const text = await plugin.ok("write_profile", { id: mia.id, updated_at: mia.updated_at, dossier: { allergies: ["peanuts"] } });
    const v2 = ref(text);
    let [stored] = records(await plugin.ok("search_profiles", { id: mia.id }));
    assert.deepEqual(stored.dossier.allergies, ["pollen", "peanuts"]);

    await plugin.fails("write_profile", { id: mia.id, updated_at: v2.updated_at, dossier: { other: "Plays piano" } }, /already contains "Likes jazz"/);
    await plugin.fails("write_profile", { id: mia.id, updated_at: v2.updated_at, birthday: null }, /clear/);
    [stored] = records(await plugin.ok("search_profiles", { id: mia.id }));
    assert.equal(stored.dossier.other, "Likes jazz");
    assert.equal(stored.birthday, "2019-04-02");

    // A stale updated_at still allows pure additions…
    const v3 = ref(await plugin.ok("write_profile", { id: mia.id, updated_at: mia.updated_at, dossier: { allergies: ["dust"] } }));
    // …but never replacements.
    await plugin.fails(
      "write_profile",
      { id: mia.id, updated_at: v2.updated_at, dossier: { other: "Plays piano" }, overwrite: ["dossier.other"] },
      /changed after you read it/,
    );
    const v4 = ref(await plugin.ok("write_profile", { id: mia.id, updated_at: v3.updated_at, dossier: { other: "Plays piano" }, overwrite: ["dossier.other"] }));
    assert.match(await plugin.ok("write_profile", { id: mia.id, updated_at: v4.updated_at, dossier: { allergies: ["dust"] } }), /No changes were needed/);
    const v5 = ref(await plugin.ok("write_profile", { id: mia.id, updated_at: v4.updated_at, remove: { "dossier.allergies": ["dust"] }, clear: ["birthday"] }));
    [stored] = records(await plugin.ok("search_profiles", { id: mia.id }));
    assert.deepEqual(stored.dossier.allergies, ["pollen", "peanuts"]);
    assert.equal(stored.birthday, undefined);
    assert.equal(stored.updated_at, v5.updated_at);
  });

  await t.test("bad ids and parameters save nothing and say why", async () => {
    await plugin.fails("write_profile", { id: randomUUID(), updated_at: "x", first_name: "A" }, /no profile with that id/);
    await plugin.fails("write_profile", { id: "mia", updated_at: "x" }, /must be the id/);
    await plugin.fails("write_profile", { id: mia.id, first_name: "A" }, /updated_at: is required/);
    await plugin.fails("write_profile", { first_name: "A", overwrite: ["first_name"] }, /only apply when updating/);
    await plugin.fails("write_profile", { first_name: "A", history: [] }, /history: is not a parameter/);
    await plugin.fails("write_journal_entry", { communications: [{ persons: ["A"], summary: "x" }] }, /date/);
  });

  let lunch;
  await t.test("expenses: money in normal units, codes uppercased", async () => {
    lunch = ref(await plugin.ok("write_expense", { date: daysAgo(2), amount: "12.50", currency: "usd", merchant: "Cafe Luna", category: "Food", profile: "Mia" }));
    let [stored] = records(await plugin.ok("search_expenses", { id: lunch.id }));
    assert.equal(stored.amount, "12.50");
    assert.equal(stored.currency, "USD");
    assert.equal(stored.profile.name, "Mia Doe");
    await plugin.ok("write_expense", { date: daysAgo(3), amount: 1200, currency: "JPY", merchant: "Konbini", tags: ["travel"] });
    await plugin.fails("write_expense", { date: daysAgo(3), amount: "3.999", currency: "USD" }, /at most 2 decimal places/);
    await plugin.fails("write_expense", { date: daysAgo(3), amount: "3" }, /currency/);
    lunch = ref(await plugin.ok("write_expense", { id: lunch.id, updated_at: lunch.updated_at, amount: "13", overwrite: ["amount"] }));
    [stored] = records(await plugin.ok("search_expenses", { id: lunch.id }));
    assert.equal(stored.amount, "13.00");
    assert.match(await plugin.ok("search_expenses", { show: "categories" }), /Categories in use: Food\./);
    const missing = records(await plugin.ok("search_expenses", { missing: "category" }));
    assert.deepEqual(missing.map((e) => e.merchant), ["Konbini"]);
    assert.match(await plugin.read("ntsh://expenses/missing-receipt"), /Konbini/);
    assert.match(await plugin.read("ntsh://expenses/tags"), /- travel/);
  });

  await t.test("searches read newest first and say when older records were not read", async () => {
    await plugin.ok("write_expense", { date: daysAgo(700), amount: "40", currency: "EUR", merchant: "Old Bookshop" });
    const recent = await plugin.ok("search_expenses", { limit: 1 });
    assert.match(recent, /were not read/);
    assert.equal(records(recent)[0].merchant, "Cafe Luna");
    const old = await plugin.ok("search_expenses", { text: "bookshop" });
    assert.equal(records(old)[0].merchant, "Old Bookshop");
    assert.doesNotMatch(old, /were not read/);
  });

  await t.test("journal: history is kept and recent communications are listed", async () => {
    const entry = ref(await plugin.ok("write_journal_entry", { date: daysAgo(1), profile: "Mia", communications: [{ persons: ["Alice", "Bob"], summary: "Planned the trip" }] }));
    await plugin.ok("write_journal_entry", { date: daysAgo(0), profile: sam.id, meals: [{ time: "12:30", meal: ["soup"] }] });
    const v2 = ref(await plugin.ok("write_journal_entry", { id: entry.id, updated_at: entry.updated_at, meals: [{ time: "08:00", meal: ["toast"], ate_well: true }] }));
    await plugin.ok("write_journal_entry", { id: entry.id, updated_at: v2.updated_at, remove: { meals: [{ time: "08:00" }] }, meals: [{ time: "08:15", meal: ["toast"], ate_well: true }] });
    const [stored] = records(await plugin.ok("search_journal", { id: entry.id }));
    assert.deepEqual(stored.meals.map((m) => m.time), ["08:15"]);
    assert.equal(stored.history_versions, 2);
    const recent = await plugin.read("ntsh://journal/recent-communications");
    assert.match(recent, new RegExp(`### Communications: ${daysAgo(1)} \\(Mia Doe\\)`));
    assert.match(recent, /\*\*Participants:\*\* Alice, Bob/);
    assert.equal(records(await plugin.ok("search_journal", { has: "meals", profile: "Sam" })).length, 1);
  });

  await t.test("journal: each lesson has its own attitude, grades sit beside learning, and subjects and symptoms are listed once each", async () => {
    assert.match(await plugin.read("ntsh://journal/subjects"), /No subjects used yet/);
    assert.match(await plugin.read("ntsh://journal/symptoms"), /No symptoms used yet/);
    const lesson = { subject: "Math", lesson_plan: "Fractions", attitude: "engaged", aptitude: "capable" };
    const entry = ref(await plugin.ok("write_journal_entry", { date: daysAgo(2), profile: "Mia", learning: { lessons: [lesson] }, symptoms: ["Headache", "cough"] }));
    await plugin.ok("write_journal_entry", {
      date: daysAgo(1),
      learning: { lessons: [{ subject: "art", lesson_plan: "Colours", attitude: "unfocused" }] },
      grades: [{ date: daysAgo(1), subject: "Biology", grade: "A" }, { subject: "math", grade: "B" }],
      symptoms: ["headache", "Fever"],
    });
    // A later lesson the same day is added beside the stored one.
    const piano = { subject: "Piano", attitude: "unmotivated" };
    await plugin.ok("write_journal_entry", { id: entry.id, updated_at: entry.updated_at, learning: { lessons: [piano] } });
    const [stored] = records(await plugin.ok("search_journal", { id: entry.id }));
    assert.deepEqual(stored.learning, { lessons: [lesson, piano] });
    assert.equal(records(await plugin.ok("search_journal", { has: "grades" })).length, 1);
    await plugin.fails("write_journal_entry", { date: daysAgo(1), learning: { lessons: [{ subject: 7 }] } }, /subject/);
    await plugin.fails("write_journal_entry", { date: daysAgo(1), learning: { lessons: [{ subject: "Art", attitude: ["engaged"] }] } }, /attitude/);
    await plugin.fails("write_journal_entry", { date: daysAgo(1), learning: [{ lessons: [lesson] }] }, /learning: must be an object/);
    // Entries are read newest first, so a name's latest spelling is the one listed.
    // Grade subjects are not lesson subjects and stay out of the list.
    assert.equal(await plugin.read("ntsh://journal/subjects"), "# Subjects list\n\n- art\n- Math\n- Piano");
    assert.equal(await plugin.read("ntsh://journal/symptoms"), "# Symptoms list\n\n- cough\n- Fever\n- headache");
  });

  await t.test("insights: chart-ready counts and totals for a date range, one profile or everyone", async () => {
    const insights = async (args) => JSON.parse(await plugin.ok("get_insights", args));
    const find = (result, id, currency) => result.insights.find((i) => i.id === id && (!currency || i.currency === currency));
    await plugin.ok("write_journal_entry", { date: daysAgo(4), profile: "Mia", sleep: [{ start: "21:30", stop: "06:30" }, { start: "13:00", stop: "13:45" }] });

    const sleep = await insights({ topic: "sleep", profile: "Mia" });
    assert.deepEqual(sleep.range, { from: daysAgo(29), to: daysAgo(0), days: 30 });
    assert.deepEqual(sleep.profile, { id: mia.id, name: "Mia Doe" });
    assert.equal(sleep.records, 3);
    assert.deepEqual(find(sleep, "hours_slept").all, { value: 9.75, intervals: 2, entries: 1 });
    assert.deepEqual(find(sleep, "sleep_durations").all.values.map((v) => [v.label, v.value]), [["0–1 h", 1], ["9–10 h", 1]]);
    assert.equal(sleep.days.by_day_of_week.reduce((n, d) => n + d.days_in_range, 0), 30);

    const meals = await insights({ topic: "meals" });
    assert.equal(meals.profile, null);
    assert.equal(meals.records, 5);
    assert.deepEqual(find(meals, "meal_times").all.values.map((v) => [v.label, v.value]), [["08:00", 1], ["12:00", 1]]);
    assert.deepEqual(find(meals, "completed_meals_share").all, { value: 100, completed: 1, out_of: 1, entries: 1 });
    assert.deepEqual(find(meals, "completed_meals_share").excluded, [{ reason: "no ate_well answer", count: 1 }]);
    assert.deepEqual(find(await insights({ topic: "meals", profile: "Sam" }), "meal_times").all.values.map((v) => v.label), ["12:00"]);

    const learning = await insights({ topic: "learning", subject: "math" });
    assert.deepEqual(learning.subjects, ["art", "Math", "Piano"]);
    assert.deepEqual(find(learning, "attitude_distribution").all.values.map((v) => [v.label, v.value, v.entries]), [["engaged", 1, 1], ["unmotivated", 1, 1], ["unfocused", 1, 1]]);
    assert.deepEqual(find(learning, "attitude_history").all.values.map((v) => [v.label, v.value]), [["engaged", 1]]);
    assert.deepEqual(find(learning, "aptitude_history").by_date.map((d) => [d.label, d.values[0].label]), [[daysAgo(2), "capable"]]);

    const symptoms = await insights({ topic: "symptoms", symptom: "Headache" });
    assert.deepEqual(find(symptoms, "most_common_symptoms").categories, ["headache", "cough", "Fever"]);
    assert.deepEqual(find(symptoms, "symptom_history").by_date.map((d) => d.label), [daysAgo(2), daysAgo(1)]);

    const spending = await insights({ topic: "expenses" });
    assert.deepEqual(spending.insights.map((i) => i.currency), ["JPY", "JPY", "JPY", "USD", "USD", "USD"]);
    assert.deepEqual(find(spending, "spending_total", "USD").all, { value: 13, entries: 1 });
    assert.deepEqual(find(spending, "spending_by_category", "JPY").all.values, [{ label: null, value: 1200, entries: 1 }]);
    assert.deepEqual(find(spending, "spending_by_merchant", "USD").all.values, [{ label: "Cafe Luna", value: 13, entries: 1 }]);
    assert.equal(find(spending, "spending_by_merchant", "USD").by_month, undefined);
    assert.equal(find(spending, "spending_by_category", "USD").by_day_of_week.length, 7);
    assert.deepEqual((await insights({ topic: "expenses", profile: "Mia" })).insights.map((i) => i.currency), ["USD", "USD", "USD"]);
    const longer = await insights({ topic: "expenses", date_from: daysAgo(800) });
    assert.deepEqual(find(longer, "spending_total", "EUR").all, { value: 40, entries: 1 });

    await plugin.fails("get_insights", {}, /topic: is required/);
    await plugin.fails("get_insights", { topic: "moods" }, /topic: must be one of: meals, sleep, learning, symptoms, expenses/);
    await plugin.fails("get_insights", { topic: "meals", date_from: daysAgo(1), date_to: daysAgo(2) }, /must not be after date_to/);
    await plugin.fails("get_insights", { topic: "meals", date_from: daysAgo(1830) }, /at most 1830 days \(about 5 years\)/);
    assert.equal((await insights({ topic: "meals", date_from: daysAgo(1829) })).range.days, 1830);
    await plugin.fails("get_insights", { topic: "meals", date_to: "2026-02-30" }, /not a day in the calendar/);
    await plugin.fails("get_insights", { topic: "meals", subject: "Math" }, /subject: is only for topic learning/);
    await plugin.fails("get_insights", { topic: "sleep", profile: "Nobody" }, /no profile is called "Nobody"/);
  });

  await t.test("insights are billed like searches: one read for each record returned", async () => {
    const micro = (text) => Math.round(Number(text.match(/Balance: ([\d.]+) credits/)[1]) * 1_000_000);
    const before = micro(await plugin.ok("check_account"));
    const { records: read } = JSON.parse(await plugin.ok("get_insights", { topic: "expenses", date_from: daysAgo(800) }));
    const after = micro(await plugin.ok("check_account"));
    assert.equal(read, 3);
    assert.equal(before - after, read * 10, `${read} records cost ${before - after} micro-credits`);
  });

  await t.test("contacts, stays and the other resources", async () => {
    await plugin.ok("write_contact", {
      first_name: "Lena",
      relationship: ["friend"],
      contact_methods: [{ type: "phone", label: "personal", value: "+15551234567", primary: true }],
    });
    await plugin.ok("write_stay", { type: "trip", country: "jpn", city: "Kyoto", arrival_date: daysAgo(30), departure_date: daysAgo(20) });
    assert.match(await plugin.read("ntsh://contacts/friends"), /\*\*Lena\*\* · \+15551234567/);
    assert.match(await plugin.read("ntsh://contacts/blacklist"), /No contacts here yet/);
    assert.match(await plugin.read("ntsh://stays/trips"), /Kyoto, JPN/);
    assert.match(await plugin.read("ntsh://profiles"), /\*\*Mia Doe\*\* · allergies: yes/);
    assert.match(await plugin.read("ntsh://account/balance"), /Balance: 99\.\d+ credits/);
  });

  await t.test("deletes check what was seen, keep a copy, and can be restored", async () => {
    await plugin.fails("delete_record", { table: "expenses", id: lunch.id, updated_at: "2000-01-01T00:00:00Z" }, /changed after you read it/);
    await plugin.fails("delete_record", { table: "profiles", id: mia.id }, /updated_at: is required/);
    const [profile] = records(await plugin.ok("search_profiles", { id: mia.id }));
    await plugin.fails("delete_record", { table: "profiles", id: mia.id, updated_at: profile.updated_at }, /still has contacts, journal entries, expenses or predictions/);
    assert.match(await plugin.ok("delete_record", { table: "expenses", id: lunch.id, updated_at: lunch.updated_at }), /Deleted the expense.*Cafe Luna/s);
    await plugin.fails("search_expenses", { id: lunch.id }, /no expense with that id/);
    const listing = cli(home, ["recover"]);
    assert.match(listing.out, /1\. .*deleted expense .*Cafe Luna/);
    assert.doesNotMatch(listing.out, /deleted profile/, "a delete the server refused leaves no copy");
    const restored = cli(home, ["recover", "1"], "y\n");
    assert.equal(restored.code, 0, restored.out);
    assert.match(restored.out, /Saved as a new expense/);
    const again = records(await plugin.ok("search_expenses", { text: "luna" }));
    assert.equal(again.length, 1);
    assert.equal(again[0].amount, "13.00");
    assert.equal(again[0].profile.name, "Mia Doe");
  });

  await t.test("changed records keep a copy of their previous version", async () => {
    const dir = join(home, "recovery", "profiles");
    assert.ok(readdirSync(dir).length >= 2, "overwrite and clear each left a copy");
  });

  await t.test("maintenance and predictions: required dates, checked fields, predictions editable after their date", async () => {
    const heater = ref(await plugin.ok("write_maintenance_record", {
      date: daysAgo(3),
      address: "1 Elm St",
      type: ["servicing", "inspection"],
      category: "water_heating",
      next_date: daysAgo(-180),
      service_provider: { name: "Acme Plumbing", contact_methods: [{ type: "phone", value: "+15551234567", primary: true }] },
    }));
    await plugin.ok("write_maintenance_record", { date: daysAgo(400), address: "1 Elm St", type: ["repair"], category: "roof_and_gutters" });
    await plugin.fails("write_maintenance_record", { address: "1 Elm St" }, /date/);
    await plugin.fails("write_maintenance_record", { date: daysAgo(1), category: "water" }, /category: must be one of/);
    await plugin.fails("write_maintenance_record", { date: daysAgo(1), type: ["repair", "repair"] }, /type/);
    await plugin.fails("write_maintenance_record", { date: daysAgo(1), service_provider: { contact_methods: [{ type: "phone", value: "555" }] } }, /E\.164/);
    await plugin.fails("write_maintenance_record", { date: daysAgo(1), profile: "Mia" }, /profile/);
    await plugin.ok("write_maintenance_record", { id: heater.id, updated_at: heater.updated_at, type: ["repair"], notes: "Replaced the anode" });
    const [stored] = records(await plugin.ok("search_maintenance", { id: heater.id }));
    assert.deepEqual(stored.type, ["servicing", "inspection", "repair"]);
    assert.equal(stored.service_provider.name, "Acme Plumbing");
    assert.equal(stored.date, daysAgo(3));
    assert.deepEqual(records(await plugin.ok("search_maintenance", { category: "roof_and_gutters" })).map((r) => r.date), [daysAgo(400)]);
    assert.deepEqual(records(await plugin.ok("search_maintenance", { type: "repair", text: "elm" })).map((r) => r.date), [daysAgo(3), daysAgo(400)]);
    assert.deepEqual(records(await plugin.ok("search_maintenance", { type: "inspection" })).map((r) => r.date), [daysAgo(3)]);
    assert.match(await plugin.ok("write_maintenance_record", { date: daysAgo(-5), address: "2 Oak Rd" }), /in the future/);

    const ava = ref(await plugin.ok("write_profile", { first_name: "Ava" }));
    const puzzle = ref(await plugin.ok("write_prediction", {
      resolution_date: daysAgo(2), profile: "Ava", prediction: "Ava finishes the puzzle", reasoning: "The edges are done", confidence: "70%",
    }));
    await plugin.ok("write_prediction", { resolution_date: daysAgo(-30), prediction: "Snow before the month ends", confidence: "likely" });
    await plugin.fails("write_prediction", { prediction: "No date" }, /resolution_date/);
    await plugin.fails("write_prediction", { resolution_date: daysAgo(1), outcome: "partial" }, /outcome: must be one of/);
    await plugin.fails("write_prediction", { resolution_date: daysAgo(1), confidence: 0.7 }, /confidence: must be a string/);
    const open = records(await plugin.ok("search_predictions", { outcome: "none" }));
    assert.deepEqual(open.map((p) => p.prediction), ["Snow before the month ends", "Ava finishes the puzzle"]);
    const due = records(await plugin.ok("search_predictions", { date_to: daysAgo(0), outcome: "none" }));
    assert.deepEqual(due.map((p) => p.prediction), ["Ava finishes the puzzle"]);
    assert.equal(due[0].profile.name, "Ava");
    // Past its resolution date a prediction still takes its outcome, and later corrections.
    let settled = ref(await plugin.ok("write_prediction", { id: puzzle.id, updated_at: puzzle.updated_at, outcome: "confirmed", notes: "Done by lunch" }));
    settled = ref(await plugin.ok("write_prediction", {
      id: puzzle.id, updated_at: settled.updated_at, outcome: "inconclusive", resolution_date: daysAgo(1), overwrite: ["outcome", "resolution_date"],
    }));
    const [after] = records(await plugin.ok("search_predictions", { id: puzzle.id }));
    assert.equal(after.outcome, "inconclusive");
    assert.equal(after.resolution_date, daysAgo(1));
    assert.equal(after.notes, "Done by lunch");
    assert.deepEqual(records(await plugin.ok("search_predictions", { outcome: "inconclusive" })).map((p) => p.id), [puzzle.id]);
    const [profile] = records(await plugin.ok("search_profiles", { id: ava.id }));
    await plugin.fails("delete_record", { table: "profiles", id: ava.id, updated_at: profile.updated_at }, /predictions linked to it/);
    assert.match(await plugin.ok("delete_record", { table: "predictions", id: puzzle.id, updated_at: settled.updated_at }), /Deleted the prediction/);
    assert.match(await plugin.ok("delete_record", { table: "profiles", id: ava.id, updated_at: profile.updated_at }), /Deleted the profile/);
  });

  await t.test("prediction outcomes: a column the server filters on, guarded like any stored value, unresolved ones listed", async () => {
    const own = await newAccount(100);
    const p = new Plugin(own.home);
    const client = await Client.fromState(own.state, { baseUrl: URL });
    const balance = async () => (await client.account()).balance;
    const copiesOf = (id) => {
      const previous = process.env.NTSH_HOME;
      process.env.NTSH_HOME = own.home;
      try {
        return listRecoveryCopies().filter((c) => c.id === id);
      } finally {
        if (previous === undefined) delete process.env.NTSH_HOME;
        else process.env.NTSH_HOME = previous;
      }
    };
    const one = async (id) => records(await p.ok("search_predictions", { id }))[0];
    try {
      assert.match(await p.read("ntsh://predictions/unresolved"), /No unresolved predictions/);
      // The newest predictions have no profile, so names must still be found for older ones.
      ref(await p.ok("write_profile", { first_name: "Noa" }));
      const old = ref(await p.ok("write_prediction", { resolution_date: daysAgo(800), profile: "Noa", prediction: "Noa walks early" }));
      const past = ref(await p.ok("write_prediction", { resolution_date: daysAgo(100), profile: "Noa", prediction: "Noa reads\n  the whole book", confidence: "60%" }));
      const now = ref(await p.ok("write_prediction", { resolution_date: daysAgo(0), prediction: "Rain today" }));
      const later = ref(await p.ok("write_prediction", { resolution_date: daysAgo(-400), prediction: "A new job next year", confidence: "unsure" }));
      const bus = ref(await p.ok("write_prediction", { resolution_date: daysAgo(5), prediction: "The bus is late", outcome: "refuted" }));
      assert.equal((await one(bus.id)).outcome, "refuted");
      assert.equal((await one(now.id)).outcome, null);
      assert.equal((await client.predictions.get(bus.id)).outcome, "refuted", "stored in the column");
      assert.equal("outcome" in (await client.predictions.get(bus.id)).payload, false, "not in the encrypted payload");

      // Unexpected outcomes are refused before anything is sent or charged.
      const before = await balance();
      for (const outcome of ["Confirmed", "", " refuted", "none", "null", "partial", 1, true, ["confirmed"], { value: "confirmed" }]) {
        await p.fails("write_prediction", { resolution_date: daysAgo(1), prediction: "Odd", outcome }, /outcome: must be/);
        await p.fails("write_prediction", { id: now.id, updated_at: now.updated_at, outcome }, /outcome: must be/);
      }
      await p.fails("search_predictions", { outcome: "Refuted" }, /outcome: must be one of/);
      await p.fails("search_predictions", { outcome: 3 }, /outcome: must be a string/);
      assert.equal(await balance(), before, "refusals cost nothing");

      // Every unresolved prediction, whatever its date, earliest first; only those are read.
      const readOne = await balance();
      await client.predictions.get(bus.id);
      const readCost = readOne - (await balance());
      const beforeList = await balance();
      const list = await p.read("ntsh://predictions/unresolved");
      assert.equal(beforeList - (await balance()), 5 * readCost, "the 4 unresolved predictions and the 1 profile");
      const lines = list.split("\n").filter((l) => l.startsWith("- "));
      assert.deepEqual(lines.map((l) => l.match(/id (\S+)$/)[1]), [old.id, past.id, now.id, later.id]);
      assert.match(lines[0], new RegExp(`^- \\*\\*${daysAgo(800)} \\(past its resolution date\\)\\*\\* · Noa · Noa walks early · id `));
      assert.match(lines[1], /\(past its resolution date\)\*\* · Noa · Noa reads the whole book · confidence: 60% · id /);
      assert.match(lines[2], new RegExp(`^- \\*\\*${daysAgo(0)} \\(today\\)\\*\\* · Rain today · id `));
      assert.match(lines[3], new RegExp(`^- \\*\\*${daysAgo(-400)}\\*\\* · A new job next year · confidence: unsure · id `));
      assert.doesNotMatch(list, /bus is late/);

      // Searches filter on the column too; a null filter is the same as leaving it out.
      const ids = async (args) => records(await p.ok("search_predictions", { limit: 50, ...args })).map((r) => r.id).sort();
      assert.deepEqual(await ids({ outcome: "none" }), [old.id, past.id, now.id, later.id].sort());
      assert.deepEqual(await ids({ outcome: "none", profile: "Noa" }), [old.id, past.id].sort());
      assert.deepEqual(await ids({ outcome: "none", date_from: daysAgo(0) }), [now.id, later.id].sort());
      assert.deepEqual(await ids({ outcome: "refuted" }), [bus.id]);
      assert.deepEqual(await ids({ outcome: "confirmed" }), []);
      assert.deepEqual(await ids({ outcome: null }), [old.id, past.id, now.id, later.id, bus.id].sort());

      // Settling is an addition: no overwrite, no copy, and it may follow another change.
      let v = ref(await p.ok("write_prediction", { id: now.id, updated_at: now.updated_at, notes: "Clouds at noon" }));
      const settled = ref(await p.ok("write_prediction", { id: now.id, updated_at: now.updated_at, outcome: "confirmed" }));
      assert.equal((await one(now.id)).outcome, "confirmed");
      assert.equal((await one(now.id)).notes, "Clouds at noon", "the stale additive change kept the newer notes");
      assert.equal(copiesOf(now.id).length, 0);
      assert.ok(settled.updated_at !== v.updated_at);
      // A recorded outcome is never replaced or emptied by accident.
      await p.fails("write_prediction", { id: now.id, updated_at: settled.updated_at, outcome: "refuted" }, /outcome: already contains "confirmed".*overwrite/);
      await p.fails("write_prediction", { id: now.id, updated_at: settled.updated_at, outcome: null }, /outcome: to empty this field, name it in clear/);
      await p.fails("write_prediction", { id: now.id, updated_at: settled.updated_at, remove: { outcome: ["confirmed"] } }, /remove\.outcome/);
      await p.fails("write_prediction", { id: now.id, updated_at: v.updated_at, outcome: "refuted", overwrite: ["outcome"] }, /changed after you read it/);
      assert.match(await p.ok("write_prediction", { id: now.id, updated_at: settled.updated_at, outcome: "confirmed" }), /No changes were needed/);
      assert.equal((await one(now.id)).outcome, "confirmed");
      assert.equal(copiesOf(now.id).length, 0, "refusals leave no copy");
      // Replacing or emptying it is deliberate and keeps a copy of the earlier version.
      v = ref(await p.ok("write_prediction", { id: now.id, updated_at: settled.updated_at, outcome: "inconclusive", overwrite: ["outcome"] }));
      assert.equal((await one(now.id)).outcome, "inconclusive");
      v = ref(await p.ok("write_prediction", { id: now.id, updated_at: v.updated_at, clear: ["outcome"] }));
      assert.equal((await one(now.id)).outcome, null);
      assert.equal((await client.predictions.get(now.id)).outcome, null);
      assert.deepEqual(copiesOf(now.id).map((c) => c.columns.outcome).sort(), ["confirmed", "inconclusive"]);
      assert.match(await p.ok("write_prediction", { id: now.id, updated_at: v.updated_at, clear: ["outcome"] }), /No changes were needed/);
      assert.ok((await p.read("ntsh://predictions/unresolved")).includes(now.id), "reopened");

      // A copy restores with its outcome.
      const listing = cli(own.home, ["recover"]);
      const number = listing.out.split("\n").find((l) => /changed prediction .*Rain today/.test(l) && !/inconclusive/.test(l))?.match(/^\s*(\d+)\./)?.[1];
      assert.ok(number, listing.out);
      const restored = cli(own.home, ["recover", number], "y\n");
      assert.equal(restored.code, 0, restored.out);
      const restoredId = restored.out.match(/Saved as a new prediction with id (\S+)\./)[1];
      const copy = await client.predictions.get(restoredId);
      assert.equal(copy.outcome, "confirmed");
      assert.equal(copy.resolution_date, daysAgo(0));
      assert.deepEqual(copy.payload, { prediction: "Rain today", notes: "Clouds at noon" });
      assert.deepEqual(await ids({ outcome: "confirmed" }), [restoredId]);
    } finally {
      await p.close();
    }
  });

  await t.test("resources: a description is required, links are optional, expired ones are marked, nothing is lost", async () => {
    const own = await newAccount(100);
    const p = new Plugin(own.home);
    const client = await Client.fromState(own.state, { baseUrl: URL });
    const one = async (id) => records(await p.ok("search_resources", { id }))[0];
    try {
      assert.match(await p.ok("search_resources"), /No resources matched/);
      // Refusals save nothing.
      const before = (await client.account()).balance;
      await p.fails("write_resource", { resource: "https://example.com/sop" }, /Nothing was saved[\s\S]*description is required/);
      await p.fails("write_resource", { description: "  \n" }, /description is required/);
      await p.fails("write_resource", { description: "Timetable", expiry: "31/08/2027" }, /expiry/);
      await p.fails("write_resource", { description: "Manuals", resource: ["a.pdf", "b.pdf"] }, /resource: must be a string/);
      await p.fails("write_resource", { description: "House rules", profile: "Mia" }, /profile/);
      await p.fails("write_resource", { description: "Timetable", expiry_date: daysAgo(1) }, /expiry_date/);
      await p.fails("write_resource", { description: "x".repeat(70_000) }, /too large|too long|size/i);
      assert.equal((await client.account()).balance, before, "refusals are free");
      assert.equal((await client.resources.list()).data.length, 0);

      const plan = ref(await p.ok("write_resource", { resource: "https://example.com/plan", description: "Evacuation plan and meeting point" }));
      const soap = ref(await p.ok("write_resource", { description: "We only buy fragrance-free detergent" }));
      const term = ref(await p.ok("write_resource", { resource: "C:\\School\\timetable.pdf", description: "Autumn timetable", expiry: daysAgo(1) }));
      const lasts = ref(await p.ok("write_resource", { description: "Pool gate code of conduct", expiry: daysAgo(0) }));

      // Everything is listed, expired or not; only the expired one is marked.
      const all = records(await p.ok("search_resources"));
      assert.deepEqual(all.map((r) => r.id).sort(), [plan.id, soap.id, term.id, lasts.id].sort());
      assert.deepEqual(all.filter((r) => "expired" in r).map((r) => [r.id, r.expired]), [[term.id, true]]);
      assert.deepEqual(records(await p.ok("search_resources", { text: "detergent" })).map((r) => r.id), [soap.id]);
      assert.deepEqual(records(await p.ok("search_resources", { text: "timetable" })).map((r) => r.resource), ["C:\\School\\timetable.pdf"]);
      await p.fails("search_resources", { date_from: daysAgo(3) }, /date_from/);

      // Stored values change only when named, and never from an old version.
      await p.fails("write_resource", { id: soap.id, updated_at: soap.updated_at, description: "Any detergent" }, /overwrite/);
      assert.equal((await one(soap.id)).description, "We only buy fragrance-free detergent");
      const linked = ref(await p.ok("write_resource", { id: soap.id, updated_at: soap.updated_at, resource: "https://example.com/brands" }));
      await p.fails("write_resource", { id: soap.id, updated_at: soap.updated_at, description: "Any detergent", overwrite: ["description"] });
      await p.fails("write_resource", { id: soap.id, updated_at: linked.updated_at, clear: ["description"] }, /description is required/);
      assert.deepEqual((await client.resources.get(soap.id)).payload, {
        description: "We only buy fragrance-free detergent", resource: "https://example.com/brands",
      });
      const renewed = ref(await p.ok("write_resource", { id: term.id, updated_at: term.updated_at, expiry: daysAgo(-90), overwrite: ["expiry"] }));
      assert.equal("expired" in (await one(term.id)), false, "a renewed resource is no longer expired");

      // The server sees no description, link or expiry.
      const raw = await fetch(`${URL}/v1/resources/${term.id}`, {
        headers: { authorization: `Bearer ${(await Keyring.fromState(own.state)).authKeyHex}` },
      }).then((r) => r.json());
      assert.deepEqual(Object.keys(raw.data).sort(), ["account_id", "created_at", "id", "metadata", "payload", "updated_at"]);

      // Deleting needs the latest version, and a copy can be restored.
      await p.fails("delete_record", { table: "resources", id: term.id, updated_at: term.updated_at }, /changed after you read it/);
      assert.match(await p.ok("delete_record", { table: "resources", id: term.id, updated_at: renewed.updated_at }), /Deleted the resource/);
      await p.fails("search_resources", { id: term.id });
      const listing = cli(own.home, ["recover"]);
      const number = listing.out.split("\n").find((l) => /deleted resource .*Autumn timetable . expires [0-9-]{10}/.test(l))?.match(/^\s*(\d+)\./)?.[1];
      assert.ok(number, listing.out);
      const restored = cli(own.home, ["recover", number], "y\n");
      assert.equal(restored.code, 0, restored.out);
      const id = restored.out.match(/Saved as a new resource with id (\S+)\./)[1];
      assert.deepEqual((await client.resources.get(id)).payload, {
        resource: "C:\\School\\timetable.pdf", description: "Autumn timetable", expiry: daysAgo(-90),
      });
    } finally {
      await p.close();
    }
  });

  await t.test("setup: keys are checked before saving; existing keys are kept unless switched", async () => {
    const fresh = mkdtempSync(join(tmpdir(), "ntsh-mcp-setup-"));
    let r = cli(fresh, ["setup"], `1\n${"ab".repeat(32)}\n\n\n`);
    assert.equal(r.code, 1);
    assert.match(r.out, /do not match an NTSH account/);
    assert.deepEqual(readdirSync(fresh), []);
    r = cli(fresh, ["setup"], `1\n${JSON.stringify(state)}\n`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /now uses NTSH account/);
    r = cli(fresh, ["setup"], "\n");
    assert.match(r.out, /already uses NTSH account.*Nothing changed/s);
    const other = await newAccount(0);
    r = cli(fresh, ["setup"], `y\n1\n${JSON.stringify(other.state)}\n`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /previous keys file was kept/);
    assert.equal(readdirSync(fresh).filter((f) => f.endsWith(".bak")).length, 1);
    assert.match(cli(fresh, ["status"]).out, new RegExp(other.account.id));
  });

  // -------------------------------------------------------------------------
  // Data safety: a record only loses what was explicitly asked for, and
  // everything it loses can be recovered.
  // -------------------------------------------------------------------------

  process.env.NTSH_HOME = home;
  const keyring = await Keyring.fromState(state);
  const copiesOf = (id) => listRecoveryCopies().filter((c) => c.id === id);

  await t.test("random edits: the record always matches what was asked, and every replaced value is recoverable", async () => {
    const seed = Number(process.env.NTSH_E2E_SEED) || Date.now() % 1_000_000;
    let s = seed;
    const rand = () => {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      return s / 4294967296;
    };
    const pick = (list) => list[Math.floor(rand() * list.length)];
    const ALLERGIES = ["pollen", "peanuts", "dust", "shellfish", "latex", "mold"];
    const OTHERS = ["Likes jazz", "Plays piano", "Speaks French"];
    const BIRTHDAYS = ["2010-01-02", "2011-03-04"];
    const METHODS = [
      { type: "email", label: "personal", value: "rae@example.com", primary: true },
      { type: "phone", label: "personal", value: "+15550000001", primary: false },
    ];

    const model = { first_name: "Rae", dossier: { allergies: ["pollen"] } };
    const created = ref(await plugin.ok("write_profile", structuredClone(model)));
    const id = created.id;
    const versions = [created.updated_at];
    const snapshots = [];
    const norm = (r) => ({
      first_name: r.first_name,
      birthday: r.birthday,
      allergies: r.dossier?.allergies?.length ? r.dossier.allergies : undefined,
      other: r.dossier?.other,
      methods: r.dossier?.contact_methods?.length ? r.dossier.contact_methods : undefined,
    });
    const addAllergy = (x) => (m) => {
      if (!m.dossier.allergies.includes(x)) m.dossier.allergies.push(x);
    };

    const ops = {
      add: () => {
        const x = pick(ALLERGIES);
        return { args: { dossier: { allergies: [x] } }, ok: true, apply: addAllergy(x) };
      },
      resendWholeList: () => {
        const x = pick(ALLERGIES);
        return { args: { dossier: { allergies: [...model.dossier.allergies, x] } }, ok: true, apply: addAllergy(x) };
      },
      replaceWithoutAsking: () => {
        const y = pick(OTHERS);
        const cur = model.dossier.other;
        return { args: { dossier: { other: y } }, ok: cur === undefined || cur === y, apply: (m) => (m.dossier.other = y) };
      },
      replaceAsked: () => {
        const y = pick(OTHERS);
        const cur = model.dossier.other;
        return { args: { dossier: { other: y }, overwrite: ["dossier.other"] }, ok: true, lossy: cur !== undefined && cur !== y, apply: (m) => (m.dossier.other = y) };
      },
      remove: () => {
        const list = model.dossier.allergies;
        const absent = ALLERGIES.filter((a) => !list.includes(a));
        const real = list.length > 0 && (rand() < 0.7 || absent.length === 0);
        const x = real ? pick(list) : pick(absent);
        return { args: { remove: { "dossier.allergies": [x] } }, ok: real, lossy: real, apply: (m) => m.dossier.allergies.splice(m.dossier.allergies.indexOf(x), 1) };
      },
      clearText: () => ({ args: { clear: ["dossier.other"] }, ok: true, lossy: model.dossier.other !== undefined, apply: (m) => delete m.dossier.other }),
      sendNull: () => ({ args: { birthday: null }, ok: model.birthday === undefined, apply: () => {} }),
      setDate: () => {
        const b = pick(BIRTHDAYS);
        return { args: { birthday: b }, ok: model.birthday === undefined || model.birthday === b, apply: (m) => (m.birthday = b) };
      },
      replaceDateAsked: () => {
        const b = pick(BIRTHDAYS);
        return { args: { birthday: b }, ok: true, lossy: model.birthday !== undefined && model.birthday !== b, apply: (m) => (m.birthday = b), extra: { overwrite: ["birthday"] } };
      },
      clearDate: () => ({ args: { clear: ["birthday"] }, ok: true, lossy: model.birthday !== undefined, apply: (m) => delete m.birthday }),
      replaceWholeList: () => {
        const x = pick(ALLERGIES);
        return { args: { dossier: { allergies: [x] }, overwrite: ["dossier.allergies"] }, ok: model.dossier.allergies.length === 0, apply: addAllergy(x) };
      },
      addObject: () => {
        const cm = pick(METHODS);
        return {
          args: { dossier: { contact_methods: [cm] } },
          ok: true,
          apply: (m) => {
            const list = (m.dossier.contact_methods ??= []);
            if (!list.some((c) => isDeepStrictEqual(c, cm))) list.push(structuredClone(cm));
          },
        };
      },
      staleReplace: () => {
        if (versions.length < 2 || model.dossier.other === undefined) return undefined;
        const y = OTHERS.find((o) => o !== model.dossier.other);
        return { args: { dossier: { other: y }, overwrite: ["dossier.other"] }, seen: versions.at(-2), ok: false, apply: () => {} };
      },
      staleAdd: () => {
        if (versions.length < 2) return undefined;
        const x = pick(ALLERGIES);
        return { args: { dossier: { allergies: [x] } }, seen: versions.at(-2), ok: true, apply: addAllergy(x) };
      },
    };

    const names = Object.keys(ops);
    for (let step = 0; step < 80; step++) {
      const name = pick(names);
      const op = ops[name]();
      if (!op) continue;
      const args = { ...op.args, ...op.extra };
      const before = structuredClone(model);
      const where = `seed ${seed}, step ${step}, ${name} ${JSON.stringify(args)}`;
      const result = await plugin.call("write_profile", { id, updated_at: op.seen ?? versions.at(-1), ...args });
      assert.equal(result.isError, !op.ok, `${where}: ${result.text}`);
      if (op.ok) op.apply(model);
      if (op.ok && op.lossy) snapshots.push(before);
      const [stored] = records(await plugin.ok("search_profiles", { id }));
      assert.deepEqual(norm(stored), norm(model), `${where}: the stored record differs from what was asked`);
      if (!op.ok) assert.equal(stored.updated_at, versions.at(-1), `${where}: a refused change saved something`);
      if (stored.updated_at !== versions.at(-1)) versions.push(stored.updated_at);
      assert.equal(copiesOf(id).length, snapshots.length, `${where}: one recovery copy per replacement or removal`);
    }
    const copies = copiesOf(id).reverse();
    for (const [i, copy] of copies.entries()) {
      assert.deepEqual(norm(await openRecoveryCopy(keyring, copy)), norm(snapshots[i]), `seed ${seed}: copy ${i} holds the version before its change`);
    }
    t.diagnostic(`seed ${seed}: ${versions.length - 1} saved changes, ${copies.length} recovery copies`);
  });

  await t.test("two apps editing one entry at once: both additions survive, only one replacement wins", async () => {
    const second = new Plugin(home);
    t.after(() => second.close());
    const entry = ref(await plugin.ok("write_journal_entry", { date: daysAgo(4), other: "Start" }));
    const added = await Promise.all([
      plugin.call("write_journal_entry", { id: entry.id, updated_at: entry.updated_at, meals: [{ time: "07:00", meal: ["eggs"] }] }),
      second.call("write_journal_entry", { id: entry.id, updated_at: entry.updated_at, meals: [{ time: "19:00", meal: ["rice"] }] }),
    ]);
    for (const r of added) assert.equal(r.isError, false, r.text);
    let [stored] = records(await plugin.ok("search_journal", { id: entry.id }));
    assert.deepEqual(stored.meals.map((m) => m.time).sort(), ["07:00", "19:00"]);

    const replaced = await Promise.all([
      plugin.call("write_journal_entry", { id: entry.id, updated_at: stored.updated_at, other: "From app one", overwrite: ["other"] }),
      second.call("write_journal_entry", { id: entry.id, updated_at: stored.updated_at, other: "From app two", overwrite: ["other"] }),
    ]);
    const winners = replaced.filter((r) => !r.isError);
    assert.equal(winners.length, 1, replaced.map((r) => r.text).join("\n---\n"));
    assert.match(replaced.find((r) => r.isError).text, /changed after you read it|changed while saving/);
    [stored] = records(await plugin.ok("search_journal", { id: entry.id }));
    assert.equal(stored.other, replaced[0].isError ? "From app two" : "From app one");
    assert.equal(copiesOf(entry.id).length, 1, "only the winning change left a recovery copy");
    assert.equal((await openRecoveryCopy(keyring, copiesOf(entry.id)[0])).other, "Start");
  });

  await t.test("an entry too large to save leaves out its oldest history versions; with none left, the text must be shortened", async () => {
    // ASCII text of a set length; each replaced text is kept in the history.
    // A record holds about 48,000 characters of it.
    const text = (label, n = 9_000) => `${label} `.repeat(n).slice(0, n);
    const refused = /^Nothing was saved\. It is too large \(encoded size \d+ exceeds 65536 characters\)\. Shorten the text\.$/;
    let entry = ref(await plugin.ok("write_journal_entry", { date: daysAgo(6), other: text("t0") }));
    const direct = await Client.fromState(state, { baseUrl: URL });
    const stored = () => direct.collection("journal").get(entry.id);
    const versions = async () => ((await stored()).payload.history ?? []).map((h) => h.version);
    const replace = (label, n) => plugin.call("write_journal_entry", { id: entry.id, updated_at: entry.updated_at, other: text(label, n), overwrite: ["other"] });

    for (let i = 1; i <= 7; i++) {
      const r = await replace(`t${i}`);
      assert.equal(r.isError, false, r.text);
      assert.doesNotMatch(r.text, /oldest|make room|left out/i, "nothing is said about history versions");
      entry = ref(r.text);
      if (i === 4) assert.deepEqual(await versions(), [1, 2, 3, 4], "four replaced texts still fit");
    }
    assert.deepEqual(await versions(), [4, 5, 6, 7], "the oldest version was left out once per edit");
    assert.equal((await stored()).payload.other, text("t7"));
    const kept = await Promise.all(copiesOf(entry.id).map((c) => openRecoveryCopy(keyring, c)));
    for (const label of ["t0", "t1", "t2"]) assert.ok(kept.some((p) => p.other === text(label)), `${label} is still in a recovery copy`);

    const copies = copiesOf(entry.id).length;
    const tooLong = await replace("t8", 52_000);
    assert.equal(tooLong.isError, true, tooLong.text);
    assert.match(tooLong.text, refused);
    const unchanged = await stored();
    assert.equal(unchanged.updated_at, entry.updated_at);
    assert.equal(unchanged.payload.other, text("t7"));
    assert.deepEqual(await versions(), [4, 5, 6, 7], "a refused edit removes nothing");
    assert.equal(copiesOf(entry.id).length, copies, "a refused edit leaves no recovery copy");

    const shorter = await replace("t8", 25_000);
    assert.equal(shorter.isError, false, shorter.text);
    entry = ref(shorter.text);
    assert.deepEqual(await versions(), [7, 8], "the shortened text starts again from the full stored history");
    assert.equal((await stored()).payload.other, text("t8", 25_000));

    const longest = await replace("t9", 45_000);
    assert.equal(longest.isError, false, longest.text);
    assert.deepEqual(await versions(), [], "every version is left out when only the entry itself fits");
    assert.equal((await stored()).payload.other, text("t9", 45_000));

    await plugin.fails("write_journal_entry", { date: daysAgo(6), other: text("new", 52_000) }, refused);
    await plugin.fails("write_profile", { first_name: "Large", dossier: { other: text("new", 52_000) } }, refused);
    assert.equal(records(await plugin.ok("search_profiles", { text: "Large" })).length, 0, "nothing was created");
  });

  await t.test("a save whose reply is lost is reported as unclear, and its recovery copy is kept", async () => {
    let dropNextUpdate = false;
    const proxy = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !["host", "connection", "content-length", "transfer-encoding"].includes(k)));
      const upstream = await fetch(URL + req.url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
      const body = Buffer.from(await upstream.arrayBuffer());
      if (dropNextUpdate && req.method === "PATCH" && upstream.ok) { // saved, not told to try again later
        dropNextUpdate = false;
        req.socket.destroy();
        return;
      }
      const out = {};
      upstream.headers.forEach((v, k) => {
        if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) out[k] = v;
      });
      res.writeHead(upstream.status, out).end(body);
    });
    await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const viaProxy = new Plugin(home, `http://127.0.0.1:${proxy.address().port}`);
    t.after(async () => {
      await viaProxy.close();
      proxy.close();
    });
    const expense = ref(await viaProxy.ok("write_expense", { date: daysAgo(5), amount: "20", currency: "USD", merchant: "Bakery" }));
    dropNextUpdate = true;
    const r = await viaProxy.call("write_expense", { id: expense.id, updated_at: expense.updated_at, merchant: "Corner Bakery", overwrite: ["merchant"] });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /could not be reached.*unclear whether this was saved/s);
    const [stored] = records(await viaProxy.ok("search_expenses", { id: expense.id }));
    assert.equal(stored.merchant, "Corner Bakery", "the server did save it");
    assert.equal(copiesOf(expense.id).length, 1);
    assert.equal((await openRecoveryCopy(keyring, copiesOf(expense.id)[0])).merchant, "Bakery");
  });

  await t.test("if a recovery copy cannot be written, replacements and deletes are refused; additions still work", async () => {
    const blocked = mkdtempSync(join(tmpdir(), "ntsh-mcp-blocked-"));
    writeFileSync(join(blocked, "keyring.json"), JSON.stringify(state));
    writeFileSync(join(blocked, "recovery"), "a file where the recovery folder should be");
    const p = new Plugin(blocked);
    t.after(() => p.close());
    const lou = ref(await p.ok("write_profile", { first_name: "Lou", dossier: { other: "Tea" } }));
    await p.fails("write_profile", { id: lou.id, updated_at: lou.updated_at, dossier: { other: "Coffee" }, overwrite: ["dossier.other"] }, /recovery copy of the profile could not be written/);
    await p.fails("delete_record", { table: "profiles", id: lou.id, updated_at: lou.updated_at }, /recovery copy could not be written/);
    const [stored] = records(await p.ok("search_profiles", { id: lou.id }));
    assert.equal(stored.dossier.other, "Tea");
    assert.equal(stored.updated_at, lou.updated_at);
    await p.ok("write_profile", { id: lou.id, updated_at: lou.updated_at, dossier: { allergies: ["dust"] } });
  });

  await t.test("a damaged keys file stops all tools and is kept when setup replaces it", async () => {
    const damaged = mkdtempSync(join(tmpdir(), "ntsh-mcp-damaged-"));
    writeFileSync(join(damaged, "keyring.json"), "{not json");
    const p = new Plugin(damaged);
    t.after(() => p.close());
    await p.fails("search_profiles", {}, /keys file .* cannot be used/);
    assert.equal(readFileSync(join(damaged, "keyring.json"), "utf8"), "{not json");
    const r = cli(damaged, ["setup"], `1\n${JSON.stringify(state)}\n`);
    assert.equal(r.code, 0, r.out);
    const backups = readdirSync(damaged).filter((f) => f.endsWith(".bak"));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(damaged, backups[0]), "utf8"), "{not json");
    await p.ok("search_profiles", {});
  });
});
