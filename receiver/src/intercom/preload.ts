// Preload of the intercom engine window (sandboxed, context-isolated).
// Exposes only the few calls the engine needs; nothing else of Electron or
// Node reaches the page.
import { contextBridge, ipcRenderer } from "electron";
import { ENGINE_API_KEY, IPC, type EngineBridge } from "./shared";

const bridge: EngineBridge = {
  init: () => ipcRenderer.invoke(IPC.init),
  status: (status) => ipcRenderer.send(IPC.status, status),
  log: (level, message) => ipcRenderer.send(IPC.log, level, message),
  onStop: (handler) => {
    ipcRenderer.on(IPC.stop, () => handler());
  },
  onResume: (handler) => {
    ipcRenderer.on(IPC.resume, () => handler());
  },
  stopped: () => ipcRenderer.send(IPC.stopped),
};

contextBridge.exposeInMainWorld(ENGINE_API_KEY, bridge);
