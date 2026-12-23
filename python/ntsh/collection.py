"""API client, payload schemas and encrypted collections.

Each class is self-contained so its methods can be exposed directly as
tools (for example by a local MCP server) without changes to SDK logic.
"""

from __future__ import annotations

import copy
import http.client
import json
import math
import random
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import date as _date
from datetime import datetime, timezone
from typing import Any, Callable, Generic, Iterator, Mapping, Optional, Sequence, TypeVar, Union

from .crypto import Keyring, from_base64, open_envelope, rewrap, seal, unwrap_dek

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

DEFAULT_BASE_URL = "https://api.ntsh.fyi"
API_PREFIX = "/v1"
SCHEMA_VERSION = 1
MAX_ENVELOPE_CHARS = 64 * 1024
DEFAULT_PAGE_SIZE = 50
MAX_PAGE_SIZE = 250
MAX_BATCH_SIZE = 250
MAX_TAGS = 5
JOURNAL_HISTORY_LIMIT = 15
DEFAULT_MAX_RETRIES = 5
REQUEST_TIMEOUT_SECONDS = 60
_BACKOFF_BASE_SECONDS = 0.5
_BACKOFF_MAX_SECONDS = 30.0
_NULL_FILTER = "null"
_USER_AGENT = "ntsh-python/1.0"

RECORD_TABLES = ("profiles", "contacts", "journal", "stays", "expenses", "maintenance", "predictions", "resources")
INBOX_STATUSES = ("pending", "processing", "approved", "rejected")
RELATIONSHIPS = (
    "romantic_partner_spouse", "friend", "relative_family", "colleague", "acquaintance",
    "mentor_coach_instructor", "superior", "subordinate", "client", "disciple", "student_mentee",
    "vendor_service_provider", "leech", "hostile", "none",
)
MARRIAGE_STATUSES = ("married", "divorced", "widowed", "separated", "dating", "single", "unknown")
LEARNING_ATTITUDES = ("engaged", "unmotivated", "unfocused", "uninterested", "disruptive", "defiant")
APTITUDES = ("prodigy", "capable", "struggling", "incapable")
STAY_TYPES = ("trip", "relocation")
STAY_PURPOSES = ("tourism", "work", "study", "transit", "medical", "other")
CONTACT_LABELS = ("personal", "professional", "other")
PROFILE_CONTACT_TYPES = ("email", "phone", "address", "social")
CONTACT_CONTACT_TYPES = ("email", "phone", "address", "social", "website")
MAINTENANCE_TYPES = ("servicing", "repair", "inspection", "replacement", "upgrade")
#: Maintenance categories by system; a record stores only the category.
MAINTENANCE_CATEGORY_GROUPS = {
    "water": (
        "water_filtration", "water_disinfection", "water_conditioning", "water_heating", "water_cooling",
        "storage_and_reservoirs", "pumps", "wells_and_boreholes", "supply_pipes", "drains_and_waste_pipes",
        "terminal_fixtures",
    ),
    "air": (
        "air_heating", "air_cooling", "ventilation_and_air_exchange", "air_filtration", "dehumidification",
        "humidification", "ducts_and_vents", "climate_controller_devices",
    ),
    "power": (
        "power_generation", "power_storage", "power_distribution", "fuel_storage", "fuel_distribution",
        "outlets_and_switches", "lighting",
    ),
    "structure_interiors": ("ceilings", "interior_walls", "interior_floors", "doors"),
    "structure_exteriors": ("roof_and_gutters", "exterior_walls", "windows", "foundation"),
    "outdoors": (
        "trees_and_hedges", "lawn_and_garden", "walkways_and_driveways", "septic_systems", "water_features",
        "outdoor_living_surfaces", "fencing", "gates",
    ),
    "fire_and_safety": ("fire_and_safety_systems",),
    "other": ("other",),
}
MAINTENANCE_CATEGORIES = tuple(c for group in MAINTENANCE_CATEGORY_GROUPS.values() for c in group)
PREDICTION_OUTCOMES = ("confirmed", "inconclusive", "refuted")

_KEY_SLOT = "encrypted_dek"
_GRANTOR_SLOT = "grantor_encrypted_dek"
_PERMITTED_SLOT = "permitted_encrypted_dek"

Columns = dict[str, Optional[str]]
Record = dict[str, Any]
T = TypeVar("T")

# ---------------------------------------------------------------------------
# Schema definitions and validation
# ---------------------------------------------------------------------------

Field = dict[str, Any]

STRING: Field = {"kind": "string"}
BOOLEAN: Field = {"kind": "boolean"}
DATE: Field = {"kind": "date"}
TIME: Field = {"kind": "time"}
TIMESTAMP: Field = {"kind": "timestamp"}
JSON_OBJECT: Field = {"kind": "json_object"}


def integer(minimum: Optional[int] = None) -> Field:
    return {"kind": "integer", "min": minimum}


def pattern(regex: str, description: str) -> Field:
    return {"kind": "pattern", "pattern": re.compile(regex, re.ASCII), "description": description}


def one_of(values: Sequence[str]) -> Field:
    return {"kind": "enum", "values": tuple(values)}


