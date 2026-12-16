// The Tatami Room browser: web pages over the desk, beside the terminal panel, that you browse and sign
// in to your sites in, and that every agent on the desk works through the team channel's browser_* tools
// (tatami/browser.py), whichever company made it. Each agent gets tabs of its own; the bar along the top
// shows them all in their agents' colours. A click that would submit, apply, pay, send or order waits
// for you: a strip drops from the bar naming the agent and the button, with Allow and Stop.
//
// An agent's tab is worked through its own debugger, in this process (browser-cdp.js): no port is opened.
// Logins are kept in a session of the browser's own, apart from the desk's.
"use strict";
const { Menu, Notification, WebContentsView, clipboard, ipcMain, session } = require("electron");
const fs = require("fs");
const path = require("path");
const { Page, Gone } = require("./browser-cdp.js");

const PARTITION = "persist:tatami-browser";
const BAR = 46;           // the bar: back, forward, reload, the tabs, the address
const ASK = 62;           // the strip that drops from it to ask for your OK
const ASK_WAIT = 45000;   // how long a tool call waits on your answer before saying it's still waiting
const YOU = "you";        // the owner of the tabs you open yourself
const PERMIT = new Set(["clipboard-sanitized-write", "fullscreen"]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nameOf = (id) => (id === YOU ? "You" : String(id).split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" "));

class Browser {
  // win: the app's window. look(agentId) -> { tint } for its colour. downloads: where downloads go.
  // distro: the WSL distro, for agents' file paths. icon: for notifications. changed(open): tells the desk.
  constructor({ win, look, downloads, distro, icon, changed, keys }) {
    this.win = win;
    this.appKeys = keys || (() => {});   // the app's own keys (Ctrl+` for the terminal), from a page too
    this.look = look || (() => ({}));
    this.downloads = downloads;
    this.distro = distro;
    this.icon = icon;
    this.changed = changed || (() => {});
    this.tabs = [];
    this.count = 0;
    this.current = new Map();   // agent -> the tab its tools work on
    this.shown = null;          // the tab on screen
    this.open = false;
    this.tucked = false;
    this.area = { x: 0, y: 64, width: 800, height: 600 };
    this.asks = new Map();      // tab id -> an agent's click waiting for your OK
    this.ses = session.fromPartition(PARTITION);
    // Sites see the Chrome it is, not the app around it: some refuse sign-ins from "Electron".
    this.ses.setUserAgent(this.ses.getUserAgent().replace(/\s(?:Electron|tatami-room|Tatami Room)\/\S+/gi, ""));
    this.ses.setPermissionRequestHandler((_wc, permission, done) => done(PERMIT.has(permission)));
    this.ses.setPermissionCheckHandler((_wc, permission) => PERMIT.has(permission));
    this.ses.on("will-download", (_e, item, wc) => {
      const to = path.join(this.downloads, item.getFilename());
      item.setSavePath(to);
      const tab = this.tabs.find((t) => t.wc === wc);
      item.once("done", (_e2, state) => tab?.notes.push(state === "completed"
        ? `A download finished: ${to} (on Windows).` : `A download didn't finish (${state}).`));
    });
    this.bar = new WebContentsView({ webPreferences: { preload: path.join(__dirname, "browser-bar-preload.js"),
      contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false } });
    this.bar.setBackgroundColor("#14101f");
    this.bar.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    this.bar.webContents.on("will-navigate", (e) => e.preventDefault());
    this.bar.webContents.loadFile(path.join(__dirname, "browser-bar.html"));
    this.bar.webContents.once("did-finish-load", () => this.update());
    this.bar.setVisible(false);
    win.contentView.addChildView(this.bar);
    this.listen();
  }

  // ---- what you see ----

  layout(area) {
    if (area) this.area = area;
    const { x, y, width, height } = this.area, asking = this.shown !== null && this.asks.get(this.shown)?.open;
    this.bar.setBounds({ x, y, width, height: Math.min(height, BAR + (asking ? ASK : 0)) });
    // Every tab keeps the browser's size, shown or not, so an agent's tab lays out and takes clicks
    // like the one on screen. The ones not on screen sit just off the window's edge.
    for (const t of this.tabs) {
      const here = t.id === this.shown && this.open && !this.tucked;
      t.view.setBounds({ x: here ? x : -(width + 40), y: y + BAR, width: Math.max(1, width), height: Math.max(1, height - BAR) });
    }
    this.bar.setVisible(this.open && !this.tucked && width > 0);
  }

