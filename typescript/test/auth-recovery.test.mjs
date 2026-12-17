import { strict as assert } from "node:assert";
import { test } from "node:test";

import { ApiError, Client, Keyring } from "../dist/collection.js";

/** Accepts one authentication key and can lose the reply to a rotation. */
function fakeServer(key) {
  const state = { key, loseReply: false, deletions: 0, refused: 0 };
  const reply = (status, body, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  state.fetch = async (_url, init) => {
    assert.ok(init.signal, "requests must time out");
    if (init.headers.Authorization !== `Bearer ${state.key}`) {
      state.refused++;
      return reply(401, { errors: [{ code: "AU001", message: "unrecognized" }] });
    }
    if (init.method === "PUT") {
      state.key = JSON.parse(init.body).auth_key;
      if (state.loseReply) {
        state.loseReply = false;
        throw new TypeError("fetch failed");
      }
    }
    if (init.method === "DELETE") {
      state.deletions++;
      state.key = null; // finishes after the reply
      return reply(503, { errors: [{ code: "SV001", message: "in progress" }] }, { "Retry-After": "0" });
    }
    return reply(200, { data: { id: "me", balance: 0 } });
  };
  return state;
}

test("a lost rotation reply does not lock the account", async () => {
  const keyring = await Keyring.generate();
  const server = fakeServer(keyring.authKeyHex);
  const saved = [];
  const options = { baseUrl: "https://api.test", fetch: server.fetch, onKeyringChange: (s) => void saved.push(s) };
  const client = new Client(keyring, options);
  server.loseReply = true;
  await assert.rejects(client.rotateAuthKey(), TypeError);
  assert.equal((await new Client(keyring, options).account()).id, "me");
  assert.equal(saved.at(-1).authVersion, 2);
  assert.equal((await client.account()).id, "me");
});

test("a revoked key is reported without repeated guesses", async () => {
  const keyring = await Keyring.generate();
  const server = fakeServer("0".repeat(64));
  const client = new Client(keyring, { baseUrl: "https://api.test", fetch: server.fetch });
  for (let i = 0; i < 3; i++) await assert.rejects(client.account(), ApiError);
  assert.equal(server.refused, 4);
});

test("a deletion that outlasts its request succeeds", async () => {
  const keyring = await Keyring.generate();
  const server = fakeServer(keyring.authKeyHex);
  await new Client(keyring, { baseUrl: "https://api.test", fetch: server.fetch }).deleteAccount();
  assert.equal(server.deletions, 1);
});