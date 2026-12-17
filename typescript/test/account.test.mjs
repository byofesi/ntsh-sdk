import { strict as assert } from "node:assert";
import { test } from "node:test";

import { ApiError, Client, Keyring } from "../dist/collection.js";

/** Accepts one authentication key. */
function fakeServer(key) {
  const state = { key };
  const reply = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  state.fetch = async (_url, init) => {
    assert.ok(init.signal, "requests must time out");
    if (init.headers.Authorization !== `Bearer ${state.key}`) {
      return reply(401, { errors: [{ code: "AU001", message: "unrecognized" }] });
    }
    if (init.method === "PUT") {
      state.key = JSON.parse(init.body).auth_key;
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
