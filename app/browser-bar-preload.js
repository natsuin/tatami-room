// What the browser's bar may ask of the Tatami Room app, and nothing more. The app checks that the
// request comes from the bar itself (browser.js).
"use strict";
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bar", {
  onState: (cb) => ipcRenderer.on("bar:state", (_e, state) => cb(state)),
  onAddress: (cb) => ipcRenderer.on("bar:address", () => cb()),
  show: (id) => ipcRenderer.send("bar:show", Number(id)),
  close: (id) => ipcRenderer.send("bar:close", Number(id)),
  newTab: () => ipcRenderer.send("bar:new"),
  hide: () => ipcRenderer.send("bar:hide"),
  go: (text) => ipcRenderer.send("bar:go", String(text)),
  nav: (how) => ipcRenderer.send("bar:nav", String(how)),
  answer: (yes) => ipcRenderer.send("bar:answer", yes === true),
});
