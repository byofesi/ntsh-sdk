# ntsh SDK

Open-source client SDKs for [ntsh](https://ntsh.fyi), a zero-knowledge memory
backend for personal and family AI agents. Everything is encrypted on your
device before it is sent; the server only ever stores ciphertext.

| Language | Path | Runtime dependencies |
| --- | --- | --- |
| TypeScript (Node.js 20+, browsers) | [`typescript/`](typescript) | none (Web Crypto) |
| Python 3.10+ | [`python/`](python) | [`cryptography`](https://cryptography.io) |

Each SDK has a `crypto` module (keys and envelope encryption) and a
`collection` module (client, schemas, encrypted collections, connections,
inbox). The SDKs share wire formats byte-for-byte, verified against
[`test-vectors.json`](test-vectors.json).

## Quick start

### TypeScript

```ts
import { Client, Keyring } from "@ntsh.fyi/sdk";

// First run: register and persist the keyring state somewhere safe.
const { client, account } = await Client.register({
  onKeyringChange: (state) => saveSecurely(state),
});
console.log(`Top up: ${account.payment_url}`);

// Later runs.
const client = await Client.fromState(loadSecurely(), { onKeyringChange: saveSecurely });

const profile = await client.profiles.create({ first_name: "Ada", dossier: { allergies: ["peanuts"] } });
await client.journal.create(
  { meals: [{ time: "08:00", meal: ["oats"], ate_well: true }] },
  { date: "2026-12-17", profile_id: profile.id },
);
for await (const entry of client.journal.iterate({ filters: { date_from: "2026-12-01" } })) {
  console.log(entry.date, entry.payload);
}
```

### Python

```python
from ntsh import Client, Keyring

client, account = Client.register(on_keyring_change=lambda s: Keyring.from_state(s).save("ntsh.keyring.json"))
print("Top up:", account["payment_url"])

client = Client(Keyring.load("ntsh.keyring.json"))
profile = client.profiles.create({"first_name": "Ada"})
client.journal.modify(entry_id, lambda payload, record: {**payload, "symptoms": ["cough"]})
```

## Concepts

**Keys.** A random 32-byte root key is generated locally. The
authentication key (`HKDF-SHA-256`, info `auth-key-v{n}`) and the X25519
encryption key pair (info `x25519-key-v{n}`) are derived from it, each with
its own version. Only the authentication key and the public key are sent to
the server. Keep the keyring state secret: it contains the root key.

**Envelope encryption.** Every write uses a fresh DEK. The payload is
encrypted with AES-256-GCM (`iv || ciphertext || tag`). The DEK is wrapped
per recipient with an ephemeral X25519 key agreement, HKDF-SHA-256 (empty
salt, info `dek-wrapping`) and AES-256-GCM, producing
`ephemeral_pub (32) || iv (12) || wrapped_dek (32) || tag (16)`.

**Validation.** Payloads are checked against the table schema and the
envelope size limit before encryption; invalid data never leaves the device.

**Concurrency.** Updates made with a fetched record (or `modify`) send
`If-Match` with its `updated_at`, so concurrent edits fail with `PF001`
instead of overwriting each other.

**Connections and inbox.** A grantor connects a permitted account (its ID
and public key) with an encrypted list of profiles and tables. The permitted
account can then send inbox messages; the grantor polls (`inbox.poll()` or
`inbox.process(handler)`), decides, and records `approved` or `rejected`.

**Key rotation.** `rotateEncryptionKey()` / `rotate_encryption_key()`
re-wraps every record's DEK for the next key version, publishes the new
public key and re-issues outbound grants. `rotateAuthKey()` /
`rotate_auth_key()` replaces the authentication key. Older encryption key
versions stay derivable, so older data always remains readable.

**Rate limits.** HTTP 429 responses are retried automatically with
exponential backoff and jitter, honouring `Retry-After`.

## Using with MCP

The NTSH MCP server in [`mcp/`](mcp) connects AI apps to your records:
`npx -y "@ntsh.fyi/mcp" setup`. See https://ntsh.fyi/docs/mcp.

## Development

```sh
cd typescript && npm install && npm test
cd python && pip install . && python -m unittest discover -s tests
```

Both SDKs must validate records the same way. Their tests check the table
definitions against [`schema-shape.json`](schema-shape.json) and run the cases
in [`schema-cases.json`](schema-cases.json), which list the exact problems each
input must produce. After changing a table, rewrite the shape from the
TypeScript SDK with `NTSH_WRITE_SCHEMA_SHAPE=1 npm test` in `typescript/`,
then make the Python SDK match it.

[`claude-plugin/`](claude-plugin) is the MCP server packaged for Claude's plugin
directory, which follows this folder on `main`. For every release of the MCP
server, change its version and run `npm run claude-plugin` in `mcp/`; its tests
fail until you do.

## License

[MIT](LICENSE)
