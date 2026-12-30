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
  decoderStart: (id) => ipcRenderer.send(IPC.decoderStart, id),
  decoderStop: (id) => ipcRenderer.send(IPC.decoderStop, id),
  onDecoderData: (handler) => {
    ipcRenderer.on(IPC.decoderData, (_e, id: number, pcm: Uint8Array) => handler(id, pcm));
  },
  onDecoderEnd: (handler) => {
    ipcRenderer.on(IPC.decoderEnd, (_e, id: number, error: string) => handler(id, error));
  },
};

contextBridge.exposeInMainWorld(ENGINE_API_KEY, bridge);
