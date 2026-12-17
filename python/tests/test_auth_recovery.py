import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from ntsh import ApiError, Client, Keyring


class Server:
    """Accepts one authentication key and can lose the reply to a rotation."""

    def __init__(self, key):
        self.key = key
        self.lose_reply = False
        self.deletions = 0
        self.refused = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def reply(self, status, body, **headers):
                data = json.dumps(body).encode()
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name.replace("_", "-"), value)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def handle_any(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if outer.key is None or self.headers["Authorization"] != f"Bearer {outer.key}":
                    outer.refused += 1
                    return self.reply(401, {"errors": [{"code": "AU001", "message": "unrecognized"}]})
                if self.command == "PUT":
                    outer.key = json.loads(body)["auth_key"]
                    if outer.lose_reply:
                        outer.lose_reply = False
                        return self.connection.close()
                if self.command == "DELETE":
                    outer.deletions += 1
                    outer.key = None  # finishes after the reply
                    return self.reply(503, {"errors": [{"code": "SV001", "message": "in progress"}]}, Retry_After="0")
                return self.reply(200, {"data": {"id": "me", "balance": 0}})

            do_GET = do_PUT = do_DELETE = handle_any

        self.http = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.http.server_port}"
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def close(self):
        self.http.shutdown()
        self.http.server_close()


class AuthRecoveryTest(unittest.TestCase):
    def setUp(self):
        self.keyring = Keyring.generate()
        self.server = Server(self.keyring.auth_key_hex)
        self.addCleanup(self.server.close)

    def test_a_lost_rotation_reply_does_not_lock_the_account(self):
        saved = []
        client = Client(self.keyring, self.server.url, on_keyring_change=saved.append)
        self.server.lose_reply = True
        with self.assertRaises(OSError):
            client.rotate_auth_key()
        restarted = Client(self.keyring, self.server.url, on_keyring_change=saved.append)
        self.assertEqual(restarted.account()["id"], "me")
        self.assertEqual(saved[-1]["authVersion"], 2)
        self.assertEqual(client.account()["id"], "me")

    def test_a_revoked_key_is_reported_without_repeated_guesses(self):
        client = Client(self.keyring, self.server.url)
        self.server.key = "0" * 64
        for _ in range(3):
            with self.assertRaises(ApiError):
                client.account()
        self.assertEqual(self.server.refused, 4)

    def test_a_deletion_that_outlasts_its_request_succeeds(self):
        Client(self.keyring, self.server.url).delete_account()
        self.assertEqual(self.server.deletions, 1)


if __name__ == "__main__":
    unittest.main()