def list_of(items: Field, max_items: Optional[int] = None, unique: bool = False) -> Field:
    return {"kind": "array", "items": items, "max_items": max_items, "unique": unique}


def multi_select(values: Sequence[str]) -> Field:
    return list_of(one_of(values), unique=True)


def obj(fields: dict[str, Field], check: Optional[Callable[[dict[str, Any]], Optional[str]]] = None) -> Field:
    return {"kind": "object", "fields": fields, "check": check}


# Patterns are matched with fullmatch, because "$" also matches before a final
# newline, and with re.ASCII, so \d means 0-9 as in the TypeScript SDK.
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$", re.ASCII)
_TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$", re.ASCII)
_TIMESTAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?Z$", re.ASCII)
_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_E164_RE = re.compile(r"^\+[1-9]\d{1,14}$", re.ASCII)
_EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")  # \s stays Unicode, as in JavaScript
_PUBLIC_KEY_RE = re.compile(r"^[A-Za-z0-9+/]{43}=$")
_ALPHA3 = r"^[A-Z]{3}$"


def _is_date(value: Any) -> bool:
    if not isinstance(value, str) or not _DATE_RE.fullmatch(value):
        return False
    try:
        _date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _is_timestamp(value: Any) -> bool:
    # Only the date part needs checking beyond the pattern; datetime.fromisoformat
    # accepts different fractions of a second in different Python versions.
    return isinstance(value, str) and bool(_TIMESTAMP_RE.fullmatch(value)) and _is_date(value[:10])


def _check_contact_value(method: dict[str, Any]) -> Optional[str]:
    value, kind = method.get("value"), method.get("type")
    if not isinstance(value, str):
        return None
    if kind == "phone" and not _E164_RE.fullmatch(value):
        return "phone numbers must be in E.164 format"
    if kind == "email" and not _EMAIL_RE.fullmatch(value):
        return "invalid email address"
    return None


def _check_described(value: dict[str, Any]) -> Optional[str]:
    """A resource needs a description, so every one can be found and short ones
    need no file; "resource" itself is an optional link or file path."""
    text = value.get("description")
    blank = text is None or (isinstance(text, str) and not text.strip(" \t\r\n"))
    return "description is required" if blank else None


_ATTACHMENT = obj({"url": STRING, "caption": STRING})
_GIFT = obj({"date": DATE, "reason": STRING, "gift": STRING})


def _contact_method(types: Sequence[str]) -> Field:
    return obj({"type": one_of(types), "label": one_of(CONTACT_LABELS), "value": STRING, "primary": BOOLEAN},
               _check_contact_value)


_UNLABELLED_CONTACT_METHOD = obj({"type": one_of(CONTACT_CONTACT_TYPES), "value": STRING, "primary": BOOLEAN},
                                 _check_contact_value)


def _column(kind: str, required: bool = False, nullable: bool = False, create_only: bool = False,
            values: Sequence[str] = ()) -> dict[str, Any]:
    """An unencrypted column; an "enum" column accepts only the given values."""
    return {"kind": kind, "required": required, "nullable": nullable, "create_only": create_only,
            "values": tuple(values)}


_PROFILE_REF = _column("uuid", nullable=True)

