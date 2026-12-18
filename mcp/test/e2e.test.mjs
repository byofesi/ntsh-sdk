// End-to-end checks against a test server. Runs only when NTSH_E2E_URL and
// NTSH_E2E_WEBHOOK_SECRET are set; never point it at the live service.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@ntsh/sdk";

const URL = process.env.NTSH_E2E_URL;
const SECRET = process.env.NTSH_E2E_WEBHOOK_SECRET;
const MAIN = fileURLToPath(new globalThis.URL("../dist/main.js", import.meta.url));
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };

const hex = () => randomUUID().replaceAll("-", "");

async function fund(tag, credits = 100) {
  const body = JSON.stringify({
    type: "order.paid",
    data: { id: `ord_${hex()}`, status: "paid", product_id: `prod_${credits}`, metadata: { deposit_tag: tag } },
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
  constructor(home) {
    this.child = spawn(process.execPath, [MAIN, "serve"], {
      env: { ...process.env, NTSH_HOME: home, NTSH_API_URL: URL },
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.pending = new Map();
    this.next = 1;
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
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } })}\n`);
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
    await plugin.fails("delete_record", { table: "profiles", id: mia.id, updated_at: profile.updated_at }, /still has contacts, journal entries or expenses/);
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
});