  toggle(open = !this.open) {
    if (open) this.show(this.shown ?? this.newestTab()?.id ?? this.newTab(YOU).id);
    else this.hide();
  }

  show(id, focus = true) {
    const tab = this.tab(id);
    if (!tab) return;
    this.shown = tab.id;
    const opening = !this.open;
    this.open = true;
    tab.seen = true;
    this.layout();
    this.update();
    if (focus) (tab.wc.getURL() === "about:blank" && tab.owner === YOU ? this.bar.webContents : tab.wc).focus();
    if (opening) this.changed(true);
    if (focus && tab.wc.getURL() === "about:blank" && tab.owner === YOU) this.bar.webContents.send("bar:address");
  }

  hide() {
    if (!this.open) return;
    this.open = false;
    this.layout();
    this.changed(false);
    this.win.webContents.focus();
  }

  tuck(on) {   // put away while a menu from the desk's bar opens over it
    this.tucked = !!on && this.open;
    this.layout();
  }

  async picture() {   // what it looks like now, for the desk to show in its place while it's put away
    if (!this.open || this.tucked || this.shown === null) return null;
    const tab = this.tab(this.shown);
    let bar, page;
    try {
      [bar, page] = await Promise.all([this.bar.webContents.capturePage(), tab.wc.capturePage()]);
    } catch {
      return null;   // the GPU had nothing to give: the menu opens without the browser put away
    }
    if (bar.isEmpty() || page.isEmpty()) return null;
    return { bar: "data:image/jpeg;base64," + bar.toJPEG(90).toString("base64"),
      page: "data:image/jpeg;base64," + page.toJPEG(85).toString("base64"), barHeight: BAR };
  }

  // The desk brought up an agent's terminal: while the browser's open, its tab comes up with it.
  follow(agent) {
    const id = this.current.get(agent);
    if (this.open && id !== undefined && this.tab(id)) this.show(id, false);
  }

  update() {
    if (this.bar.webContents.isLoading()) return;
    const ask = this.shown !== null ? this.asks.get(this.shown) : null;
    const tabs = this.tabs.map((t) => ({ id: t.id, owner: t.owner, name: nameOf(t.owner), tint: this.tint(t.owner),
      title: t.wc.getTitle() || "", url: t.wc.getURL(), loading: t.wc.isLoading(), shown: t.id === this.shown,
      asking: !!this.asks.get(t.id)?.open, fresh: !t.seen }));
    const s = this.tab(this.shown);
    this.bar.webContents.send("bar:state", { tabs,
      here: s ? { url: s.wc.getURL(), back: s.wc.navigationHistory.canGoBack(), forward: s.wc.navigationHistory.canGoForward(),
        loading: s.wc.isLoading(), owner: s.owner === YOU ? "" : nameOf(s.owner), tint: this.tint(s.owner) } : null,
      ask: ask?.open ? { who: nameOf(ask.agent), tint: this.tint(ask.agent), say: ask.say } : null });
  }

  tint(owner) {
    return owner === YOU ? "#f7e9f2" : this.look(owner)?.tint || "#c3a6ff";
  }

  // ---- tabs ----

  tab(id) {
    return this.tabs.find((t) => t.id === id) || null;
  }

  newestTab() {
    return this.tabs[this.tabs.length - 1] || null;
  }

