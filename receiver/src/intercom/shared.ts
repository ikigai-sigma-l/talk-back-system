// Types and constants shared by the three parts of the intercom module:
// the main-process controller (index.ts), the preload (preload.ts) and the
// engine renderer (engine/). Must not import electron or Node/DOM-only APIs.

/** SIP account and media settings of one receiver. */
export interface IntercomConfig {
  /** Asterisk WebSocket URL, e.g. wss://192.168.1.100:8089/ws */
  server: string;
  /** SIP domain. Defaults to the host name of `server`. */
  domain: string;
  /** Receiver extension (digits), as in the server's users.csv */
  extension: string;
  password: string;
  /** ICE servers for WebRTC. Usually empty on a LAN. */
  iceServers: IceServer[];
  /**
   * Optional audio devices, by name (as listed in the log at start-up) or by
   * Chromium deviceId, which wins if both are set. System default if omitted
   * or not found.
   */
  audio: {
    /**
     * Never send any sound, only play the central's: no microphone, no input
     * stream (inputStreamUrl is ignored). For when the central plays this
     * receiver's sound directly from a media server.
     */
    listenOnly?: boolean;
    inputDevice?: string;
    outputDevice?: string;
    inputDeviceId?: string;
    outputDeviceId?: string;
    /**
     * Stream (MediaMTX, SRS, …) to send instead of the microphone, which is
     * then never opened: for when another program holds it and publishes its
     * sound. http(s):// is played over WHEP and must be Opus; srt:// and
     * rtmp:// are decoded with ffmpeg and may be AAC.
     */
    inputStreamUrl?: string;
    /** Bearer token for an http(s):// inputStreamUrl */
    inputStreamToken?: string;
    /** ffmpeg for srt:// and rtmp://. Looked up in PATH if omitted. */
    ffmpegPath?: string;
  };
}

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type ConnectionState =
  /** Not started, or stopped by the host app */
  | "stopped"
  /** First connection attempt in progress */
  | "connecting"
  /** Registered to the server: calls will be answered */
  | "registered"
  /** Lost the connection or registration; retrying with backoff */
  | "reconnecting";

export interface CallStatus {
  /** Caller extension (the central) */
  remote: string;
  remoteName?: string;
  /** ms timestamp when the call was answered */
  since: number;
}

