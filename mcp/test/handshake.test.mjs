// Versions that open with a handshake. Delete with src/handshake.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { HANDSHAKE_VERSIONS } from "../dist/handshake.js";
import { VERSIONS } from "../dist/protocol.js";
import { ask, exchange } from "./versions.mjs";

const NEWEST = VERSIONS[0];
const initialize = (protocolVersion, id = "open") => ({
  jsonrpc: "2.0",
  id,
  method: "initialize",
  params: { protocolVersion, capabilities: { roots: { listChanged: true } }, clientInfo: { name: "test-app", version: "1.0.0" } },
});

test("the handshake agrees on the version asked for, or offers the newest one it has", async () => {
  const [discover] = await ask(NEWEST, []);
  for (const version of HANDSHAKE_VERSIONS) {
    const { open } = await exchange([initialize(version)]);
    // Exactly what these versions define, and the same description the newest one gives.
    assert.deepEqual(open.result, {
      protocolVersion: version,
      capabilities: discover.result.capabilities,
      serverInfo: discover.result._meta["io.modelcontextprotocol/serverInfo"],
      instructions: discover.result.instructions,
    });
  }
  for (const other of ["2024-11-05", "2099-01-01", NEWEST, undefined, 7]) {
    const { open } = await exchange([initialize(other)]);
    assert.equal(open.result.protocolVersion, HANDSHAKE_VERSIONS[0], String(other));
  }
});

test("answers leave out what only the newest version has", async () => {
  const methods = [["tools/list"], ["resources/list"], ["resources/templates/list"], ["tools/call", { name: "search_profiles" }], ["resources/read", { uri: "ntsh://profiles" }]];
  const newest = await ask(NEWEST, methods);
  for (const version of HANDSHAKE_VERSIONS) {
    const older = await ask(version, methods);
    for (const [i, [method]] of methods.entries()) {
      const { resultType, ttlMs, cacheScope, ...rest } = newest[i + 1].result;
      assert.equal(resultType, "complete");
      assert.deepEqual(older[i + 1].result, rest, `${version} ${method}`);
    }
  }
});

test("a missing resource has the older error code", async () => {
  for (const version of HANDSHAKE_VERSIONS) {
    const [, missing, tool] = await ask(version, [["resources/read", { uri: "ntsh://nope" }], ["tools/call", { name: "nope" }]]);
    assert.deepEqual(missing.error, { code: -32002, message: "Resource not found", data: { uri: "ntsh://nope" } });
    assert.equal(tool.error.code, -32602);
  }
});

test("ping is answered, before and after the handshake", async () => {
  const answers = await exchange([
    { jsonrpc: "2.0", id: 0, method: "ping" },
    initialize(HANDSHAKE_VERSIONS[0]),
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 1, method: "ping", params: {} },
  ]);
  assert.deepEqual(answers[0].result, {});
  assert.deepEqual(answers[1].result, {});
});

test("nothing else is answered without a handshake or a version", async () => {
  const answers = await exchange([
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "check_account" } },
  ]);
  assert.equal(answers[1].error.code, -32602);
  assert.equal(answers[2].error.code, -32602);
});

test("both kinds of request work on one connection", async () => {
  const _meta = { "io.modelcontextprotocol/protocolVersion": NEWEST, "io.modelcontextprotocol/clientCapabilities": {} };
  const answers = await exchange([
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta } },
    initialize(HANDSHAKE_VERSIONS[0]),
    // Older apps use _meta too, for progress.
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: { progressToken: 2 } } },
    { jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta } },
    { jsonrpc: "2.0", id: 4, method: "initialize", params: { _meta } },
  ]);
  assert.equal(answers[1].result.resultType, "complete");
  assert.equal("resultType" in answers[2].result, false);
  assert.equal(answers[3].result.resultType, "complete");
  assert.equal(answers[4].error.code, -32601);
});