  newTab(owner, opened = null) {   // opened: what Electron gives for a page's pop-up, to adopt
    const view = new WebContentsView(opened ? { webContents: opened.webContents, webPreferences: opened.webPreferences }
      : { webPreferences: { partition: PARTITION,
      sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false } });
    view.setBackgroundColor("#ffffff");
    const tab = { id: ++this.count, owner, view, wc: view.webContents, page: null, queue: Promise.resolve(), notes: [],
      seen: false };
    // A page that has never loaded has no renderer yet, and the debugger's page commands would wait for one
    // forever: a new tab starts on a blank page. (A pop-up is already on its way to its page.)
    tab.ready = opened ? Promise.resolve() : tab.wc.loadURL("about:blank").catch(() => {});
    this.tabs.push(tab);
    const wc = tab.wc;
    wc.setWindowOpenHandler(({ url }) => {
      if (!/^https?:/i.test(url)) return { action: "deny" };
      return { action: "allow", outlivesOpener: true, createWindow: (options) => {
        const popup = this.newTab(owner, options);
        if (owner !== YOU && this.current.get(owner) === tab.id) {
          this.current.set(owner, popup.id);
          tab.notes.push(`The page opened a new tab, and you're on it now (tab ${popup.id}). browser_tabs lists your tabs.`);
          popup.notes.push(...tab.notes.splice(0));
        }
        if (this.shown === tab.id && this.open) this.show(popup.id, false);
        return popup.wc;
      } };
    });
    const allowed = (e, url) => { if (!/^(https?:|about:blank|data:|blob:)/i.test(url)) e.preventDefault(); };
    wc.on("will-navigate", allowed);
    wc.on("will-redirect", allowed);
    for (const ev of ["page-title-updated", "did-navigate", "did-navigate-in-page", "did-start-loading", "did-stop-loading"]) {
      wc.on(ev, () => this.update());
    }
    wc.on("context-menu", (_e, p) => this.menu(tab, p));
    wc.on("before-input-event", (e, input) => this.keys(e, input, tab));
    wc.once("destroyed", () => this.drop(tab));
    this.win.contentView.addChildView(view);
    this.win.contentView.addChildView(this.bar);   // the bar stays on top, for its strip to drop over the page
    this.layout();
    this.update();
    return tab;
  }

  close(id) {
    const tab = this.tab(id);
    if (!tab) return;
    this.drop(tab);
    this.win.contentView.removeChildView(tab.view);
    tab.wc.close();
  }

  drop(tab) {
    const i = this.tabs.indexOf(tab);
    if (i < 0) return;
    this.tabs.splice(i, 1);
    this.asks.get(tab.id)?.answer(false);
    for (const [agent, id] of this.current) if (id === tab.id) this.current.delete(agent);
    if (this.shown === tab.id) {
      const next = this.tabs[Math.min(i, this.tabs.length - 1)];
      this.shown = next ? next.id : null;
      if (!next) this.hide();
    }
    this.layout();
    this.update();
  }

  keys(e, input, tab) {
    this.appKeys(e, input);
    if (input.type !== "keyDown" || (input.control && input.key === "`")) return;
    const k = input.key.toLowerCase();
    if (k === "f5" || (input.control && k === "r")) tab.wc.reload();
    else if (input.alt && k === "arrowleft") tab.wc.navigationHistory.goBack();
    else if (input.alt && k === "arrowright") tab.wc.navigationHistory.goForward();
    else if (input.control && k === "l") { this.bar.webContents.focus(); this.bar.webContents.send("bar:address"); }
    else if (input.control && k === "t") this.show(this.newTab(YOU).id);
    else if (input.control && k === "w") this.close(tab.id);
    else return;
    e.preventDefault();
  }

  menu(tab, p) {
    const items = [];
    if (p.linkURL && /^https?:/i.test(p.linkURL)) {
      items.push({ label: "Open link in a new tab", click: () => { const t = this.newTab(YOU); t.wc.loadURL(p.linkURL); this.show(t.id); } },
        { label: "Copy link", click: () => clipboard.writeText(p.linkURL) }, { type: "separator" });
    }
    if (p.isEditable) items.push({ role: "cut", enabled: p.editFlags.canCut }, { role: "copy", enabled: p.editFlags.canCopy },
      { role: "paste", enabled: p.editFlags.canPaste }, { role: "selectAll" });
    else if (p.selectionText) items.push({ role: "copy" });
    items.push(...(items.length ? [{ type: "separator" }] : []), { label: "Back", enabled: tab.wc.navigationHistory.canGoBack(),
      click: () => tab.wc.navigationHistory.goBack() }, { label: "Reload", click: () => tab.wc.reload() });
    Menu.buildFromTemplate(items).popup({ window: this.win });
  }

  // ---- the bar ----

