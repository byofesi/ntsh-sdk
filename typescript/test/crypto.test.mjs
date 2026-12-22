import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  Keyring,
  TABLES,
  ValidationError,
  WRAPPED_DEK_BYTES,
  fromBase64,
  MAINTENANCE_CATEGORIES,
  PREDICTION_OUTCOMES,
  RECORD_TABLES,
  fromHex,
  open,
  seal,
  validateColumns,
  validatePayload,
} from "../dist/collection.js";

const vectors = JSON.parse(readFileSync(new URL("../../test-vectors.json", import.meta.url), "utf8"));
const root = fromHex(vectors.rootKey);

test("derives the shared key vectors", async () => {
  for (const expected of vectors.keys) {
    const ring = await Keyring.fromRootKey(root, expected.version, expected.version);
    assert.equal(ring.authKeyHex, expected.authKey);
    assert.equal(ring.publicKeyBase64, expected.publicKey);
  }
});

test("opens envelopes sealed by every SDK, with any key version", async () => {
  const ring = await Keyring.fromRootKey(root, 2, 2);
  const keys = await ring.privateKeys();
  for (const envelope of Object.values(vectors.envelopes)) {
    for (const wrapped of envelope.wrappedDeks) {
      assert.equal(fromBase64(wrapped).length, WRAPPED_DEK_BYTES);
      assert.deepEqual(await open(envelope.payload, wrapped, keys), vectors.plaintext);
    }
  }
});

test("round-trips a sealed envelope", async () => {
  const ring = await Keyring.generate();
  const envelope = await seal({ message: "hi" }, [ring.publicKey]);
  assert.deepEqual(await open(envelope.payload, envelope.wrappedDeks[0], await ring.privateKeys()), { message: "hi" });
});

test("rejects invalid payloads before encryption", () => {
  assert.throws(() => validatePayload(TABLES.expenses, { tags: ["a", "b", "c", "d", "e", "f"] }), ValidationError);
  assert.throws(() => validatePayload(TABLES.profiles, { dossier: { contact_methods: [{ type: "phone", value: "555" }] } }), ValidationError);
  assert.throws(() => validatePayload(TABLES.journal, { mood: "great" }), ValidationError);
  assert.throws(() => validatePayload(TABLES.journal, { other: "x".repeat(70_000) }), ValidationError);
  validatePayload(TABLES.journal, { meals: [{ time: "08:30", meal: ["oats"], ate_well: true }] });
});

test("learning holds lessons, each with one attitude; grades sit beside learning", () => {
  const lesson = { subject: "Math", lesson_plan: "Fractions", attitude: "engaged", aptitude: "capable", notes: "Quick" };
  const grade = { date: "2026-12-01", subject: "Math", exam: "Unit test", grade: "A", notes: "Retake" };
  validatePayload(TABLES.journal, { learning: { lessons: [lesson, { ...lesson, subject: "Art", attitude: "unfocused" }] }, grades: [grade] });
  const fails = (payload, message) => assert.throws(() => validatePayload(TABLES.journal, payload), message);
  fails({ learning: { lessons: [{ ...lesson, subject: 7 }] } }, /learning\.lessons\[0\]\.subject: must be a string/);
  fails({ learning: { lessons: [{ ...lesson, topic: "Math" }] } }, /learning\.lessons\[0\]\.topic: unknown field/);
  fails({ learning: { lessons: [{ ...lesson, attitude: ["engaged"] }] } }, /learning\.lessons\[0\]\.attitude: must be one of/);
  fails({ learning: [{ lessons: [lesson] }] }, /learning: must be an object/);
  fails({ learning: { attitude: "engaged" } }, /learning\.attitude: unknown field/);
  fails({ learning: { grades: [grade] } }, /learning\.grades: unknown field/);
});

test("maintenance and predictions: payloads, required dates and grants", () => {
  validatePayload(TABLES.maintenance, {
    address: "1 Elm St",
    type: ["servicing", "repair"],
    category: "water_heating",
    next_date: "2027-06-01",
    service_provider: { name: "Acme Plumbing", contact_methods: [{ type: "phone", value: "+15551234567", primary: true }] },
    notes: "Flushed the tank",
    attachments: [{ url: "invoice.pdf", caption: "Invoice" }],
  });
  validatePayload(TABLES.predictions, { prediction: "Rain on Friday", reasoning: "Front moving in", confidence: "70%", notes: "" });
  assert.equal(MAINTENANCE_CATEGORIES.length, 44);
  assert.equal(new Set(MAINTENANCE_CATEGORIES).size, 44);
  const fails = (table, payload, message) => assert.throws(() => validatePayload(TABLES[table], payload), message);
  fails("maintenance", { category: "water" }, /category: must be one of/);
  fails("maintenance", { type: "repair" }, /type: must be an array/);
  fails("maintenance", { type: ["repair", "repair"] }, /type/);
  fails("maintenance", { service_provider: { contact_methods: [{ type: "phone", value: "555" }] } }, /E\.164/);
  fails("maintenance", { service_provider: { contact_methods: [{ type: "email", value: "a@b.co", label: "personal" }] } }, /label: unknown field/);
  fails("maintenance", { date: "2026-01-01" }, /date: unknown field/);
  // The outcome is a column, not part of the encrypted payload.
  fails("predictions", { outcome: "confirmed" }, /payload\.outcome: unknown field/);
  fails("predictions", { confidence: 0.7 }, /confidence: must be a string/);
  fails("predictions", { resolution_date: "2026-01-01" }, /resolution_date: unknown field/);
  const created = { resolution_date: "2026-01-01" };
  for (const outcome of PREDICTION_OUTCOMES) {
    validateColumns(TABLES.predictions, { ...created, outcome }, "create");
    validateColumns(TABLES.predictions, { outcome }, "update");
  }
  validateColumns(TABLES.predictions, { ...created, outcome: null }, "create");
  validateColumns(TABLES.predictions, { outcome: null }, "update");
  for (const outcome of ["partial", "Confirmed", " confirmed", "confirmed ", "", "null", "none", 1, true, ["confirmed"], { v: "confirmed" }]) {
    for (const [columns, mode] of [[{ ...created, outcome }, "create"], [{ outcome }, "update"]]) {
      assert.throws(() => validateColumns(TABLES.predictions, columns, mode),
        (err) => err instanceof ValidationError && err.problems.join() === "outcome: must be one of: confirmed, inconclusive, refuted",
        `outcome ${JSON.stringify(outcome)} (${mode})`);
    }
  }
  assert.throws(() => validateColumns(TABLES.maintenance, {}, "create"), /date/);
  assert.throws(() => validateColumns(TABLES.predictions, { profile_id: null }, "create"), /resolution_date/);
  assert.throws(() => validateColumns(TABLES.maintenance, { profile_id: null }, "create"), /profile_id/);
  validateColumns(TABLES.maintenance, { date: "2026-01-01" }, "create");
  validateColumns(TABLES.predictions, { resolution_date: "2026-01-01", profile_id: null }, "create");
  assert.ok(RECORD_TABLES.includes("maintenance") && RECORD_TABLES.includes("predictions"));
  validatePayload(TABLES.connected_accounts, { tables: ["maintenance", "predictions"] });
});
