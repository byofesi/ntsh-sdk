import json
import unittest
from pathlib import Path

from ntsh import TABLES, Keyring, ValidationError, append_history, validate_payload
from ntsh.crypto import WRAPPED_DEK_BYTES, from_base64, from_hex, open_envelope, seal

VECTORS = json.loads((Path(__file__).resolve().parents[2] / "test-vectors.json").read_text(encoding="utf-8"))
ROOT = from_hex(VECTORS["rootKey"])


class CryptoTests(unittest.TestCase):
    def test_derives_shared_key_vectors(self):
        for expected in VECTORS["keys"]:
            ring = Keyring(ROOT, expected["version"], expected["version"])
            self.assertEqual(ring.auth_key_hex, expected["authKey"])
            self.assertEqual(ring.public_key_base64, expected["publicKey"])

    def test_opens_envelopes_from_every_sdk_with_any_key_version(self):
        keys = Keyring(ROOT, 2, 2).private_keys()
        for envelope in VECTORS["envelopes"].values():
            for wrapped in envelope["wrappedDeks"]:
                self.assertEqual(len(from_base64(wrapped)), WRAPPED_DEK_BYTES)
                self.assertEqual(open_envelope(envelope["payload"], wrapped, keys), VECTORS["plaintext"])

    def test_round_trip(self):
        ring = Keyring.generate()
        envelope = seal({"message": "hi"}, [ring.public_key])
        self.assertEqual(open_envelope(envelope.payload, envelope.wrapped_deks[0], ring.private_keys()),
                         {"message": "hi"})

    def test_keyring_state_round_trip(self):
        ring = Keyring(ROOT, 3, 2)
        self.assertEqual(Keyring.from_state(ring.to_state()).public_key, ring.public_key)


class ValidationTests(unittest.TestCase):
    def test_rejects_invalid_payloads(self):
        cases = [
            ("expenses", {"tags": ["a", "b", "c", "d", "e", "f"]}),
            ("profiles", {"dossier": {"contact_methods": [{"type": "phone", "value": "555"}]}}),
            ("journal", {"mood": "great"}),
            ("journal", {"other": "x" * 70_000}),
            ("stays", {"country": "us"}),
        ]
        for table, payload in cases:
            with self.subTest(table=table, payload=str(payload)[:40]):
                with self.assertRaises(ValidationError):
                    validate_payload(TABLES[table], payload)

    def test_accepts_valid_payload(self):
        validate_payload(TABLES["journal"], {"meals": [{"time": "08:30", "meal": ["oats"], "ate_well": True}]})

    def test_learning_holds_lessons_and_grades_sit_beside_it(self):
        lesson = {"subject": "Math", "lesson_plan": "Fractions", "attitude": "engaged", "aptitude": "capable",
                  "notes": "Quick"}
        grade = {"date": "2026-12-01", "subject": "Math", "exam": "Unit test", "grade": "A", "notes": "Retake"}
        validate_payload(TABLES["journal"], {
            "learning": {"lessons": [lesson, {**lesson, "subject": "Art", "attitude": "unfocused"}]},
            "grades": [grade],
        })
        cases = [
            ({"learning": {"lessons": [{**lesson, "subject": 7}]}}, r"learning\.lessons\[0\]\.subject: must be a string"),
            ({"learning": {"lessons": [{**lesson, "topic": "Math"}]}}, r"learning\.lessons\[0\]\.topic: unknown field"),
            ({"learning": {"lessons": [{**lesson, "attitude": ["engaged"]}]}},
             r"learning\.lessons\[0\]\.attitude: must be one of"),
            ({"learning": [{"lessons": [lesson]}]}, r"learning: must be an object"),
            ({"learning": {"attitude": "engaged"}}, r"learning\.attitude: unknown field"),
            ({"learning": {"grades": [grade]}}, r"learning\.grades: unknown field"),
        ]
        for payload, message in cases:
            with self.subTest(message=message):
                with self.assertRaisesRegex(ValidationError, message):
                    validate_payload(TABLES["journal"], payload)

    def test_append_history_prunes_oldest(self):
        entry = {"history": [{"version": v, "timestamp": "2026-01-01T00:00:00Z", "new": "x", "old": []}
                             for v in range(1, 16)]}
        updated = append_history(entry, "changed", [{"other": "before"}])
        versions = [h["version"] for h in updated["history"]]
        self.assertEqual(len(versions), 15)
        self.assertEqual(versions[0], 2)
        self.assertEqual(versions[-1], 16)
        validate_payload(TABLES["journal"], updated)


if __name__ == "__main__":
    unittest.main()
