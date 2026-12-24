/**
 * API client, payload schemas and encrypted collections.
 *
 * Each class is self-contained so its methods can be exposed directly as
 * tools (for example by a local MCP server) without changes to SDK logic.
 */
import { Keyring, fromBase64, open, rewrap, seal, unwrapDek, utf8Encode, } from "./crypto.js";
export * from "./crypto.js";
// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
export const DEFAULT_BASE_URL = "https://api.ntsh.fyi";
export const API_PREFIX = "/v1";
export const SCHEMA_VERSION = 1;
export const MAX_ENVELOPE_CHARS = 64 * 1024;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 250;
export const MAX_BATCH_SIZE = 250;
export const MAX_TAGS = 5;
const DEFAULT_MAX_RETRIES = 5;
const REQUEST_TIMEOUT_MS = 60_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 30_000;
const NULL_FILTER = "null";
export const RECORD_TABLES = ["profiles", "contacts", "journal", "stays", "expenses", "maintenance", "predictions", "resources"];
export const INBOX_STATUSES = ["pending", "processing", "approved", "rejected"];
export const RELATIONSHIPS = [
    "romantic_partner_spouse", "friend", "relative_family", "colleague", "acquaintance",
    "mentor_coach_instructor", "superior", "subordinate", "client", "disciple", "student_mentee",
    "vendor_service_provider", "leech", "hostile", "none",
];
export const MARRIAGE_STATUSES = ["married", "divorced", "widowed", "separated", "dating", "single", "unknown"];
export const LEARNING_ATTITUDES = ["engaged", "unmotivated", "unfocused", "uninterested", "disruptive", "defiant"];
export const APTITUDES = ["prodigy", "capable", "struggling", "incapable"];
export const STAY_TYPES = ["trip", "relocation"];
export const STAY_PURPOSES = ["tourism", "work", "study", "transit", "medical", "other"];
export const CONTACT_LABELS = ["personal", "professional", "other"];
export const PROFILE_CONTACT_TYPES = ["email", "phone", "address", "social"];
export const CONTACT_CONTACT_TYPES = ["email", "phone", "address", "social", "website"];
export const MAINTENANCE_TYPES = ["servicing", "repair", "inspection", "replacement", "upgrade"];
/** Maintenance categories by system; a record stores only the category. */
export const MAINTENANCE_CATEGORY_GROUPS = {
    water: [
        "water_filtration", "water_disinfection", "water_conditioning", "water_heating", "water_cooling",
        "storage_and_reservoirs", "pumps", "wells_and_boreholes", "supply_pipes", "drains_and_waste_pipes", "terminal_fixtures",
    ],
    air: [
        "air_heating", "air_cooling", "ventilation_and_air_exchange", "air_filtration", "dehumidification",
        "humidification", "ducts_and_vents", "climate_controller_devices",
    ],
    power: [
        "power_generation", "power_storage", "power_distribution", "fuel_storage", "fuel_distribution",
        "outlets_and_switches", "lighting",
    ],
    structure_interiors: ["ceilings", "interior_walls", "interior_floors", "doors"],
    structure_exteriors: ["roof_and_gutters", "exterior_walls", "windows", "foundation"],
    outdoors: [
        "trees_and_hedges", "lawn_and_garden", "walkways_and_driveways", "septic_systems", "water_features",
        "outdoor_living_surfaces", "fencing", "gates",
    ],
    fire_and_safety: ["fire_and_safety_systems"],
    other: ["other"],
};
export const MAINTENANCE_CATEGORIES = Object.values(MAINTENANCE_CATEGORY_GROUPS).flat();
export const PREDICTION_OUTCOMES = ["confirmed", "inconclusive", "refuted"];
const str = { kind: "string" };
const bool = { kind: "boolean" };
const date = { kind: "date" };
const time = { kind: "time" };
const timestamp = { kind: "timestamp" };
const jsonObject = { kind: "json_object" };
const int = (min) => ({ kind: "integer", min });
const pattern = (re, description) => ({ kind: "pattern", pattern: re, description });
const oneOf = (values) => ({ kind: "enum", values });
const listOf = (items, opts = {}) => ({ kind: "array", items, ...opts });
const multiSelect = (values) => listOf(oneOf(values), { unique: true });
const object = (fields, check) => ({ kind: "object", fields, check });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const E164_RE = /^\+[1-9]\d{1,14}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PUBLIC_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const ALPHA3_RE = /^[A-Z]{3}$/;
function isDate(value) {
    // Year 0000 does not exist in Python or Postgres.
    if (typeof value !== "string" || !DATE_RE.test(value) || value.startsWith("0000"))
        return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}
