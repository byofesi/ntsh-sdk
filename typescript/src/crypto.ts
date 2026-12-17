/**
 * Key management and envelope encryption.
 *
 * Built solely on the Web Crypto API (Node.js 20+ and current browsers).
 * Wire formats are shared byte-for-byte with the Python SDK.
 */

export const KEY_BYTES = 32;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;
/** ephemeral public key || IV || wrapped DEK || GCM tag */
export const WRAPPED_DEK_BYTES = KEY_BYTES + IV_BYTES + KEY_BYTES + TAG_BYTES;
export const DEFAULT_KEY_VERSION = 1;

const AUTH_KEY_INFO = "auth-key-v";
const ENCRYPTION_KEY_INFO = "x25519-key-v";
const DEK_WRAPPING_INFO = "dek-wrapping";
// DER prefix of a PKCS#8 X25519 private key; the raw 32-byte key follows.
const PKCS8_X25519_PREFIX = Uint8Array.of(
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
);

type Bytes = Uint8Array<ArrayBuffer>;

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("Web Crypto API is unavailable; Node.js 20+ or a secure browser context is required");
  return s;
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** Copies into a standalone ArrayBuffer-backed array. */
export function bytes(data: ArrayLike<number> | ArrayBuffer): Bytes {
  return data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data);
}

export function utf8Encode(text: string): Bytes {
  return bytes(encoder.encode(text));
}

export function utf8Decode(data: Uint8Array): string {
  return decoder.decode(data);
}

