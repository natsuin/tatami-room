// What the desk page may ask of the Tatami Room app, and nothing more. The app checks that the
// request comes from the board's own page.
"use strict";
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("tatami", {
  newClaude: () => ipcRenderer.invoke("tatami:new-claude"),
  newAgent: (kind) => ipcRenderer.invoke("tatami:new-agent", String(kind)),
  focus: (id) => ipcRenderer.invoke("tatami:focus", String(id)),
  onPanel: (cb) => ipcRenderer.on("tatami:panel", (_e, width, tucked, shown) =>
    cb(Number(width) || 0, tucked === true, typeof shown === "string" ? shown : "")),
  panelPicture: () => ipcRenderer.invoke("tatami:panel-picture"),
  tuckPanel: (on) => ipcRenderer.send("tatami:tuck", !!on),
  endSession: (session) => ipcRenderer.send("tatami:end-session", String(session)),
  // The browser over the desk: open or close it (no argument: the other way), hear when it does,
  // and pictures of it for menus to open over (see tuckPanel).
  browser: (open) => ipcRenderer.send("tatami:browser", typeof open === "boolean" ? open : null),
  onBrowser: (cb) => ipcRenderer.on("tatami:browser", (_e, open) => cb(open === true)),
  browserPicture: () => ipcRenderer.invoke("tatami:browser-picture"),
});
