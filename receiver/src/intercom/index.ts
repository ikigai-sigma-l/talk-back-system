// Main-process API of the intercom module. This is the only file a host
// Electron app imports; see README.md「移植到其他 Electron 專案」.
//
//   const intercom = createIntercom({ config });
//   intercom.on("status", (s) => …);
//   await intercom.start();
//   …
//   await intercom.stop();   // before the app quits
//
// The SIP/WebRTC client runs in its own hidden window, with its own session
// partition, preload and IPC channels, so it does not touch the host app's
// windows, default session or ipcMain.
import { app, BrowserWindow, powerMonitor, powerSaveBlocker, session, systemPreferences, type Session } from "electron";
import { EventEmitter } from "node:events";
import path from "node:path";
import { decodeStream } from "./decoder";
import { IPC, needsDecoder, type EngineInit, type IntercomConfig, type IntercomStatus, type LogLevel, type TlsOptions } from "./shared";

export * from "./shared";

export interface IntercomLogger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface IntercomOptions {
  config: IntercomConfig;
  tls?: TlsOptions;
  /**
   * Folder holding the built engine files: preload.js, engine.html and
   * engine.js. Default: "intercom" next to the bundle that contains this file.
   */
  assetsDir?: string;
  /** Session partition of the engine window. One Intercom per partition. */
  partition?: string;
  /** Ask macOS for microphone access on start (default true). */
  requestMicrophoneAccess?: boolean;
  /**
   * Send a 440 Hz test tone instead of the microphone (default false).
   * For testing on a machine without a microphone or permission.
   */
  testTone?: boolean;
  /** Show the engine window with DevTools (default false). */
  debug?: boolean;
  logger?: IntercomLogger;
}

const ENGINE_RESTART_MS = 2000;
const ENGINE_STOP_TIMEOUT_MS = 3000;

const consoleLogger: IntercomLogger = {
  debug: () => undefined,
  info: (m) => console.log(`[intercom] ${m}`),
  warn: (m) => console.warn(`[intercom] ${m}`),
  error: (m) => console.error(`[intercom] ${m}`),
};

export class Intercom extends EventEmitter<{ status: [IntercomStatus] }> {
  private current: IntercomStatus = { connection: "stopped", call: null };
  private window?: BrowserWindow;
  private running = false;
  private restartTimer?: NodeJS.Timeout;
  private decoder?: { id: number; stop: () => void };
  private powerBlockId?: number;
  private readonly logger: IntercomLogger;
  private readonly assetsDir: string;
  private readonly partition: string;
  /** Hosts whose certificate the tls options apply to */
  private readonly tlsHosts: Set<string>;
  private readonly certWarned = new Set<string>();

  constructor(private readonly options: IntercomOptions) {
    super();
    this.logger = options.logger ?? consoleLogger;
    this.assetsDir = options.assetsDir ?? path.join(__dirname, "intercom");
    this.partition = options.partition ?? "persist:talkback-intercom";
    const urls = [options.config.server, options.config.audio.inputStreamUrl];
    this.tlsHosts = new Set(urls.flatMap((u) => (u ? [new URL(u).hostname.replace(/^\[|\]$/g, "")] : [])));
  }

  /** Latest status reported by the engine. */
  get status(): IntercomStatus {
    return this.current;
  }

  get inCall(): boolean {
    return this.current.call !== null;
  }

