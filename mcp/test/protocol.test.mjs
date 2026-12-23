import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { parseKeysInput } from "../dist/cli.js";
import { serve } from "../dist/protocol.js";
import { handlers } from "../dist/server.js";

process.env.NTSH_HOME = mkdtempSync(join(tmpdir(), "ntsh-mcp-test-"));
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };

async function exchange(messages) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => (text += chunk));
  const done = serve(handlers("0.0.0"), input, output);
  for (const m of messages) input.write(typeof m === "string" ? `${m}\n` : `${JSON.stringify(m)}\n`);
  input.end();
  await done;
  return text.trim().split("\n").map((line) => JSON.parse(line)).sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

test("discover, list and version checks", async () => {
  const [discover, tools, resources, legacy, missing, unknown, parse] = await exchange([
    { jsonrpc: "2.0", id: "1", method: "server/discover", params: { _meta: META } },
    { jsonrpc: "2.0", id: "2", method: "tools/list", params: { _meta: META } },
    { jsonrpc: "2.0", id: "3", method: "resources/list", params: { _meta: META } },
    { jsonrpc: "2.0", id: "4", method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } },
    { jsonrpc: "2.0", id: "5", method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: "6", method: "prompts/list", params: { _meta: META } },
    "{not json",
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "9" } },
  ]);
  assert.equal(discover.result.resultType, "complete");
  assert.deepEqual(discover.result.supportedVersions, ["2026-07-28"]);
  assert.equal(discover.result._meta["io.modelcontextprotocol/serverInfo"].name, "ntsh");
  assert.ok(discover.result.instructions.includes("updated_at"));
  const names = tools.result.tools.map((t) => t.name);
  assert.deepEqual(names, [
    "check_account",
    "search_profiles", "write_profile",
    "search_contacts", "write_contact",
    "search_journal", "write_journal_entry",
    "search_stays", "write_stay",
    "search_expenses", "write_expense",
    "search_maintenance", "write_maintenance_record",
    "search_predictions", "write_prediction",
    "search_resources", "write_resource",
    "get_insights",
    "delete_record",
  ]);
  for (const t of tools.result.tools) {
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.description.length > 40);
  }
  assert.equal(tools.result.ttlMs, 3_600_000);
  assert.equal(resources.result.resources.length, 18);
  const unresolved = resources.result.resources.find((r) => r.uri === "ntsh://predictions/unresolved");
  assert.equal(unresolved?.title, "Unresolved predictions");
  assert.equal(new Set(resources.result.resources.map((r) => r.uri)).size, 18);
  // The outcome is a column: offered once, with its three values, beside the payload fields.
  const byName = (name) => tools.result.tools.find((t) => t.name === name).inputSchema.properties;
  assert.deepEqual(byName("write_prediction").outcome.enum, ["confirmed", "inconclusive", "refuted"]);
  assert.match(byName("write_prediction").outcome.description, /settled/);
  assert.deepEqual(byName("search_predictions").outcome.enum, ["confirmed", "inconclusive", "refuted", "none"]);
  assert.deepEqual(Object.keys(byName("write_prediction")), [
    "id", "updated_at", "resolution_date", "profile", "prediction", "reasoning", "confidence", "notes", "outcome", "overwrite", "remove", "clear",
  ]);
  // A resource has no dates or profile to narrow a search by, and says what it needs.
  assert.deepEqual(Object.keys(byName("write_resource")), ["id", "updated_at", "resource", "description", "expiry", "overwrite", "remove", "clear"]);
  assert.deepEqual(Object.keys(byName("search_resources")), ["text", "id", "limit"]);
  assert.match(tools.result.tools.find((t) => t.name === "write_resource").description, /needs a description/);
  assert.ok(byName("delete_record").table.enum.includes("resources"));
  assert.equal(legacy.error.code, -32022);
  assert.deepEqual(legacy.error.data.supported, ["2026-07-28"]);
  assert.equal(missing.error.code, -32022);
  assert.equal(unknown.error.code, -32601);
  assert.equal(parse.error.code, -32700);
});

test("tool calls without keys explain setup instead of failing", async () => {
  const [search, bad, write, unresolved, outcome] = await exchange([
    { jsonrpc: "2.0", id: "1", method: "tools/call", params: { _meta: META, name: "search_profiles", arguments: {} } },
    { jsonrpc: "2.0", id: "2", method: "tools/call", params: { _meta: META, name: "nope", arguments: {} } },
    { jsonrpc: "2.0", id: "3", method: "tools/call", params: { _meta: META, name: "write_expense", arguments: { amount: "5", colour: "red" } } },
    { jsonrpc: "2.0", id: "4", method: "resources/read", params: { _meta: META, uri: "ntsh://predictions/unresolved" } },
    { jsonrpc: "2.0", id: "5", method: "tools/call", params: { _meta: META, name: "write_prediction", arguments: { resolution_date: "2027-01-01", outcome: "Confirmed" } } },
  ]);
  assert.match(unresolved.result.contents[0].text, /npx -y @ntsh\.fyi\/mcp setup/);
  assert.equal(outcome.result.isError, true);
  assert.match(outcome.result.content[0].text, /outcome: must be one of: confirmed, inconclusive, refuted/);
  assert.equal(search.result.isError, true);
  assert.match(search.result.content[0].text, /npx -y @ntsh\.fyi\/mcp setup/);
  assert.equal(bad.error.code, -32602);
  assert.equal(write.result.isError, true);
  assert.match(write.result.content[0].text, /colour: is not a parameter/);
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
