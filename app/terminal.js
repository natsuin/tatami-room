// The terminal panel: one xterm per session, kept while the app runs so each keeps its
// scrollback. The app says which one to show, and everything typed goes to that session's
// terminal inside WSL (tatami term).
"use strict";
const T = window.term;
const main = document.getElementById("main");
const terms = new Map();  // session key -> { term, fit, el, pending }
let current = null;

function make(key) {
  const el = document.createElement("div");
  el.className = "term";
  main.append(el);
  const term = new Terminal({
    allowTransparency: true, cursorBlink: true, scrollback: 5000,
    fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, monospace', fontSize: 14,
    theme: { background: "rgba(0, 0, 0, 0)", foreground: "#f5e6f0", cursor: "#ff85c0",
             selectionBackground: "rgba(195, 166, 255, .35)" },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(el);
  const t = { term, fit, el, pending: [] };
  terms.set(key, t);
  term.onData((d) => T.input(key, d));
  term.onBinary((d) => T.binary(key, d));
  term.onResize(({ cols, rows }) => T.resize(key, cols, rows));
  // Ctrl+V pastes; Ctrl+C copies when there's a selection (Ctrl+Shift+C always), else it's Ctrl+C.
  // Returning false only keeps xterm from typing the key: the key is cancelled too, or Chromium
  // pastes (or copies) on its own as well, and xterm sends that paste again.
  // With no text on the clipboard (a screenshot), the agent gets the Ctrl+V key itself and reads
  // the image from the clipboard on its own.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown" || !e.ctrlKey) return true;
    const k = e.key.toLowerCase();
    if (k === "v") {
      e.preventDefault();
      T.paste().then((text) => { if (text) term.paste(text); else T.input(key, "\x16"); });
      return false;
    }
    if (k === "c" && (e.shiftKey || term.hasSelection())) {
      e.preventDefault();
      T.copy(term.getSelection());
      term.clearSelection();
      return false;
    }
    return true;
  });
  // What it printed before the panel drew it, then whatever came in meanwhile. It's replayed at
  // the panel's size, not xterm's 80 x 24: the agent drew it at its own size, and at another one
  // every line it moved back over lands somewhere else. Then the agent draws its screen afresh,
  // over anything the replay still got wrong.
  T.backlog(key).then((data) => {
    if (key === current && roomIn(t)) fit.fit();
    if (data && data.length) {
      term.write(data);
      redraw(key);
    }
    for (const chunk of t.pending) term.write(chunk);
    t.pending = null;
  });
  return t;
}

// An agent draws its whole screen again when its size changes, and only then. After the app
// restarts the panel fits the terminal to the size the agent has already, so it's made one column
// narrower for a moment, then put back. (Two changes that reach it together count as none.)
function redraw(key) {
  const t = terms.get(key);
  T.resize(key, t.term.cols - 1, t.term.rows);
  setTimeout(() => { if (terms.get(key) === t) T.resize(key, t.term.cols, t.term.rows); }, 250);
}

// The window tints are very dark; the same hue, light, marks the session in the header.
function lightHue(hex) {
  const n = parseInt(String(hex).slice(1), 16);
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return "#a898b4";
  const r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  if (!d) return "#a898b4";
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return `hsl(${Math.round(h * 60)} 75% 78%)`;
}

function apply(look) {
  document.getElementById("name").textContent = look.name;
  document.title = look.name;
  const tint = /^#[0-9a-f]{6}$/i.test(look.tint) ? look.tint : "#2a2233";
  document.documentElement.style.setProperty("--tint", tint);
  document.documentElement.style.setProperty("--hue", lightHue(tint));
  const girl = document.getElementById("girl");
  if (look.girl && girl.dataset.src !== look.girl) {
    girl.dataset.src = look.girl;
    girl.onload = () => { girl.hidden = false; fade(); };
    girl.onerror = () => { girl.hidden = true; };
    girl.src = look.girl;
  } else if (!look.girl) {
    girl.hidden = true;
  }
}

// The size the panel has room for, or none when it has no room to speak of: put away (Hide takes its width to 0)
// or in a minimized window (no height). The terminal keeps the size it had then. Fitted to it, xterm would keep
// 1 row, and the app tells the agent no size under 2 x 2: xterm drops the lines under Claude's prompt, and Claude,
// never told, carries on drawing for the screen it had, so every line it changes lands in the wrong row until it
// next draws its whole screen (when it gets narrower or shorter; not when it gets its old size back). Made 2
// columns wide, the agent would draw everything again in 2 columns, twice, for a panel nobody sees.
const ROOM = { cols: 20, rows: 3 };
function roomIn(t) {
  const want = t.fit.proposeDimensions();
  return want && want.cols >= ROOM.cols && want.rows >= ROOM.rows ? want : null;
}

