import {
  Invitation,
  Inviter,
  InviterOptions,
  Registerer,
  RegistererState,
  SessionState,
  Subscriber,
  SubscriptionState,
  UserAgent,
  Web,
} from "sip.js";
import type { AppConfig } from "./config";
import { parsePidf, type ReceiverStatus } from "./presence";

export type ConnectionState = "disconnected" | "connecting" | "registered" | "reconnecting";

export type CallPhase = "calling" | "active";

export interface CallInfo {
  targets: string[];
  phase: CallPhase;
  /** ms timestamp when the call was answered */
  answeredAt?: number;
  muted: boolean;
}

export interface PhoneEvents {
  connection(state: ConnectionState): void;
  presence(extension: string, status: ReceiverStatus): void;
  call(info: CallInfo | null): void;
  /** A call ended or failed; message is shown to the operator (null = no message) */
  callEnded(message: string | null): void;
}

/** Thrown by connect() when the first connection or registration fails. */
export class ConnectError extends Error {
  constructor(
    message: string,
    readonly kind: "transport" | "auth" | "other",
  ) {
    super(message);
  }
}

/** Max receivers in one group call, enforced by the server dialplan too. */
export const MAX_GROUP_SIZE = 50;

const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 20000, 30000];
const SUBSCRIBE_RETRY_MS = 15000;
const PRESENCE_EXPIRES_S = 600;

/**
 * SIP client of the central console: registers to Asterisk, watches the
 * receivers' presence and places intercom calls (one receiver or a group).
 * Incoming calls are refused: in this system only centrals place calls.
 */
export class CentralPhone {
  private ua?: UserAgent;
  private registerer?: Registerer;
  private subscribers = new Map<string, Subscriber>();
  private subscribeRetry = new Map<string, number>();
  private session?: Inviter;
  private call?: CallInfo;
  private callFailure: string | null = null;
  private stopping = false;
  private reconnectAttempt = 0;
  private reconnectTimer?: number;
  private state: ConnectionState = "disconnected";

  constructor(
    private readonly config: AppConfig,
    private readonly remoteAudio: HTMLAudioElement,
    private readonly events: PhoneEvents,
  ) {}

  get connectionState(): ConnectionState {
    return this.state;
  }

  get inCall(): boolean {
    return this.session !== undefined;
  }

  /** Connects and registers. Rejects with ConnectError on the first failure. */
  async connect(extension: string, password: string): Promise<void> {
    this.stopping = false;
    const uri = UserAgent.makeURI(`sip:${extension}@${this.config.domain}`);
    if (!uri) throw new ConnectError("分機或 SIP 網域格式錯誤", "other");

    const ua = new UserAgent({
      uri,
      authorizationUsername: extension,
      authorizationPassword: password,
      transportOptions: { server: this.config.server, connectionTimeout: 8 },
      sessionDescriptionHandlerFactoryOptions: {
        peerConnectionConfiguration: { iceServers: this.config.iceServers },
        iceGatheringTimeout: 3000,
      },
      userAgentString: "talk-back-central",
      logLevel: "warn",
      delegate: {
        onInvite: (invitation: Invitation) => {
          // Centrals never receive calls
          void invitation.reject({ statusCode: 486 });
        },
        onDisconnect: (error?: Error) => this.onDisconnect(error),
      },
    });
    this.ua = ua;
    this.setState("connecting");

    try {
      await ua.start();
    } catch {
      await this.teardown();
      throw new ConnectError("無法連線到伺服器", "transport");
    }

    try {
      await this.register();
    } catch (e) {
      await this.teardown();
      throw e;
    }
    this.reconnectAttempt = 0;
    this.setState("registered");
    this.subscribeAll();
  }

  /** Hangs up, unregisters and closes the connection. */
  async disconnect(): Promise<void> {
    this.stopping = true;
    this.hangup();
    await this.teardown();
  }

