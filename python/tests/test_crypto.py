import json
import unittest
from pathlib import Path

from ntsh import RECORD_TABLES, TABLES, Keyring, ValidationError, append_history, validate_columns, validate_payload
from ntsh.collection import MAINTENANCE_CATEGORIES, PREDICTION_OUTCOMES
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

    def test_maintenance_and_predictions(self):
        validate_payload(TABLES["maintenance"], {
            "address": "1 Elm St",
            "type": ["servicing", "repair"],
            "category": "water_heating",
            "next_date": "2027-06-01",
            "service_provider": {"name": "Acme Plumbing",
                                 "contact_methods": [{"type": "phone", "value": "+15551234567", "primary": True}]},
            "notes": "Flushed the tank",
            "attachments": [{"url": "invoice.pdf", "caption": "Invoice"}],
        })
        validate_payload(TABLES["predictions"], {"prediction": "Rain on Friday", "reasoning": "Front moving in",
                                                 "confidence": "70%", "notes": ""})
        self.assertEqual(len(MAINTENANCE_CATEGORIES), 44)
        self.assertEqual(len(set(MAINTENANCE_CATEGORIES)), 44)
        cases = [
            ("maintenance", {"category": "water"}, r"category: must be one of"),
            ("maintenance", {"type": "repair"}, r"type: must be an array"),
            ("maintenance", {"service_provider": {"contact_methods": [{"type": "phone", "value": "555"}]}}, r"E\.164"),
            ("maintenance", {"service_provider": {"contact_methods": [{"type": "email", "value": "a@b.co",
                                                                       "label": "personal"}]}},
             r"label: unknown field"),
            ("maintenance", {"date": "2026-01-01"}, r"date: unknown field"),
            # The outcome is a column, not part of the encrypted payload.
            ("predictions", {"outcome": "confirmed"}, r"payload\.outcome: unknown field"),
            ("predictions", {"confidence": 0.7}, r"confidence: must be a string"),
        ]
        for table, payload, message in cases:
            with self.subTest(message=message):
                with self.assertRaisesRegex(ValidationError, message):
                    validate_payload(TABLES[table], payload)
        with self.assertRaisesRegex(ValidationError, "date"):
            validate_columns(TABLES["maintenance"], {}, "create")
        with self.assertRaisesRegex(ValidationError, "resolution_date"):
            validate_columns(TABLES["predictions"], {"profile_id": None}, "create")
        with self.assertRaisesRegex(ValidationError, "profile_id"):
            validate_columns(TABLES["maintenance"], {"profile_id": None}, "create")
        validate_columns(TABLES["maintenance"], {"date": "2026-01-01"}, "create")
        validate_columns(TABLES["predictions"], {"resolution_date": "2026-01-01", "profile_id": None}, "create")
        created = {"resolution_date": "2026-01-01"}
        for outcome in (*PREDICTION_OUTCOMES, None):
            validate_columns(TABLES["predictions"], {**created, "outcome": outcome}, "create")
            validate_columns(TABLES["predictions"], {"outcome": outcome}, "update")
        for outcome in ("partial", "Confirmed", " confirmed", "confirmed ", "confirmed\n", "", "null", "none",
                        1, True, ["confirmed"], {"v": "confirmed"}):
            for columns, mode in (({**created, "outcome": outcome}, "create"), ({"outcome": outcome}, "update")):
                with self.subTest(outcome=outcome, mode=mode):
                    with self.assertRaises(ValidationError) as raised:
                        validate_columns(TABLES["predictions"], columns, mode)
                    self.assertEqual(raised.exception.problems,
                                     ["outcome: must be one of: confirmed, inconclusive, refuted"])
        self.assertIn("predictions", RECORD_TABLES)
        validate_payload(TABLES["connected_accounts"], {"tables": ["maintenance", "predictions"]})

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