  listen() {
    const fromBar = (e) => e.sender === this.bar.webContents;
    ipcMain.on("bar:show", (e, id) => { if (fromBar(e)) this.show(Number(id)); });
    ipcMain.on("bar:close", (e, id) => { if (fromBar(e)) this.close(Number(id)); });
    ipcMain.on("bar:new", (e) => { if (fromBar(e)) this.show(this.newTab(YOU).id); });
    ipcMain.on("bar:hide", (e) => { if (fromBar(e)) this.hide(); });
    ipcMain.on("bar:go", (e, text) => {
      const tab = this.tab(this.shown);
      if (!fromBar(e) || !tab) return;
      tab.wc.loadURL(this.address(String(text))).catch(() => {});
      tab.wc.focus();
    });
    ipcMain.on("bar:nav", (e, how) => {
      const tab = this.tab(this.shown);
      if (!fromBar(e) || !tab) return;
      if (how === "back") tab.wc.navigationHistory.goBack();
      else if (how === "forward") tab.wc.navigationHistory.goForward();
      else if (how === "reload") tab.wc.reload();
      else if (how === "stop") tab.wc.stop();
    });
    ipcMain.on("bar:answer", (e, yes) => {
      const ask = this.shown !== null && this.asks.get(this.shown);
      if (fromBar(e) && ask?.open) ask.answer(yes === true);
    });
  }

  // What you typed in the address field: an address, or something to search for.
  address(text) {
    const s = text.trim();
    if (/^https?:\/\//i.test(s)) return s;
    if (/^(localhost|127(\.\d+){3}|\[::1\])(:\d+)?(\/\S*)?$/i.test(s)) return "http://" + s;   // this PC: plain http
    if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(s)) return "https://" + s;
    return "https://duckduckgo.com/?q=" + encodeURIComponent(s);
  }

  // ---- your OK ----

  async gate(tab, agent, { what, say, ref, run, t }) {
    let ask = this.asks.get(tab.id);
    if (!ask) {
      ask = { agent, what, say: say || what, ref, open: true };
      ask.result = new Promise((resolve) => {
        ask.answer = async (yes) => {
          if (!ask.open) return;
          ask.open = false;
          this.mark(tab, t, false);
          this.layout();
          this.update();
          if (!yes) return resolve(`The user said no to ${what}. Ask them in your own window what they'd like instead.`);
          try {   // at once, not through the tab's queue: the call that asked holds it while it waits
            tab.page.busy = true;
            resolve(await run());
          } catch (e) {
            resolve(e instanceof Gone ? e.message : `The click didn't go through: ${e.message}`);
          } finally {
            tab.page.busy = false;
          }
        };
      });
      this.asks.set(tab.id, ask);
      this.mark(tab, t, true);
      if (!this.open || this.shown !== tab.id) this.show(tab.id, false);
      this.layout();
      this.update();
      this.bar.webContents.focus();
      if (!this.win.isFocused() && Notification.isSupported()) {
        const n = new Notification({ title: `${nameOf(agent)} wants your OK`, icon: this.icon,
          body: `To go ahead with ${what} in the Tatami Room browser.` });
        n.on("click", () => { this.win.show(); this.win.focus(); this.show(tab.id); });
        n.show();
      }
    }
    const r = await Promise.race([ask.result, sleep(ASK_WAIT).then(() => null)]);
    if (r === null) {
      return { waiting: true, text: `Waiting for the user to allow ${what} in the browser: they haven't answered yet. ` +
        `${this.again(ask)} to keep waiting. Don't do anything else on the page meanwhile.` };
    }
    if (this.asks.get(tab.id) === ask) this.asks.delete(tab.id);
    return r;
  }

  // While it waits, what it would click wears a sakura ring on the page.
  async mark(tab, t, on) {
    if (!t || !tab.page) return;
    await tab.page.call(t, function (on) {
      if (on) {
        this.dataset.tatamiOutline = this.style.outline;
        this.style.outline = "3px solid #ff85c0";
        this.style.outlineOffset = "3px";
      } else if ("tatamiOutline" in this.dataset) {
        this.style.outline = this.dataset.tatamiOutline;
        this.style.outlineOffset = "";
        delete this.dataset.tatamiOutline;
      }
    }, on).catch(() => {});
  }

