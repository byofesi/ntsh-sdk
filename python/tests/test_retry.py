import http.server
import json
import threading
import unittest

from ntsh.collection import ApiError, Transport


class _Scripted(http.server.BaseHTTPRequestHandler):
    responses: list = []
    calls: list = []

    def do_POST(self):  # noqa: N802 - http.server naming
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        type(self).calls.append("POST")
        status, headers = type(self).responses.pop(0)
        body = json.dumps({"data": {"id": "me"}} if status == 200 else
                          {"errors": [{"code": "SV001", "message": "busy"}]}).encode()
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class RetryTest(unittest.TestCase):
    """A 503 with Retry-After means the server refused the request before
    processing it, so the SDK retries it; any other 503 is surfaced."""

    def setUp(self):
        self.server = http.server.HTTPServer(("127.0.0.1", 0), _Scripted)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.transport = Transport(f"http://127.0.0.1:{self.server.server_port}", lambda: "key")
        _Scripted.calls = []

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_refused_write_is_retried_until_admitted(self):
        _Scripted.responses = [(503, {"Retry-After": "0"}), (503, {"Retry-After": "0"}), (200, {})]
        self.transport.request("POST", "/profiles", body={"records": []})
        self.assertEqual(_Scripted.calls, ["POST", "POST", "POST"])

    def test_503_without_retry_after_is_not_retried(self):
        _Scripted.responses = [(503, {}), (200, {})]
        with self.assertRaises(ApiError):
            self.transport.request("POST", "/profiles", body={"records": []})
        self.assertEqual(_Scripted.calls, ["POST"])


if __name__ == "__main__":
    unittest.main()