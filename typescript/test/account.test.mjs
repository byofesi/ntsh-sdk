import { strict as assert } from "node:assert";
import { test } from "node:test";

import { ApiError, Client, Keyring } from "../dist/collection.js";

/** Accepts one authentication key. */
function fakeServer(key) {
  const state = { key, deletions: 0 };
  const reply = (status, body, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  state.fetch = async (_url, init) => {
    assert.ok(init.signal, "requests must time out");
    if (init.headers.Authorization !== `Bearer ${state.key}`) {
      return reply(401, { errors: [{ code: "AU001", message: "unrecognized" }] });
    }
    if (init.method === "PUT") {
      state.key = JSON.parse(init.body).auth_key;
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

test("changing the key locks out other copies of the keyring", async () => {
  const keyring = await Keyring.generate();
  const server = fakeServer(keyring.authKeyHex);
  const options = { baseUrl: "https://api.test", fetch: server.fetch };
  const copy = new Client(await Keyring.fromState(keyring.toState()), options);
  await new Client(keyring, options).rotateAuthKey();
  await assert.rejects(copy.account(), (err) => err instanceof ApiError && err.status === 401);
});

test("a deletion that outlasts its request succeeds", async () => {
  const keyring = await Keyring.generate();
  const server = fakeServer(keyring.authKeyHex);
  await new Client(keyring, { baseUrl: "https://api.test", fetch: server.fetch }).deleteAccount();
  assert.equal(server.deletions, 1);
});