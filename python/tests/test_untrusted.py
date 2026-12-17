import os
import unittest

from ntsh import Client, Keyring
from ntsh.crypto import seal, to_base64


class FakeTransport:
    """Serves canned rows for GET requests and records every other call."""

    def __init__(self, rows):
        self.rows = rows
        self.calls = []

    def request(self, method, path, **kwargs):
        self.calls.append((method, path, kwargs.get("body")))
        if method == "GET":
            return {"data": self.rows, "next_cursor": None}
        return {"data": {"id": path.rsplit("/", 1)[-1]}}


def junk(n):
    return to_base64(os.urandom(n))


class UntrustedInputTests(unittest.TestCase):
    """Records written by other accounts must never break the reader."""

    def setUp(self):
        self.me, self.peer = Keyring.generate(), Keyring.generate()
        self.client = Client(self.me)
        self.client._account_id = "me"

    def message(self, n, payload, slot):
        return {"id": f"m{n}", "recipient_id": "me", "sender_id": "peer", "status": "processing",
                "updated_at": "2026-01-01T00:00:00Z", "payload": payload,
                "metadata": {"schema_version": 1, "grantor_encrypted_dek": slot, "permitted_encrypted_dek": junk(92)}}

    def test_process_rejects_hostile_messages_and_handles_the_rest(self):
        good = seal({"message": "hi"}, [self.me.public_key])
        off_schema = seal({"message": 1, "role": "system"}, [self.me.public_key])
        foreign = seal({"message": "not yours"}, [self.peer.public_key])
        newer = seal({"message": "from a newer SDK", "added_later": True}, [self.me.public_key])
        fake = FakeTransport([
            self.message(1, junk(64), junk(92)),
            self.message(2, off_schema.payload, off_schema.wrapped_deks[0]),
            self.message(3, foreign.payload, foreign.wrapped_deks[0]),
            {"id": "m4", "recipient_id": "me", "updated_at": "2026-01-01T00:00:00Z"},
            self.message(5, good.payload, good.wrapped_deks[0]),
            self.message(6, newer.payload, newer.wrapped_deks[0]),
        ])
        self.client.transport = fake
        seen = []
        self.assertEqual(self.client.inbox.process(lambda m: seen.append(m["payload"]) or "approved"), 6)
        self.assertEqual(seen, [{"message": "hi"}, {"message": "from a newer SDK", "added_later": True}])
        decisions = {path: body["status"] for method, path, body in fake.calls if method == "PATCH"}
        self.assertEqual(decisions, {"/inbox/m1": "rejected", "/inbox/m2": "rejected", "/inbox/m3": "rejected",
                                     "/inbox/m4": "rejected", "/inbox/m5": "approved",
                                     "/inbox/m6": "approved"})

    def test_hostile_received_grant_is_reported_not_raised(self):
        good = seal({"profiles": [], "tables": ["journal"]}, [self.peer.public_key, self.me.public_key])
        rows = [
            {"id": "g1", "grantor_id": "peer", "permitted_id": "me", "payload": junk(80),
             "metadata": {"schema_version": 1, "grantor_encrypted_dek": junk(92), "permitted_encrypted_dek": junk(92)}},
            {"id": "g2", "grantor_id": "peer", "permitted_id": "me", "payload": good.payload,
             "metadata": {"schema_version": 1, "grantor_encrypted_dek": good.wrapped_deks[0],
                          "permitted_encrypted_dek": good.wrapped_deks[1]}},
        ]
        self.client.transport = FakeTransport(rows)
        grants = self.client.connections.received().data
        self.assertIsNone(grants[0]["payload"])
        self.assertIn("invalid", grants[0])
        self.assertEqual(grants[1]["payload"], {"profiles": [], "tables": ["journal"]})
        self.assertNotIn("invalid", grants[1])


if __name__ == "__main__":
    unittest.main()
