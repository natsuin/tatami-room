// What the Tatami Room browser does in a tab for an agent, through the Chrome DevTools Protocol:
// an outline of the page with a ref on everything you can click or fill in, clicks and keys as real
// input (what a person's hand sends, not events a script makes up), form filling and file uploads,
// into frames from other sites too. Nothing here is Electron's: browser.js joins it to a tab through
// the tab's own debugger (in the app's process, never a network port), and the tests run it against
// a plain headless Chromium (app/tests/browser.test.js).
"use strict";

const LOAD_WAIT = 20000;   // a page gets this long to load before the tool answers anyway
const SETTLE = 400;        // and this long after, for what it draws once loaded
const MAX_OUTLINE = 40000; // characters: a long page's outline stops there
const MAX_LINE = 1200;

// What an agent can click or fill in gets a ref. Roles as Chromium's accessibility tree names them.
const ACTIVE = new Set(["link", "button", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch",
  "slider", "spinbutton", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "treeitem", "listbox",
  "PopUpButton", "ToggleButton", "DisclosureTriangle", "TextField", "TextFieldWithComboBox", "gridcell", "columnheader",
  "Date", "DateTime", "InputTime"]);
// Fields whose insides are the browser's own (a date's day, month and year): one line, one ref.
const WHOLE = new Set(["Date", "DateTime", "InputTime"]);
// Parts of a page that make their own line, rather than being run together into the text around them.
const BLOCK = new Set(["paragraph", "listitem", "heading", "list", "table", "row", "rowgroup", "cell", "columnheader",
  "rowheader", "LabelText", "form", "group", "region", "main", "navigation", "banner", "contentinfo", "complementary",
  "article", "dialog", "alertdialog", "alert", "status", "blockquote", "figure", "definition", "term",
  "DescriptionList", "DescriptionListTerm", "DescriptionListDetail", "Section", "section", "Pre", "Figcaption",
  "legend", "Iframe", "IframePresentational", "RootWebArea", "img", "image", "separator", "tablist", "tabpanel",
  "menu", "menubar", "toolbar", "radiogroup", "grid", "tree", "MenuListPopup", "search", "Details", "summary"]);
// Wrappers that say nothing themselves: only what's in them shows.
const SILENT = new Set(["generic", "none", "presentation", "GenericContainer", "Section", "section", "Div",
  "Unknown", "InlineTextBox", "LineBreak", "Abbr", "Ruby", "Mark", "strong", "emphasis", "Canvas", "RootWebArea"]);
const STATES = ["checked", "selected", "expanded", "pressed", "disabled", "required", "invalid", "focused", "readonly"];

