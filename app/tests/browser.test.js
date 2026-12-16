// Tests for what the Tatami Room browser does in a tab (browser-cdp.js), against a real headless Chromium
// on test pages: the outline and its refs, real clicks into frames from other sites, a click something
// covers, filling every kind of field, file uploads (a hidden input's too), Enter in a form, and the
// user's OK before anything is sent. Chromium is talked to over a page's own DevTools connection, the
// way the app's in-process debugger talks to a tab.
//
//   CHROME=/path/to/chrome-headless-shell node app/tests/browser.test.js
"use strict";
const assert = require("assert/strict");
const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { Page, gated } = require("../browser-cdp.js");

const CHROME = process.env.CHROME || path.join(os.homedir(),
  ".cache/ms-playwright/chromium_headless_shell-1246/chrome-headless-shell-linux64/chrome-headless-shell");

const PAGES = {
  "/form.html": (port) => `<!doctype html><title>Apply - Acme</title>
<h1>Software Engineer</h1>
<p>We build things. <a href="/about.html">About us</a></p>
<form id="f" onsubmit="event.preventDefault(); out.textContent = 'sent ' + new FormData(this).get('first')">
  <label>First name <input name="first" required></label>
  <label for="pw">Password</label><input id="pw" type="password" value="hunter2">
  <label>Country <select name="country"><option value="">Pick one</option><option value="us">United States</option>
    <option value="jp">Japan</option></select></label>
  <label><input type="checkbox" name="agree"> I agree to the terms</label>
  <label>Resume <input type="file" name="resume"></label>
  <button type="button" id="up" onclick="document.getElementById('hidden').click()">Upload CV</button>
  <input type="file" id="hidden" style="display:none" onchange="cv.textContent = this.files[0].name">
  <span id="cv"></span>
  <textarea name="why" aria-label="Why us"></textarea>
  <input type="date" name="start" aria-label="Start date">
  <button type="submit">Submit application</button>
</form>
<p id="out"></p><p id="typed"></p>
<script>document.querySelector('[name=first]').addEventListener('input', (e) => typed.textContent = 'typed ' + e.target.value + ' ' + e.isTrusted)</script>
<div style="position:relative;width:200px"><button id="under" onclick="this.textContent='hit'">Covered button</button>
  <div style="position:absolute;inset:0;background:rgba(0,0,0,.2)">Cookie notice</div></div>
<iframe id="cross" src="http://localhost:${port}/inner.html" width="400" height="120" style="margin:30px"></iframe>
<iframe id="local" src="/local.html" width="300" height="80"></iframe>
<ul><li>Write code</li><li>Ship it</li></ul>`,
  "/inner.html": () => `<!doctype html><body style="margin:20px"><p>Step two</p>
<button onclick="document.body.dataset.clicked = 'yes'; this.textContent = 'Done'">Next step</button>
<input aria-label="Email" oninput="document.body.dataset.email = this.value"></body>`,
  "/local.html": () => `<!doctype html><button onclick="this.textContent = 'Pressed'">Local button</button>`,
  "/about.html": () => `<!doctype html><title>About</title><h1>About Acme</h1>`,
};

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const page = PAGES[req.url.split("?")[0]];
      res.writeHead(page ? 200 : 404, { "Content-Type": "text/html" });
      res.end(page ? page(server.address().port) : "no");
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function chrome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tatami-browser-test-"));
  const proc = spawn(CHROME, ["--headless", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--site-per-process",
    "--no-first-run", "--window-size=1200,900", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const port = await new Promise((resolve, reject) => {
    let err = "";
    proc.stderr.on("data", (d) => {
      err += d;
      const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(err);
      if (m) resolve(Number(m[1]));
    });
    proc.on("exit", () => reject(new Error("Chromium didn't start: " + err)));
  });
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let id = 0;
  const waiting = new Map(), listeners = [];
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) {
      const { resolve, reject } = waiting.get(m.id);
      waiting.delete(m.id);
      m.error ? reject(new Error(m.error.message)) : resolve(m.result);
    } else if (m.method) {
      for (const l of listeners) l(m.method, m.params, m.sessionId);
    }
  });
  const transport = {
    send: (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      waiting.set(++id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    }),
    on: (l) => listeners.push(l),
  };
  return { transport, close: () => { ws.close(); proc.kill(); } };
}

const refOf = (outline, pattern) => {
  const line = outline.split("\n").find((l) => pattern.test(l));
  assert.ok(line, `no line like ${pattern} in:\n${outline}`);
  return /\[((?:f\d+)?e\d+)\]/.exec(line)[1];
};

