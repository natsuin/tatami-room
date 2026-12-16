#!/usr/bin/env python3
"""The browser in the Tatami Room app, for every agent on the desk: Claude, Gemini and Codex alike.

The browser itself is in the app (app/browser.js): real pages over the desk, which the user watches
and is signed in to their sites in, with a tab of its own for each agent. Agents work it through the
team channel's browser_* tools (TOOLS here, which tatami_mcp serves next to the room's), so whatever
has the channel as an MCP server has the browser too, whichever company made it.

The app runs `tatami browser-relay` through a wsl.exe of its own, as it does its terminals. The relay
listens on a socket only you can open (~/.local/state/tatami/browser/relay.sock) and passes each tool
call to the app over its pipes, one JSON line each way, and the app's answer back. While the app is
closed there's no relay, and the tools say so.
"""
import json
import os
import socket
import sys
import threading

HOME = os.environ.get("TATAMI_HOME") or os.path.expanduser("~/.local/state/tatami")
SOCK = os.path.join(HOME, "browser", "relay.sock")
# How long a tool call waits for the app. The app answers well within it: it gives a page about 20 s
# to load, and the user 45 s to allow a click before it says it's still waiting for them.
WAIT = 75
CLOSED = ("The browser is in the Tatami Room app, and the app isn't open. Ask the user to open "
          "Tatami Room, then try again.")
MAX_LINE = 1 << 20

GATE = ("A click that would submit, apply, pay, send or order something waits until the user allows it "
        "in the browser.")
TOOLS = [
    {"name": "browser_open",
     "description": "Open a web page in the Tatami Room browser: a real browser in the Tatami Room app, which "
                    "the user watches and is signed in to their sites in. You work in a tab of your own. "
                    "Returns the page's outline, as browser_snapshot does. " + GATE + " If a page wants a "
                    "CAPTCHA, a password or payment details, ask the user to do that part in the browser.",
     "inputSchema": {"type": "object", "properties": {
         "url": {"type": "string", "description": "An http or https address"},
         "new_tab": {"type": "boolean", "description": "Open it in a new tab of yours instead of the one you're on"}},
         "required": ["url"]}},
    {"name": "browser_snapshot",
     "description": "Your tab's page as an outline: its address, title and text, with a ref (like e12) on "
                    "everything you can click or fill in. The other browser tools take these refs; a ref "
                    "works for as long as its element is on the page.",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "browser_click",
     "description": "Click something on your tab's page by its ref: a link, a button, a checkbox, a tab, an "
                    "option. Returns the page's outline after the click. " + GATE,
     "inputSchema": {"type": "object", "properties": {
         "ref": {"type": "string", "description": "The element's ref, from the outline"}},
         "required": ["ref"]}},
    {"name": "browser_fill",
     "description": "Fill in form fields on your tab's page. Text boxes: the text replaces what's there. "
                    "Drop-downs: the text of the option to pick. Checkboxes and radio buttons: true or false. "
                    "File uploads: the file's path (a WSL or a Windows path). Returns how each field reads now.",
     "inputSchema": {"type": "object", "properties": {
         "fields": {"type": "array", "items": {"type": "object", "properties": {
             "ref": {"type": "string", "description": "The field's ref, from the outline"},
             "value": {"type": "string"}}, "required": ["ref", "value"]}}},
         "required": ["fields"]}},
    {"name": "browser_press",
     "description": "Press a key on your tab's page, where its focus is: Enter, Tab, Escape, Backspace, "
                    "Delete, Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, PageUp, PageDown, Home or End. "
                    "Returns the page's outline after it. Enter that would send a form is held for the "
                    "user's OK, as a click on its button would be.",
     "inputSchema": {"type": "object", "properties": {"key": {"type": "string"}}, "required": ["key"]}},
    {"name": "browser_screenshot",
     "description": "A picture of what your tab shows right now, for when the outline isn't enough: a "
                    "layout, a picture, something to show the user.",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "browser_back",
     "description": "Go back a page in your tab. Returns the page's outline.",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "browser_tabs",
     "description": "List your tabs in the Tatami Room browser (a page can open new ones), or switch to "
                    "or close one of them by its number.",
     "inputSchema": {"type": "object", "properties": {
         "action": {"type": "string", "enum": ["list", "switch", "close"]},
         "tab": {"type": "integer", "description": "For switch and close: the tab's number, from list"}}}},
]
NAMES = {t["name"] for t in TOOLS}