  /** Starts the engine: connects, registers and waits for calls. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await app.whenReady();
    if (!this.running) return;

    const needsMic =
      this.options.testTone !== true &&
      this.options.requestMicrophoneAccess !== false &&
      !this.options.config.audio.listenOnly &&
      !this.options.config.audio.inputStreamUrl;
    if (process.platform === "darwin" && needsMic) {
      const granted =
        systemPreferences.getMediaAccessStatus("microphone") === "granted" ||
        (await systemPreferences.askForMediaAccess("microphone"));
      if (!granted) this.logger.warn("macOS 未允許使用麥克風：通話仍會接通，但對方聽不到這一端的聲音");
    }

    this.configureSession(session.fromPartition(this.partition));
    powerMonitor.on("resume", this.onResume);
    this.createWindow();
  }

  /** Leaves any call, unregisters and closes the engine. Safe to call twice. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    powerMonitor.off("resume", this.onResume);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;

    const win = this.window;
    this.window = undefined;
    if (win && !win.isDestroyed()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ENGINE_STOP_TIMEOUT_MS);
        win.webContents.ipc.once(IPC.stopped, () => {
          clearTimeout(timer);
          resolve();
        });
        win.webContents.send(IPC.stop);
      });
      win.destroy();
    }
    this.stopDecoder();
    this.setStatus({ connection: "stopped", call: null });
  }

  // ------------------------------------------------------------ internal

  private readonly onResume = (): void => {
    const win = this.window;
    if (win && !win.isDestroyed()) win.webContents.send(IPC.resume);
  };

  private configureSession(ses: Session): void {
    const isEngine = (wc: Electron.WebContents | null) => wc !== null && wc === this.window?.webContents;

    // Microphone only, only for the engine; no prompt (a receiver must answer unattended)
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      const mediaTypes = "mediaTypes" in details ? (details.mediaTypes ?? []) : [];
      callback(isEngine(wc) && permission === "media" && mediaTypes.every((t) => t === "audio"));
    });
    ses.setPermissionCheckHandler((wc, permission) => isEngine(wc) && (permission === "media" || permission === "speaker-selection"));

    // Asterisk often uses a self-signed certificate: trust it only for the
    // configured hosts, and only when the host app opted in.
    const trusted = new Set(this.options.tls?.trustedFingerprints ?? []);
    const allowInvalid = this.options.tls?.allowInvalidCertificate === true;
    ses.setCertificateVerifyProc((request, callback) => {
      if (!this.tlsHosts.has(request.hostname) || request.errorCode === 0) return callback(-3);
      const fingerprint = request.certificate.fingerprint;
      if (trusted.has(fingerprint)) return callback(0);
      const warned = this.certWarned.has(request.hostname);
      this.certWarned.add(request.hostname);
      if (allowInvalid) {
        if (!warned) this.logger.warn(`接受未受信任的伺服器憑證（allowInvalidCertificate）：${request.hostname} ${fingerprint}`);
        return callback(0);
      }
      if (!warned) {
        this.logger.error(
          `${request.hostname} 的伺服器憑證未受信任（${request.verificationResult}）。若確認是自己的伺服器，` +
            `把指紋加入 tls.trustedFingerprints：${fingerprint}`,
        );
      }
      callback(-3);
    });
  }

  private createWindow(): void {
    const debug = this.options.debug === true;
    const win = new BrowserWindow({
      show: debug,
      width: 640,
      height: 480,
      title: "Intercom engine",
      skipTaskbar: !debug,
      webPreferences: {
        preload: path.join(this.assetsDir, "preload.js"),
        partition: this.partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // Keep timers and audio running while hidden
        backgroundThrottling: false,
        autoplayPolicy: "no-user-gesture-required",
        devTools: debug,
        spellcheck: false,
      },
    });
    this.window = win;

    const wc = win.webContents;
    const fromEngine = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => e.senderFrame === wc.mainFrame;
    wc.ipc.handle(IPC.init, (e): EngineInit => {
      if (!fromEngine(e)) throw new Error("forbidden");
      return { config: this.options.config, testTone: this.options.testTone === true };
    });
    wc.ipc.on(IPC.status, (e, status: IntercomStatus) => {
      if (fromEngine(e) && this.window === win) this.setStatus(status);
    });
    wc.ipc.on(IPC.log, (e, level: LogLevel, message: string) => {
      if (fromEngine(e)) this.logger[level]?.(String(message));
    });

    wc.ipc.on(IPC.decoderStart, (e, id: number) => {
      if (fromEngine(e) && this.window === win) this.startDecoder(wc, id);
    });
    wc.ipc.on(IPC.decoderStop, (e, id: number) => {
      if (fromEngine(e) && this.decoder?.id === id) this.stopDecoder();
    });

    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", (e) => e.preventDefault());
    wc.on("render-process-gone", (_e, details) => {
      this.logger.error(`通話引擎異常結束（${details.reason}），${ENGINE_RESTART_MS / 1000} 秒後重新啟動`);
      this.restartEngine(win);
    });
    win.on("closed", () => {
      // Closed by something other than stop(), e.g. a host that closes all windows
      if (this.window === win) this.restartEngine(win);
    });

    void win.loadFile(path.join(this.assetsDir, "engine.html")).catch((e: unknown) => {
      this.logger.error(`無法載入通話引擎：${e instanceof Error ? e.message : String(e)}（assetsDir=${this.assetsDir}）`);
    });
    if (debug) wc.openDevTools({ mode: "detach" });
  }

  /** Runs ffmpeg for the engine: one stream at a time, only the configured URL. */
  private startDecoder(wc: Electron.WebContents, id: number): void {
    this.stopDecoder();
    const { inputStreamUrl, ffmpegPath } = this.options.config.audio;
    if (!inputStreamUrl || !needsDecoder(inputStreamUrl)) return;
    const send = (channel: string, payload: unknown): void => {
      if (!wc.isDestroyed()) wc.send(channel, id, payload);
    };
    const stop = decodeStream(inputStreamUrl, ffmpegPath, {
      data: (pcm) => send(IPC.decoderData, pcm),
      end: (error) => send(IPC.decoderEnd, error),
    });
    this.decoder = { id, stop };
  }

  private stopDecoder(): void {
    this.decoder?.stop();
    this.decoder = undefined;
  }

  private restartEngine(win: BrowserWindow): void {
    if (this.window !== win) return;
    this.window = undefined;
    if (!win.isDestroyed()) win.destroy();
    this.stopDecoder();
    this.setStatus({ connection: "reconnecting", error: "通話引擎重新啟動中", call: null });
    if (!this.running || this.restartTimer) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this.running) this.createWindow();
    }, ENGINE_RESTART_MS);
  }

  private setStatus(status: IntercomStatus): void {
    const prev = this.current;
    this.current = status;

    // Keep the system from suspending the app while a call is up
    if (status.call && this.powerBlockId === undefined) {
      this.powerBlockId = powerSaveBlocker.start("prevent-app-suspension");
    } else if (!status.call && this.powerBlockId !== undefined) {
      powerSaveBlocker.stop(this.powerBlockId);
      this.powerBlockId = undefined;
    }

    if (prev.connection !== status.connection) this.logger.info(`連線狀態：${status.connection}`);
    if (!prev.call && status.call) this.logger.info(`通話開始：${status.call.remote}`);
    if (prev.call && !status.call) this.logger.info("通話結束");
    this.emit("status", status);
  }
}

export function createIntercom(options: IntercomOptions): Intercom {
  return new Intercom(options);
}
