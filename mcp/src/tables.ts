/**
 * Per-table settings and the JSON Schemas the tools publish, generated from
 * the SDK's table definitions so the two never drift apart.
 */

import {
  MAINTENANCE_CATEGORIES,
  MAINTENANCE_TYPES,
  PREDICTION_OUTCOMES,
  RELATIONSHIPS,
  STAY_TYPES,
  TABLES,
  type Field,
  type RecordTable,
} from "@ntsh.fyi/sdk";
import { fromMinorUnits, isEmpty, isObject, localToday, type Obj } from "./records.js";

/**
 * A search filter: query adds server-side column filters, so records that do
 * not match are never read; test checks each decrypted payload.
 */
export type Filter = {
  schema: Obj;
  query?: (value: unknown) => Record<string, string>;
  test?: (payload: Obj, value: unknown) => boolean;
};

export interface TableConfig {
  table: RecordTable;
  noun: string;
  plural: string;
  searchTool: string;
  writeTool: string;
  /** Column used for date ranges and newest-first ordering. */
  dateColumn?: "date" | "arrival_date" | "resolution_date";
  /** Client-writable date columns. */
  dateColumns: string[];
  /** Whether records can belong to a profile. */
  hasProfile: boolean;
  /** Date fields in the payload that should not lie in the future. */
  pastDates: string[];
  filters: Record<string, Filter>;
  /** One line describing a presented record. */
  label: (r: Obj) => string;
}

const text = (v: unknown) => (typeof v === "string" ? v : "");
const lower = (v: unknown) => text(v).toLowerCase();
const fullName = (r: Obj) => [text(r.first_name), text(r.last_name)].filter(Boolean).join(" ");
const join = (parts: unknown[]) => parts.map(text).filter(Boolean).join(" · ");
const profileName = (r: Obj) => (isObject(r.profile) ? text(r.profile.name) : "");
/** Expired resources are marked, never hidden. */
const isExpired = (r: Obj) => text(r.expiry) !== "" && text(r.expiry) < localToday();
const clip = (v: unknown, max = 80) => (text(v).length > max ? `${text(v).slice(0, max - 1)}…` : text(v));

export const JOURNAL_PARTS = ["communications", "meals", "sleep", "learning", "grades", "symptoms", "attachments", "other"] as const;
export const EXPENSE_GAPS = ["receipt", "category", "merchant"] as const;