# ---- an agent's side: a tool call, through the relay to the app ----

def answer(agent, name, args):
    """A browser_* tool call: MCP content blocks, and whether it went wrong."""
    req = {"agent": agent.id, "kind": agent.kind, "tool": name, "args": args if isinstance(args, dict) else {}}
    conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    conn.settimeout(WAIT)
    try:
        conn.connect(SOCK)
    except OSError:
        conn.close()
        return [{"type": "text", "text": CLOSED}], True
    try:
        conn.sendall(json.dumps(req).encode() + b"\n")
        data = b""
        while not data.endswith(b"\n") and len(data) < 32 * MAX_LINE:
            chunk = conn.recv(65536)
            if not chunk:
                break
            data += chunk
        res = json.loads(data)
    except socket.timeout:
        return [{"type": "text", "text": "The Tatami Room browser didn't answer in time. Call browser_snapshot "
                                         "to see where your tab is."}], True
    except (OSError, ValueError):
        return [{"type": "text", "text": CLOSED}], True
    finally:
        conn.close()
    content = [{"type": "text", "text": str(res.get("text") or "")}]
    if isinstance(res.get("image"), str) and res["image"]:
        content.append({"type": "image", "data": res["image"], "mimeType": "image/jpeg"})
    return content, bool(res.get("error"))


# ---- the relay: what the app runs, between the socket and its pipes ----

def relay():
    folder = os.path.dirname(SOCK)
    os.makedirs(folder, mode=0o700, exist_ok=True)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    if os.path.exists(SOCK):  # a relay from before the app last went away; its pipes are gone too
        os.remove(SOCK)
    old = os.umask(0o077)
    server.bind(SOCK)
    os.umask(old)
    mine = os.stat(SOCK).st_ino
    server.listen(16)
    waiting, lock, out = {}, threading.Lock(), threading.Lock()
    count = [0]

    def send(obj):
        with out:
            sys.stdout.write(json.dumps(obj) + "\n")
            sys.stdout.flush()

    def take(conn):
        try:
            conn.settimeout(10)
            data = b""
            while not data.endswith(b"\n"):
                chunk = conn.recv(65536)
                if not chunk or len(data) > MAX_LINE:
                    raise ValueError("no request")
                data += chunk
            req = json.loads(data)
            if not isinstance(req, dict) or req.get("tool") not in NAMES:
                raise ValueError("not a browser tool")
        except (OSError, ValueError):
            conn.close()
            return
        conn.settimeout(None)
        with lock:
            count[0] += 1
            rid = count[0]
            waiting[rid] = conn
        send({"id": rid, "agent": str(req.get("agent", "")), "kind": str(req.get("kind", "")),
              "tool": req["tool"], "args": req.get("args") if isinstance(req.get("args"), dict) else {}})

    def accept():
        while True:
            try:
                conn, _ = server.accept()
            except OSError:
                return
            threading.Thread(target=take, args=(conn,), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()
    send({"hello": True})
    try:
        for line in sys.stdin:  # the app's answers, until it goes away
            try:
                res = json.loads(line)
                rid = int(res["id"])
            except (ValueError, KeyError, TypeError):
                continue
            with lock:
                conn = waiting.pop(rid, None)
            if conn:
                try:
                    conn.sendall(json.dumps(res.get("result") or {}).encode() + b"\n")
                except OSError:
                    pass
                conn.close()
    finally:
        try:
            if os.stat(SOCK).st_ino == mine:
                os.remove(SOCK)
        except OSError:
            pass
        server.close()
        with lock:
            for conn in waiting.values():
                try:
                    conn.sendall(json.dumps({"text": "The Tatami Room app closed before the browser answered.",
                                             "error": True}).encode() + b"\n")
                except OSError:
                    pass
                conn.close()


if __name__ == "__main__":
    if sys.argv[1:2] == ["relay"]:
        relay()
    else:
        sys.exit("usage: browser.py relay   (what the Tatami Room app runs)")