const KEYS = {
  Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, Tab: { code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { code: "Escape", windowsVirtualKeyCode: 27 }, Backspace: { code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { code: "Delete", windowsVirtualKeyCode: 46 }, Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  ArrowUp: { code: "ArrowUp", windowsVirtualKeyCode: 38 }, ArrowDown: { code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", windowsVirtualKeyCode: 37 }, ArrowRight: { code: "ArrowRight", windowsVirtualKeyCode: 39 },
  PageUp: { code: "PageUp", windowsVirtualKeyCode: 33 }, PageDown: { code: "PageDown", windowsVirtualKeyCode: 34 },
  Home: { code: "Home", windowsVirtualKeyCode: 36 }, End: { code: "End", windowsVirtualKeyCode: 35 },
};

// Clicks that send something off for good wait for the user's OK. "Apply" on a filter or a coupon doesn't.
const GATED = /\b(submit|apply|pay|send|place (?:my |your |the )?order|order now|buy|purchase|check ?out|donate|book now)\b/i;
const NOT_GATED = /\bapply\s+(?:filters?|changes|coupon|promo(?:\s+code)?|code|discount)\b/i;
const gated = (label) => GATED.test(label) && !NOT_GATED.test(label);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const clip = (s, n = MAX_LINE) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const q = (s) => JSON.stringify(clip(s));

class Gone extends Error {}

class Page {
  // transport: { send(method, params, sessionId) -> Promise, on(listener(method, params, sessionId)) }
  // hooks: { gate({ label, ref, run }) -> Promise<text>, file(path) -> path for Chromium (throws if missing),
  //          picture() -> Promise<base64 jpeg>, onScreen() -> whether the tab is the one on screen }
  constructor(transport, hooks = {}) {
    this.t = transport;
    this.hooks = hooks;
    this.sessions = new Map();   // a frame from another site, in a process of its own: sessionId -> { frameId, parent, n }
    this.serial = new Map();     // n -> sessionId (refs say which: f2e15 is node 15 in frame session 2)
    this.count = 0;
    this.mainFrame = null;
    this.loading = false;
    this.loaded = Promise.resolve();
    this.chooser = null;         // a file picker a click opened, held for browser_fill
    this.said = [];              // dialogs the page put up while an agent worked it
    this.busy = false;
    transport.on((method, params, sid) => this.event(method, params || {}, sid));
  }

  send(method, params = {}, sid) {
    return this.t.send(method, params, sid);
  }

  async start() {
    await this.send("Page.enable");
    await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    await this.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    this.mainFrame = (await this.send("Page.getFrameTree")).frameTree.frame.id;
  }

  event(method, p, sid) {
    if (method === "Target.attachedToTarget" && p.targetInfo?.type === "iframe") {
      const n = ++this.count;
      this.sessions.set(p.sessionId, { frameId: p.targetInfo.targetId, parent: sid, n });
      this.serial.set(n, p.sessionId);
      this.send("Page.enable", {}, p.sessionId).catch(() => {});
      this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, p.sessionId)
        .catch(() => {});
    } else if (method === "Target.detachedFromTarget") {
      const s = this.sessions.get(p.sessionId);
      if (s) this.serial.delete(s.n);
      this.sessions.delete(p.sessionId);
    } else if (sid !== undefined) {
      if (method === "Page.fileChooserOpened") this.chooser = { id: p.backendNodeId, sid };
      if (method === "Page.javascriptDialogOpening") this.dialog(p, sid);
    } else if (method === "Page.frameStartedLoading" && p.frameId === this.mainFrame) {
      this.loading = true;
      this.loaded = new Promise((done) => { this.doneLoading = done; });
    } else if (method === "Page.frameStoppedLoading" && p.frameId === this.mainFrame) {
      this.loading = false;
      this.doneLoading?.();
    } else if (method === "Page.frameNavigated" && !p.frame?.parentId) {
      this.mainFrame = p.frame.id;
    } else if (method === "Page.fileChooserOpened") {
      this.chooser = { id: p.backendNodeId, sid };
    } else if (method === "Page.javascriptDialogOpening") {
      this.dialog(p, sid);
    }
  }

  // While an agent works the page, a dialog it puts up (an alert, "Leave this page?") is answered
  // yes and told to the agent. While nobody's working it, it's the user's to answer.
  dialog(p, sid) {
    if (!this.busy) return;
    this.said.push(`The page said (${p.type}): ${q(clean(p.message))}${p.type === "alert" ? "" : ", and it was answered OK"}.`);
    this.send("Page.handleJavaScriptDialog", { accept: true }, sid).catch(() => {});
  }

  // ---- refs ----

  ref(n, id) {
    return n ? `f${n}e${id}` : `e${id}`;
  }

  target(ref) {
    const m = /^(?:f(\d+))?e(\d+)$/.exec(String(ref || "").trim());
    if (!m) throw new Gone(`"${ref}" isn't a ref. Refs look like e12 or f2e40: take them from browser_snapshot.`);
    const n = Number(m[1] || 0), sid = n ? this.serial.get(n) : undefined;
    if (n && !sid) throw new Gone(`${ref} was in a frame that's gone. Take a new browser_snapshot.`);
    return { ref, sid, id: Number(m[2]) };
  }

  async call(t, fn, ...args) {
    let object;
    try {
      ({ object } = await this.send("DOM.resolveNode", { backendNodeId: t.id }, t.sid));
    } catch {
      throw new Gone(`${t.ref} isn't on the page any more. Take a new browser_snapshot.`);
    }
    try {
      const r = await this.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: String(fn),
        arguments: args.map((a) => (a && a.objectId ? { objectId: a.objectId } : { value: a })), returnByValue: true,
        awaitPromise: true }, t.sid);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    } finally {
      this.send("Runtime.releaseObject", { objectId: object.objectId }, t.sid).catch(() => {});
    }
  }

  // ---- the outline ----

  async outline() {
    const lines = [];
    await this.tree(undefined, undefined, 0, lines, 0);
    let text = "", n = 0;
    for (const line of lines) {
      if (text.length + line.length > MAX_OUTLINE) break;
      text += line + "\n";
      n++;
    }
    if (n < lines.length) text += `(The outline stops here: ${lines.length - n} more lines of the page aren't shown.)\n`;
    return text.trimEnd() || "(The page is empty.)";
  }

  async tree(sid, frameId, n, lines, depth) {
    let nodes;
    try {
      ({ nodes } = await this.send("Accessibility.getFullAXTree", frameId ? { frameId } : {}, sid));
    } catch {
      return;
    }
    const byId = new Map(nodes.map((x) => [x.nodeId, x]));
    const root = nodes.find((x) => !x.parentId || !byId.has(x.parentId));
    if (root) await this.walk(root, byId, sid, n, lines, depth, 0);
  }

  async walk(node, byId, sid, n, lines, depth, hops) {
    const role = node.role?.value || "";
    const kids = (node.childIds || []).map((id) => byId.get(id)).filter(Boolean);
    const props = this.props(node);
    const pad = "  ".repeat(depth);
    if (role === "Iframe" || role === "IframePresentational") return this.frame(node, sid, lines, depth, hops);
    if (this.isActive(node, byId)) {
      const popup = kids.find((k) => k.role?.value === "MenuListPopup");   // a <select>: its options would flood it
      const count = (x) => (x.childIds || []).reduce((c, id) => c + (byId.has(id) ? (byId.get(id).role?.value === "option" ? 1 : count(byId.get(id))) : 0), 0);
      let line = pad + this.line(node, role, props, n, popup ? count(popup) : 0);
      if (role === "button" && clean(node.value?.value)) line += await this.upload(node, sid);
      lines.push(line);
      if (popup || WHOLE.has(role)) return;
      for (const kid of kids) if (this.hasActive(kid, byId)) await this.walk(kid, byId, sid, n, lines, depth + 1, hops);
      return;
    }
    if (node.ignored || SILENT.has(role) || role === "StaticText" || (role === "LabelText" && this.hasActive(node, byId))) {
      if (!this.hasActive(node, byId) && !this.hasBlock(node, byId) && !this.hasFrame(node, byId)) {
        const text = clean(this.text(node, byId));
        if (text) lines.push(`${pad}- text: ${q(text)}`);
        return;
      }
      await this.kids(kids, byId, sid, n, lines, depth, hops);
      return;
    }
    // A part of the page with a line of its own: a heading, a paragraph, a list, a form...
    const name = clean(node.name?.value);
    const flat = !this.hasActive(node, byId) && !this.hasFrame(node, byId);
    const text = flat ? clean(this.text(node, byId)) : "";
    let head = `${pad}- ${role}`;
    if (role === "heading") head += ` ${q(name || text)}` + (props.level ? ` [level ${props.level}]` : "");
    else if (name && !(flat && text.includes(name))) head += ` ${q(name)}`;
    if (role === "heading" || role === "img" || role === "image" || role === "separator") return void lines.push(head);
    if (flat && !this.hasBlock(node, byId)) {
      if (!text && !name) return;
      return void lines.push(text ? `${head}: ${q(text)}` : head);
    }
    if (flat && !text && !name) return;
    lines.push(head + ":");
    await this.kids(kids, byId, sid, n, lines, depth + 1, hops);
  }

  // A part's insides, leaving out a label that only says again what the field next to it is called.
  async kids(kids, byId, sid, n, lines, depth, hops) {
    const named = new Set(kids.filter((k) => this.isActive(k, byId)).map((k) => clean(k.name?.value)).filter(Boolean));
    for (const kid of kids) {
      if (named.size && !this.hasActive(kid, byId) && !this.hasFrame(kid, byId) && !this.hasBlock(kid, byId)
          && named.has(clean(kid.role?.value === "StaticText" ? kid.name?.value : this.text(kid, byId)))) continue;
      await this.walk(kid, byId, sid, n, lines, depth, hops);
    }
  }

  // A file input reads as a button: say what it is.
  async upload(node, sid) {
    try {
      const { node: el } = await this.send("DOM.describeNode", { backendNodeId: node.backendDOMNodeId }, sid);
      const attrs = el.attributes || [];
      for (let i = 0; i < attrs.length; i += 2) if (attrs[i] === "type" && attrs[i + 1].toLowerCase() === "file") return " [file upload]";
    } catch { /* gone already */ }
    return "";
  }

  line(node, role, props, n, options = 0) {
    const name = clean(node.name?.value);
    let s = `- ${WHOLE.has(role) ? role.replace("InputTime", "time").replace("DateTime", "date and time").toLowerCase() : role}`
      + `${name ? " " + q(name) : ""} [${this.ref(n, node.backendDOMNodeId)}]`;
    const value = clean(node.value?.value);
    if (value && value !== name && role !== "link") s += `: ${q(value)}`;
    const on = (v) => v === true || v === "true";
    for (const k of STATES) {
      const v = props[k];
      if (v === undefined) continue;
      if (k === "checked") s += on(v) ? " [checked]" : v === "mixed" ? " [partly checked]" : " [not checked]";
      else if (k === "expanded") s += on(v) ? " [expanded]" : " [collapsed]";
      else if (k === "invalid") s += v && v !== "false" ? " [invalid]" : "";
      else if (on(v)) s += ` [${k}]`;
    }
    if (role === "link" && props.url) s += ` -> ${this.short(String(props.url))}`;
    if (options) s += ` [${options} options]`;
    return s;
  }

  short(url) {
    try {
      const u = new URL(url);
      return clip(u.origin === this.origin ? u.pathname + u.search + u.hash : u.href, 200);
    } catch {
      return clip(url, 200);
    }
  }

  text(node, byId) {
    if (node.role?.value === "StaticText") return node.name?.value || "";
    let out = "";
    for (const id of node.childIds || []) {
      const kid = byId.get(id);
      if (kid) out += " " + this.text(kid, byId);
    }
    return out;
  }

  props(node) {
    if (!node._props) {
      node._props = {};
      for (const p of node.properties || []) node._props[p.name] = p.value?.value;
    }
    return node._props;
  }

  // Something to click or fill in: a link, a button, a field... or a plain element made focusable and named.
  isActive(node, byId) {
    if (node.ignored) return false;
    const role = node.role?.value || "";
    return ACTIVE.has(role) || (!!this.props(node).focusable && !!clean(node.name?.value) && SILENT.has(role)
      && role !== "RootWebArea" && !this.hasBlock(node, byId));
  }

  hasActive(node, byId, self = false) {
    if (node._active !== undefined && !self) return node._active;
    let found = !self && this.isActive(node, byId);
    for (const id of node.childIds || []) if (!found && byId.has(id)) found = this.hasActive(byId.get(id), byId);
    if (!self) node._active = found;
    return found;
  }

  hasBlock(node, byId) {
    if (node._block !== undefined) return node._block;
    let found = false;
    for (const id of node.childIds || []) {
      const kid = byId.get(id);
      if (kid && ((!kid.ignored && BLOCK.has(kid.role?.value) && !SILENT.has(kid.role?.value)) || this.hasBlock(kid, byId))) found = true;
      if (found) break;
    }
    return (node._block = found);
  }

  hasFrame(node, byId) {
    if (node._frame !== undefined) return node._frame;
    let found = node.role?.value === "Iframe" || node.role?.value === "IframePresentational";
    for (const id of node.childIds || []) if (!found && byId.has(id)) found = this.hasFrame(byId.get(id), byId);
    return (node._frame = found);
  }

  // A frame's page goes into the outline where the frame is: from this process, or one of its own.
  async frame(node, sid, lines, depth, hops) {
    if (hops > 4 || !node.backendDOMNodeId) return;
    let frameId;
    try {
      frameId = (await this.send("DOM.describeNode", { backendNodeId: node.backendDOMNodeId }, sid)).node.frameId;
    } catch {
      return;
    }
    if (!frameId) return;
    const pad = "  ".repeat(depth);
    for (const [child, s] of this.sessions) {
      if (s.frameId !== frameId) continue;
      lines.push(`${pad}- frame${await this.where(child)}:`);
      return this.tree(child, undefined, s.n, lines, depth + 1);
    }
    const n = sid === undefined ? 0 : this.sessions.get(sid)?.n || 0;
    lines.push(`${pad}- frame:`);
    const before = lines.length;
    await this.tree(sid, frameId, n, lines, depth + 1);
    if (lines.length === before) lines.pop();
  }

  async where(sid) {
    try {
      const { frameTree } = await this.send("Page.getFrameTree", {}, sid);
      return " " + q(new URL(frameTree.frame.url).host);
    } catch {
      return "";
    }
  }

  // ---- where things are, and real clicks ----

  async offset(sid) {   // where a frame from another site sits on the page
    if (sid === undefined) return { x: 0, y: 0 };
    const s = this.sessions.get(sid);
    if (!s) throw new Gone("That frame is gone. Take a new browser_snapshot.");
    const { backendNodeId } = await this.send("DOM.getFrameOwner", { frameId: s.frameId }, s.parent);
    const { model } = await this.send("DOM.getBoxModel", { backendNodeId }, s.parent);
    const up = await this.offset(s.parent);
    return { x: model.content[0] + up.x, y: model.content[1] + up.y };
  }

  async point(t) {
    await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: t.id }, t.sid).catch(() => {});
    let quads;
    try {
      ({ quads } = await this.send("DOM.getContentQuads", { backendNodeId: t.id }, t.sid));
    } catch {
      throw new Gone(`${t.ref} isn't on the page any more, or isn't showing. Take a new browser_snapshot.`);
    }
    const boxes = quads.map((qd) => {
      const xs = [qd[0], qd[2], qd[4], qd[6]], ys = [qd[1], qd[3], qd[5], qd[7]];
      const x = Math.min(...xs), y = Math.min(...ys);
      return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
    });
    const box = boxes.find((b) => b.w >= 1 && b.h >= 1);
    if (!box) throw new Gone(`${t.ref} isn't showing on the page (it has no size), so it can't be clicked.`);
    const off = await this.offset(t.sid);
    const x = box.x + box.w / 2, y = box.y + box.h / 2;
    return { x: x + off.x, y: y + off.y, local: { x, y } };   // on the page, and in its own frame
  }

  // What's under the point, when it isn't the thing itself (a cookie banner, a dialog over it).
  async inFront(t, p) {
    if (t.sid !== undefined) return null;
    const top = await this.call(t, function () { return window === window.top; }).catch(() => false);
    if (!top) return null;
    let hit;
    try {
      hit = await this.send("DOM.getNodeForLocation", { x: Math.round(p.x), y: Math.round(p.y), includeUserAgentShadowDOM: false });
    } catch {
      return null;
    }
    if (!hit?.backendNodeId || hit.backendNodeId === t.id) return null;
    const other = await this.send("DOM.resolveNode", { backendNodeId: hit.backendNodeId }).catch(() => null);
    if (!other) return null;
    try {
      return await this.call(t, function (o) {
        if (!o || this === o || this.contains(o) || o.contains(this)) return null;
        const labels = this.labels ? [...this.labels] : [];
        if (labels.some((l) => l === o || l.contains(o))) return null;
        const words = String(o.getAttribute("aria-label") || o.innerText || o.value || "").replace(/\s+/g, " ").trim();
        return `${o.tagName.toLowerCase()}${words ? ` "${words.slice(0, 80)}"` : ""}`;
      }, { objectId: other.object.objectId }).catch(() => null);
    } finally {
      this.send("Runtime.releaseObject", { objectId: other.object.objectId }).catch(() => {});
    }
  }

  // A frame from another site gets the click straight from its own process, at its own coordinates: routed
  // from the top of the page, a click finds the frame only while the tab is drawn on screen.
  async mouse(p, sid) {
    const at = sid === undefined ? { x: p.x, y: p.y } : p.local;
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at }, sid);
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", ...at, button: "left", buttons: 1, clickCount: 1 }, sid);
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at, button: "left", buttons: 0, clickCount: 1 }, sid);
  }

  async tap(t) {
    const { object } = await this.send("DOM.resolveNode", { backendNodeId: t.id }, t.sid);
    try {
      await this.send("Runtime.callFunctionOn", { objectId: object.objectId, userGesture: true, functionDeclaration: `function () {
        const r = this.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        const o = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, view: window };
        const p = { ...o, pointerId: 1, isPrimary: true, pointerType: "mouse" };
        this.dispatchEvent(new PointerEvent("pointerdown", { ...p, buttons: 1 }));
        this.dispatchEvent(new MouseEvent("mousedown", { ...o, buttons: 1 }));
        if (typeof this.focus === "function") this.focus();
        this.dispatchEvent(new PointerEvent("pointerup", p));
        this.dispatchEvent(new MouseEvent("mouseup", o));
        this.click();
      }` }, t.sid);
    } finally {
      this.send("Runtime.releaseObject", { objectId: object.objectId }, t.sid).catch(() => {});
    }
  }

  async label(t) {
    try {
      const { nodes } = await this.send("Accessibility.getPartialAXTree", { backendNodeId: t.id, fetchRelatives: false }, t.sid);
      const node = nodes.find((x) => x.backendDOMNodeId === t.id) || nodes[0];
      return { role: node?.role?.value || "", name: clean(node?.name?.value) };
    } catch {
      throw new Gone(`${t.ref} isn't on the page any more. Take a new browser_snapshot.`);
    }
  }

  // The click itself, once it's allowed, with any file picker it opens held for browser_fill instead of
  // opening on the user's screen. On the tab on screen it's real mouse input at the middle of the thing.
  // A tab out of sight isn't drawn, and Chromium can't aim real input into it (its clicks go astray or
  // never arrive), so there the page gets the click from inside, as from a person's hand.
  async press(t) {
    const shown = this.hooks.onScreen ? this.hooks.onScreen() : true;
    let p = null;
    if (shown) {
      p = await this.point(t);
      const cover = await this.inFront(t, p);
      if (cover) throw new Gone(`Didn't click ${t.ref}: ${cover} is in front of it. Deal with that first (close it, or scroll), or click that instead.`);
    } else if (!(await this.call(t, function () { return this.getClientRects().length > 0; }))) {
      throw new Gone(`${t.ref} isn't showing on the page, so it can't be clicked.`);
    }
    const all = [undefined, ...this.sessions.keys()];
    await Promise.all(all.map((sid) => this.send("Page.setInterceptFileChooserDialog", { enabled: true }, sid).catch(() => {})));
    this.chooser = null;
    const url = await this.url();
    try {
      if (shown) await this.mouse(p, t.sid);
      else await this.tap(t);
      await this.settle();
    } finally {
      await Promise.all(all.map((sid) => this.send("Page.setInterceptFileChooserDialog", { enabled: false }, sid).catch(() => {})));
    }
    const notes = [];
    if (this.chooser) {
      notes.push(`That opened a file picker. To upload, call browser_fill with ref ${this.ref(this.sessions.get(this.chooser.sid)?.n || 0, this.chooser.id)} and the file's path.`);
    }
    const now = await this.url();
    if (now !== url) notes.push(`The tab went to ${now}`);
    return notes;
  }

  async click(ref) {
    const t = this.target(ref);
    const { role, name } = await this.label(t);
    const what = `${role || "element"}${name ? ` "${clip(name, 120)}"` : ""}`;
    const run = async () => [`Clicked ${t.ref} (${what}).`, ...(await this.press(t))].join(" ");
    if (gated(name) && this.hooks.gate) return this.hooks.gate({ label: name, what, say: `click ${q(clip(name, 120))}`, ref: t.ref, run, t });
    return run();
  }

  async settle() {
    await sleep(120);
    if (this.loading) await Promise.race([this.loaded, sleep(LOAD_WAIT)]);
    await sleep(SETTLE);
  }

  // ---- filling in ----

  async fill(fields) {
    if (!Array.isArray(fields) || !fields.length) throw new Gone("Give fields: a list of { ref, value }.");
    const out = [];
    for (const f of fields) {
      try {
        out.push(await this.fillOne(this.target(f?.ref), String(f?.value ?? "")));
      } catch (e) {
        if (!(e instanceof Gone)) throw e;
        out.push(e.message);
      }
    }
    await sleep(250);   // for suggestions a field shows as you type
    return out;
  }

  async fillOne(t, value, deep = 0) {
    const kind = await this.call(t, function () {
      const tag = this.tagName, role = this.getAttribute && this.getAttribute("role");
      if (tag === "SELECT") return "select";
      if (tag === "INPUT") {
        const type = (this.type || "text").toLowerCase();
        if (type === "file") return "file";
        if (type === "checkbox" || type === "radio") return "check";
        if (["date", "time", "datetime-local", "month", "week", "color", "range"].includes(type)) return "set";
        if (["button", "submit", "reset", "image", "hidden"].includes(type)) return "other";
        return "text";
      }
      if (tag === "TEXTAREA" || this.isContentEditable) return "text";
      if (["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(role)) return "check";
      if (["textbox", "searchbox", "combobox"].includes(role)) return "text";
      if (this.querySelector && this.querySelector("input:not([type=hidden]),textarea,select,[contenteditable]")) return "inner";
      return "other";
    });
    if (kind === "inner" && deep < 2) {
      const { object } = await this.send("DOM.resolveNode", { backendNodeId: t.id }, t.sid);
      const r = await this.send("Runtime.callFunctionOn", { objectId: object.objectId,
        functionDeclaration: "function () { return this.querySelector('input:not([type=hidden]),textarea,select,[contenteditable]'); }" }, t.sid);
      const { node } = await this.send("DOM.describeNode", { objectId: r.result.objectId }, t.sid);
      return this.fillOne({ ...t, id: node.backendNodeId }, value, deep + 1);
    }
    if (kind === "select") {
      const r = await this.call(t, function (want) {
        const opts = [...this.options], w = want.trim().toLowerCase(), text = (o) => o.label.replace(/\s+/g, " ").trim();
        const o = opts.find((x) => text(x).toLowerCase() === w) || opts.find((x) => x.value.toLowerCase() === w)
          || opts.find((x) => text(x).toLowerCase().includes(w));
        if (!o) return { none: opts.map(text).filter(Boolean).slice(0, 60) };
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(this, o.value);
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
        return { picked: text(o) };
      }, value);
      if (r.none) return `${t.ref}: no option reads ${q(value)}. Its options: ${r.none.map((s) => q(s)).join(", ")}`;
      return `${t.ref}: picked ${q(r.picked)}`;
    }
    if (kind === "check") {
      const want = /^(true|yes|on|checked|check|1|x)$/i.test(value.trim()) ? true
        : /^(false|no|off|unchecked|uncheck|0)$/i.test(value.trim()) ? false : null;
      if (want === null) return `${t.ref} is a checkbox or a radio button: give true or false, not ${q(value)}.`;
      const now = () => this.call(t, function () { return "checked" in this && this.type ? this.checked : this.getAttribute("aria-checked") === "true"; });
      if ((await now()) !== want) {
        try {
          await this.press(t);
        } catch (e) {
          if (!(e instanceof Gone)) throw e;
          await this.call(t, function () { this.click(); });   // a box drawn over it, with the real one hidden
        }
      }
      const is = await now();
      return is === want ? `${t.ref}: ${is ? "checked" : "not checked"}` : `${t.ref}: still ${is ? "checked" : "not checked"}; clicking it didn't change it`;
    }
    if (kind === "file") {
      const files = value.split(/\n/).map((s) => s.trim()).filter(Boolean);
      if (!files.length) return `${t.ref} is a file upload: give the file's path.`;
      let paths;
      try {
        paths = await Promise.all(files.map((f) => (this.hooks.file ? this.hooks.file(f) : f)));
      } catch (e) {
        return `${t.ref}: ${e.message}`;
      }
      await this.send("DOM.setFileInputFiles", { files: paths, backendNodeId: t.id }, t.sid);
      const names = await this.call(t, function () { return [...(this.files || [])].map((f) => f.name); });
      return `${t.ref}: attached ${names.map((s) => q(s)).join(", ") || "nothing (the page didn't take it)"}`;
    }
    if (kind === "set") {
      const v = await this.call(t, function (want) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(this, want);
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
        return this.value;
      }, value);
      return v === value ? `${t.ref}: ${q(v)}` : `${t.ref}: reads ${q(v)} (it didn't take ${q(value)}; check the format it wants)`;
    }
    if (kind === "text") {
      await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: t.id }, t.sid).catch(() => {});
      try {
        await this.send("DOM.focus", { backendNodeId: t.id }, t.sid);
      } catch {
        return `${t.ref} can't take the focus (is it disabled?), so it can't be typed in.`;
      }
      await this.call(t, function () {
        if (typeof this.select === "function") this.select();
        else if (this.isContentEditable) {
          const r = document.createRange();
          r.selectNodeContents(this);
          const s = getSelection();
          s.removeAllRanges();
          s.addRange(r);
        }
      });
      if (value) await this.send("Input.insertText", { text: value });
      else await this.key("Delete");
      const v = await this.call(t, function () {
        return this.type === "password" ? null : "value" in this && this.tagName !== "DIV" ? this.value : this.innerText;
      });
      if (v === null) return `${t.ref}: typed (a password field, so it isn't read back)`;
      return clean(v) === clean(value) ? `${t.ref}: ${q(clean(v))}` : `${t.ref}: reads ${q(clean(v))} after typing ${q(value)}`;
    }
    const { role, name } = await this.label(t);
    return `${t.ref} (${role}${name ? ` ${q(name)}` : ""}) isn't something to type in. If it opens a list, click it, then click the option.`;
  }

  // ---- keys ----

  async key(name) {
    const k = KEYS[name] || KEYS[Object.keys(KEYS).find((x) => x.toLowerCase() === String(name).toLowerCase())];
    if (!k) throw new Gone(`No key called ${q(name)}. These work: ${Object.keys(KEYS).join(", ")}.`);
    const base = { key: k.key || Object.keys(KEYS).find((x) => KEYS[x] === k), code: k.code,
      windowsVirtualKeyCode: k.windowsVirtualKeyCode, nativeVirtualKeyCode: k.windowsVirtualKeyCode };
    if (this.hooks.onScreen && !this.hooks.onScreen()) return this.keyInside(base);
    await this.send("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...base, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  // A key on a tab out of sight, from inside the page, where its focus is (in whichever frame has it).
  // Enter in a form sends the form; Tab moves on to the next field.
  async keyInside(k) {
    const fn = `function (k) {
      let el = document.activeElement || document.body;
      const o = { key: k.key, code: k.code, keyCode: k.windowsVirtualKeyCode, which: k.windowsVirtualKeyCode, bubbles: true, cancelable: true, composed: true };
      const go = el.dispatchEvent(new KeyboardEvent("keydown", o));
      if (go && k.key === "Enter" && el.form && el.tagName !== "TEXTAREA") el.form.requestSubmit();
      else if (go && k.key === "Enter" && (el.tagName === "BUTTON" || el.tagName === "A")) el.click();
      else if (go && k.key === "Tab") {
        const all = [...document.querySelectorAll("a[href],button,input,select,textarea,[tabindex]")].filter((e) => e.tabIndex >= 0 && !e.disabled && e.getClientRects().length);
        all[(all.indexOf(el) + 1) % all.length]?.focus();
      }
      el.dispatchEvent(new KeyboardEvent("keyup", o));
      return true;
    }`;
    for (const sid of [undefined, ...this.sessions.keys()]) {
      try {
        const { result } = await this.send("Runtime.evaluate", { expression: "document.hasFocus() || document.activeElement !== document.body ? document : null" }, sid);
        if (result.subtype === "null" || !result.objectId) continue;
        await this.send("Runtime.callFunctionOn", { objectId: result.objectId, userGesture: true, functionDeclaration: fn, arguments: [{ value: k }] }, sid);
        return;
      } catch { /* a frame going away */ }
    }
  }

  // Enter in a form sends it, as its button would: the same OK is asked for.
  async sends() {
    const where = [undefined, ...this.sessions.keys()];
    for (const sid of where) {
      try {
        const r = await this.send("Runtime.evaluate", { returnByValue: true, expression: `(() => {
          if (!document.hasFocus()) return null;
          const el = document.activeElement;
          if (!el || el.tagName === "IFRAME" || el.tagName === "TEXTAREA" || !el.form) return el && el.tagName === "IFRAME" ? null : "";
          const b = el.form.querySelector('button:not([type]),button[type=submit],input[type=submit],input[type=image]');
          return b ? (b.getAttribute("aria-label") || b.innerText || b.value || "").replace(/\\s+/g, " ").trim() || "the form" : "the form";
        })()` }, sid);
        const v = r.result?.value;
        if (v !== null && v !== undefined) return v;
      } catch { /* a frame going away */ }
    }
    return "";
  }

  async pressKey(name) {
    const run = async () => {
      const url = await this.url();
      await this.key(name);
      await this.settle();
      const now = await this.url();
      return [`Pressed ${name}.`, ...(now !== url ? [`The tab went to ${now}`] : [])].join(" ");
    };
    if (String(name).toLowerCase() === "enter" && this.hooks.gate) {
      const button = await this.sends();
      if (button && gated(button)) {
        return this.hooks.gate({ label: button, what: `Enter, which sends the form (its button: ${q(button)})`,
          say: `press Enter, which sends the form (${q(button)})`, ref: "Enter", run });
      }
    }
    return run();
  }

  // ---- going places ----

  async url() {
    try {
      const { frameTree } = await this.send("Page.getFrameTree");
      this.origin = new URL(frameTree.frame.url).origin;
      return frameTree.frame.url;
    } catch {
      return "";
    }
  }

  async title() {
    try {
      return (await this.send("Runtime.evaluate", { expression: "document.title", returnByValue: true })).result.value || "";
    } catch {
      return "";
    }
  }

  async open(url) {
    const r = await this.send("Page.navigate", { url });
    if (r.errorText && r.errorText !== "net::ERR_ABORTED") throw new Gone(`Couldn't open ${url}: ${r.errorText}`);
    await this.settle();
  }

  async back() {
    const { currentIndex, entries } = await this.send("Page.getNavigationHistory");
    if (currentIndex < 1) return "There's no page before this one in your tab.";
    await this.send("Page.navigateToHistoryEntry", { entryId: entries[currentIndex - 1].id });
    await this.settle();
    return "Went back.";
  }

  async picture() {
    if (this.hooks.picture) return this.hooks.picture();
    return (await this.send("Page.captureScreenshot", { format: "jpeg", quality: 70 })).data;
  }

  // What every answer ends with: where the tab is, and what's on the page.
  async report(lead = []) {
    const url = await this.url(), title = clean(await this.title());
    const said = this.said.splice(0);
    return [...lead, ...said, `Address: ${url}`, ...(title ? [`Title: ${title}`] : []), "", await this.outline()].join("\n");
  }
}

module.exports = { Page, Gone, gated, KEYS };