#: Payload schemas and client-writable unencrypted columns per table.
TABLES: dict[str, dict[str, Any]] = {
    "profiles": {
        "payload": obj({
            "first_name": STRING,
            "last_name": STRING,
            "birthday": DATE,
            "dossier": obj({
                "allergies": list_of(STRING),
                "vaccinations": list_of(obj({"date": DATE, "vaccinations": list_of(STRING),
                                             "attachments": list_of(_ATTACHMENT)})),
                "diagnoses": list_of(obj({"date": DATE, "diagnosis": list_of(STRING),
                                          "medications": list_of(STRING)})),
                "other": STRING,
                "attachments": list_of(obj({"url": STRING, "caption": STRING, "expiry": DATE})),
                "contact_methods": list_of(_contact_method(PROFILE_CONTACT_TYPES)),
            }),
        }),
        "columns": {},
    },
    "contacts": {
        "payload": obj({
            "first_name": STRING,
            "last_name": STRING,
            "organization": STRING,
            "birthday": DATE,
            "relationship": multi_select(RELATIONSHIPS),
            "marriage_status": one_of(MARRIAGE_STATUSES),
            "dossier": obj({"gifts_given": list_of(_GIFT), "gifts_received": list_of(_GIFT), "other": STRING}),
            "contact_methods": list_of(_contact_method(CONTACT_CONTACT_TYPES)),
        }),
        "columns": {"profile_id": _PROFILE_REF},
    },
    "journal": {
        "payload": obj({
            "communications": list_of(obj({"persons": list_of(STRING), "summary": STRING})),
            "attachments": list_of(_ATTACHMENT),
            "meals": list_of(obj({"time": TIME, "meal": list_of(STRING), "ate_well": BOOLEAN})),
            "sleep": list_of(obj({"start": TIME, "stop": TIME})),
            "learning": obj({
                "lessons": list_of(obj({"subject": STRING, "lesson_plan": STRING,
                                        "attitude": one_of(LEARNING_ATTITUDES), "aptitude": one_of(APTITUDES),
                                        "notes": STRING})),
            }),
            "grades": list_of(obj({"date": DATE, "subject": STRING, "exam": STRING, "grade": STRING,
                                   "notes": STRING})),
            "symptoms": list_of(STRING),
            "other": STRING,
            "history": list_of(obj({"version": integer(1), "timestamp": TIMESTAMP, "new": STRING,
                                    "old": list_of(JSON_OBJECT)})),
        }),
        "columns": {"profile_id": _PROFILE_REF, "date": _column("date", required=True)},
    },
    "stays": {
        "payload": obj({
            "type": one_of(STAY_TYPES),
            "purpose": one_of(STAY_PURPOSES),
            "country": pattern(_ALPHA3, "an ISO 3166-1 alpha-3 country code"),
            "city": STRING,
            "residence": STRING,
            "persons": list_of(STRING),
            "attachments": list_of(_ATTACHMENT),
            "other": STRING,
        }),
        "columns": {"arrival_date": _column("date", required=True),
                    "departure_date": _column("date", nullable=True)},
    },
    "expenses": {
        "payload": obj({
            "amount": integer(),
            "currency": pattern(_ALPHA3, "an ISO 4217 currency code"),
            "merchant": STRING,
            "category": STRING,
            "tags": list_of(STRING, max_items=MAX_TAGS),
            "payment_method": STRING,
            "notes": STRING,
            "attachments": list_of(_ATTACHMENT),
        }),
        "columns": {"profile_id": _PROFILE_REF, "date": _column("date", required=True)},
    },
    "maintenance": {
        "payload": obj({
            "address": STRING,
            "type": multi_select(MAINTENANCE_TYPES),
            "category": one_of(MAINTENANCE_CATEGORIES),
            "next_date": DATE,
            "service_provider": obj({"name": STRING, "contact_methods": list_of(_UNLABELLED_CONTACT_METHOD)}),
            "notes": STRING,
            "attachments": list_of(_ATTACHMENT),
        }),
        "columns": {"date": _column("date", required=True)},
    },
    "predictions": {
        "payload": obj({
            "prediction": STRING,
            "reasoning": STRING,
            "confidence": STRING,
            "notes": STRING,
        }),
        # The outcome is unencrypted (one of PREDICTION_OUTCOMES, or None until
        # settled), so unsettled predictions can be listed with outcome=None.
        "columns": {
            "profile_id": _PROFILE_REF,
            "resolution_date": _column("date", required=True),
            "outcome": _column("enum", nullable=True, values=PREDICTION_OUTCOMES),
        },
    },
    "resources": {
        "payload": obj({"resource": STRING, "description": STRING, "expiry": DATE}, _check_described),
        "columns": {},
    },
    "connected_accounts": {
        "payload": obj({"profiles": list_of(STRING), "tables": multi_select(RECORD_TABLES)}),
        "columns": {
            "permitted_id": _column("uuid", required=True, create_only=True),
            "permitted_public_key": _column("public_key", required=True, create_only=True),
            "expiry": _column("date", nullable=True),
        },
    },
    "inbox": {
        "payload": obj({"profile": STRING, "message": STRING}),
        "columns": {"recipient_id": _column("uuid", required=True, create_only=True)},
    },
}


class ValidationError(ValueError):
    """Raised when input fails local validation; nothing is sent."""

    def __init__(self, problems: list[str]) -> None:
        super().__init__("; ".join(problems))
        self.problems = problems


def validate(field: Field, value: Any, path: str = "payload", allow_unknown: bool = False) -> list[str]:
    """Validates a value against a field definition, returning any problems. With
    allow_unknown, fields the definition does not name are ignored, so records
    written by a newer schema version remain readable."""
    problems: list[str] = []

    def fail(message: str) -> None:
        problems.append(f"{path}: {message}")

    kind = field["kind"]
    if kind == "string":
        if not isinstance(value, str):
            fail("must be a string")
    elif kind == "integer":
        if not isinstance(value, int) or isinstance(value, bool) or abs(value) > 2**53 - 1:
            fail("must be an integer")
        elif field["min"] is not None and value < field["min"]:
            fail(f"must be at least {field['min']}")
    elif kind == "boolean":
        if not isinstance(value, bool):
            fail("must be a boolean")
    elif kind == "date":
        if not _is_date(value):
            fail("must be a date in YYYY-MM-DD format")
    elif kind == "time":
        if not isinstance(value, str) or not _TIME_RE.fullmatch(value):
            fail("must be a 24-hour time (HH:MM)")
    elif kind == "timestamp":
        if not _is_timestamp(value):
            fail("must be a UTC timestamp (YYYY-MM-DDTHH:MM:SSZ)")
    elif kind == "pattern":
        if not isinstance(value, str) or not field["pattern"].fullmatch(value):
            fail(f"must be {field['description']}")
    elif kind == "enum":
        if not isinstance(value, str) or value not in field["values"]:
            fail(f"must be one of: {', '.join(field['values'])}")
    elif kind == "array":
        if not isinstance(value, list):
            fail("must be an array")
        else:
            if field["max_items"] is not None and len(value) > field["max_items"]:
                fail(f"must have at most {field['max_items']} items")
            if field["unique"] and len({json.dumps(v, sort_keys=True) for v in value}) != len(value):
                fail("must not contain duplicates")
            for i, item in enumerate(value):
                problems.extend(validate(field["items"], item, f"{path}[{i}]", allow_unknown))
    elif kind == "object":
        if not isinstance(value, dict):
            fail("must be an object")
        else:
            for key, item in value.items():
                child = field["fields"].get(key)
                if child is None:
                    if not allow_unknown:
                        problems.append(f"{path}.{key}: unknown field")
                elif item is not None:
                    problems.extend(validate(child, item, f"{path}.{key}", allow_unknown))
            message = field["check"](value) if field["check"] else None
            if message:
                fail(message)
    elif kind == "json_object":
        if not isinstance(value, dict):
            fail("must be an object")
    return problems