export const CONFIGS: TableConfig[] = [
  {
    table: "profiles",
    noun: "profile",
    plural: "profiles",
    searchTool: "search_profiles",
    writeTool: "write_profile",
    dateColumns: [],
    hasProfile: false,
    pastDates: ["birthday"],
    filters: {},
    label: (r) => join([fullName(r) || "(no name)", r.birthday ? `born ${text(r.birthday)}` : ""]),
  },
  {
    table: "contacts",
    noun: "contact",
    plural: "contacts",
    searchTool: "search_contacts",
    writeTool: "write_contact",
    dateColumns: [],
    hasProfile: true,
    pastDates: ["birthday"],
    filters: {
      relationship: {
        schema: { type: "string", enum: [...RELATIONSHIPS], description: "Only contacts with this relationship." },
        test: (p, v) => Array.isArray(p.relationship) && p.relationship.includes(v),
      },
    },
    label: (r) =>
      join([fullName(r) || text(r.organization) || "(no name)", Array.isArray(r.relationship) ? r.relationship.join(", ") : ""]),
  },
  {
    table: "journal",
    noun: "journal entry",
    plural: "journal entries",
    searchTool: "search_journal",
    writeTool: "write_journal_entry",
    dateColumn: "date",
    dateColumns: ["date"],
    hasProfile: true,
    pastDates: ["date"],
    filters: {
      has: {
        schema: { type: "string", enum: [...JOURNAL_PARTS], description: "Only entries that contain this kind of information." },
        test: (p, v) => !isEmpty(p[String(v)]),
      },
    },
    label: (r) => join([r.date, profileName(r), JOURNAL_PARTS.filter((k) => !isEmpty(r[k])).join(", ")]),
  },
  {
    table: "stays",
    noun: "stay",
    plural: "stays",
    searchTool: "search_stays",
    writeTool: "write_stay",
    dateColumn: "arrival_date",
    dateColumns: ["arrival_date", "departure_date"],
    hasProfile: false,
    pastDates: [],
    filters: {
      type: {
        schema: { type: "string", enum: [...STAY_TYPES], description: "Only trips or only relocations." },
        test: (p, v) => p.type === v,
      },
      country: {
        schema: { type: "string", description: "Only stays in this country (ISO 3166-1 alpha-3 code, e.g. JPN)." },
        test: (p, v) => lower(p.country) === lower(v),
      },
    },
    label: (r) =>
      join([`${text(r.arrival_date)} → ${text(r.departure_date) || "…"}`, [text(r.city), text(r.country)].filter(Boolean).join(", "), r.type]),
  },
  {
    table: "expenses",
    noun: "expense",
    plural: "expenses",
    searchTool: "search_expenses",
    writeTool: "write_expense",
    dateColumn: "date",
    dateColumns: ["date"],
    hasProfile: true,
    pastDates: ["date"],
    filters: {
      category: {
        schema: { type: "string", description: "Only expenses in this category (any capitalisation)." },
        test: (p, v) => lower(p.category) === lower(v),
      },
      tag: {
        schema: { type: "string", description: "Only expenses with this tag (any capitalisation)." },
        test: (p, v) => Array.isArray(p.tags) && p.tags.some((t) => lower(t) === lower(v)),
      },
      missing: {
        schema: { type: "string", enum: [...EXPENSE_GAPS], description: "Only expenses without a receipt (no attachments), category or merchant." },
        test: (p, v) => isEmpty(p[v === "receipt" ? "attachments" : String(v)]),
      },
    },
    label: (r) => join([r.date, `${text(r.currency)} ${text(r.amount)}`.trim(), r.merchant || r.category]),
  },
  {
    table: "maintenance",
    noun: "maintenance record",
    plural: "maintenance records",
    searchTool: "search_maintenance",
    writeTool: "write_maintenance_record",
    dateColumn: "date",
    dateColumns: ["date"],
    hasProfile: false,
    pastDates: ["date"],
    filters: {
      category: {
        schema: { type: "string", enum: [...MAINTENANCE_CATEGORIES], description: "Only records in this category." },
        test: (p, v) => p.category === v,
      },
      type: {
        schema: { type: "string", enum: [...MAINTENANCE_TYPES], description: "Only records of this type of maintenance." },
        test: (p, v) => Array.isArray(p.type) && p.type.includes(v),
      },
    },
    label: (r) => join([r.date, r.address, r.category, Array.isArray(r.type) ? r.type.join(", ") : ""]),
  },
  {
    table: "forecasts",
    noun: "forecast",
    plural: "forecasts",
    searchTool: "search_forecasts",
    writeTool: "write_forecast",
    dateColumn: "resolution_date",
    dateColumns: ["resolution_date"],
    hasProfile: true,
    pastDates: [],
    filters: {
      outcome: {
        schema: {
          type: "string",
          enum: [...PREDICTION_OUTCOMES, "none"],
          description: "Only forecasts with this outcome; none for those not yet settled.",
        },
        // The outcome is an unencrypted column, so the server does the filtering.
        query: (v) => ({ outcome: v === "none" ? "null" : String(v) }),
      },
    },
    label: (r) => join([`resolves ${text(r.resolution_date)}`, profileName(r), clip(r.prediction), r.outcome || "not settled"]),
  },
  {
    table: "resources",
    noun: "resource",
    plural: "resources",
    searchTool: "search_resources",
    writeTool: "write_resource",
    dateColumns: [],
    hasProfile: false,
    pastDates: [],
    filters: {},
    label: (r) => join([clip(r.description), r.expiry ? `${isExpired(r) ? "expired" : "expires"} ${text(r.expiry)}` : ""]),
  },
];

export const CONFIG_BY_TABLE = new Map(CONFIGS.map((c) => [c.table, c]));

/** Columns a record keeps outside its encrypted payload, from the SDK's table definition. */
export function recordColumns(c: TableConfig): string[] {
  return Object.keys(TABLES[c.table].columns);
}