async function main() {
  const server = await serve(), base = `http://127.0.0.1:${server.address().port}`;
  const { transport, close } = await chrome();
  const asked = [];
  let answer = "allow", onScreen = true;
  const page = new Page(transport, {
    onScreen: () => onScreen,
    gate: async ({ label, what, run }) => {
      asked.push({ label, what });
      return answer === "allow" ? run() : `The user said no to ${what}.`;
    },
  });
  const evaluate = async (expr, sid) => (await transport.send("Runtime.evaluate", { expression: expr, returnByValue: true }, sid)).result.value;
  const results = [];
  const test = async (name, fn) => {
    try {
      await fn();
      results.push(`ok   ${name}`);
    } catch (e) {
      results.push(`FAIL ${name}\n${e.stack}`);
    }
  };
  try {
    await page.start();
    await page.open(`${base}/form.html`);
    let outline = await page.report();

    await test("the outline: address, title, headings, text, fields with refs and states", async () => {
      assert.match(outline, /^Address: http:\/\/127\.0\.0\.1:\d+\/form\.html$/m);
      assert.match(outline, /^Title: Apply - Acme$/m);
      assert.match(outline, /- heading "Software Engineer" \[level 1\]/);
      assert.match(outline, /- link "About us" \[e\d+\] -> \/about\.html/);
      assert.match(outline, /- textbox "First name" \[e\d+\] \[required\]/);
      assert.match(outline, /- checkbox "I agree to the terms" \[e\d+\] \[not checked\]/);
      assert.match(outline, /- button "Submit application" \[e\d+\]/);
      assert.match(outline, /- list:\n\s+- listitem: "Write code"\n\s+- listitem: "Ship it"/);
      assert.match(outline, /- textbox "First name" \[e\d+\] \[required\]\n/);
      assert.doesNotMatch(outline, /LabelText|- text: "First name"/);   // a label only says again what its field is called
      assert.match(outline, /- combobox "Country" \[e\d+\]: "Pick one" \[collapsed\] \[3 options\]/);
      assert.match(outline, /- button "Resume" \[e\d+\]: "No file chosen" \[file upload\]/);
      assert.match(outline, /- date "Start date" \[e\d+\]\n/);
      assert.doesNotMatch(outline, /hunter2/);
      assert.doesNotMatch(outline, /United States/);   // a <select>'s options don't flood the outline
    });

    await test("frames: a same-site one and one from another site, inline, with their own refs", async () => {
      assert.match(outline, /- button "Local button" \[e\d+\]/);
      assert.match(outline, /- frame "localhost:\d+":\n\s+- paragraph: "Step two"\n\s+- button "Next step" \[f\d+e\d+\]/);
    });

    await test("a real click in a frame from another site", async () => {
      const r = await page.click(refOf(outline, /button "Next step"/));
      assert.match(r, /^Clicked f\d+e\d+ \(button "Next step"\)\.$/);
      const [sid] = page.sessions.keys();
      assert.equal(await evaluate("document.body.dataset.clicked", sid), "yes");
    });

    await test("a click in a same-site frame", async () => {
      await page.click(refOf(outline, /button "Local button"/));
      assert.match(await page.outline(), /button "Pressed"/);
    });

    await test("typing into a frame from another site", async () => {
      const r = await page.fill([{ ref: refOf(outline, /textbox "Email"/), value: "me@example.com" }]);
      assert.deepEqual(r, [`${refOf(outline, /textbox "Email"/)}: "me@example.com"`]);
      const [sid] = page.sessions.keys();
      assert.equal(await evaluate("document.body.dataset.email", sid), "me@example.com");
    });

    await test("a covered button isn't clicked, and the agent hears what covers it", async () => {
      await assert.rejects(page.click(refOf(outline, /button "Covered button"/)), /div "Cookie notice" is in front of it/);
      assert.equal(await evaluate("document.getElementById('under').textContent"), "Covered button");
    });

    await test("filling in: text (real typing), a drop-down, a checkbox, a textarea, a date", async () => {
      const r = await page.fill([
        { ref: refOf(outline, /textbox "First name"/), value: "Carson" },
        { ref: refOf(outline, /combobox "Country"/), value: "japan" },
        { ref: refOf(outline, /checkbox "I agree/), value: "true" },
        { ref: refOf(outline, /textbox "Why us"/), value: "Because." },
        { ref: refOf(outline, /"Start date"/), value: "2027-01-04" },
        { ref: refOf(outline, /combobox "Country"/), value: "Atlantis" },
      ]);
      assert.match(r[0], /: "Carson"$/);
      assert.match(r[1], /: picked "Japan"$/);
      assert.match(r[2], /: checked$/);
      assert.match(r[3], /: "Because\."$/);
      assert.match(r[4], /: "2027-01-04"$/);
      assert.match(r[5], /no option reads "Atlantis"\. Its options: "Pick one", "United States", "Japan"/);
      assert.equal(await evaluate("document.getElementById('typed').textContent"), "typed Carson true");
      assert.equal(await evaluate("document.querySelector('[name=country]').value"), "jp");
      const again = await page.fill([{ ref: refOf(outline, /textbox "First name"/), value: "Sam" }]);
      assert.match(again[0], /: "Sam"$/);   // what was there is replaced
      assert.match(await page.outline(), /checkbox "I agree to the terms" \[e\d+\] \[checked\]/);
    });

    await test("a password is typed but never read back", async () => {
      const pw = refOf(await page.outline(), /textbox "Password"/);
      assert.deepEqual(await page.fill([{ ref: pw, value: "secret" }]), [`${pw}: typed (a password field, so it isn't read back)`]);
    });

    await test("file uploads: a file input, and a hidden one a button opens", async () => {
      const file = path.join(os.tmpdir(), "tatami-cv-test.pdf");
      fs.writeFileSync(file, "%PDF-1.4 test");
      const r = await page.fill([{ ref: refOf(outline, /button "Resume"/), value: file }]);
      assert.match(r[0], /attached "tatami-cv-test\.pdf"/);
      const clicked = await page.click(refOf(outline, /button "Upload CV"/));
      const m = /call browser_fill with ref (e\d+) and the file's path/.exec(clicked);
      assert.ok(m, clicked);
      assert.match((await page.fill([{ ref: m[1], value: file }]))[0], /attached "tatami-cv-test\.pdf"/);
      assert.equal(await evaluate("cv.textContent"), "tatami-cv-test.pdf");
    });

    await test("Submit waits for the user's OK, and a no leaves the form unsent", async () => {
      answer = "stop";
      const r = await page.click(refOf(outline, /button "Submit application"/));
      assert.equal(r, 'The user said no to button "Submit application".');
      assert.equal(asked.at(-1).label, "Submit application");
      assert.equal(await evaluate("out.textContent"), "");
    });

    await test("Enter in the form asks too, naming its button; with a yes it's sent", async () => {
      answer = "allow";
      await page.fill([{ ref: refOf(outline, /textbox "First name"/), value: "Carson" }]);
      const r = await page.pressKey("Enter");
      assert.equal(asked.at(-1).what, 'Enter, which sends the form (its button: "Submit application")');
      assert.equal(r, "Pressed Enter.");
      assert.equal(await evaluate("out.textContent"), "sent Carson");
    });

    await test("links aren't held, and the tab says where it went; back comes back", async () => {
      const n = asked.length;
      const r = await page.click(refOf(outline, /link "About us"/));
      assert.match(r, /The tab went to http:\/\/127\.0\.0\.1:\d+\/about\.html/);
      assert.equal(asked.length, n);
      assert.equal(await page.back(), "Went back.");
      assert.match(await page.url(), /form\.html$/);
    });

    await test("a tab out of sight: clicks, a checkbox, a frame from another site and Enter, from inside the page", async () => {
      onScreen = false;
      try {
        await page.open(`${base}/form.html`);
        const o = await page.report();
        const [sid] = page.sessions.keys();
        await page.click(refOf(o, /button "Next step"/));
        assert.equal(await evaluate("document.body.dataset.clicked", sid), "yes");
        assert.match((await page.fill([{ ref: refOf(o, /checkbox "I agree/), value: "true" }]))[0], /: checked$/);
        await page.fill([{ ref: refOf(o, /textbox "First name"/), value: "Out of sight" }]);
        answer = "allow";
        assert.equal(await page.pressKey("Enter"), "Pressed Enter.");
        assert.equal(asked.at(-1).label, "Submit application");
        assert.equal(await evaluate("out.textContent"), "sent Out of sight");
        const r = await page.click(refOf(o, /link "About us"/));
        assert.match(r, /The tab went to http:\/\/127\.0\.0\.1:\d+\/about\.html/);
        await page.back();
      } finally {
        onScreen = true;
      }
    });

    await test("a stale ref says so", async () => {
      await assert.rejects(page.click("e999999"), /isn't on the page any more/);
      await assert.rejects(page.click("button"), /isn't a ref/);
    });

    await test("which clicks are held", async () => {
      for (const s of ["Submit application", "Apply now", "Easy Apply", "Pay $40", "Send", "Place order", "Buy now", "Checkout"]) assert.ok(gated(s), s);
      for (const s of ["Next", "Continue", "Apply filters", "Apply coupon", "Save draft", "Resend code", "Upload CV"]) assert.ok(!gated(s), s);
    });

    await test("a screenshot", async () => {
      const jpeg = Buffer.from(await page.picture(), "base64");
      assert.equal(jpeg.subarray(0, 2).toString("hex"), "ffd8");
    });
  } finally {
    close();
    server.close();
  }
  console.log(results.join("\n"));
  const failed = results.filter((r) => r.startsWith("FAIL")).length;
  console.log(failed ? `${failed} failed` : `all ${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
