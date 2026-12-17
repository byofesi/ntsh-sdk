import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from ntsh import ApiError, Client, Keyring


class Server:
    """Accepts one authentication key."""

    def __init__(self, key):
        self.key = key
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def reply(self, status, body):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def handle_any(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if outer.key is None or self.headers["Authorization"] != f"Bearer {outer.key}":
                    return self.reply(401, {"errors": [{"code": "AU001", "message": "unrecognized"}]})
                if self.command == "PUT":
                    outer.key = json.loads(body)["auth_key"]
                return self.reply(200, {"data": {"id": "me", "balance": 0}})

            do_GET = do_PUT = handle_any

        self.http = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.http.server_port}"
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def close(self):
        self.http.shutdown()
        self.http.server_close()


class AccountTest(unittest.TestCase):
    def setUp(self):
        self.keyring = Keyring.generate()
        self.server = Server(self.keyring.auth_key_hex)
        self.addCleanup(self.server.close)

    def test_changing_the_key_locks_out_other_copies_of_the_keyring(self):
        copy = Client(Keyring.from_state(self.keyring.to_state()), self.server.url)
        Client(self.keyring, self.server.url).rotate_auth_key()
        with self.assertRaises(ApiError) as raised:
            copy.account()
        self.assertEqual(raised.exception.status, 401)



if __name__ == "__main__":
    unittest.main()