"""Key management and envelope encryption.

Wire formats are shared byte-for-byte with the TypeScript SDK.
"""

from __future__ import annotations

import base64
import json
import os
import secrets
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Sequence

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

KEY_BYTES = 32
IV_BYTES = 12
TAG_BYTES = 16
#: ephemeral public key || IV || wrapped DEK || GCM tag
WRAPPED_DEK_BYTES = KEY_BYTES + IV_BYTES + KEY_BYTES + TAG_BYTES
DEFAULT_KEY_VERSION = 1

_AUTH_KEY_INFO = "auth-key-v"
_ENCRYPTION_KEY_INFO = "x25519-key-v"
_DEK_WRAPPING_INFO = "dek-wrapping"
_KEYRING_FILE_MODE = 0o600

__all__ = [
    "DEFAULT_KEY_VERSION", "EncryptionKeyPair", "IV_BYTES", "KEY_BYTES", "Keyring", "SealedEnvelope",
    "TAG_BYTES", "WRAPPED_DEK_BYTES", "decrypt_payload", "derive_auth_key", "derive_encryption_key_pair",
    "encrypt_payload", "from_base64", "from_hex", "generate_dek", "generate_root_key", "hkdf",
    "open_envelope", "random_bytes", "rewrap", "seal", "to_base64", "to_hex", "unwrap_dek",
    "unwrap_with_any", "wrap_dek", "x25519_key_pair_from_seed",
]


# ---------------------------------------------------------------------------
# Encoding
# ---------------------------------------------------------------------------

def to_base64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def from_base64(text: str) -> bytes:
    """Decodes standard or URL-safe Base64, with or without padding."""
    normalized = text.replace("-", "+").replace("_", "/")
    return base64.b64decode(normalized + "=" * (-len(normalized) % 4), validate=True)


def to_hex(data: bytes) -> str:
    return data.hex()


def from_hex(text: str) -> bytes:
    return bytes.fromhex(text)


def _json_bytes(value: Any) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


# ---------------------------------------------------------------------------
# Primitives
# ---------------------------------------------------------------------------

def random_bytes(length: int) -> bytes:
    return secrets.token_bytes(length)


def generate_root_key() -> bytes:
    """Generates a new root key from a CSPRNG."""
    return random_bytes(KEY_BYTES)


def hkdf(ikm: bytes, info: str, length: int = KEY_BYTES) -> bytes:
    """HKDF-SHA-256 with an empty salt."""
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=None, info=info.encode("utf-8")).derive(ikm)


def _public_bytes(key: X25519PublicKey) -> bytes:
    return key.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


def _x25519(private_key: X25519PrivateKey, public_key: bytes) -> bytes:
    if len(public_key) != KEY_BYTES:
        raise ValueError("X25519 public keys are 32 bytes")
    return private_key.exchange(X25519PublicKey.from_public_bytes(public_key))


# ---------------------------------------------------------------------------
# Key derivation
# ---------------------------------------------------------------------------

def derive_auth_key(root_key: bytes, version: int = DEFAULT_KEY_VERSION) -> bytes:
    """Derives the authentication key for a key version."""
    return hkdf(root_key, f"{_AUTH_KEY_INFO}{version}")


@dataclass(frozen=True)
class EncryptionKeyPair:
    version: int
    public_key: bytes
    private_key: X25519PrivateKey


def x25519_key_pair_from_seed(seed: bytes) -> tuple[bytes, X25519PrivateKey]:
    """Imports a raw X25519 private key and computes its public key."""
    if len(seed) != KEY_BYTES:
        raise ValueError("X25519 private keys are 32 bytes")
    private_key = X25519PrivateKey.from_private_bytes(seed)
    return _public_bytes(private_key.public_key()), private_key


def derive_encryption_key_pair(root_key: bytes, version: int = DEFAULT_KEY_VERSION) -> EncryptionKeyPair:
    """Derives the X25519 encryption key pair for a key version."""
    public_key, private_key = x25519_key_pair_from_seed(hkdf(root_key, f"{_ENCRYPTION_KEY_INFO}{version}"))
    return EncryptionKeyPair(version=version, public_key=public_key, private_key=private_key)


# ---------------------------------------------------------------------------
# Envelope encryption
# ---------------------------------------------------------------------------

def generate_dek() -> bytes:
    """Generates a random data encryption key."""
    return random_bytes(KEY_BYTES)


def wrap_dek(dek: bytes, recipient_public_key: bytes) -> bytes:
    """Wraps a DEK for a recipient using an ephemeral X25519 key agreement.

    Output: ephemeral_pub || iv || wrapped_dek || tag.
    """
    if len(dek) != KEY_BYTES:
        raise ValueError("DEKs are 32 bytes")
    ephemeral = X25519PrivateKey.generate()
    kek = hkdf(_x25519(ephemeral, recipient_public_key), _DEK_WRAPPING_INFO)
    iv = random_bytes(IV_BYTES)
    return _public_bytes(ephemeral.public_key()) + iv + AESGCM(kek).encrypt(iv, dek, None)


def unwrap_dek(wrapped: bytes, private_key: X25519PrivateKey) -> bytes:
    """Unwraps a DEK produced by wrap_dek."""
    if len(wrapped) != WRAPPED_DEK_BYTES:
        raise ValueError("malformed wrapped DEK")
    ephemeral_public = wrapped[:KEY_BYTES]
    iv = wrapped[KEY_BYTES:KEY_BYTES + IV_BYTES]
    kek = hkdf(_x25519(private_key, ephemeral_public), _DEK_WRAPPING_INFO)
    return AESGCM(kek).decrypt(iv, wrapped[KEY_BYTES + IV_BYTES:], None)