  /** Calls one receiver directly, or several as a group (conference). */
  async startCall(targets: string[]): Promise<void> {
    if (!this.ua || this.state !== "registered") throw new Error("尚未連線");
    if (this.session) throw new Error("已在通話中");
    if (targets.length === 0) throw new Error("請選擇收話端");
    if (targets.length > MAX_GROUP_SIZE) throw new Error(`一次最多呼叫 ${MAX_GROUP_SIZE} 個收話端`);

    const single = targets.length === 1;
    const target = UserAgent.makeURI(`sip:${single ? targets[0] : "group"}@${this.config.domain}`);
    if (!target) throw new Error("目標格式錯誤");

    // Ask for the microphone first, so a refusal gets a clear message
    // instead of a failed call. The real stream is opened by SIP.js below.
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      stream.getTracks().forEach((t) => t.stop());
    } catch (e) {
      throw new Error(describeMediaError(e));
    }
    if (this.session || this.state !== "registered") throw new Error("無法開始通話");

    const options: InviterOptions = {
      extraHeaders: single ? [] : [`X-Targets: ${targets.join(",")}`],
      sessionDescriptionHandlerOptions: { constraints: { audio: true, video: false } },
    };
    const inviter = new Inviter(this.ua, target, options);
    this.session = inviter;
    this.callFailure = null;
    this.call = { targets: [...targets], phase: "calling", muted: false };
    this.events.call({ ...this.call });

    inviter.stateChange.addListener((s) => {
      if (this.session !== inviter) return;
      if (s === SessionState.Established) {
        // Receivers with a stream are heard through it, not through the call
        if (targets.some((ext) => !this.hasStream(ext))) this.attachRemoteAudio(inviter);
        this.call = { ...this.call!, phase: "active", answeredAt: Date.now() };
        this.events.call({ ...this.call });
      } else if (s === SessionState.Terminated) {
        // SIP.js moves to Terminated before it calls requestDelegate.onReject,
        // so wait a tick for the failure reason to be recorded.
        queueMicrotask(() => {
          if (this.session === inviter) this.finishCall(this.callFailure);
        });
      }
    });

