// Demo host app of the receiver: one blank window, the intercom module does
// the rest (connects, registers and answers central's calls by itself).
import { app, BrowserWindow, dialog } from "electron";
import path from "node:path";
import { createIntercom, type Intercom, type IntercomStatus } from "../intercom";
import { loadReceiverConfig } from "./config";

let mainWindow: BrowserWindow | undefined;
let intercom: Intercom | undefined;
let quitting = false;
let readyToQuit = false;

// The same extension registered twice would keep stealing the registration
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.on("before-quit", (e) => {
    if (readyToQuit || !intercom) return;
    // Unregister (and leave a call) before exiting
    e.preventDefault();
    if (quitting) return;
    quitting = true;
    void intercom.stop().finally(() => {
      readyToQuit = true;
      app.quit();
    });
  });
  main().catch((e: unknown) => {
    dialog.showErrorBox("收話端啟動失敗", e instanceof Error ? e.message : String(e));
    app.exit(1);
  });
}

async function main(): Promise<void> {
  await app.whenReady();
  const config = await loadReceiverConfig();
  const ext = config.intercom.extension;
  console.log(`[receiver] 設定檔：${config.file}`);

  const win = new BrowserWindow({
    width: 480,
    height: 320,
    title: titleFor(ext, { connection: "stopped", call: null }),
    backgroundColor: "#ffffff",
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  mainWindow = win;
  win.on("page-title-updated", (e) => e.preventDefault());
  void win.loadFile(path.join(__dirname, "index.html"));

  const ic = createIntercom({
    config: config.intercom,
    tls: config.tls,
    // Testing without a microphone: send a test tone instead
    testTone: process.env.RECEIVER_TEST_TONE === "1",
    debug: process.env.RECEIVER_DEBUG === "1",
  });
  intercom = ic;
  ic.on("status", (s) => {
    if (!win.isDestroyed()) win.setTitle(titleFor(ext, s));
  });

  // The receiver cannot hang up: closing the window is refused during a call.
  // Quitting the app on purpose (Cmd+Q, system shutdown) still works.
  win.on("close", (e) => {
    if (ic.inCall && !quitting) e.preventDefault();
  });
  win.on("closed", () => {
    mainWindow = undefined;
    app.quit();
  });

  await ic.start();
}

function titleFor(ext: string, s: IntercomStatus): string {
  const state = s.call
    ? `通話中（${s.call.remote}）`
    : { stopped: "未啟動", connecting: "連線中…", registered: "待命", reconnecting: "重新連線中…" }[s.connection];
  return `收話端 ${ext} — ${state}`;
}