def encrypt_payload(dek: bytes, plaintext: bytes) -> bytes:
    """Encrypts a payload with a DEK. Output: iv || ciphertext || tag."""
    iv = random_bytes(IV_BYTES)
    return iv + AESGCM(dek).encrypt(iv, plaintext, None)


def decrypt_payload(dek: bytes, sealed: bytes) -> bytes:
    if len(sealed) < IV_BYTES + TAG_BYTES:
        raise ValueError("malformed payload")
    return AESGCM(dek).decrypt(sealed[:IV_BYTES], sealed[IV_BYTES:], None)


@dataclass(frozen=True)
class SealedEnvelope:
    """An encrypted JSON value with its DEK wrapped once per recipient."""

    payload: str
    wrapped_deks: list[str]


def seal(value: Any, recipient_public_keys: Sequence[bytes]) -> SealedEnvelope:
    """Encrypts a JSON value under a fresh DEK wrapped for each recipient."""
    dek = generate_dek()
    payload = encrypt_payload(dek, _json_bytes(value))
    return SealedEnvelope(
        payload=to_base64(payload),
        wrapped_deks=[to_base64(wrap_dek(dek, key)) for key in recipient_public_keys],
    )


def unwrap_with_any(wrapped: bytes, private_keys: Iterable[X25519PrivateKey]) -> bytes:
    """Unwraps a DEK with the first private key that succeeds."""
    for key in private_keys:
        try:
            return unwrap_dek(wrapped, key)
        except Exception:  # noqa: BLE001 - try the next key version
            continue
    raise ValueError("no available private key can unwrap this DEK")


def open_envelope(payload: str, wrapped_dek: str, private_keys: Iterable[X25519PrivateKey]) -> Any:
    """Decrypts an envelope back into its JSON value."""
    dek = unwrap_with_any(from_base64(wrapped_dek), private_keys)
    return json.loads(decrypt_payload(dek, from_base64(payload)).decode("utf-8"))


def rewrap(wrapped_dek: str, private_keys: Iterable[X25519PrivateKey], recipient_public_key: bytes) -> str:
    """Re-wraps an existing DEK for a new public key."""
    return to_base64(wrap_dek(unwrap_with_any(from_base64(wrapped_dek), private_keys), recipient_public_key))


# ---------------------------------------------------------------------------
# Keyring
# ---------------------------------------------------------------------------

class Keyring:
    """Holds the root key and the keys derived from it.

    Encryption keys of earlier versions remain available for decrypting
    older records. The state format is shared with the TypeScript SDK.
    """

    def __init__(self, root_key: bytes, auth_version: int = DEFAULT_KEY_VERSION,
                 encryption_version: int = DEFAULT_KEY_VERSION) -> None:
        if len(root_key) != KEY_BYTES:
            raise ValueError("root keys are 32 bytes")
        for v in (auth_version, encryption_version):
            if not isinstance(v, int) or v < 1:
                raise ValueError("key versions are positive integers")
        self._root_key = bytes(root_key)
        self.auth_version = auth_version
        self.encryption_version = encryption_version
        self.auth_key = derive_auth_key(self._root_key, auth_version)
        self.encryption = derive_encryption_key_pair(self._root_key, encryption_version)
        self._previous: dict[int, EncryptionKeyPair] = {}

    @classmethod
    def generate(cls) -> "Keyring":
        """Creates a keyring with a new root key."""
        return cls(generate_root_key())

    @classmethod
    def from_state(cls, state: dict[str, Any]) -> "Keyring":
        return cls(from_hex(state["rootKey"]), int(state["authVersion"]), int(state["encryptionVersion"]))

    def to_state(self) -> dict[str, Any]:
        return {"rootKey": to_hex(self._root_key), "authVersion": self.auth_version,
                "encryptionVersion": self.encryption_version}

    @classmethod
    def load(cls, path: str | os.PathLike[str]) -> "Keyring":
        return cls.from_state(json.loads(Path(path).read_text(encoding="utf-8")))

    def save(self, path: str | os.PathLike[str]) -> None:
        """Writes the state to a file readable only by the current user."""
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        temp = target.with_name(target.name + ".tmp")
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, _KEYRING_FILE_MODE)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(self.to_state(), fh)
        os.replace(temp, target)

    @property
    def auth_key_hex(self) -> str:
        """Hex form sent as the bearer credential."""
        return to_hex(self.auth_key)

    @property
    def public_key(self) -> bytes:
        return self.encryption.public_key

    @property
    def public_key_base64(self) -> str:
        return to_base64(self.encryption.public_key)

    def with_auth_version(self, version: int) -> "Keyring":
        return Keyring(self._root_key, version, self.encryption_version)

    def with_encryption_version(self, version: int) -> "Keyring":
        return Keyring(self._root_key, self.auth_version, version)

    def private_keys(self) -> list[X25519PrivateKey]:
        """Private keys from the current version down to the first."""
        keys = [self.encryption.private_key]
        for v in range(self.encryption_version - 1, 0, -1):
            if v not in self._previous:
                self._previous[v] = derive_encryption_key_pair(self._root_key, v)
            keys.append(self._previous[v].private_key)
        return keys
