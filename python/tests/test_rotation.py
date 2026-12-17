import unittest

from ntsh import ApiError, Client, Keyring, RotationError

OWNER = "00000000-0000-7000-8000-000000000001"


class FakeServer:
    """Holds grants and revokes them when the public key changes."""

    def __init__(self, balance):
        self.balance = balance
        self.grants = []
        self.refuse = set()

    def request(self, method, path, query=None, body=None, **_):
        if path == "/accounts/me":
            return {"data": {"id": OWNER, "balance": self.balance}}
        if path == "/accounts/me/public-key":
            self.grants = []
            return {"data": {}}
        if method == "GET":
            return {"data": self.grants if path == "/connected_accounts" else [], "next_cursor": None}
        record = body["records"][0]
        if record["permitted_id"] in self.refuse:
            raise ApiError(400, [{"code": "FK001", "message": "permitted account does not exist"}])
        row = {**record, "id": record["permitted_id"], "grantor_id": OWNER, "created_at": "", "updated_at": ""}
        self.grants.append(row)
        return {"data": [row]}


def connected(balance, peers):
    client = Client(Keyring.generate())
    client.transport = FakeServer(balance)
    for peer in peers:
        client.connections.connect(peer, Keyring.generate().public_key_base64, {"profiles": [], "tables": ["journal"]})
    return client, client.transport


class RotationTest(unittest.TestCase):
    peers = [f"00000000-0000-7000-8000-00000000010{i}" for i in range(3)]

    def test_one_failure_does_not_cost_the_other_grants(self):
        client, server = connected(1_000_000, self.peers)
        server.refuse = {self.peers[0]}
        with self.assertRaises(RotationError) as raised:
            client.rotate_encryption_key()
        self.assertTrue(raised.exception.published)
        self.assertEqual([g["permitted_id"] for g in raised.exception.grants], self.peers[:1])
        self.assertEqual([g["permitted_id"] for g in server.grants], self.peers[1:])

    def test_nothing_is_revoked_without_the_credits_to_restore_it(self):
        client, server = connected(100, self.peers)
        with self.assertRaises(RotationError) as raised:
            client.rotate_encryption_key()
        self.assertFalse(raised.exception.published)
        self.assertEqual(len(server.grants), 3)
        server.balance = 1_000_000
        client.rotate_encryption_key()
        self.assertEqual(len(server.grants), 3)


if __name__ == "__main__":
    unittest.main()