/** Columns holding one of a fixed set of values, such as a prediction's outcome. */
function choiceColumns(c: TableConfig): [string, readonly string[]][] {
  return Object.entries(TABLES[c.table].columns)
    .filter(([, spec]) => spec.kind === "enum")
    .map(([name, spec]): [string, readonly string[]] => [name, spec.values ?? []]);
}

// ---------------------------------------------------------------------------
// Field descriptions, from the data model
// ---------------------------------------------------------------------------

const ATTACHMENTS = "Links or file paths with a caption. Only the link or path is stored, not the file.";
const CONTACT_METHODS = "Ways to reach them. Phone numbers in E.164 format, e.g. +15551234567.";

const DESCRIPTIONS: Record<string, string> = {
  "profiles.birthday": "YYYY-MM-DD.",
  "profiles.dossier.allergies": "Known allergies.",
  "profiles.dossier.vaccinations": "Vaccinations: date received, vaccines received, and attachments such as proof of vaccination.",
  "profiles.dossier.diagnoses": "Diagnoses: date issued, diagnosis details, prescribed or recommended medications.",
  "profiles.dossier.other": "Anything else, such as dietary preferences, hobbies or personality insights.",
  "profiles.dossier.attachments": `Important documents such as IDs, licences, certificates or insurance policies, with an optional expiry date. ${ATTACHMENTS}`,
  "profiles.dossier.contact_methods": CONTACT_METHODS,
  "contacts.birthday": "YYYY-MM-DD.",
  "contacts.relationship": "Their relationship to the person; several may apply.",
  "contacts.marriage_status": "The contact's own marriage status.",
  "contacts.dossier.gifts_given": "Gifts given to this contact: date, occasion or reason, and the gift.",
  "contacts.dossier.gifts_received": "Gifts received from this contact: date, occasion or reason, and the gift.",
  "contacts.dossier.other": "Anything else: backstory, communication preferences, personality, family, career, milestones.",
  "contacts.contact_methods": CONTACT_METHODS,
  "journal.communications": "Conversations: the people involved and a summary.",
  "journal.attachments": ATTACHMENTS,
  "journal.meals": "Meals: time eaten (24-hour HH:MM), what the meal contained, and ate_well (whether most of it was eaten).",
  "journal.sleep": "Sleep: start is when they fell asleep, stop when they woke up (24-hour HH:MM).",
  "journal.learning": "Learning: the lessons of the day.",
  "journal.learning.lessons": "One item per lesson, each with its own attitude and aptitude.",
  "journal.learning.lessons[].subject": "Name of the subject; reuse one from the Subjects list where it fits.",
  "journal.learning.lessons[].lesson_plan": "What was taught, and the approach and method of teaching and assessment.",
  "journal.learning.lessons[].attitude": "Overall attitude observed towards learning or receiving instruction.",
  "journal.learning.lessons[].aptitude": "The observed capacity to comprehend the lesson.",
  "journal.grades": "Exam results: the date the exam was taken, subject, exam or test name, grade (score, grade, percentage, points, classification or rating) and notes.",
  "journal.symptoms": "Symptoms observed.",
  "journal.other": "Anything else about the day.",
  "stays.type": "trip for travel, relocation for a move.",
  "stays.country": "ISO 3166-1 alpha-3 code, e.g. USA, JPN, GBR.",
  "stays.city": "City stayed in.",
  "stays.residence": "Address of the place stayed.",
  "stays.persons": "People on the stay.",
  "stays.attachments": `Bookings, tickets, leases or similar. ${ATTACHMENTS}`,
  "expenses.currency": "ISO 4217 code, e.g. USD, EUR, JPY.",
  "expenses.category": "Reuse an existing category where one fits (search_expenses with show: categories).",
  "expenses.tags": "Up to 5 tags; reuse existing tags where they fit.",
  "expenses.attachments": `Receipts or invoices. ${ATTACHMENTS}`,
  "maintenance.address": "Address of the property where the maintenance was done; reuse the spelling already recorded for the same property.",
  "maintenance.type": "The type of maintenance done; several may apply.",
  "maintenance.category":
    "The system worked on, by function rather than appliance name (a water heater is water_heating, a furnace air_heating). " +
    "storage_and_reservoirs, pumps, wells_and_boreholes and terminal_fixtures are water systems; outdoor_living_surfaces covers terraces, patios, porches, decks, verandas, loggias and balconies; " +
    "fire_and_safety_systems covers hydrants, sprinklers and pressurised gas systems. Only fixtures, structures and grounds of real property; other for anything else.",
  "maintenance.next_date": "Date of the next scheduled maintenance for this activity, YYYY-MM-DD.",
  "maintenance.service_provider": "The person or company that did the work.",
  "maintenance.service_provider.contact_methods": CONTACT_METHODS,
  "maintenance.attachments": `Photos, warranties, inspection reports, blueprints, receipts, invoices or similar. ${ATTACHMENTS}`,
  "forecasts.prediction": "What is predicted, specific enough to be verified by the resolution date.",
  "forecasts.reasoning": "The working hypothesis behind the prediction.",
  "forecasts.confidence": "How confident the prediction is, e.g. 70% or very likely.",
  "resources.resource":
    "Link or file path. Prefer a link: a path only works on the computer that holds the file. Only the link or path is stored, not the file. Leave out when the description says it all.",
  "resources.description":
    "What the resource is, in words the person would search for. For something short with no file, such as a house rule or a preferred brand, the information itself. Required for a new resource.",
  "resources.expiry": "The date the resource expires, YYYY-MM-DD, such as the end of a school term. Expired resources are kept and marked as expired.",
};

