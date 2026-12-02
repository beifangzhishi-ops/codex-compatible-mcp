import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from urllib.parse import urlsplit

BRIDGE = Path(__file__).resolve().parents[1] / "tools/bilibili-download/bridge.py"
ORIGIN = "https://www.bilibili.com"


class BridgeTest(unittest.TestCase):
    def start_bridge(self, directory):
        p = subprocess.Popen([sys.executable, "-B", str(BRIDGE), "--projectless-handoff"],
                             cwd=directory, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(p.stdout.close)
        self.addCleanup(p.stderr.close)
        self.addCleanup(lambda: (p.kill(), p.wait()) if p.poll() is None else None)
        line = p.stdout.readline().strip()
        self.assertTrue(line.startswith("BRIDGE_READY http://127.0.0.1:"), line)
        return p, urlsplit(line.split(" ", 1)[1])

    def request(self, url, method, path, origin=ORIGIN, body=None):
        with_socket = http.client.HTTPConnection(url.hostname, url.port, timeout=3)
        try:
            with_socket.request(method, path, body=body, headers={"Origin": origin, "Content-Type": "text/plain"})
            response = with_socket.getresponse()
            response.read()
            return response.status
        finally:
            with_socket.close()

    def test_dynamic_exclusive_one_shot(self):
        # Use existing writable working directory on restricted Windows Worker.
        with tempfile.TemporaryDirectory(dir=Path.cwd(), ignore_cleanup_errors=True) as a, tempfile.TemporaryDirectory(dir=Path.cwd(), ignore_cleanup_errors=True) as b:
            first, one = self.start_bridge(a)
            second, two = self.start_bridge(b)
            self.assertNotEqual(one.port, two.port)
            self.assertNotEqual(one.path, two.path)
            with socket.socket() as duplicate:
                duplicate.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                with self.assertRaises(OSError):
                    duplicate.bind(("127.0.0.1", one.port))
            body = json.dumps({"video_url":"https://example.test/video", "audio_url":"https://example.test/audio", "expected_height":1080})
            self.assertEqual(self.request(one, "POST", two.path, body=body), 403)
            self.assertEqual(self.request(one, "POST", one.path, origin="https://example.test", body=body), 403)
            self.assertEqual(self.request(one, "OPTIONS", one.path), 204)
            self.assertEqual(self.request(one, "POST", one.path, body="bad"), 400)
            self.assertEqual(self.request(one, "POST", one.path, body=body), 204)
            self.assertEqual(first.wait(timeout=5), 0)
            self.assertEqual(first.stdout.readline().strip(), "BRIDGE_RECEIVED")
            self.assertEqual(json.loads((Path(a)/".bilibili-dash-urls.json").read_text()), json.loads(body))
            with self.assertRaises(OSError):
                socket.create_connection(("127.0.0.1", one.port), timeout=1)
            self.assertEqual(self.request(two, "POST", two.path, body=body), 204)
            self.assertEqual(second.wait(timeout=5), 0)
            self.assertEqual(second.stdout.readline().strip(), "BRIDGE_RECEIVED")


if __name__ == "__main__":
    unittest.main()