function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function checkContactValue(method) {
    const { type, value } = method;
    if (typeof value !== "string")
        return undefined;
    if (type === "phone" && !E164_RE.test(value))
        return "phone numbers must be in E.164 format";
    if (type === "email" && !EMAIL_RE.test(value))
        return "invalid email address";
    return undefined;
}
function checkDescribed({ description }) {
    const blank = description === undefined || description === null || (typeof description === "string" && /^[ \t\r\n]*$/.test(description));
    return blank ? "description is required" : undefined;
}
const attachment = object({ url: str, caption: str });
const contactMethod = (types) => object({ type: oneOf(types), label: oneOf(CONTACT_LABELS), value: str, primary: bool }, checkContactValue);
const unlabelledContactMethod = object({ type: oneOf(CONTACT_CONTACT_TYPES), value: str, primary: bool }, checkContactValue);
const gift = object({ date, reason: str, gift: str });
const profileRef = { kind: "uuid", nullable: true };
/** Payload schemas and client-writable unencrypted columns per table. */
export const TABLES = {
    profiles: {
        payload: object({
            first_name: str,
            last_name: str,
            birthday: date,
            dossier: object({
                allergies: listOf(str),
                vaccinations: listOf(object({ date, vaccinations: listOf(str), attachments: listOf(attachment) })),
                diagnoses: listOf(object({ date, diagnosis: listOf(str), medications: listOf(str) })),
                other: str,
                attachments: listOf(object({ url: str, caption: str, expiry: date })),
                contact_methods: listOf(contactMethod(PROFILE_CONTACT_TYPES)),
            }),
        }),
        columns: {},
    },
    contacts: {
        payload: object({
            first_name: str,
            last_name: str,
            organization: str,
            birthday: date,
            relationship: multiSelect(RELATIONSHIPS),
            marriage_status: oneOf(MARRIAGE_STATUSES),
            dossier: object({ gifts_given: listOf(gift), gifts_received: listOf(gift), other: str }),
            contact_methods: listOf(contactMethod(CONTACT_CONTACT_TYPES)),
        }),
        columns: { profile_id: profileRef },
    },
    journal: {
        payload: object({
            communications: listOf(object({ persons: listOf(str), summary: str })),
            attachments: listOf(attachment),
            meals: listOf(object({ time, meal: listOf(str), ate_well: bool })),
            sleep: listOf(object({ start: time, stop: time })),
            learning: object({
                lessons: listOf(object({
                    subject: str,
                    lesson_plan: str,
                    attitude: oneOf(LEARNING_ATTITUDES),
                    aptitude: oneOf(APTITUDES),
                    notes: str,
                })),
            }),
            grades: listOf(object({ date, subject: str, exam: str, grade: str, notes: str })),
            symptoms: listOf(str),
            other: str,
            history: listOf(object({ version: int(1), timestamp, new: str, old: listOf(jsonObject) })),
        }),
        columns: { profile_id: profileRef, date: { kind: "date", required: true } },
    },
    stays: {
        payload: object({
            type: oneOf(STAY_TYPES),
            purpose: oneOf(STAY_PURPOSES),
            country: pattern(ALPHA3_RE, "an ISO 3166-1 alpha-3 country code"),
            city: str,
            residence: str,
            persons: listOf(str),
            attachments: listOf(attachment),
            other: str,
        }),
        columns: { arrival_date: { kind: "date", required: true }, departure_date: { kind: "date", nullable: true } },
    },
    expenses: {
        payload: object({
            amount: int(),
            currency: pattern(ALPHA3_RE, "an ISO 4217 currency code"),
            merchant: str,
            category: str,
            tags: listOf(str, { maxItems: MAX_TAGS }),
            payment_method: str,
            notes: str,
            attachments: listOf(attachment),
        }),
        columns: { profile_id: profileRef, date: { kind: "date", required: true } },
    },
    maintenance: {
        payload: object({
            address: str,
            type: multiSelect(MAINTENANCE_TYPES),
            category: oneOf(MAINTENANCE_CATEGORIES),
            next_date: date,
            service_provider: object({ name: str, contact_methods: listOf(unlabelledContactMethod) }),
            notes: str,
            attachments: listOf(attachment),
        }),
        columns: { date: { kind: "date", required: true } },
    },
    predictions: {
        payload: object({
            prediction: str,
            reasoning: str,
            confidence: str,
            notes: str,
        }),
        columns: {
            profile_id: profileRef,
            resolution_date: { kind: "date", required: true },
            outcome: { kind: "enum", values: PREDICTION_OUTCOMES, nullable: true },
        },
    },
    resources: {
        payload: object({ resource: str, description: str, expiry: date }, checkDescribed),
        columns: {},
    },
    connected_accounts: {
        payload: object({ profiles: listOf(str), tables: multiSelect(RECORD_TABLES) }),
        columns: {
            permitted_id: { kind: "uuid", required: true, createOnly: true },
            permitted_public_key: { kind: "public_key", required: true, createOnly: true },
            expiry: { kind: "date", nullable: true },
        },
    },
    inbox: {
        payload: object({ profile: str, message: str }),
        columns: { recipient_id: { kind: "uuid", required: true, createOnly: true } },
    },
};
/** Thrown when input fails local validation; nothing is sent. */
export class ValidationError extends Error {
    problems;
    constructor(problems) {
        super(problems.join("; "));
        this.problems = problems;
        this.name = "ValidationError";
    }
}
/**
 * Validates a value against a field definition, returning any problems. With
 * allowUnknown, fields the definition does not name are ignored, so records
 * written by a newer schema version remain readable.
 */