const COLUMN_DESCRIPTIONS: Record<string, string> = {
  "journal.date": "The date the recorded events happened, YYYY-MM-DD. Required for a new entry.",
  "expenses.date": "The date of the expense, YYYY-MM-DD. Required for a new expense.",
  "stays.arrival_date": "Date of arrival, YYYY-MM-DD. Required for a new stay.",
  "stays.departure_date": "Date of departure, YYYY-MM-DD. Leave out while the stay is ongoing.",
  "maintenance.date": "The date the maintenance was done, YYYY-MM-DD. Required for a new record.",
  "forecasts.resolution_date": "The date by which the outcome must be settled, YYYY-MM-DD. Required for a new forecast.",
  "forecasts.outcome": "How the prediction turned out; leave out until it is settled.",
};

const DATE_PATTERN = "^\\d{4}-\\d{2}-\\d{2}$";

function fieldSchema(field: Field, path: string, table: RecordTable): Obj {
  const description = DESCRIPTIONS[`${table}.${path}`];
  const withDescription = (schema: Obj) => (description ? { ...schema, description } : schema);
  switch (field.kind) {
    case "string":
      return withDescription({ type: "string" });
    case "integer":
      return withDescription({ type: "integer", ...(field.min === undefined ? {} : { minimum: field.min }) });
    case "boolean":
      return withDescription({ type: "boolean" });
    case "date":
      return { type: "string", pattern: DATE_PATTERN, description: description ?? "YYYY-MM-DD." };
    case "time":
      return { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d)?$", description: description ?? "24-hour time, HH:MM." };
    case "timestamp":
      return withDescription({ type: "string" });
    case "pattern":
      return { type: "string", description: description ?? `Must be ${field.description}.` };
    case "enum":
      return withDescription({ type: "string", enum: [...field.values] });
    case "array":
      return withDescription({
        type: "array",
        items: fieldSchema(field.items, `${path}[]`, table),
        ...(field.maxItems === undefined ? {} : { maxItems: field.maxItems }),
        ...(field.unique ? { uniqueItems: true } : {}),
      });
    case "object":
      return withDescription({
        type: "object",
        properties: Object.fromEntries(Object.entries(field.fields).map(([k, f]) => [k, fieldSchema(f, path ? `${path}.${k}` : k, table)])),
        additionalProperties: false,
      });
    case "json_object":
      return withDescription({ type: "object" });
  }
}

/** Payload fields offered for writing (version history is kept automatically). */
export function payloadFields(table: RecordTable): Record<string, Field> {
  const payload = TABLES[table].payload;
  if (payload.kind !== "object") return {};
  const { history: _history, ...fields } = payload.fields;
  return fields;
}

const PROFILE_PARAM = {
  type: "string",
  description: "Whose record this is: a profile's name or id. Leave out when it is not about one profile.",
};

