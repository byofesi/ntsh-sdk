import { strict as assert } from "node:assert";
import { test } from "node:test";

import { Client, Keyring, RotationError } from "../dist/collection.js";

const OWNER = "00000000-0000-7000-8000-000000000001";
const peers = [0, 1, 2].map((i) => `00000000-0000-7000-8000-00000000010${i}`);

/** Holds grants and revokes them when the public key changes. */
function fakeServer(balance) {
  const state = { balance, grants: [], refuse: new Set() };
  const reply = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  state.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/v1", "");
    if (path === "/accounts/me") return reply(200, { data: { id: OWNER, balance: state.balance } });
    if (path === "/accounts/me/public-key") {
      state.grants = [];
      return reply(200, { data: {} });
    }
    if (init.method === "GET") {
      return reply(200, { data: path === "/connected_accounts" ? state.grants : [], next_cursor: null });
    }
    const record = JSON.parse(init.body).records[0];
    if (state.refuse.has(record.permitted_id)) {
      return reply(400, { errors: [{ code: "FK001", message: "permitted account does not exist" }] });
    }
    const row = { ...record, id: record.permitted_id, grantor_id: OWNER, created_at: "", updated_at: "" };
    state.grants.push(row);
    return reply(201, { data: [row] });
  };
  return state;
}

async function connected(balance) {
  const server = fakeServer(balance);
  const client = new Client(await Keyring.generate(), { baseUrl: "https://api.test", fetch: server.fetch });
  for (const peer of peers) {
    await client.connections.connect(peer, (await Keyring.generate()).publicKeyBase64, { profiles: [], tables: ["journal"] });
  }
  return { client, server };
}

const rotationError = async (promise) => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof RotationError, String(error));
    return error;
  }
  return assert.fail("expected a RotationError");
};

test("one failure does not cost the other grants", async () => {
  const { client, server } = await connected(1_000_000);
  server.refuse.add(peers[0]);
  const error = await rotationError(client.rotateEncryptionKey());
  assert.equal(error.published, true);
  assert.deepEqual(error.grants.map((g) => g.permitted_id), peers.slice(0, 1));
  assert.deepEqual(server.grants.map((g) => g.permitted_id), peers.slice(1));
});

test("nothing is revoked without the credits to restore it", async () => {
  const { client, server } = await connected(100);
  const error = await rotationError(client.rotateEncryptionKey());
  assert.equal(error.published, false);
  assert.equal(server.grants.length, 3);
  server.balance = 1_000_000;
  await client.rotateEncryptionKey();
  assert.equal(server.grants.length, 3);
});