export function validate(field, value, path = "payload", allowUnknown = false) {
    const problems = [];
    const fail = (message) => problems.push(`${path}: ${message}`);
    switch (field.kind) {
        case "string":
            if (typeof value !== "string")
                fail("must be a string");
            break;
        case "integer":
            if (typeof value !== "number" || !Number.isSafeInteger(value))
                fail("must be an integer");
            else if (field.min !== undefined && value < field.min)
                fail(`must be at least ${field.min}`);
            break;
        case "boolean":
            if (typeof value !== "boolean")
                fail("must be a boolean");
            break;
        case "date":
            if (!isDate(value))
                fail("must be a date in YYYY-MM-DD format");
            break;
        case "time":
            if (typeof value !== "string" || !TIME_RE.test(value))
                fail("must be a 24-hour time (HH:MM)");
            break;
        case "timestamp":
            // Date.parse accepts days a month does not have, such as February 30.
            if (typeof value !== "string" || !TIMESTAMP_RE.test(value) || !isDate(value.slice(0, 10)))
                fail("must be a UTC timestamp (YYYY-MM-DDTHH:MM:SSZ)");
            break;
        case "pattern":
            if (typeof value !== "string" || !field.pattern.test(value))
                fail(`must be ${field.description}`);
            break;
        case "enum":
            if (typeof value !== "string" || !field.values.includes(value))
                fail(`must be one of: ${field.values.join(", ")}`);
            break;
        case "array":
            if (!Array.isArray(value)) {
                fail("must be an array");
                break;
            }
            if (field.maxItems !== undefined && value.length > field.maxItems)
                fail(`must have at most ${field.maxItems} items`);
            if (field.unique && new Set(value).size !== value.length)
                fail("must not contain duplicates");
            value.forEach((item, i) => problems.push(...validate(field.items, item, `${path}[${i}]`, allowUnknown)));
            break;
        case "object": {
            if (!isPlainObject(value)) {
                fail("must be an object");
                break;
            }
            for (const [key, item] of Object.entries(value)) {
                const child = field.fields[key];
                if (!child) {
                    if (!allowUnknown)
                        problems.push(`${path}.${key}: unknown field`);
                }
                else if (item !== undefined && item !== null)
                    problems.push(...validate(child, item, `${path}.${key}`, allowUnknown));
            }
            const message = field.check?.(value);
            if (message)
                fail(message);
            break;
        }
        case "json_object":
            if (!isPlainObject(value))
                fail("must be an object");
            break;
    }
    return problems;
}
/** Base64 length of the plaintext JSON, the measure for the envelope size limit. */
export function envelopeSize(payload) {
    return 4 * Math.ceil(utf8Encode(JSON.stringify(payload)).length / 3);
}
/** Validates a payload's structure and size, throwing ValidationError. */
export function validatePayload(definition, payload) {
    const problems = validate(definition.payload, payload);
    const size = envelopeSize(payload);
    if (size > MAX_ENVELOPE_CHARS)
        problems.push(`payload: encoded size ${size} exceeds ${MAX_ENVELOPE_CHARS} characters`);
    if (problems.length)
        throw new ValidationError(problems);
}
/** Validates unencrypted columns for a create or an update. */
export function validateColumns(definition, columns, mode) {
    const problems = [];
    for (const [name, value] of Object.entries(columns)) {
        const spec = definition.columns[name];
        if (!spec) {
            problems.push(`${name}: unknown or read-only column`);
            continue;
        }
        if (mode === "update" && spec.createOnly)
            problems.push(`${name}: cannot be changed after creation`);
        if (value === null) {
            if (!spec.nullable)
                problems.push(`${name}: must not be null`);
            continue;
        }
        if (spec.kind === "enum") {
            const values = spec.values ?? [];
            if (typeof value !== "string" || !values.includes(value))
                problems.push(`${name}: must be one of: ${values.join(", ")}`);
            continue;
        }
        // RegExp.test turns a list into text, so the type is checked first.
        const valid = typeof value === "string" &&
            (spec.kind === "uuid" ? UUID_RE.test(value) : spec.kind === "date" ? isDate(value) : PUBLIC_KEY_RE.test(value));
        if (!valid)
            problems.push(`${name}: must be a ${spec.kind === "public_key" ? "Base64 X25519 public key" : spec.kind}`);
    }
    if (mode === "create") {
        for (const [name, spec] of Object.entries(definition.columns)) {
            if (spec.required && columns[name] === undefined)
                problems.push(`${name}: is required`);
        }
    }
    if (problems.length)
        throw new ValidationError(problems);
}
export const JOURNAL_HISTORY_LIMIT = 15;
/**
 * Appends a journal history entry with the next version number and prunes
 * the oldest versions beyond the retention limit.
 */
