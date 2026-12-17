# ntsh SDK

Open-source client SDKs for [ntsh](https://ntsh.fyi), a zero-knowledge memory
backend for personal and family AI agents. Everything is encrypted on your
device before it is sent; the server only ever stores ciphertext.

| Language | Path | Runtime dependencies |
| --- | --- | --- |
| TypeScript (Node.js 20+, browsers) | [`typescript/`](typescript) | none (Web Crypto) |
| Python 3.10+ | [`python/`](python) | [`cryptography`](https://cryptography.io) |

Each SDK is two files: `crypto` (keys and envelope encryption) and
`collection` (client, schemas, encrypted collections, connections, inbox).
The two languages share wire formats byte-for-byte, verified against
[`test-vectors.json`](test-vectors.json).

## Quick start

### TypeScript

```ts
import { Client, Keyring } from "@ntsh/sdk";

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

`Client`, `Collection`, `ConnectedAccounts` and `Inbox` are plain classes with
JSON-friendly inputs and outputs, so a local Model Context Protocol server can
expose their methods (`list`, `get`, `create`, `update`, `modify`, `delete`,
`inbox.send`, `inbox.process`, ...) as tools directly.

## Development

```sh
cd typescript && npm install && npm test
cd python && pip install . && python -m unittest discover -s tests
```

## License

[MIT](LICENSE)