def envelope_size(payload: Any) -> int:
    """Base64 length of the plaintext JSON, the measure for the envelope size limit."""
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return 4 * math.ceil(len(raw) / 3)


def validate_payload(definition: Mapping[str, Any], payload: Any) -> None:
    """Validates a payload's structure and size, raising ValidationError."""
    problems = validate(definition["payload"], payload)
    size = envelope_size(payload)
    if size > MAX_ENVELOPE_CHARS:
        problems.append(f"payload: encoded size {size} exceeds {MAX_ENVELOPE_CHARS} characters")
    if problems:
        raise ValidationError(problems)


def validate_columns(definition: Mapping[str, Any], columns: Mapping[str, Optional[str]], mode: str) -> None:
    """Validates unencrypted columns for a create or an update."""
    problems: list[str] = []
    specs = definition["columns"]
    for name, value in columns.items():
        spec = specs.get(name)
        if spec is None:
            problems.append(f"{name}: unknown or read-only column")
            continue
        if mode == "update" and spec["create_only"]:
            problems.append(f"{name}: cannot be changed after creation")
        if value is None:
            if not spec["nullable"]:
                problems.append(f"{name}: must not be null")
            continue
        if spec["kind"] == "enum":
            if not isinstance(value, str) or value not in spec["values"]:
                problems.append(f"{name}: must be one of: {', '.join(spec['values'])}")
            continue
        checks = {"uuid": lambda v: isinstance(v, str) and bool(_UUID_RE.fullmatch(v)),
                  "date": _is_date,
                  "public_key": lambda v: isinstance(v, str) and bool(_PUBLIC_KEY_RE.fullmatch(v))}
        if not checks[spec["kind"]](value):
            label = "Base64 X25519 public key" if spec["kind"] == "public_key" else spec["kind"]
            problems.append(f"{name}: must be a {label}")
    if mode == "create":
        problems.extend(f"{name}: is required" for name, spec in specs.items()
                        if spec["required"] and name not in columns)
    if problems:
        raise ValidationError(problems)


def append_history(entry: dict[str, Any], summary: str, old: list[dict[str, Any]],
                   limit: int = JOURNAL_HISTORY_LIMIT) -> dict[str, Any]:
    """Appends a journal history entry with the next version number and prunes
    the oldest versions beyond the retention limit."""
    history = list(entry.get("history") or [])
    version = max((h.get("version") or 0 for h in history), default=0) + 1
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    history.append({"version": version, "timestamp": stamp, "new": summary, "old": old})
    history.sort(key=lambda h: h.get("version") or 0)
    return {**entry, "history": history[-limit:]}


# ---------------------------------------------------------------------------
# Transport
# ---------------------------------------------------------------------------

class ApiError(Exception):
    """An error response from the API."""

    def __init__(self, status: int, errors: list[dict[str, Any]]) -> None:
        summary = "; ".join(
            f"{e.get('code')}{' (' + e['field'] + ')' if e.get('field') else ''}: {e.get('message')}" for e in errors)
        super().__init__(summary or f"HTTP {status}")
        self.status = status
        self.errors = errors

    @property
    def code(self) -> Optional[str]:
        return self.errors[0].get("code") if self.errors else None


def _backoff(attempt: int) -> float:
    """Full-jitter exponential backoff."""
    return random.uniform(0, min(_BACKOFF_MAX_SECONDS, _BACKOFF_BASE_SECONDS * 2 ** attempt))


