"""Zero-knowledge client SDK for the ntsh personal AI agent memory API."""

from .collection import (
    DEFAULT_BASE_URL,
    INBOX_STATUSES,
    RECORD_TABLES,
    TABLES,
    ApiError,
    Client,
    Collection,
    ConnectedAccounts,
    Inbox,
    Page,
    RotationError,
    Transport,
    ValidationError,
    append_history,
    validate,
    validate_columns,
    validate_payload,
)
from .crypto import Keyring, open_envelope, seal

__version__ = "1.0.0"

__all__ = [
    "DEFAULT_BASE_URL", "INBOX_STATUSES", "RECORD_TABLES", "TABLES", "ApiError", "Client", "Collection",
    "ConnectedAccounts", "Inbox", "Keyring", "Page", "RotationError", "Transport", "ValidationError", "append_history",
    "open_envelope", "seal", "validate", "validate_columns", "validate_payload",
]
