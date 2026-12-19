import assert from "node:assert/strict";
import test from "node:test";
import { envelopeSize, MAX_ENVELOPE_CHARS } from "@ntsh.fyi/sdk";
import { fitHistory } from "../dist/tools.js";

const text = (n) => "x".repeat(n);
const fits = (payload) => envelopeSize(payload) <= MAX_ENVELOPE_CHARS;
const versions = (payload) => payload.history.map((h) => h.version);

/** A journal payload whose versions each hold `size` characters of replaced text. */
const entry = (other, versionSizes) => ({
  other,
  history: versionSizes.map((size, i) => ({
    version: i + 1,
    timestamp: "2026-12-01T00:00:00Z",
    new: "changed other",
    old: [{ other: text(size) }],
  })),
});

test("a payload within the limit is returned unchanged", () => {
  const payload = entry("Today", [1_000, 1_000]);
  assert.equal(fitHistory(payload), payload);
});

test("the oldest versions are left out one at a time, only as far as needed", () => {
  const original = entry(text(1_000), [15_000, 15_000, 15_000, 15_000, 15_000]);
  const snapshot = structuredClone(original);
  const fitted = fitHistory(original);
  assert.deepEqual(versions(fitted), [3, 4, 5]);
  assert.ok(fits(fitted));
  assert.ok(!fits({ ...fitted, history: original.history.slice(1) }), "keeping one more version would not fit");
  assert.deepEqual(fitted.history, snapshot.history.slice(2), "kept versions are unchanged");
  assert.equal(fitted.other, original.other, "the entry itself is unchanged");
  assert.deepEqual(original, snapshot, "the caller's payload is not changed");
});

test("the newest version is left out last", () => {
  const fitted = fitHistory(entry(text(30_000), [5_000, 5_000, 15_000]));
  assert.deepEqual(versions(fitted), [3]);
  assert.deepEqual(versions(fitHistory(entry(text(40_000), [5_000, 5_000, 15_000]))), []);
});

test("when the entry alone is too large, every version is left out and it still does not fit", () => {
  const fitted = fitHistory(entry(text(60_000), [100, 100]));
  assert.deepEqual(fitted.history, []);
  assert.ok(!fits(fitted));
});

test("a payload without history is returned unchanged, even when too large", () => {
  const payload = { other: text(60_000) };
  assert.equal(fitHistory(payload), payload);
});