class Transport:
    """HTTP transport with authentication and retry on rate limiting."""

    def __init__(self, base_url: str, credential: Callable[[], Optional[str]],
                 max_retries: int = DEFAULT_MAX_RETRIES, timeout: float = REQUEST_TIMEOUT_SECONDS) -> None:
        self.base_url = base_url.rstrip("/")
        self._credential = credential
        self._max_retries = max_retries
        self._timeout = timeout

    def request(self, method: str, path: str, *, query: Optional[Mapping[str, Any]] = None, body: Any = None,
                headers: Optional[Mapping[str, str]] = None, auth: bool = True) -> Any:
        params = {k: (_NULL_FILTER if v is None else str(v)) for k, v in (query or {}).items()}
        url = self.base_url + API_PREFIX + path + ("?" + urllib.parse.urlencode(params) if params else "")
        all_headers = {"Accept": "application/json", "User-Agent": _USER_AGENT, **(headers or {})}
        data = None
        if body is not None:
            data = json.dumps(body, separators=(",", ":")).encode("utf-8")
            all_headers["Content-Type"] = "application/json"
        key = self._credential() if auth else None
        if key:
            all_headers["Authorization"] = f"Bearer {key}"

        attempt = 0
        while True:
            req = urllib.request.Request(url, data=data, method=method, headers=all_headers)
            try:
                with urllib.request.urlopen(req, timeout=self._timeout) as res:
                    text = res.read().decode("utf-8")
                    return json.loads(text) if text else None
            except urllib.error.HTTPError as err:
                text = err.read().decode("utf-8", errors="replace")
                # 429, and 503 with Retry-After, mean the request was refused before
                # it was processed, so retrying cannot apply it twice.
                refused = err.code == 429 or (err.code == 503 and err.headers.get("Retry-After") is not None)
                if refused and attempt < self._max_retries:
                    retry_after = _float(err.headers.get("Retry-After"))
                    time.sleep(max(retry_after, _backoff(attempt)))
                    attempt += 1
                    continue
                try:
                    errors = json.loads(text).get("errors", [])
                except (ValueError, AttributeError):
                    errors = []
                raise ApiError(err.code, errors if isinstance(errors, list) else []) from None
            except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException):
                if method == "GET" and attempt < self._max_retries:
                    time.sleep(_backoff(attempt))
                    attempt += 1
                    continue
                raise


def _float(value: Optional[str]) -> float:
    try:
        return float(value) if value else 0.0
    except ValueError:
        return 0.0


# ---------------------------------------------------------------------------
# Records
# ---------------------------------------------------------------------------

@dataclass
class Page(Generic[T]):
    data: list[T]
    next_cursor: Optional[str]


def _page_query(filters: Optional[Mapping[str, Optional[str]]], limit: Optional[int],
                cursor: Optional[str]) -> dict[str, Any]:
    query: dict[str, Any] = dict(filters or {})
    if limit is not None:
        query["limit"] = min(limit, MAX_PAGE_SIZE)
    if cursor:
        query["cursor"] = cursor
    return query


def _chunks(items: Sequence[T], size: int) -> Iterator[Sequence[T]]:
    for i in range(0, len(items), size):
        yield items[i:i + size]


def _if_match(value: Optional[str]) -> Optional[dict[str, str]]:
    return {"If-Match": f'"{value}"'} if value else None


def _string_columns(record: Optional[Mapping[str, Any]]) -> Columns:
    return {k: v for k, v in (record or {}).items() if isinstance(v, str) or v is None}