export interface IntercomStatus {
  connection: ConnectionState;
  /** Last connection/registration error, cleared once registered */
  error?: string;
  /** Current call, or null when idle */
  call: CallStatus | null;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

/** What the engine receives from the main process at start-up. */
export interface EngineInit {
  config: IntercomConfig;
  /** Send a 440 Hz test tone instead of the microphone */
  testTone: boolean;
}

/**
 * IPC channels between the controller and the engine window. They are
 * registered on the engine's own `webContents.ipc`, never on the global
 * ipcMain, so they cannot clash with the host app's channels.
 */
export const IPC = {
  /** engine → main (invoke): get EngineInit */
  init: "talkback-intercom:init",
  /** engine → main: IntercomStatus */
  status: "talkback-intercom:status",
  /** engine → main: [LogLevel, message] */
  log: "talkback-intercom:log",
  /** main → engine: unregister and hang up */
  stop: "talkback-intercom:stop",
  /** main → engine: the system woke up, check the connection */
  resume: "talkback-intercom:resume",
  /** engine → main: stop finished */
  stopped: "talkback-intercom:stopped",
  /** engine → main: [id] decode audio.inputStreamUrl */
  decoderStart: "talkback-intercom:decoder-start",
  /** engine → main: [id] */
  decoderStop: "talkback-intercom:decoder-stop",
  /** main → engine: [id, PCM bytes] */
  decoderData: "talkback-intercom:decoder-data",
  /** main → engine: [id, error] */
  decoderEnd: "talkback-intercom:decoder-end",
} as const;

/** Name of the API the preload exposes on `window` of the engine page. */
export const ENGINE_API_KEY = "talkbackEngine";

/** API that preload.ts exposes to the engine page. */
export interface EngineBridge {
  init(): Promise<EngineInit>;
  status(status: IntercomStatus): void;
  log(level: LogLevel, message: string): void;
  onStop(handler: () => void): void;
  onResume(handler: () => void): void;
  stopped(): void;
  /** The main process knows the URL: the engine cannot choose what is run */
  decoderStart(id: number): void;
  decoderStop(id: number): void;
  onDecoderData(handler: (id: number, pcm: Uint8Array) => void): void;
  onDecoderEnd(handler: (id: number, error: string) => void): void;
}

/** Sample rate of the decoded PCM (mono, signed 16-bit little-endian). */
export const PCM_SAMPLE_RATE = 48000;

/** Decodes audio.inputStreamUrl for the engine. */
export interface StreamDecoder {
  /** Returns a function that stops it; no handler is called afterwards. */
  start(handlers: { data(pcm: Uint8Array): void; end(error: string): void }): () => void;
}

export class IntercomConfigError extends Error {
  override name = "IntercomConfigError";
}

/**
 * Validates an untrusted object (e.g. parsed JSON) and returns a complete
 * IntercomConfig. Throws IntercomConfigError with a readable message.
 */
export function parseIntercomConfig(raw: unknown): IntercomConfig {
  if (!isObject(raw)) throw new IntercomConfigError("設定必須是 JSON 物件");

  const server = raw.server;
  if (typeof server !== "string" || !/^wss?:\/\//i.test(server)) {
    throw new IntercomConfigError("server 必須是 wss:// 或 ws:// 開頭的網址");
  }
  let host: string;
  try {
    host = new URL(server).hostname;
  } catch {
    throw new IntercomConfigError("server 網址格式錯誤");
  }

  const domain = raw.domain === undefined || raw.domain === "" ? host : raw.domain;
  if (typeof domain !== "string" || domain.trim() === "") {
    throw new IntercomConfigError("domain 必須是字串");
  }

  const extension = typeof raw.extension === "number" ? String(raw.extension) : raw.extension;
  if (typeof extension !== "string" || !/^\d+$/.test(extension)) {
    throw new IntercomConfigError("extension 必須是數字分機");
  }

  const password = raw.password;
  if (typeof password !== "string" || password === "") {
    throw new IntercomConfigError("password 不可為空");
  }

  const iceServers = raw.iceServers ?? [];
  if (!Array.isArray(iceServers) || !iceServers.every(isIceServer)) {
    throw new IntercomConfigError("iceServers 必須是 RTCIceServer 陣列");
  }

  const audioRaw = raw.audio ?? {};
  if (!isObject(audioRaw)) throw new IntercomConfigError("audio 必須是物件");
  const audio: IntercomConfig["audio"] = {};
  for (const key of ["inputDevice", "outputDevice", "inputDeviceId", "outputDeviceId", "inputStreamUrl", "inputStreamToken", "ffmpegPath"] as const) {
    const v = audioRaw[key];
    if (v === undefined || v === "") continue;
    if (typeof v !== "string") throw new IntercomConfigError(`audio.${key} 必須是字串`);
    audio[key] = v;
  }
  const listenOnly = audioRaw.listenOnly ?? false;
  if (typeof listenOnly !== "boolean") throw new IntercomConfigError("audio.listenOnly 必須是 true 或 false");
  audio.listenOnly = listenOnly;
  if (audio.inputStreamUrl !== undefined) {
    let url: URL;
    try {
      url = new URL(audio.inputStreamUrl);
    } catch {
      throw new IntercomConfigError("audio.inputStreamUrl 網址格式錯誤");
    }
    const whep = url.protocol === "http:" || url.protocol === "https:";
    if (!whep && !needsDecoder(audio.inputStreamUrl)) {
      throw new IntercomConfigError("audio.inputStreamUrl 必須是 http(s)://（WHEP）、srt:// 或 rtmp:// 開頭的網址");
    }
    if (whep && (url.username || url.password)) {
      throw new IntercomConfigError("audio.inputStreamUrl 不可包含帳號密碼，請改用 audio.inputStreamToken");
    }
  }

  return { server, domain: domain.trim(), extension, password, iceServers, audio };
}

/** True for streams that ffmpeg has to decode; the others are played over WHEP. */
export function needsDecoder(url: string): boolean {
  return /^(srt|rtmp):\/\//i.test(url);
}

/** How the controller treats the TLS certificates of `server` and `audio.inputStreamUrl`. */
export interface TlsOptions {
  /**
   * Certificate fingerprints to trust even if the system does not, in the
   * form Electron reports them (e.g. "sha256/AbC…="). The rejected
   * fingerprint is written to the log, so it can be copied from there.
   */
  trustedFingerprints?: string[];
  /** Accept any certificate of these hosts. Testing only. */
  allowInvalidCertificate?: boolean;
}

export function parseTlsOptions(raw: unknown): TlsOptions {
  if (raw === undefined) return {};
  if (!isObject(raw)) throw new IntercomConfigError("tls 必須是物件");
  const fps = raw.trustedFingerprints ?? [];
  if (!Array.isArray(fps) || !fps.every((f) => typeof f === "string" && f !== "")) {
    throw new IntercomConfigError("tls.trustedFingerprints 必須是字串陣列");
  }
  const allow = raw.allowInvalidCertificate ?? false;
  if (typeof allow !== "boolean") throw new IntercomConfigError("tls.allowInvalidCertificate 必須是 true 或 false");
  return { trustedFingerprints: fps, allowInvalidCertificate: allow };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isIceServer(v: unknown): v is IceServer {
  if (!isObject(v)) return false;
  const urls = v.urls;
  const urlsOk = typeof urls === "string" || (Array.isArray(urls) && urls.every((u) => typeof u === "string"));
  return (
    urlsOk &&
    (v.username === undefined || typeof v.username === "string") &&
    (v.credential === undefined || typeof v.credential === "string")
  );
}