// Fits the terminal that's on show to the panel. An agent like Claude draws its whole screen again when its size
// changes, but xterm, made narrower, first rewraps what's on screen into more lines, and the top ones go up into
// the scrollback, to stay there above the agent's new screen as a second copy of it. So a terminal that gets
// narrower tells the agent first and gives it a moment to draw its screen at the new width (which still fits),
// and only then narrows, with nothing left too wide to push up. One that gets wider widens first, so the agent
// never draws lines wider than the terminal. (Claude's redraw can be taller than the screen, and what runs over
// the top still goes up again: that copy is Claude's own, as in any terminal.)
const NARROW_WAIT = 400;   // the longest it waits for the agent to draw (ms): one that doesn't is narrowed then
function fitCurrent() {
  const key = current, t = terms.get(key);
  if (!t) return;
  clearTimeout(t.narrowing);
  const want = roomIn(t);
  if (!want) return;
  if (!(want.cols < t.term.cols)) return fitNow(key, t);
  const asked = performance.now();
  T.resize(key, want.cols, Math.min(want.rows, t.term.rows));
  const wait = () => {
    const now = performance.now();
    const drawn = t.wrote > asked && now - t.wrote > 50;   // it drew, then went quiet
    if (!drawn && now - asked < NARROW_WAIT) t.narrowing = setTimeout(wait, 25);
    else fitNow(key, t);
  };
  t.narrowing = setTimeout(wait, 25);
}

function fitNow(key, t) {
  t.narrowing = null;
  if (!roomIn(t)) return;
  t.fit.fit();
  T.resize(key, t.term.cols, t.term.rows);
  if (key === current) fade();
}

// While the panel is being resized (its edge dragged, or the window's), the terminal is fitted once it settles,
// not on every frame: each fit lays out all its lines again, and has the agent draw its whole screen again.
let settling = null;
function settle() {
  clearTimeout(settling);
  settling = setTimeout(fitCurrent, 120);
}

// The dot picture is stretched to cover the panel, so in a big panel every dot is drawn bigger
// beside the same-size letters; they fade in step with their size, like in Claude Waifu windows
// (waifu's FADE_FROM and FADE_FLOOR; it draws the dots in 12 x 24 px cells).
function fade() {
  const t = terms.get(current), girl = document.getElementById("girl");
  if (!t || !girl.naturalWidth) return;
  const scale = Math.max(t.term.cols * 12 / girl.naturalWidth, t.term.rows * 24 / girl.naturalHeight);
  girl.style.setProperty("--fade", Math.max(.4, Math.min(1, .8 / scale)));
}

T.onShow((key, look) => {
  for (const k of [...ended]) if (k !== key) forget(k);
  const t = terms.get(key) || make(key);
  for (const [k, o] of terms) o.el.hidden = k !== key;
  current = key;
  apply(look);
  requestAnimationFrame(() => { fitCurrent(); t.term.focus(); });
});
T.onLook((key, look) => { if (key === current) apply(look); });
T.onData((key, chunk) => {
  const t = terms.get(key);
  if (!t) return;  // not drawn yet: its backlog has this
  if (t.pending) t.pending.push(chunk);
  else t.term.write(chunk, () => { t.wrote = performance.now(); });   // when it's on screen (see fitCurrent)
});
// An ended terminal says so while it's on show, and is let go once it isn't.
const ended = new Set();
function forget(key) {
  const t = terms.get(key);
  if (!t) return;
  t.term.dispose();
  t.el.remove();
  terms.delete(key);
  ended.delete(key);
}
T.onEnd((key) => {
  const t = terms.get(key);
  if (!t) return;
  if (key !== current) return forget(key);
  ended.add(key);
  t.term.write("\r\n\x1b[2m[This terminal has ended.]\x1b[0m\r\n");
});
document.getElementById("hide").addEventListener("click", () => T.hide());
document.getElementById("end").addEventListener("click", () => { if (current) T.end(current); });

// The grip on the left edge: the app moves the panel's edge as it's dragged, and the terminal is fitted
// once you let go (see settle).
const grip = document.getElementById("grip");
let drag = null;
grip.addEventListener("pointerdown", (e) => {
  drag = { x: e.screenX, width: window.innerWidth, next: null };
  grip.setPointerCapture(e.pointerId);
  grip.classList.add("held");
});
grip.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const first = drag.next === null;
  drag.next = drag.width + (drag.x - e.screenX);
  if (first) requestAnimationFrame(() => { if (drag) { T.width(drag.next); drag.next = null; } });
});
const letGo = () => {
  if (!drag) return;
  if (drag.next !== null) T.width(drag.next);   // where it was let go, if that frame hadn't come yet
  drag = null;
  grip.classList.remove("held");
  settle();
};
grip.addEventListener("pointerup", letGo);
grip.addEventListener("pointercancel", letGo);
new ResizeObserver(() => { if (!drag) settle(); }).observe(main);

// The app slides the panel in as it opens, a step on each frame drawn here, so it keeps time with
// the screen.
let slide = 0;
T.onSlide(() => {
  const turn = ++slide;
  let first = null;
  const frame = (now) => {
    if (turn !== slide) return;
    first ??= now;
    T.tick(now - first);
    if (now - first < 500) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
});
