import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseKeysInput } from "../dist/cli.js";
import { VERSIONS } from "../dist/protocol.js";
import { ALL_VERSIONS, appOn, ask, exchange } from "./versions.mjs";

process.env.NTSH_HOME = mkdtempSync(join(tmpdir(), "ntsh-mcp-test-"));

for (const version of ALL_VERSIONS) {
  test(`${version}: lists`, async () => {
    const [, tools, resources, templates, unknown] = await ask(version, [
      ["tools/list"],
      ["resources/list"],
      ["resources/templates/list"],
      ["prompts/list"],
    ]);
    const names = tools.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      "check_account",
      "search_profiles", "write_profile",
      "search_contacts", "write_contact",
      "search_journal", "write_journal_entry",
      "search_stays", "write_stay",
      "search_expenses", "write_expense",
      "search_maintenance", "write_maintenance_record",
      "search_forecasts", "write_forecast",
      "search_resources", "write_resource",
      "get_insights",
      "delete_record",
    ]);
    assert.equal(resources.result.resources.length, 18);
    const unresolved = resources.result.resources.find((r) => r.uri === "ntsh://forecasts/unresolved");
    assert.equal(unresolved?.title, "Unresolved forecasts");
    assert.equal(new Set(resources.result.resources.map((r) => r.uri)).size, 18);
    assert.deepEqual(templates.result.resourceTemplates, []);
    // The outcome is a column: offered once, with its three values, beside the payload fields.
    const byName = (name) => tools.result.tools.find((t) => t.name === name).inputSchema.properties;
    assert.deepEqual(byName("write_forecast").outcome.enum, ["confirmed", "inconclusive", "refuted"]);
    assert.match(byName("write_forecast").outcome.description, /settled/);
    assert.deepEqual(byName("search_forecasts").outcome.enum, ["confirmed", "inconclusive", "refuted", "none"]);
    // Both forecast tools say what belongs in one, so an AI knows before it writes.
    for (const name of ["search_forecasts", "write_forecast"]) {
      assert.match(tools.result.tools.find((t) => t.name === name).description, /make and track verifiable predictions/);
    }
    assert.deepEqual(Object.keys(byName("write_forecast")), [
      "id", "updated_at", "resolution_date", "profile", "prediction", "reasoning", "confidence", "notes", "outcome", "overwrite", "remove", "clear",
    ]);
    // A resource has no dates or profile to narrow a search by, and says what it needs.
    assert.deepEqual(Object.keys(byName("write_resource")), ["id", "updated_at", "resource", "description", "expiry", "overwrite", "remove", "clear"]);
    assert.deepEqual(Object.keys(byName("search_resources")), ["text", "id", "limit"]);
    assert.match(tools.result.tools.find((t) => t.name === "write_resource").description, /needs a description/);
    assert.ok(byName("delete_record").table.enum.includes("resources"));
    assert.equal(unknown.error.code, -32601);
  });

  test(`${version}: tool calls without keys explain setup instead of failing`, async () => {
    const [, search, bad, write, unresolved, outcome] = await ask(version, [
      ["tools/call", { name: "search_profiles", arguments: {} }],
      ["tools/call", { name: "nope", arguments: {} }],
      ["tools/call", { name: "write_expense", arguments: { amount: "5", colour: "red" } }],
      ["resources/read", { uri: "ntsh://forecasts/unresolved" }],
      ["tools/call", { name: "write_forecast", arguments: { resolution_date: "2027-01-01", outcome: "Confirmed" } }],
    ]);
    assert.match(unresolved.result.contents[0].text, /npx(\.cmd)? -y "@ntsh\.fyi\/mcp" setup/);
    assert.equal(outcome.result.isError, true);
    assert.match(outcome.result.content[0].text, /outcome: must be one of: confirmed, inconclusive, refuted/);
    assert.equal(search.result.isError, true);
    assert.match(search.result.content[0].text, /npx(\.cmd)? -y "@ntsh\.fyi\/mcp" setup/);
    assert.equal(bad.error.code, -32602);
    assert.equal(write.result.isError, true);
    assert.match(write.result.content[0].text, /colour: is not a parameter/);
  });

  test(`${version}: a cancelled request is not answered, the others are`, async () => {
    const app = appOn(version);
    let finish;
    const slow = new Promise((resolve) => (finish = resolve));
    const finished = [];
    const using = {
      "server/discover": async () => ({}),
      "tools/call": async ({ name }) => {
        await slow;
        finished.push(name);
        if (name === "broken") throw new Error("broken");
        return { name };
      },
    };
    const call = (id, name) => ({ jsonrpc: "2.0", id, method: "tools/call", params: app.params({ name }) });
    const cancel = (requestId) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: app.params({ requestId }) });
    setTimeout(finish, 50);
    const answers = await exchange([...app.opening, call(1, "kept"), call("1", "cancelled"), call(2, "broken"), cancel("1"), cancel(2), cancel(99), cancel()], using);
    assert.deepEqual(Object.keys(answers).sort(), ["1", "open"]);
    assert.equal(answers[1].result.name, "kept");
    // Work that had started is completed, so a save is never left half done.
    assert.deepEqual(finished.sort(), ["broken", "cancelled", "kept"]);
  });
}