    try {
      await inviter.invite({
        requestDelegate: {
          onReject: (response) => {
            this.callFailure = describeFailure(response.message.statusCode);
          },
        },
      });
    } catch {
      if (this.callFailure === null) this.callFailure = "無法建立通話";
      if (this.session === inviter) {
        if (inviter.state === SessionState.Terminated) this.finishCall(this.callFailure);
        else void inviter.dispose();
      }
    }
  }

  hangup(): void {
    const s = this.session;
    if (!s) return;
    switch (s.state) {
      case SessionState.Initial:
      case SessionState.Establishing:
        void s.cancel().catch(() => s.dispose());
        break;
      case SessionState.Established:
        void s.bye().catch(() => s.dispose());
        break;
      default:
        break;
    }
  }

  setMuted(muted: boolean): void {
    const s = this.session;
    if (!s || !this.call) return;
    const sdh = s.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined;
    sdh?.enableSenderTracks(!muted);
    this.call = { ...this.call, muted };
    this.events.call({ ...this.call });
  }

  // ------------------------------------------------------------------ internal

  /**
   * Sends REGISTER and resolves once the server accepts it. The same
   * Registerer is reused after a reconnect (disposing it would send an
   * un-REGISTER for the contact we are about to register again).
   */
  private register(): Promise<void> {
    const ua = this.ua!;
    if (!this.registerer) this.registerer = new Registerer(ua, { expires: 300 });
    const registerer = this.registerer;

    return new Promise<void>((resolve, reject) => {
      registerer
        .register({
          requestDelegate: {
            onAccept: () => resolve(),
            onReject: (response) => {
              const code = response.message.statusCode ?? 0;
              reject(
                code === 401 || code === 403 || code === 407
                  ? new ConnectError("分機或密碼錯誤", "auth")
                  : new ConnectError(`註冊失敗（${code} ${response.message.reasonPhrase ?? ""}）`, "other"),
              );
            },
          },
        })
        .catch(() => reject(new ConnectError("註冊失敗", "other")));
    });
  }

  private subscribeAll(): void {
    for (const r of this.config.receivers) this.subscribe(r.extension);
  }

  private subscribe(extension: string): void {
    const ua = this.ua;
    if (!ua || this.stopping || this.state !== "registered") return;
    const target = UserAgent.makeURI(`sip:${extension}@${this.config.domain}`);
    if (!target) return;

    const sub = new Subscriber(ua, target, "presence", {
      expires: PRESENCE_EXPIRES_S,
      extraHeaders: ["Accept: application/pidf+xml"],
    });
    sub.delegate = {
      onNotify: (notification) => {
        void notification.accept();
        this.events.presence(extension, parsePidf(notification.request.body));
      },
    };
    sub.stateChange.addListener((s) => {
      if (s !== SubscriptionState.Terminated || this.subscribers.get(extension) !== sub) return;
      this.subscribers.delete(extension);
      this.events.presence(extension, "unknown");
      // Rejected or ended by the server: try again later
      this.scheduleSubscribe(extension);
    });
    this.subscribers.set(extension, sub);
    sub.subscribe().catch(() => undefined);
  }

  private scheduleSubscribe(extension: string): void {
    if (this.stopping || this.subscribeRetry.has(extension)) return;
    const timer = window.setTimeout(() => {
      this.subscribeRetry.delete(extension);
      this.subscribe(extension);
    }, SUBSCRIBE_RETRY_MS);
    this.subscribeRetry.set(extension, timer);
  }

  private clearSubscriptions(): void {
    for (const t of this.subscribeRetry.values()) clearTimeout(t);
    this.subscribeRetry.clear();
    const subs = [...this.subscribers.values()];
    this.subscribers.clear();
    for (const s of subs) s.dispose().catch(() => undefined);
    for (const r of this.config.receivers) this.events.presence(r.extension, "unknown");
  }

  private onDisconnect(error?: Error): void {
    if (this.stopping || !error) return;
    // The WebSocket dropped: the server has already ended any call and
    // removed our registration, so start over once the transport is back.
    if (this.session) {
      const s = this.session;
      this.finishCall("與伺服器的連線中斷，通話已結束");
      s.dispose().catch(() => undefined);
    }
    this.clearSubscriptions();
    this.setState("reconnecting");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopping || this.reconnectTimer !== undefined) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt++;
    this.reconnectTimer = window.setTimeout(async () => {
      this.reconnectTimer = undefined;
      if (this.stopping || !this.ua) return;
      try {
        await this.ua.reconnect();
        await this.register();
        this.reconnectAttempt = 0;
        this.setState("registered");
        this.subscribeAll();
      } catch {
        this.scheduleReconnect();
      }
    }, delay);
  }

  private async teardown(): Promise<void> {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.clearSubscriptions();
    const ua = this.ua;
    const registerer = this.registerer;
    this.ua = undefined;
    this.registerer = undefined;
    if (registerer && registerer.state === RegistererState.Registered) {
      await registerer.unregister().catch(() => undefined);
    }
    await registerer?.dispose().catch(() => undefined);
    await ua?.stop().catch(() => undefined);
    this.setState("disconnected");
  }

  private hasStream(extension: string): boolean {
    return this.config.receivers.some((r) => r.extension === extension && r.streamUrl !== undefined);
  }

  private attachRemoteAudio(inviter: Inviter): void {
    const sdh = inviter.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined;
    if (!sdh) return;
    this.remoteAudio.srcObject = sdh.remoteMediaStream;
    this.remoteAudio.play().catch(() => undefined);
  }

  private finishCall(message: string | null): void {
    if (!this.session) return;
    this.session = undefined;
    this.call = undefined;
    this.remoteAudio.srcObject = null;
    this.events.call(null);
    this.events.callEnded(message);
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.events.connection(state);
  }
}

function describeFailure(code: number | undefined): string | null {
  switch (code) {
    case 480:
      return "收話端離線，無法接通";
    case 486:
      return "收話端忙線中";
    case 403:
      return "收話端清單無效，請確認 config.json 與伺服器的 users.csv 一致";
    case 404:
      return "分機不存在或不是收話端";
    case 487:
      return null; // cancelled by us
    case 488:
      return "雙方的語音格式不相容（488）";
    default:
      return `通話失敗（${code ?? "未知錯誤"}）`;
  }
}

function describeMediaError(e: unknown): string {
  const name = e instanceof Error ? e.name : "";
  if (name === "NotAllowedError") return "瀏覽器拒絕使用麥克風，請在網址列允許麥克風權限";
  if (name === "NotFoundError") return "找不到麥克風";
  if (name === "NotReadableError") return "麥克風被其他程式占用";
  return "無法建立通話";
}