  // ---- agents' tools ----

  // A WSL path, or a Windows one, as Chromium on Windows can read it.
  file(p) {
    const s = String(p).trim().replace(/^"(.*)"$/, "$1");
    let win;
    if (/^[a-z]:[\\/]/i.test(s) || s.startsWith("\\\\")) win = s;
    else if (/^\/mnt\/[a-z](\/|$)/i.test(s)) win = `${s[5].toUpperCase()}:${s.slice(6).replace(/\//g, "\\") || "\\"}`;
    else if (s.startsWith("/")) win = `\\\\wsl.localhost\\${this.distro}${s.replace(/\//g, "\\")}`;
    else throw new Gone(`give the file's whole path (like /home/you/cv.pdf or C:\\Users\\you\\cv.pdf), not ${JSON.stringify(s)}`);
    if (!fs.existsSync(win)) throw new Gone(`there's no file at ${s}`);
    return win;
  }

  async pageOf(tab) {
    if (tab.page) return tab.page;
    await tab.ready;
    const dbg = tab.wc.debugger;
    if (!dbg.isAttached()) dbg.attach("1.3");
    const page = new Page({
      send: (method, params, sid) => dbg.sendCommand(method, params || {}, sid),
      on: (listener) => dbg.on("message", (_e, method, params, sid) => listener(method, params, sid || undefined)),
    }, {
      gate: (ask) => this.gate(tab, ask.agent || tab.agentNow, ask),
      file: (p) => this.file(p),
      picture: async () => (await tab.wc.capturePage()).toJPEG(75).toString("base64"),
      onScreen: () => this.onScreen(tab),
    });
    await page.start();
    tab.page = page;
    return page;
  }

  // Whether the tab is drawn in the window: the one on screen, with the browser open and not put away under
  // a menu. (A covered or minimized window still counts: real input reaches it.)
  onScreen(tab) {
    return this.open && !this.tucked && this.shown === tab.id && !this.win.isDestroyed();
  }

  // One thing at a time in a tab, with the page told an agent is at work (for dialogs it puts up).
  work(tab, fn) {
    const run = tab.queue.then(async () => {
      const page = await this.pageOf(tab);
      page.busy = true;
      try {
        return await fn(page);
      } finally {
        page.busy = false;
      }
    });
    tab.queue = run.catch(() => {});
    return run;
  }

  agentTab(agent) {
    const tab = this.tab(this.current.get(agent));
    if (!tab) throw new Gone("You have no tab in the Tatami Room browser (or the user closed it): open a page with browser_open.");
    return tab;
  }

  // A tool call from an agent, through the relay: { text, image?, error? }.
  async handle({ agent, tool, args = {} }) {
    agent = String(agent || "agent");
    try {
      return await this.tool(agent, tool, args);
    } catch (e) {
      if (e instanceof Gone) return { text: e.message, error: true };
      return { text: `The Tatami Room browser ran into a problem: ${e.message}`, error: true };
    }
  }