export function appendHistory(entry, summary, old, limit = JOURNAL_HISTORY_LIMIT) {
    const history = [...(entry.history ?? [])];
    const version = history.reduce((max, h) => Math.max(max, h.version ?? 0), 0) + 1;
    history.push({ version, timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), new: summary, old });
    history.sort((a, b) => (a.version ?? 0) - (b.version ?? 0));
    return { ...entry, history: history.slice(Math.max(0, history.length - limit)) };
}
/** An error response from the API. */
export class ApiError extends Error {
    status;
    errors;
    constructor(status, errors) {
        super(errors.map((e) => `${e.code}${e.field ? ` (${e.field})` : ""}: ${e.message}`).join("; ") || `HTTP ${status}`);
        this.status = status;
        this.errors = errors;
        this.name = "ApiError";
    }
    get code() {
        return this.errors[0]?.code;
    }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Full-jitter exponential backoff. */
function backoff(attempt) {
    return Math.random() * Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
}
/** HTTP transport with authentication and retry on rate limiting. */
export class Transport {
    baseUrl;
    credential;
    fetchImpl;
    maxRetries;
    constructor(baseUrl, credential, fetchImpl = globalThis.fetch.bind(globalThis), maxRetries = DEFAULT_MAX_RETRIES) {
        this.baseUrl = baseUrl;
        this.credential = credential;
        this.fetchImpl = fetchImpl;
        this.maxRetries = maxRetries;
    }
    async request(method, path, options = {}) {
        const url = new URL(this.baseUrl.replace(/\/+$/, "") + API_PREFIX + path);
        for (const [key, value] of Object.entries(options.query ?? {})) {
            if (value !== undefined)
                url.searchParams.set(key, value === null ? NULL_FILTER : String(value));
        }
        const headers = { Accept: "application/json", ...options.headers };
        const body = options.body === undefined ? undefined : JSON.stringify(options.body);
        if (body !== undefined)
            headers["Content-Type"] = "application/json";
        const key = options.auth === false ? undefined : this.credential();
        if (key)
            headers.Authorization = `Bearer ${key}`;
        for (let attempt = 0;; attempt++) {
            let res;
            let text = "";
            try {
                res = await this.fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
                text = await res.text();
            }
            catch (err) {
                if (method === "GET" && attempt < this.maxRetries) {
                    await sleep(backoff(attempt));
                    continue;
                }
                throw err;
            }
            // 429, and 503 with Retry-After, mean the request was refused before it was
            // processed, so retrying cannot apply it twice.
            const refused = res.status === 429 || (res.status === 503 && res.headers.has("Retry-After"));
            if (refused && attempt < this.maxRetries) {
                const retryAfterMs = (Number(res.headers.get("Retry-After")) || 0) * 1000;
                await sleep(Math.max(retryAfterMs, backoff(attempt)));
                continue;
            }
            let data;
            try {
                data = text ? JSON.parse(text) : undefined;
            }
            catch {
                data = undefined;
            }
            if (!res.ok) {
                const errors = data?.errors;
                throw new ApiError(res.status, Array.isArray(errors) ? errors : []);
            }
            return { status: res.status, data: data };
        }
    }
}
function pageQuery(options) {
    return {
        ...options.filters,
        limit: options.limit === undefined ? undefined : Math.min(options.limit, MAX_PAGE_SIZE),
        cursor: options.cursor ?? undefined,
    };
}
function chunks(items, size) {
    const out = [];
    for (let i = 0; i < items.length; i += size)
        out.push(items.slice(i, i + size));
    return out;
}
const KEY_SLOT = "encrypted_dek";
const GRANTOR_SLOT = "grantor_encrypted_dek";
const PERMITTED_SLOT = "permitted_encrypted_dek";
/**
 * Encrypted CRUD for one table. Payloads are validated, sealed under a
 * fresh DEK per write and decrypted transparently on read.
 */
export class Collection {
    client;
    table;
    definition;
    /** Whether sealing needs the stored record's columns (re-fetched if absent). */
    sealNeedsRecord = false;
    constructor(client, table) {
        this.client = client;
        this.table = table;
        this.definition = TABLES[table];
    }
    /** Lists one page of records. */
    async list(options = {}) {
        const { data } = await this.client.transport.request("GET", `/${this.table}`, { query: pageQuery(options) });
        return { data: await Promise.all(data.data.map((r) => this.decrypt(r))), nextCursor: data.next_cursor };
    }
    /** Iterates over all matching records, following cursors. */
    async *iterate(options = {}) {
        let cursor = options.cursor ?? null;
        do {
            const page = await this.list({ ...options, cursor });
            yield* page.data;
            cursor = page.nextCursor;
        } while (cursor);
    }
    async get(id) {
        const { data } = await this.client.transport.request("GET", `/${this.table}/${id}`);
        return this.decrypt(data.data);
    }
    async create(payload, columns = {}) {
        return (await this.createMany([{ payload, columns }]))[0];
    }
    /** Creates records in atomic batches. */
    async createMany(items) {
        const records = await Promise.all(items.map(async ({ payload, columns = {} }) => {
            validateColumns(this.definition, columns, "create");
            return { ...columns, ...(await this.prepare(payload, columns)) };
        }));
        const out = [];
        for (const batch of chunks(records, MAX_BATCH_SIZE)) {
            const { data } = await this.client.transport.request("POST", `/${this.table}`, { body: { records: batch } });
            out.push(...data.data);
        }
        return out;
    }
    /**
     * Updates one record. Passing the stored record (or ifMatch) makes the
     * update conditional on it being unchanged on the server.
     */
    async update(target, changes, options = {}) {
        const columns = changes.columns ?? {};
        validateColumns(this.definition, columns, "update");
        let record = typeof target === "string" ? undefined : target;
        if (changes.payload !== undefined && this.sealNeedsRecord && !record)
            record = await this.get(target);
        const id = typeof target === "string" ? target : target.id;
        const ifMatch = options.ifMatch ?? record?.updated_at;
        const body = { ...columns };
        if (changes.payload !== undefined) {
            Object.assign(body, await this.prepare(changes.payload, { ...stringColumns(record), ...columns }));
        }
        const { data } = await this.client.transport.request("PATCH", `/${this.table}/${id}`, {
            body,
            headers: ifMatch ? { "If-Match": `"${ifMatch}"` } : undefined,
        });
        return data.data;
    }
    /** Read-modify-write guarded by the record's updated_at timestamp. */
    async modify(id, change) {
        const record = await this.get(id);
        const payload = await change(structuredClone(record.payload), record);
        return this.update(record, { payload });
    }
    /** Deletes records by ID. */
    async delete(ids) {
        const list = typeof ids === "string" ? [ids] : ids;
        const out = [];
        if (list.length === 1) {
            const { data } = await this.client.transport.request("DELETE", `/${this.table}/${list[0]}`);
            return data.data.map((r) => r.id);
        }
        for (const batch of chunks(list, MAX_BATCH_SIZE)) {
            const { data } = await this.client.transport.request("DELETE", `/${this.table}`, { body: { ids: batch } });
            out.push(...data.data.map((r) => r.id));
        }
        return out;
    }
    /**
     * Re-wraps this account's DEKs for the current public key. Records already
     * wrapped for it are skipped. Returns the number of records updated.
     */
    async rewrapAll() {
        const keyring = this.client.keyring;
        const privateKeys = await keyring.privateKeys();
        let cursor = null;
        let updated = 0;
        do {
            const response = await this.client.transport.request("GET", `/${this.table}`, {
                query: { fields: "metadata", limit: MAX_PAGE_SIZE, cursor: cursor ?? undefined },
            });
            const data = response.data;
            const updates = [];
            for (const row of data.data) {
                const slot = await this.ownSlot(row);
                const wrapped = String(row.metadata[slot]);
                try {
                    (await unwrapDek(fromBase64(wrapped), keyring.encryption.privateKey)).fill(0);
                    continue;
                }
                catch {
                    // Wrapped for an older key version.
                }
                updates.push({
                    id: row.id,
                    updated_at: row.updated_at,
                    metadata: { [slot]: await rewrap(wrapped, privateKeys, keyring.publicKey) },
                });
            }
            if (updates.length) {
                await this.client.transport.request("POST", `/${this.table}`, { body: { records: updates } });
                updated += updates.length;
            }
            cursor = data.next_cursor;
        } while (cursor);
        return updated;
    }
    /** Recipients of the DEK, keyed by metadata slot. */
    async recipients(_columns) {
        return { [KEY_SLOT]: this.client.keyring.publicKey };
    }
    /** The metadata slot holding this account's wrapped DEK. */
    async ownSlot(_row) {
        return KEY_SLOT;
    }
    async prepare(payload, columns) {
        validatePayload(this.definition, payload);
        const recipients = await this.recipients(columns);
        const slots = Object.keys(recipients);
        const envelope = await seal(payload, slots.map((s) => recipients[s]));
        const metadata = { schema_version: SCHEMA_VERSION };
        slots.forEach((slot, i) => (metadata[slot] = envelope.wrappedDeks[i]));
        return { payload: envelope.payload, metadata };
    }
    async decrypt(row) {
        const { payload, metadata, ...columns } = row;
        const slot = await this.ownSlot(row);
        const value = await open(payload, String(metadata[slot]), await this.client.keyring.privateKeys());
        return { ...columns, payload: value, metadata: { schema_version: Number(metadata.schema_version) } };
    }
}
/**
 * Opens an envelope written by another account. Failures are reported rather
 * than thrown, so one hostile record cannot block the records around it.
 */
async function openUntrusted(definition, payload, wrappedDek, privateKeys) {
    let value;
    try {
        value = await open(String(payload), String(wrappedDek), privateKeys);
    }
    catch {
        return { value: null, invalid: "payload cannot be decrypted" };
    }
    if (validate(definition.payload, value, "payload", true).length)
        return { value: null, invalid: "payload does not match the schema" };
    return { value: value };
}
function untrustedRecord(row, opened) {
    const { payload: _payload, metadata, ...columns } = row;
    return {
        ...columns,
        payload: opened.value,
        metadata: { schema_version: Number(metadata?.schema_version) },
        ...(opened.invalid ? { invalid: opened.invalid } : {}),
    };
}
function stringColumns(record) {
    const out = {};
    for (const [key, value] of Object.entries(record ?? {})) {
        if (typeof value === "string" || value === null)
            out[key] = value;
    }
    return out;
}
/**
 * Grants that let other accounts send inbox messages to this account.
 * Payloads are readable by both the grantor and the permitted account.
 */
export class ConnectedAccounts extends Collection {
    sealNeedsRecord = true;
    constructor(client) {
        super(client, "connected_accounts");
    }
    /** Grants a permitted account the right to send messages to this account. */
    async connect(permittedId, permittedPublicKey, permissions, options = {}) {
        const columns = { permitted_id: permittedId, permitted_public_key: permittedPublicKey };
        if (options.expiry !== undefined)
            columns.expiry = options.expiry;
        return this.create(permissions, columns);
    }
    /** Revokes a grant this account issued. */
    async disconnect(id) {
        await this.delete(id);
    }
    /** Grants this account has issued. */
    async issued(options = {}) {
        return this.list({ ...options, filters: { ...options.filters, grantor_id: await this.client.accountId() } });
    }
    /** Grants other accounts have issued to this account. */
    async received(options = {}) {
        return this.list({ ...options, filters: { ...options.filters, permitted_id: await this.client.accountId() } });
    }
    async recipients(columns) {
        const permittedKey = columns.permitted_public_key;
        if (!permittedKey)
            throw new ValidationError(["permitted_public_key: is required to seal the payload"]);
        return { [GRANTOR_SLOT]: this.client.keyring.publicKey, [PERMITTED_SLOT]: fromBase64(permittedKey) };
    }
    async ownSlot(row) {
        return row.grantor_id === (await this.client.accountId()) ? GRANTOR_SLOT : PERMITTED_SLOT;
    }
    /** Grants issued by other accounts are untrusted input. */
    async decrypt(row) {
        if (row.grantor_id === (await this.client.accountId()))
            return super.decrypt(row);
        const keys = await this.client.keyring.privateKeys();
        const opened = await openUntrusted(this.definition, row.payload, row.metadata?.[PERMITTED_SLOT], keys);
        return untrustedRecord(row, opened);
    }
}
/**
 * Messages between connected accounts. Permitted accounts send; grantors
 * poll, decide, and record the outcome as the message status.
 */
export class Inbox {
    client;
    definition = TABLES.inbox;
    recipientKeys = new Map();
    constructor(client) {
        this.client = client;
    }
    /** Sends a message to a grantor that has connected this account. */
    async send(recipientId, message, options = {}) {
        validateColumns(this.definition, { recipient_id: recipientId }, "create");
        validatePayload(this.definition, message);
        const recipientKey = options.recipientPublicKey
            ? fromBase64(options.recipientPublicKey)
            : await this.recipientKey(recipientId);
        const envelope = await seal(message, [recipientKey, this.client.keyring.publicKey]);
        try {
            const { data } = await this.client.transport.request("POST", "/inbox", {
                body: {
                    recipient_id: recipientId,
                    payload: envelope.payload,
                    metadata: {
                        schema_version: SCHEMA_VERSION,
                        [GRANTOR_SLOT]: envelope.wrappedDeks[0],
                        [PERMITTED_SLOT]: envelope.wrappedDeks[1],
                    },
                },
            });
            return data.data;
        }
        catch (err) {
            if (err instanceof ApiError && err.code === "PR001")
                this.recipientKeys.delete(recipientId);
            throw err;
        }
    }
    /** Claims pending received messages, marking them as processing. */
    async poll(limit = DEFAULT_PAGE_SIZE) {
        return (await this.list({ box: "received", status: "pending", limit })).data;
    }
    /** Lists messages. Listing received pending messages claims them. */
    async list(options = {}) {
        const { data } = await this.client.transport.request("GET", "/inbox", { query: { ...pageQuery(options), box: options.box, status: options.status } });
        return { data: await Promise.all(data.data.map((r) => this.decrypt(r))), nextCursor: data.next_cursor };
    }
    /** Records the recipient's decision on a message. */
    async setStatus(target, status, options = {}) {
        const id = typeof target === "string" ? target : target.id;
        const ifMatch = options.ifMatch ?? (typeof target === "string" ? undefined : target.updated_at);
        const { data } = await this.client.transport.request("PATCH", `/inbox/${id}`, {
            body: { status },
            headers: ifMatch ? { "If-Match": `"${ifMatch}"` } : undefined,
        });
        return data.data;
    }
    /**
     * Claims pending messages and applies the handler to each, recording its
     * decision. Invalid messages are rejected without reaching the handler.
     * Messages whose handler returns nothing stay in processing and return to
     * pending when the claim expires.
     */
    async process(handler, limit = DEFAULT_PAGE_SIZE) {
        const messages = await this.poll(limit);
        for (const message of messages) {
            if (message.invalid || message.payload === null) {
                await this.setStatus(message, "rejected");
                continue;
            }
            const decision = await handler(message);
            if (decision)
                await this.setStatus(message, decision);
        }
        return messages.length;
    }
    async recipientKey(recipientId) {
        const cached = this.recipientKeys.get(recipientId);
        if (cached)
            return cached;
        const { data } = await this.client.transport.request("GET", "/connected_accounts", {
            query: {
                grantor_id: recipientId,
                permitted_id: await this.client.accountId(),
                fields: "grantor_public_key",
                limit: 1,
            },
        });
        const key = data.data[0]?.grantor_public_key;
        if (!key)
            throw new ApiError(403, [{ field: "recipient_id", code: "PR001", message: "recipient has not connected this account" }]);
        const decoded = fromBase64(key);
        this.recipientKeys.set(recipientId, decoded);
        return decoded;
    }
    async decrypt(row) {
        const slot = row.recipient_id === (await this.client.accountId()) ? GRANTOR_SLOT : PERMITTED_SLOT;
        const keys = await this.client.keyring.privateKeys();
        const opened = await openUntrusted(this.definition, row.payload, row.metadata?.[slot], keys);
        return untrustedRecord(row, opened);
    }
}
// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------
/** Entry point: account management plus one collection per table. */
export class Client {
    options;
    transport;
    profiles;
    contacts;
    journal;
    stays;
    expenses;
    maintenance;
    predictions;
    resources;
    connections;
    inbox;
    currentKeyring;
    accountIdPromise;
    constructor(keyring, options = {}) {
        this.options = options;
        this.currentKeyring = keyring;
        this.transport = new Transport(options.baseUrl ?? DEFAULT_BASE_URL, () => this.currentKeyring.authKeyHex, options.fetch, options.maxRetries);
        this.profiles = new Collection(this, "profiles");
        this.contacts = new Collection(this, "contacts");
        this.journal = new Collection(this, "journal");
        this.stays = new Collection(this, "stays");
        this.expenses = new Collection(this, "expenses");
        this.maintenance = new Collection(this, "maintenance");
        this.predictions = new Collection(this, "predictions");
        this.resources = new Collection(this, "resources");
        this.connections = new ConnectedAccounts(this);
        this.inbox = new Inbox(this);
    }
    /**
     * Registers a new account. A keyring is generated unless supplied; its
     * state is passed to onKeyringChange and must be stored securely.
     */
    static async register(options = {}) {
        const keyring = options.keyring ?? (await Keyring.generate());
        await options.onKeyringChange?.(keyring.toState());
        const client = new Client(keyring, options);
        const { data } = await client.transport.request("POST", "/accounts", {
            auth: false,
            body: { auth_key: keyring.authKeyHex, public_key: keyring.publicKeyBase64 },
        });
        client.accountIdPromise = Promise.resolve(data.data.id);
        return { client, account: data.data };
    }
    static async fromState(state, options = {}) {
        return new Client(await Keyring.fromState(state), options);
    }
    get keyring() {
        return this.currentKeyring;
    }
    collection(table) {
        return this[table];
    }
    /** Account details, including balance (micro-credits) and deposit tag. */
    async account() {
        const { data } = await this.transport.request("GET", "/accounts/me");
        this.accountIdPromise ??= Promise.resolve(data.data.id);
        return data.data;
    }
    async accountId() {
        this.accountIdPromise ??= this.account().then((a) => a.id);
        try {
            return await this.accountIdPromise;
        }
        catch (err) {
            this.accountIdPromise = undefined;
            throw err;
        }
    }
    /** Replaces the authentication key with the next version. */
    async rotateAuthKey() {
        const next = await this.currentKeyring.withAuthVersion(this.currentKeyring.authVersion + 1);
        await this.transport.request("PUT", "/accounts/me/auth-key", { body: { auth_key: next.authKeyHex } });
        this.currentKeyring = next;
        await this.options.onKeyringChange?.(next.toState());
        return next.toState();
    }
    /**
     * Replaces the encryption key pair with the next version: re-wraps every
     * record's DEK, publishes the new public key, and re-issues the grants the
     * server revokes when the key changes.
     */
    async rotateEncryptionKey() {
        const next = await this.currentKeyring.withEncryptionVersion(this.currentKeyring.encryptionVersion + 1);
        const accountId = await this.accountId();
        const grants = [];
        for await (const grant of this.connections.iterate({ filters: { grantor_id: accountId } }))
            grants.push(grant);
        await this.options.onKeyringChange?.(next.toState());
        this.currentKeyring = next;
        for (const table of RECORD_TABLES)
            await this.collection(table).rewrapAll();
        await this.transport.request("PUT", "/accounts/me/public-key", { body: { public_key: next.publicKeyBase64 } });
        for (const grant of grants) {
            await this.connections.connect(String(grant.permitted_id), String(grant.permitted_public_key), grant.payload, {
                expiry: grant.expiry ?? null,
            });
        }
        return next.toState();
    }
    /** Permanently deletes the account and all of its data. */
    async deleteAccount() {
        await this.transport.request("DELETE", "/accounts/me");
    }
}