export function writeSchema(c: TableConfig): Obj {
  const properties: Obj = {
    id: { type: "string", description: `The ${c.noun}'s id from a search or earlier write. Leave out to create a new ${c.noun}.` },
    updated_at: {
      type: "string",
      description: "Required with id: the updated_at from your latest search or write of this record, so changes you have not seen are never overwritten.",
    },
  };
  for (const column of c.dateColumns) {
    properties[column] = { type: "string", pattern: DATE_PATTERN, description: COLUMN_DESCRIPTIONS[`${c.table}.${column}`] };
  }
  if (c.hasProfile) properties.profile = PROFILE_PARAM;
  for (const [name, field] of Object.entries(payloadFields(c.table))) properties[name] = fieldSchema(field, name, c.table);
  for (const [column, values] of choiceColumns(c)) {
    properties[column] = { type: "string", enum: [...values], description: COLUMN_DESCRIPTIONS[`${c.table}.${column}`] };
  }
  if (c.table === "expenses") {
    properties.amount = { type: ["number", "string"], description: "Amount in normal units, e.g. 12.50; negative for a refund. Needs currency." };
  }
  properties.overwrite = {
    type: "array",
    items: { type: "string" },
    description:
      'Fields whose stored values you deliberately replace, e.g. ["merchant", "dossier.other"]. Stored values are never changed unless named here; filling empty fields and adding list items needs nothing.',
  };
  properties.remove = {
    type: "object",
    additionalProperties: { type: "array", items: { type: ["string", "object"] } },
    description:
      'List items to take out, by field, e.g. {"dossier.allergies": ["pollen"], "meals": [{"time": "12:30"}]}. An object matches the item containing all its values; each must match exactly one item. To correct an item, remove it and send the corrected one.',
  };
  properties.clear = {
    type: "array",
    items: { type: "string" },
    description: 'Fields to empty completely, e.g. ["departure_date"] or ["dossier.other"].',
  };
  return { type: "object", properties, additionalProperties: false };
}

export function searchSchema(c: TableConfig): Obj {
  const properties: Obj = {
    text: { type: "string", description: "Words to look for in any field, in any order. Leave out to list by date or name." },
    id: { type: "string", description: `Fetch one ${c.noun} in full by its id.` },
  };
  if (c.hasProfile) properties.profile = { type: "string", description: "Only records of this profile (name or id)." };
  if (c.dateColumn) {
    const what = c.dateColumn === "date" ? "date" : c.dateColumn.replace("_", " ");
    properties.date_from = { type: "string", pattern: DATE_PATTERN, description: `Earliest ${what}, YYYY-MM-DD.` };
    properties.date_to = { type: "string", pattern: DATE_PATTERN, description: `Latest ${what}, YYYY-MM-DD.` };
  }
  for (const [name, filter] of Object.entries(c.filters)) properties[name] = filter.schema;
  if (c.table === "expenses") {
    properties.show = {
      type: "string",
      enum: ["records", "categories", "tags"],
      description: "records (default), or the categories or tags already used by the matching expenses.",
    };
  }
  properties.limit = { type: "integer", minimum: 1, maximum: 50, description: "Most records to return; default 10." };
  return { type: "object", properties, additionalProperties: false };
}

/** A record as tools show it: id and dates first, money in normal units. */
export function present(c: TableConfig, record: Obj, profileNames: Map<string, string>): Obj {
  const payload = isObject(record.payload) ? record.payload : {};
  const out: Obj = { id: record.id, updated_at: record.updated_at };
  for (const column of c.dateColumns) out[column] = record[column] ?? null;
  if (c.hasProfile) {
    const id = typeof record.profile_id === "string" ? record.profile_id : null;
    out.profile = id ? { id, name: profileNames.get(id) ?? "(unknown profile)" } : null;
  }
  for (const [key, value] of Object.entries(payload)) {
    if (key === "history") {
      if (Array.isArray(value) && value.length) out.history_versions = value.length;
      continue;
    }
    out[key] = key === "amount" && typeof value === "number" ? fromMinorUnits(value, text(payload.currency) || undefined) : value;
  }
  for (const [column] of choiceColumns(c)) out[column] = record[column] ?? null;
  if (c.table === "resources" && isExpired(out)) out.expired = true;
  out.created_at = record.created_at;
  return out;
}