  async tool(agent, tool, args) {
    if (tool === "browser_open") {
      let url = String(args.url || "").trim();
      if (!/^https?:\/\//i.test(url)) {
        if (/^[a-z][\w+.-]*:/i.test(url)) throw new Gone(`Only http and https pages open in the Tatami Room browser, not ${url}.`);
        url = "https://" + url;
      }
      let tab = args.new_tab ? null : this.tab(this.current.get(agent));
      if (tab && this.asks.get(tab.id)?.open) throw new Gone(this.stillAsking(tab));
      if (!tab) {
        tab = this.newTab(agent);
        this.current.set(agent, tab.id);
        const there = this.tab(this.shown);
        if (!this.open || !there || there.owner === agent || (there.owner === YOU && there.wc.getURL() === "about:blank")) {
          this.show(tab.id, false);
        }
      }
      return { text: await this.work(tab, async (page) => {
        await page.open(url);
        return page.report(this.lead(tab));
      }) };
    }
    if (tool === "browser_tabs") return { text: this.tabsTool(agent, args) };
    const tab = this.agentTab(agent);
    tab.agentNow = agent;
    const ask = this.asks.get(tab.id);
    const again = ask && (ask.ref === "Enter" ? tool === "browser_press" && /^enter$/i.test(String(args.key || "").trim())
      : tool === "browser_click" && ask.ref === String(args.ref || "").trim());
    if (again) {
      const r = await this.gate(tab, agent, ask);
      return r.waiting ? { text: r.text } : { text: await this.work(tab, (page) => page.report([...this.lead(tab), r])) };
    }
    if (ask && !ask.open && ask.agent === agent) {   // answered after the agent stopped waiting for it
      this.asks.delete(tab.id);
      tab.notes.unshift(`(About ${ask.what}: ${await ask.result})`);
    } else if (ask?.open && !["browser_snapshot", "browser_screenshot"].includes(tool)) {
      throw new Gone(this.stillAsking(tab));
    }
    if (tool === "browser_snapshot") return { text: await this.work(tab, (page) => page.report(this.lead(tab))) };
    if (tool === "browser_screenshot") {
      if (!this.onScreen(tab)) {
        return { text: "Your tab isn't the one on screen (the user is looking at another tab, or at the desk), so there's no " +
          "picture of it right now. browser_snapshot still reads it." };
      }
      const image = await this.work(tab, (page) => page.picture()).catch(() => null);
      if (!image) return { text: "The browser couldn't take a picture just now. browser_snapshot still reads the page.", error: true };
      return { text: `Your tab (${tab.wc.getURL()}) as it looks now:`, image };
    }
    if (tool === "browser_back") return { text: await this.work(tab, async (page) => page.report([...this.lead(tab), await page.back()])) };
    if (tool === "browser_fill") return { text: (await this.work(tab, (page) => page.fill(args.fields))).join("\n") };
    // A click or a key: one the user has to allow answers once they have.
    let r;
    if (tool === "browser_click") r = await this.work(tab, (page) => page.click(args.ref));
    else if (tool === "browser_press") r = await this.work(tab, (page) => page.pressKey(String(args.key || "")));
    else throw new Gone(`The Tatami Room browser has no tool called ${tool}.`);
    if (r && r.waiting) return { text: r.text };
    return { text: await this.work(tab, (page) => page.report([...this.lead(tab), r])) };
  }

  stillAsking(tab) {
    const ask = this.asks.get(tab.id);
    return `You're waiting for the user to allow ${ask.what}. ${this.again(ask)} to wait for their answer before anything else.`;
  }

  again(ask) {
    return ask.ref === "Enter" ? "Call browser_press with Enter again" : `Call browser_click on ${ask.ref} again`;
  }

  lead(tab) {
    const others = this.tabs.filter((t) => t.owner === tab.owner && t !== tab).length;
    return [...tab.notes.splice(0), `You're on tab ${tab.id}${others ? ` (you have ${others} more: browser_tabs lists them)` : ""}.`];
  }

  tabsTool(agent, { action = "list", tab: n } = {}) {
    if (action === "switch" || action === "close") {
      const tab = this.tab(Number(n));
      if (!tab || (tab.owner !== agent && tab.owner !== YOU)) throw new Gone(`There's no tab ${n} of yours. browser_tabs lists them.`);
      if (action === "close") {
        if (tab.owner === YOU) throw new Gone(`Tab ${n} is the user's own; only they close it.`);
        this.close(tab.id);
        return `Closed tab ${n}.`;
      }
      this.current.set(agent, tab.id);
      return `You're on tab ${tab.id} now: ${tab.wc.getTitle() || tab.wc.getURL()}. Call browser_snapshot to see it.` +
        (tab.owner === YOU ? " It's the user's own tab: they see what you do in it." : "");
    }
    const line = (t) => `- tab ${t.id}${this.current.get(agent) === t.id ? " (you're on it)" : ""}: ${t.wc.getTitle() || "(no title)"} - ${t.wc.getURL()}`;
    const mine = this.tabs.filter((t) => t.owner === agent), yours = this.tabs.filter((t) => t.owner === YOU);
    return [mine.length ? "Your tabs:" : "You have no tabs yet: browser_open opens one.", ...mine.map(line),
      ...(yours.length ? ["The user's own tabs (switch to one to work on the page they have open):", ...yours.map(line)] : [])].join("\n");
  }
}

module.exports = { Browser, BAR };