test("the newest version: what the server is, and which versions it names", async () => {
  const [discover, tools] = await ask(VERSIONS[0], [["tools/list"]]);
  assert.equal(discover.result.resultType, "complete");
  assert.deepEqual(discover.result.supportedVersions, VERSIONS);
  assert.equal(discover.result._meta["io.modelcontextprotocol/serverInfo"].name, "ntsh");
  assert.ok(discover.result.instructions.includes("updated_at"));
  assert.equal(tools.result.ttlMs, 3_600_000);
  const missing = await ask(VERSIONS[0], [["resources/read", { uri: "ntsh://nope" }]]);
  assert.equal(missing[1].error.code, -32602);
});

test("requests that name no supported version, or make no sense, are refused", async () => {
  const meta = (version) => ({ _meta: { "io.modelcontextprotocol/protocolVersion": version } });
  const answers = await exchange([
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: meta("2099-01-01") },
    { jsonrpc: "2.0", id: 3, method: "tools/list", params: meta(7) },
    "{not json",
    "",
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "9" } },
    { jsonrpc: "2.0", method: "notifications/cancelled" },
  ]);
  assert.equal(answers[1].error.code, -32602);
  assert.ok(answers[1].error.message.includes(VERSIONS[0]));
  assert.deepEqual(answers[2].error, { code: -32022, message: "Unsupported protocol version", data: { supported: VERSIONS, requested: "2099-01-01" } });
  assert.equal(answers[3].error.code, -32602);
  assert.equal(answers.null.error.code, -32700);
  assert.equal(Object.keys(answers).length, 4);
});

test("tool definitions keep to what the strictest AI apps accept", async () => {
  const [, { result }] = await ask(VERSIONS[0], [["tools/list"]]);
  function check(schema, path) {
    const types = [schema.type].flat();
    assert.ok(types.every((t) => typeof t === "string"), `${path}: needs a type`);
    assert.equal(types.includes("null"), false, `${path}: null`);
    // VS Code refuses a tool that has a list without items anywhere.
    if (types.includes("array")) assert.ok(schema.items, `${path}: needs items`);
    if (schema.pattern) new RegExp(schema.pattern, "u");
    for (const key of schema.required ?? []) assert.ok(schema.properties?.[key], `${path}: requires ${key}`);
    for (const key of ["$ref", "$defs", "anyOf", "oneOf", "allOf", "not"]) assert.equal(key in schema, false, `${path}: ${key}`);
    for (const [key, value] of Object.entries(schema.properties ?? {})) check(value, `${path}.${key}`);
    if (schema.items) check(schema.items, `${path}[]`);
    if (typeof schema.additionalProperties === "object") check(schema.additionalProperties, `${path}.*`);
  }
  for (const t of result.tools) {
    assert.match(t.name, /^[a-z_]{1,40}$/);
    assert.ok(t.description.length > 40 && t.description.length <= 1024, `${t.name}: ${t.description.length} characters`);
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.inputSchema.properties, `${t.name}: needs properties`);
    check(t.inputSchema, t.name);
  }
});

test("keys can be pasted as JSON or a bare root key", () => {
  const root = "ab".repeat(32);
  assert.deepEqual(parseKeysInput(`{"rootKey":"${root}","authVersion":2,"encryptionVersion":3}`), {
    rootKey: root,
    authVersion: 2,
    encryptionVersion: 3,
  });
  assert.deepEqual(parseKeysInput(root.toUpperCase()), { rootKey: root, authVersion: 1, encryptionVersion: 1 });
  assert.throws(() => parseKeysInput(`{"rootKey":"${root}"`), /incomplete/);
  assert.throws(() => parseKeysInput("hello"), /neither/);
});