class Collection:
    """Encrypted CRUD for one table.

    Payloads are validated, sealed under a fresh DEK per write and decrypted
    transparently on read. Records are plain dicts: unencrypted columns plus
    ``payload`` (decrypted) and ``metadata``.
    """

    #: Whether sealing needs the stored record's columns (re-fetched if absent).
    seal_needs_record = False

    def __init__(self, client: "Client", table: str) -> None:
        self.client = client
        self.table = table
        self.definition = TABLES[table]

    def list(self, filters: Optional[Mapping[str, Optional[str]]] = None, limit: Optional[int] = None,
             cursor: Optional[str] = None) -> Page[Record]:
        """Lists one page of records. Dates and timestamps also accept
        ``<column>_from`` / ``<column>_to`` filters."""
        res = self.client.transport.request("GET", f"/{self.table}", query=_page_query(filters, limit, cursor))
        return Page([self._decrypt(r) for r in res["data"]], res["next_cursor"])

    def iterate(self, filters: Optional[Mapping[str, Optional[str]]] = None,
                limit: Optional[int] = None) -> Iterator[Record]:
        """Iterates over all matching records, following cursors."""
        cursor: Optional[str] = None
        while True:
            page = self.list(filters, limit, cursor)
            yield from page.data
            cursor = page.next_cursor
            if not cursor:
                return

    def get(self, record_id: str) -> Record:
        return self._decrypt(self.client.transport.request("GET", f"/{self.table}/{record_id}")["data"])

    def create(self, payload: Any, columns: Optional[Columns] = None) -> Record:
        return self.create_many([(payload, columns or {})])[0]

    def create_many(self, items: Sequence[tuple[Any, Optional[Columns]]]) -> list[Record]:
        """Creates records in atomic batches from (payload, columns) pairs."""
        records = []
        for payload, columns in items:
            columns = columns or {}
            validate_columns(self.definition, columns, "create")
            records.append({**columns, **self._prepare(payload, columns)})
        out: list[Record] = []
        for batch in _chunks(records, MAX_BATCH_SIZE):
            out.extend(self.client.transport.request("POST", f"/{self.table}", body={"records": list(batch)})["data"])
        return out

    def update(self, target: Union[str, Mapping[str, Any]], payload: Any = None, columns: Optional[Columns] = None,
               if_match: Optional[str] = None) -> Record:
        """Updates one record. Passing the stored record (or if_match) makes the
        update conditional on it being unchanged on the server."""
        columns = columns or {}
        validate_columns(self.definition, columns, "update")
        record = None if isinstance(target, str) else target
        if payload is not None and self.seal_needs_record and record is None:
            record = self.get(str(target))
        record_id = target if isinstance(target, str) else target["id"]
        if_match = if_match or (record or {}).get("updated_at")

        body: dict[str, Any] = dict(columns)
        if payload is not None:
            body.update(self._prepare(payload, {**_string_columns(record), **columns}))
        return self.client.transport.request("PATCH", f"/{self.table}/{record_id}", body=body,
                                             headers=_if_match(if_match))["data"]

    def modify(self, record_id: str, change: Callable[[Any, Record], Any]) -> Record:
        """Read-modify-write guarded by the record's updated_at timestamp."""
        record = self.get(record_id)
        return self.update(record, payload=change(copy.deepcopy(record["payload"]), record))

    def delete(self, ids: Union[str, Sequence[str]]) -> list[str]:
        """Deletes records by ID."""
        id_list = [ids] if isinstance(ids, str) else list(ids)
        if len(id_list) == 1:
            res = self.client.transport.request("DELETE", f"/{self.table}/{id_list[0]}")
            return [r["id"] for r in res["data"]]
        out: list[str] = []
        for batch in _chunks(id_list, MAX_BATCH_SIZE):
            res = self.client.transport.request("DELETE", f"/{self.table}", body={"ids": list(batch)})
            out.extend(r["id"] for r in res["data"])
        return out

    def rewrap_all(self) -> int:
        """Re-wraps this account's DEKs for the current public key. Records
        already wrapped for it are skipped. Returns the number updated."""
        keyring = self.client.keyring
        private_keys = keyring.private_keys()
        cursor: Optional[str] = None
        updated = 0
        while True:
            query = {"fields": "metadata", "limit": MAX_PAGE_SIZE, **({"cursor": cursor} if cursor else {})}
            res = self.client.transport.request("GET", f"/{self.table}", query=query)
            updates = []
            for row in res["data"]:
                slot = self._own_slot(row)
                wrapped = row["metadata"][slot]
                try:
                    unwrap_dek(from_base64(wrapped), keyring.encryption.private_key)
                    continue
                except Exception:  # noqa: BLE001 - wrapped for an older key version
                    pass
                updates.append({"id": row["id"], "updated_at": row["updated_at"],
                                "metadata": {slot: rewrap(wrapped, private_keys, keyring.public_key)}})
            if updates:
                self.client.transport.request("POST", f"/{self.table}", body={"records": updates})
                updated += len(updates)
            cursor = res["next_cursor"]
            if not cursor:
                return updated

    def _recipients(self, columns: Columns) -> dict[str, bytes]:
        """Recipients of the DEK, keyed by metadata slot."""
        return {_KEY_SLOT: self.client.keyring.public_key}

    def _own_slot(self, row: Mapping[str, Any]) -> str:
        """The metadata slot holding this account's wrapped DEK."""
        return _KEY_SLOT

    def _prepare(self, payload: Any, columns: Columns) -> dict[str, Any]:
        validate_payload(self.definition, payload)
        recipients = self._recipients(columns)
        slots = list(recipients)
        envelope = seal(payload, [recipients[s] for s in slots])
        metadata: dict[str, Any] = {"schema_version": SCHEMA_VERSION}
        metadata.update(zip(slots, envelope.wrapped_deks))
        return {"payload": envelope.payload, "metadata": metadata}

    def _decrypt(self, row: Mapping[str, Any]) -> Record:
        record = {k: v for k, v in row.items() if k not in ("payload", "metadata")}
        metadata = row["metadata"]
        record["payload"] = open_envelope(row["payload"], metadata[self._own_slot(row)],
                                          self.client.keyring.private_keys())
        record["metadata"] = {"schema_version": metadata["schema_version"]}
        return record


def _open_untrusted(definition: Mapping[str, Any], row: Mapping[str, Any], slot: str,
                    private_keys: Any) -> Record:
    """Opens a record written by another account. Failures are reported in
    ``invalid`` (with a None payload) rather than raised, so one hostile
    record cannot block the records around it."""
    record = {k: v for k, v in row.items() if k not in ("payload", "metadata")}
    metadata = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
    record["metadata"] = {"schema_version": metadata.get("schema_version")}
    try:
        value = open_envelope(str(row.get("payload")), str(metadata.get(slot)), private_keys)
    except Exception:  # noqa: BLE001 - any failure makes the envelope unusable
        record.update(payload=None, invalid="payload cannot be decrypted")
        return record
    if validate(definition["payload"], value, allow_unknown=True):
        record.update(payload=None, invalid="payload does not match the schema")
    else:
        record["payload"] = value
    return record


