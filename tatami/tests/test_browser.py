"""Tests for the agents' side of the Tatami Room browser (browser.py): every agent's browser_* tools
reach the app through the relay and get its answer back, pictures included; without the app they
say so; the app going away mid-call doesn't leave a call hanging; and a slow page doesn't hold up
the room's own tools. The test plays the app, on the relay's pipes.

  python3 -m unittest discover -s tatami/tests
"""
import json
import os
import socket
import subprocess
import sys
import threading
import time
import unittest

from test_work import SCRATCH, channel  # noqa: F401  (sets TATAMI_HOME to a scratch folder first)

import browser  # noqa: E402

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Who:
    id, kind = "dusk", "gemini"


class Relay(unittest.TestCase):
    def setUp(self):
        self.app = subprocess.Popen([sys.executable, os.path.join(HERE, "browser.py"), "relay"],
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=os.environ)
        self.assertEqual(json.loads(self.app.stdout.readline()), {"hello": True})

    def tearDown(self):
        if self.app.poll() is None:
            self.app.stdin.close()
            self.app.wait(5)
        self.app.stdout.close()

    def call(self, name, args):
        got = {}
        t = threading.Thread(target=lambda: got.update(r=browser.answer(Who(), name, args)))
        t.start()
        return t, got

    def test_a_call_reaches_the_app_and_its_answer_comes_back(self):
        t, got = self.call("browser_open", {"url": "https://example.com"})
        req = json.loads(self.app.stdout.readline())
        self.assertEqual({k: req[k] for k in ("agent", "kind", "tool", "args")},
                         {"agent": "dusk", "kind": "gemini", "tool": "browser_open", "args": {"url": "https://example.com"}})
        self.app.stdin.write(json.dumps({"id": req["id"], "result": {"text": "- heading \"Example\""}}) + "\n")
        self.app.stdin.flush()
        t.join(5)
        self.assertEqual(got["r"], ([{"type": "text", "text": "- heading \"Example\""}], False))

    def test_a_picture_comes_back_as_an_image(self):
        t, got = self.call("browser_screenshot", {})
        req = json.loads(self.app.stdout.readline())
        self.app.stdin.write(json.dumps({"id": req["id"], "result": {"text": "Your tab:", "image": "/9j/AAAA"}}) + "\n")
        self.app.stdin.flush()
        t.join(5)
        content, is_error = got["r"]
        self.assertFalse(is_error)
        self.assertEqual(content[1], {"type": "image", "data": "/9j/AAAA", "mimeType": "image/jpeg"})

    def test_answers_go_to_whoever_asked(self):
        (t1, got1), (t2, got2) = self.call("browser_snapshot", {}), self.call("browser_back", {})
        reqs = {r["tool"]: r for r in (json.loads(self.app.stdout.readline()) for _ in range(2))}
        for tool in ("browser_back", "browser_snapshot"):  # answered the other way round
            self.app.stdin.write(json.dumps({"id": reqs[tool]["id"], "result": {"text": tool}}) + "\n")
            self.app.stdin.flush()
        t1.join(5), t2.join(5)
        self.assertEqual(got1["r"][0][0]["text"], "browser_snapshot")
        self.assertEqual(got2["r"][0][0]["text"], "browser_back")

    def test_the_app_going_away_answers_what_waits(self):
        t, got = self.call("browser_click", {"ref": "e4"})
        json.loads(self.app.stdout.readline())
        self.app.stdin.close()
        t.join(5)
        self.assertEqual(got["r"], ([{"type": "text", "text": "The Tatami Room app closed before the browser answered."}], True))
        self.app.wait(5)
        self.assertFalse(os.path.exists(browser.SOCK))
        self.assertEqual(browser.answer(Who(), "browser_snapshot", {}), ([{"type": "text", "text": browser.CLOSED}], True))

    def test_only_browser_tools_get_through(self):
        conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        conn.settimeout(5)
        conn.connect(browser.SOCK)
        conn.sendall(json.dumps({"agent": "dusk", "tool": "room_post", "args": {}}).encode() + b"\n")
        self.assertEqual(conn.recv(100), b"")  # hung up on, and nothing reached the app
        conn.close()
        t, got = self.call("browser_snapshot", {})
        req = json.loads(self.app.stdout.readline())
        self.assertEqual(req["tool"], "browser_snapshot")
        self.app.stdin.write(json.dumps({"id": req["id"], "result": {"text": "ok"}}) + "\n")
        self.app.stdin.flush()
        t.join(5)
        self.assertEqual(got["r"][0][0]["text"], "ok")

    def test_the_socket_is_yours_alone(self):
        self.assertEqual(os.stat(browser.SOCK).st_mode & 0o077, 0)
        self.assertEqual(os.stat(os.path.dirname(browser.SOCK)).st_mode & 0o777, 0o700)


class Channel(unittest.TestCase):
    """The browser tools come with the team channel, for any agent that has it."""

    def rpc(self, calls, wait=0):
        env = dict(os.environ, TATAMI_ID="sky", TATAMI_AGENT="codex")
        env.pop("WSL_INTEROP", None)
        p = subprocess.Popen([sys.executable, os.path.join(HERE, "tatami_mcp.py")], env=env, cwd=SCRATCH,
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        for c in [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}] + calls:
            p.stdin.write(json.dumps(c) + "\n")
        p.stdin.flush()
        out = [json.loads(p.stdout.readline()) for _ in range(len(calls) + 1)]
        p.stdin.close()
        p.wait(10)
        p.stdout.close()
        return out[1:]

    def test_listed_with_the_rooms_tools(self):
        [res] = self.rpc([{"jsonrpc": "2.0", "id": 2, "method": "tools/list"}])
        names = [t["name"] for t in res["result"]["tools"]]
        self.assertIn("room_read", names)
        self.assertEqual([n for n in names if n.startswith("browser_")], [t["name"] for t in browser.TOOLS])

    def test_without_the_app_it_says_so(self):
        [res] = self.rpc([{"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                           "params": {"name": "browser_open", "arguments": {"url": "https://example.com"}}}])
        self.assertEqual(res["result"], {"content": [{"type": "text", "text": browser.CLOSED}], "isError": True})

    def test_a_slow_page_doesnt_hold_up_the_room(self):
        app = subprocess.Popen([sys.executable, os.path.join(HERE, "browser.py"), "relay"],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        app.stdout.readline()
        try:
            def late():  # the app answers the page after the room's own tool has had its answer
                req = json.loads(app.stdout.readline())
                time.sleep(1)
                app.stdin.write(json.dumps({"id": req["id"], "result": {"text": "loaded"}}) + "\n")
                app.stdin.flush()
            threading.Thread(target=late, daemon=True).start()
            first, second = self.rpc([
                {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "browser_open", "arguments": {"url": "https://a.test"}}},
                {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "room_members", "arguments": {}}}])
            self.assertEqual((first["id"], second["id"]), (3, 2))
            self.assertEqual(second["result"]["content"][0]["text"], "loaded")
        finally:
            app.stdin.close()
            app.wait(5)
            app.stdout.close()


if __name__ == "__main__":
    unittest.main()
