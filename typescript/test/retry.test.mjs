import { strict as assert } from "node:assert";
import { test } from "node:test";

import { ApiError, Client, Keyring } from "../dist/collection.js";

// A 503 with Retry-After means the server refused the request before
// processing it, so the SDK retries it; any other 503 is surfaced.

function scripted(responses, calls) {
  return async (url, init) => {
    calls.push(init.method);
    const [status, headers] = responses.shift();
    const body = status === 200 ? { data: { id: "me" } } : { errors: [{ code: "SV001", message: "busy" }] };
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  };
}

test("a refused write is retried until admitted", async () => {
  const calls = [];
  const fetch = scripted([[503, { "Retry-After": "0" }], [503, { "Retry-After": "0" }], [200, {}]], calls);
  const client = new Client(await Keyring.generate(), { baseUrl: "https://api.test", fetch });
  await client.transport.request("POST", "/profiles", { body: { records: [] } });
  assert.deepEqual(calls, ["POST", "POST", "POST"]);
});

test("a 503 without Retry-After is not retried", async () => {
  const calls = [];
  const fetch = scripted([[503, {}], [200, {}]], calls);
  const client = new Client(await Keyring.generate(), { baseUrl: "https://api.test", fetch });
  await assert.rejects(client.transport.request("POST", "/profiles", { body: { records: [] } }), ApiError);
  assert.deepEqual(calls, ["POST"]);
});