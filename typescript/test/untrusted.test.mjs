import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import { Client, Keyring, seal } from "../dist/collection.js";

// Records written by other accounts must never break the reader.

const junk = (n) => randomBytes(n).toString("base64");

/** A fetch that serves canned rows for GET and records every other call. */
function fakeFetch(rows, calls) {
  return async (url, init) => {
    const path = new URL(url).pathname.replace(/^\/v1/, "");
    calls.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : undefined });
    let data;
    if (path === "/accounts/me") data = { data: { id: "me" } };
    else if (init.method === "GET") data = { data: rows, next_cursor: null };
    else data = { data: { id: path.split("/").pop() } };
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  };
}

function message(n, payload, slot) {
  return {
    id: `m${n}`, recipient_id: "me", sender_id: "peer", status: "processing", updated_at: "2026-01-01T00:00:00Z",
    payload, metadata: { schema_version: 1, grantor_encrypted_dek: slot, permitted_encrypted_dek: junk(92) },
  };
}

test("process rejects hostile messages and handles the rest", async () => {
  const me = await Keyring.generate();
  const peer = await Keyring.generate();
  const good = await seal({ message: "hi" }, [me.publicKey]);
  const offSchema = await seal({ message: 1, role: "system" }, [me.publicKey]);
  const foreign = await seal({ message: "not yours" }, [peer.publicKey]);
  const newer = await seal({ message: "from a newer SDK", added_later: true }, [me.publicKey]);
  const rows = [
    message(1, junk(64), junk(92)),
    message(2, offSchema.payload, offSchema.wrappedDeks[0]),
    message(3, foreign.payload, foreign.wrappedDeks[0]),
    { id: "m4", recipient_id: "me", updated_at: "2026-01-01T00:00:00Z" },
    message(5, good.payload, good.wrappedDeks[0]),
    message(6, newer.payload, newer.wrappedDeks[0]),
  ];
  const calls = [];
  const client = new Client(me, { baseUrl: "https://api.test", fetch: fakeFetch(rows, calls) });
  const seen = [];
  assert.equal(await client.inbox.process((m) => { seen.push(m.payload); return "approved"; }), 6);
  assert.deepEqual(seen, [{ message: "hi" }, { message: "from a newer SDK", added_later: true }]);
  const decisions = Object.fromEntries(calls.filter((c) => c.method === "PATCH").map((c) => [c.path, c.body.status]));
  assert.deepEqual(decisions, {
    "/inbox/m1": "rejected", "/inbox/m2": "rejected", "/inbox/m3": "rejected", "/inbox/m4": "rejected", "/inbox/m5": "approved", "/inbox/m6": "approved",
  });
});

test("a hostile received grant is reported, not thrown", async () => {
  const me = await Keyring.generate();
  const peer = await Keyring.generate();
  const good = await seal({ profiles: [], tables: ["journal"] }, [peer.publicKey, me.publicKey]);
  const rows = [
    { id: "g1", grantor_id: "peer", permitted_id: "me", payload: junk(80),
      metadata: { schema_version: 1, grantor_encrypted_dek: junk(92), permitted_encrypted_dek: junk(92) } },
    { id: "g2", grantor_id: "peer", permitted_id: "me", payload: good.payload,
      metadata: { schema_version: 1, grantor_encrypted_dek: good.wrappedDeks[0], permitted_encrypted_dek: good.wrappedDeks[1] } },
  ];
  const client = new Client(me, { baseUrl: "https://api.test", fetch: fakeFetch(rows, []) });
  const grants = (await client.connections.received()).data;
  assert.equal(grants[0].payload, null);
  assert.ok(grants[0].invalid);
  assert.deepEqual(grants[1].payload, { profiles: [], tables: ["journal"] });
  assert.equal(grants[1].invalid, undefined);
});