class ConnectedAccounts(Collection):
    """Grants that let other accounts send inbox messages to this account.

    Payloads are readable by both the grantor and the permitted account.
    """

    seal_needs_record = True

    def __init__(self, client: "Client") -> None:
        super().__init__(client, "connected_accounts")

    def connect(self, permitted_id: str, permitted_public_key: str, permissions: Mapping[str, Any],
                expiry: Optional[str] = None) -> Record:
        """Grants a permitted account the right to send messages to this account."""
        columns: Columns = {"permitted_id": permitted_id, "permitted_public_key": permitted_public_key}
        if expiry is not None:
            columns["expiry"] = expiry
        return self.create(dict(permissions), columns)

    def disconnect(self, grant_id: str) -> None:
        """Revokes a grant this account issued."""
        self.delete(grant_id)

    def issued(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> Page[Record]:
        """Grants this account has issued."""
        return self.list({"grantor_id": self.client.account_id()}, limit, cursor)

    def received(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> Page[Record]:
        """Grants other accounts have issued to this account."""
        return self.list({"permitted_id": self.client.account_id()}, limit, cursor)

    def _recipients(self, columns: Columns) -> dict[str, bytes]:
        permitted_key = columns.get("permitted_public_key")
        if not permitted_key:
            raise ValidationError(["permitted_public_key: is required to seal the payload"])
        return {_GRANTOR_SLOT: self.client.keyring.public_key, _PERMITTED_SLOT: from_base64(permitted_key)}

    def _own_slot(self, row: Mapping[str, Any]) -> str:
        return _GRANTOR_SLOT if row.get("grantor_id") == self.client.account_id() else _PERMITTED_SLOT

    def _decrypt(self, row: Mapping[str, Any]) -> Record:
        """Grants issued by other accounts are untrusted input: one that cannot
        be opened has ``invalid`` set and a None payload."""
        if row.get("grantor_id") == self.client.account_id():
            return super()._decrypt(row)
        return _open_untrusted(self.definition, row, _PERMITTED_SLOT, self.client.keyring.private_keys())


class Inbox:
    """Messages between connected accounts.

    Permitted accounts send; grantors poll, decide, and record the outcome as
    the message status. Messages are written by other accounts: one that
    cannot be decrypted or does not match the schema has ``invalid`` set and
    a None payload. Valid message text is still untrusted input.
    """

    def __init__(self, client: "Client") -> None:
        self.client = client
        self.definition = TABLES["inbox"]
        self._recipient_keys: dict[str, bytes] = {}

    def send(self, recipient_id: str, message: Mapping[str, Any],
             recipient_public_key: Optional[str] = None) -> Record:
        """Sends a message to a grantor that has connected this account."""
        validate_columns(self.definition, {"recipient_id": recipient_id}, "create")
        validate_payload(self.definition, dict(message))
        key = from_base64(recipient_public_key) if recipient_public_key else self._recipient_key(recipient_id)
        envelope = seal(dict(message), [key, self.client.keyring.public_key])
        body = {
            "recipient_id": recipient_id,
            "payload": envelope.payload,
            "metadata": {"schema_version": SCHEMA_VERSION, _GRANTOR_SLOT: envelope.wrapped_deks[0],
                         _PERMITTED_SLOT: envelope.wrapped_deks[1]},
        }
        try:
            return self.client.transport.request("POST", "/inbox", body=body)["data"]
        except ApiError as err:
            if err.code == "PR001":
                self._recipient_keys.pop(recipient_id, None)
            raise

    def poll(self, limit: int = DEFAULT_PAGE_SIZE) -> list[Record]:
        """Claims pending received messages, marking them as processing."""
        return self.list(box="received", status="pending", limit=limit).data

    def list(self, box: str = "received", status: Optional[str] = None,
             filters: Optional[Mapping[str, Optional[str]]] = None, limit: Optional[int] = None,
             cursor: Optional[str] = None) -> Page[Record]:
        """Lists messages. Listing received pending messages claims them."""
        query = _page_query(filters, limit, cursor)
        query["box"] = box
        if status:
            query["status"] = status
        res = self.client.transport.request("GET", "/inbox", query=query)
        return Page([self._decrypt(r) for r in res["data"]], res["next_cursor"])

    def set_status(self, target: Union[str, Mapping[str, Any]], status: str,
                   if_match: Optional[str] = None) -> Record:
        """Records the recipient's decision on a message."""
        if status not in INBOX_STATUSES:
            raise ValidationError([f"status: must be one of: {', '.join(INBOX_STATUSES)}"])
        message_id = target if isinstance(target, str) else target["id"]
        if_match = if_match or (None if isinstance(target, str) else target.get("updated_at"))
        return self.client.transport.request("PATCH", f"/inbox/{message_id}", body={"status": status},
                                             headers=_if_match(if_match))["data"]

    def process(self, handler: Callable[[Record], Optional[str]], limit: int = DEFAULT_PAGE_SIZE) -> int:
        """Claims pending messages and applies the handler to each, recording
        its decision ("approved" or "rejected"). Invalid messages are rejected
        without reaching the handler. Messages whose handler returns None stay
        in processing and return to pending when the claim expires."""
        messages = self.poll(limit)
        for message in messages:
            if message.get("invalid") or message.get("payload") is None:
                self.set_status(message, "rejected")
                continue
            decision = handler(message)
            if decision:
                self.set_status(message, decision)
        return len(messages)

    def _recipient_key(self, recipient_id: str) -> bytes:
        if recipient_id in self._recipient_keys:
            return self._recipient_keys[recipient_id]
        res = self.client.transport.request("GET", "/connected_accounts", query={
            "grantor_id": recipient_id, "permitted_id": self.client.account_id(),
            "fields": "grantor_public_key", "limit": 1})
        if not res["data"]:
            raise ApiError(403, [{"field": "recipient_id", "code": "PR001",
                                  "message": "recipient has not connected this account"}])
        key = from_base64(res["data"][0]["grantor_public_key"])
        self._recipient_keys[recipient_id] = key
        return key

    def _decrypt(self, row: Mapping[str, Any]) -> Record:
        slot = _GRANTOR_SLOT if row.get("recipient_id") == self.client.account_id() else _PERMITTED_SLOT
        return _open_untrusted(self.definition, row, slot, self.client.keyring.private_keys())


# ---------------------------------------------------------------------------
# Client
# ---------------------------------------------------------------------------

KeyringCallback = Callable[[dict[str, Any]], None]


class Client:
    """Entry point: account management plus one collection per table."""

    def __init__(self, keyring: Keyring, base_url: str = DEFAULT_BASE_URL, max_retries: int = DEFAULT_MAX_RETRIES,
                 on_keyring_change: Optional[KeyringCallback] = None) -> None:
        self._keyring = keyring
        self._on_keyring_change = on_keyring_change
        self._account_id: Optional[str] = None
        self.transport = Transport(base_url, lambda: self._keyring.auth_key_hex, max_retries)
        self.profiles = Collection(self, "profiles")
        self.contacts = Collection(self, "contacts")
        self.journal = Collection(self, "journal")
        self.stays = Collection(self, "stays")
        self.expenses = Collection(self, "expenses")
        self.maintenance = Collection(self, "maintenance")
        self.predictions = Collection(self, "predictions")
        self.resources = Collection(self, "resources")
        self.connections = ConnectedAccounts(self)
        self.inbox = Inbox(self)

    @classmethod
    def register(cls, keyring: Optional[Keyring] = None, base_url: str = DEFAULT_BASE_URL,
                 max_retries: int = DEFAULT_MAX_RETRIES,
                 on_keyring_change: Optional[KeyringCallback] = None) -> tuple["Client", Record]:
        """Registers a new account. A keyring is generated unless supplied; its
        state is passed to on_keyring_change and must be stored securely."""
        keyring = keyring or Keyring.generate()
        if on_keyring_change:
            on_keyring_change(keyring.to_state())
        client = cls(keyring, base_url, max_retries, on_keyring_change)
        account = client.transport.request("POST", "/accounts", auth=False, body={
            "auth_key": keyring.auth_key_hex, "public_key": keyring.public_key_base64})["data"]
        client._account_id = account["id"]
        return client, account

    @classmethod
    def from_state(cls, state: Mapping[str, Any], **kwargs: Any) -> "Client":
        return cls(Keyring.from_state(dict(state)), **kwargs)

    @property
    def keyring(self) -> Keyring:
        return self._keyring

    def collection(self, table: str) -> Collection:
        if table not in RECORD_TABLES:
            raise ValueError(f"unknown table {table!r}")
        return getattr(self, table)

    def account(self) -> Record:
        """Account details, including balance (micro-credits) and deposit tag."""
        account = self.transport.request("GET", "/accounts/me")["data"]
        self._account_id = account["id"]
        return account

    def account_id(self) -> str:
        if self._account_id is None:
            self.account()
        assert self._account_id is not None
        return self._account_id

    def rotate_auth_key(self) -> dict[str, Any]:
        """Replaces the authentication key with the next version."""
        nxt = self._keyring.with_auth_version(self._keyring.auth_version + 1)
        self.transport.request("PUT", "/accounts/me/auth-key", body={"auth_key": nxt.auth_key_hex})
        self._keyring = nxt
        self._notify()
        return nxt.to_state()

    def rotate_encryption_key(self) -> dict[str, Any]:
        """Replaces the encryption key pair with the next version: re-wraps every
        record's DEK, publishes the new public key, and re-issues the grants
        the server revokes when the key changes."""
        nxt = self._keyring.with_encryption_version(self._keyring.encryption_version + 1)
        grants = list(self.connections.iterate({"grantor_id": self.account_id()}))

        self._keyring = nxt
        self._notify()
        for table in RECORD_TABLES:
            self.collection(table).rewrap_all()
        self.transport.request("PUT", "/accounts/me/public-key", body={"public_key": nxt.public_key_base64})

        for grant in grants:
            self.connections.connect(grant["permitted_id"], grant["permitted_public_key"], grant["payload"],
                                     expiry=grant.get("expiry"))
        return nxt.to_state()

    def delete_account(self) -> None:
        """Permanently deletes the account and all of its data."""
        self.transport.request("DELETE", "/accounts/me")

    def _notify(self) -> None:
        if self._on_keyring_change:
            self._on_keyring_change(self._keyring.to_state())