export function concatBytes(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function toBase64(data: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < data.length; i += 0x8000) {
    binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(text: string): Bytes {
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function toHex(data: Uint8Array): string {
  return Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(text: string): Bytes {
  if (text.length % 2 !== 0 || /[^0-9a-fA-F]/.test(text)) throw new Error("invalid hex string");
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

export function randomBytes(length: number): Bytes {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** Generates a new root key from a CSPRNG. */
export function generateRootKey(): Bytes {
  return randomBytes(KEY_BYTES);
}

/** HKDF-SHA-256 with an empty salt. */
export async function hkdf(ikm: Uint8Array, info: string, length = KEY_BYTES): Promise<Bytes> {
  const key = await subtle().importKey("raw", bytes(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await subtle().deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8Encode(info) },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("raw", bytes(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** AES-256-GCM; returns ciphertext || tag. */
async function aesEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Promise<Bytes> {
  const out = await subtle().encrypt({ name: "AES-GCM", iv: bytes(iv) }, await aesKey(key), bytes(plaintext));
  return new Uint8Array(out);
}

async function aesDecrypt(key: Uint8Array, iv: Uint8Array, sealed: Uint8Array): Promise<Bytes> {
  const out = await subtle().decrypt({ name: "AES-GCM", iv: bytes(iv) }, await aesKey(key), bytes(sealed));
  return new Uint8Array(out);
}

async function importX25519Public(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== KEY_BYTES) throw new Error("X25519 public keys are 32 bytes");
  return subtle().importKey("raw", bytes(raw), { name: "X25519" }, true, []);
}

async function x25519(privateKey: CryptoKey, publicKey: Uint8Array): Promise<Bytes> {
  const bits = await subtle().deriveBits(
    { name: "X25519", public: await importX25519Public(publicKey) },
    privateKey,
    KEY_BYTES * 8,
  );
  return new Uint8Array(bits);
}

// ---------------------------------------------------------------------------
// Key derivation
// ---------------------------------------------------------------------------

/** Derives the authentication key for a key version. */
export async function deriveAuthKey(rootKey: Uint8Array, version = DEFAULT_KEY_VERSION): Promise<Bytes> {
  return hkdf(rootKey, `${AUTH_KEY_INFO}${version}`);
}

export interface EncryptionKeyPair {
  version: number;
  publicKey: Bytes;
  privateKey: CryptoKey;
}

/** Imports a raw X25519 private key and computes its public key. */
export async function x25519KeyPairFromSeed(seed: Uint8Array): Promise<{ publicKey: Bytes; privateKey: CryptoKey }> {
  if (seed.length !== KEY_BYTES) throw new Error("X25519 private keys are 32 bytes");
  const pkcs8 = concatBytes(PKCS8_X25519_PREFIX, seed);
  const exportable = await subtle().importKey("pkcs8", pkcs8, { name: "X25519" }, true, ["deriveBits"]);
  const jwk = await subtle().exportKey("jwk", exportable);
  if (!jwk.x) throw new Error("unable to compute X25519 public key");
  const privateKey = await subtle().importKey("pkcs8", pkcs8, { name: "X25519" }, false, ["deriveBits"]);
  return { publicKey: fromBase64(jwk.x), privateKey };
}

/** Derives the X25519 encryption key pair for a key version. */
export async function deriveEncryptionKeyPair(
  rootKey: Uint8Array,
  version = DEFAULT_KEY_VERSION,
): Promise<EncryptionKeyPair> {
  const seed = await hkdf(rootKey, `${ENCRYPTION_KEY_INFO}${version}`);
  return { version, ...(await x25519KeyPairFromSeed(seed)) };
}

// ---------------------------------------------------------------------------
// Envelope encryption
// ---------------------------------------------------------------------------

/** Generates a random data encryption key. */
export function generateDek(): Bytes {
  return randomBytes(KEY_BYTES);
}

/**
 * Wraps a DEK for a recipient using an ephemeral X25519 key agreement.
 * Output: ephemeral_pub || iv || wrapped_dek || tag.
 */
export async function wrapDek(dek: Uint8Array, recipientPublicKey: Uint8Array): Promise<Bytes> {
  if (dek.length !== KEY_BYTES) throw new Error("DEKs are 32 bytes");
  const ephemeral = (await subtle().generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  const ephemeralPublic = new Uint8Array(await subtle().exportKey("raw", ephemeral.publicKey));
  const kek = await hkdf(await x25519(ephemeral.privateKey, recipientPublicKey), DEK_WRAPPING_INFO);
  const iv = randomBytes(IV_BYTES);
  return concatBytes(ephemeralPublic, iv, await aesEncrypt(kek, iv, dek));
}

/** Unwraps a DEK produced by wrapDek. */
export async function unwrapDek(wrapped: Uint8Array, privateKey: CryptoKey): Promise<Bytes> {
  if (wrapped.length !== WRAPPED_DEK_BYTES) throw new Error("malformed wrapped DEK");
  const ephemeralPublic = wrapped.subarray(0, KEY_BYTES);
  const iv = wrapped.subarray(KEY_BYTES, KEY_BYTES + IV_BYTES);
  const kek = await hkdf(await x25519(privateKey, ephemeralPublic), DEK_WRAPPING_INFO);
  return aesDecrypt(kek, iv, wrapped.subarray(KEY_BYTES + IV_BYTES));
}

/** Encrypts a payload with a DEK. Output: iv || ciphertext || tag. */
export async function encryptPayload(dek: Uint8Array, plaintext: Uint8Array): Promise<Bytes> {
  const iv = randomBytes(IV_BYTES);
  return concatBytes(iv, await aesEncrypt(dek, iv, plaintext));
}

export async function decryptPayload(dek: Uint8Array, sealed: Uint8Array): Promise<Bytes> {
  if (sealed.length < IV_BYTES + TAG_BYTES) throw new Error("malformed payload");
  return aesDecrypt(dek, sealed.subarray(0, IV_BYTES), sealed.subarray(IV_BYTES));
}

/** An encrypted JSON value with its DEK wrapped once per recipient. */
export interface SealedEnvelope {
  payload: string;
  wrappedDeks: string[];
}

/** Encrypts a JSON value under a fresh DEK wrapped for each recipient. */
export async function seal(value: unknown, recipientPublicKeys: Uint8Array[]): Promise<SealedEnvelope> {
  const dek = generateDek();
  try {
    const payload = await encryptPayload(dek, utf8Encode(JSON.stringify(value)));
    const wrappedDeks = await Promise.all(recipientPublicKeys.map((key) => wrapDek(dek, key)));
    return { payload: toBase64(payload), wrappedDeks: wrappedDeks.map(toBase64) };
  } finally {
    dek.fill(0);
  }
}

/** Unwraps a DEK with the first private key that succeeds. */
export async function unwrapWithAny(wrapped: Uint8Array, privateKeys: CryptoKey[]): Promise<Bytes> {
  for (const key of privateKeys) {
    try {
      return await unwrapDek(wrapped, key);
    } catch {
      // Try the next key version.
    }
  }
  throw new Error("no available private key can unwrap this DEK");
}

/** Decrypts an envelope back into its JSON value. */
export async function open<T = unknown>(payload: string, wrappedDek: string, privateKeys: CryptoKey[]): Promise<T> {
  const dek = await unwrapWithAny(fromBase64(wrappedDek), privateKeys);
  try {
    return JSON.parse(utf8Decode(await decryptPayload(dek, fromBase64(payload)))) as T;
  } finally {
    dek.fill(0);
  }
}

/** Re-wraps an existing DEK for a new public key. */
export async function rewrap(wrappedDek: string, privateKeys: CryptoKey[], recipientPublicKey: Uint8Array): Promise<string> {
  const dek = await unwrapWithAny(fromBase64(wrappedDek), privateKeys);
  try {
    return toBase64(await wrapDek(dek, recipientPublicKey));
  } finally {
    dek.fill(0);
  }
}

// ---------------------------------------------------------------------------
// Keyring
// ---------------------------------------------------------------------------

/** Serializable keyring state; store it securely, it holds the root key. */
export interface KeyringState {
  rootKey: string;
  authVersion: number;
  encryptionVersion: number;
}

/**
 * Holds the root key and the keys derived from it. Encryption keys of
 * earlier versions remain available for decrypting older records.
 */
export class Keyring {
  private readonly previous = new Map<number, Promise<EncryptionKeyPair>>();

  private constructor(
    private readonly rootKey: Bytes,
    readonly authVersion: number,
    readonly encryptionVersion: number,
    readonly authKey: Bytes,
    readonly encryption: EncryptionKeyPair,
  ) {}

  /** Creates a keyring with a new root key. */
  static async generate(): Promise<Keyring> {
    return Keyring.fromRootKey(generateRootKey());
  }

  static async fromRootKey(
    rootKey: Uint8Array,
    authVersion = DEFAULT_KEY_VERSION,
    encryptionVersion = DEFAULT_KEY_VERSION,
  ): Promise<Keyring> {
    if (rootKey.length !== KEY_BYTES) throw new Error("root keys are 32 bytes");
    for (const v of [authVersion, encryptionVersion]) {
      if (!Number.isInteger(v) || v < 1) throw new Error("key versions are positive integers");
    }
    const root = bytes(rootKey);
    const [authKey, encryption] = await Promise.all([
      deriveAuthKey(root, authVersion),
      deriveEncryptionKeyPair(root, encryptionVersion),
    ]);
    return new Keyring(root, authVersion, encryptionVersion, authKey, encryption);
  }

  static async fromState(state: KeyringState): Promise<Keyring> {
    return Keyring.fromRootKey(fromHex(state.rootKey), state.authVersion, state.encryptionVersion);
  }

  toState(): KeyringState {
    return { rootKey: toHex(this.rootKey), authVersion: this.authVersion, encryptionVersion: this.encryptionVersion };
  }

  /** Hex form sent as the bearer credential. */
  get authKeyHex(): string {
    return toHex(this.authKey);
  }

  get publicKey(): Bytes {
    return this.encryption.publicKey;
  }

  get publicKeyBase64(): string {
    return toBase64(this.encryption.publicKey);
  }

  withAuthVersion(version: number): Promise<Keyring> {
    return Keyring.fromRootKey(this.rootKey, version, this.encryptionVersion);
  }

  withEncryptionVersion(version: number): Promise<Keyring> {
    return Keyring.fromRootKey(this.rootKey, this.authVersion, version);
  }

  /** Private keys from the current version down to the first. */
  async privateKeys(): Promise<CryptoKey[]> {
    const keys = [this.encryption.privateKey];
    for (let v = this.encryptionVersion - 1; v >= 1; v--) {
      let pair = this.previous.get(v);
      if (!pair) {
        pair = deriveEncryptionKeyPair(this.rootKey, v);
        this.previous.set(v, pair);
      }
      keys.push((await pair).privateKey);
    }
    return keys;
  }
}
