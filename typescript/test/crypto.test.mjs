import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  Keyring,
  TABLES,
  ValidationError,
  WRAPPED_DEK_BYTES,
  fromBase64,
  fromHex,
  open,
  seal,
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
