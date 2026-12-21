import {
  Invitation,
  Registerer,
  RegistererState,
  SessionState,
  UserAgent,
  UserAgentState,
  Web,
} from "sip.js";
import type { CallStatus, ConnectionState, IntercomConfig, IntercomStatus, LogLevel } from "../shared";

export interface PhoneOptions {
  /** Send a 440 Hz test tone instead of the microphone */
  testTone?: boolean;
}

export interface PhoneEvents {
  status(status: IntercomStatus): void;
  log(level: LogLevel, message: string): void;
}

/** Backoff for connection / registration retries. */
const RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 20000, 30000];
/** Wrong password: no point hammering the server. */
const AUTH_RETRY_MS = 60000;
const REGISTER_EXPIRES_S = 300;
const STOP_TIMEOUT_MS = 1500;

class AuthError extends Error {}

/**
 * SIP client of a receiver. It only answers:
 *
 * - registers to Asterisk and keeps the registration alive forever
 *   (reconnects with backoff after network loss, server restart, sleep…);
 * - answers every incoming call at once, with no ringtone and no way to
 *   refuse it (a second call while busy gets 486; the server never sends one);
 * - never dials and has no hangup: the call ends when the central hangs up.
 *
 * Browser-only (WebRTC + WebSocket); knows nothing about Electron.
 */
export class AutoAnswerPhone {
  private ua?: UserAgent;
  private registerer?: Registerer;
  private session?: Invitation;
  private call: CallStatus | null = null;
  private connection: ConnectionState = "stopped";
  private error?: string;
  private running = false;
  private connecting = false;
  private attempt = 0;
  private retryTimer?: number;
  private readonly audio = new Audio();

  constructor(
    private readonly config: IntercomConfig,
    private readonly events: PhoneEvents,
    private readonly options: PhoneOptions = {},
  ) {
    this.audio.autoplay = true;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.ua = this.createUserAgent();
    window.addEventListener("online", this.onOnline);
    this.setConnection("connecting");
    void this.connect();
  }

  /** Leaves any call, unregisters and closes the connection. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    window.removeEventListener("online", this.onOnline);
    this.clearRetry();

    const session = this.session;
    if (session) {
      const leaving =
        session.state === SessionState.Established
          ? session.bye().then(() => undefined)
          : session.dispose();
      await withTimeout(leaving.catch(() => undefined), STOP_TIMEOUT_MS);
      this.finishCall();
    }

    const ua = this.ua;
    const registerer = this.registerer;
    this.ua = undefined;
    this.registerer = undefined;
    if (registerer?.state === RegistererState.Registered && ua?.isConnected()) {
      await withTimeout(registerer.unregister().then(() => undefined).catch(() => undefined), STOP_TIMEOUT_MS);
    }
    await registerer?.dispose().catch(() => undefined);
    await ua?.stop().catch(() => undefined);
    this.error = undefined;
    this.setConnection("stopped");
  }

  // ------------------------------------------------------------ connection

  private createUserAgent(): UserAgent {
    const { config } = this;
    const uri = UserAgent.makeURI(`sip:${config.extension}@${config.domain}`);
    if (!uri) throw new Error(`分機或 SIP 網域格式錯誤：${config.extension}@${config.domain}`);

    return new UserAgent({
      uri,
      authorizationUsername: config.extension,
      authorizationPassword: config.password,
      transportOptions: {
        server: config.server,
        connectionTimeout: 8,
        // Detects a dead connection (CRLF ping) on a long-running receiver
        keepAliveInterval: 30,
      },
      sessionDescriptionHandlerFactoryOptions: {
        peerConnectionConfiguration: { iceServers: config.iceServers },
        iceGatheringTimeout: 3000,
      },
      ...(this.options.testTone
        ? { sessionDescriptionHandlerFactory: Web.defaultSessionDescriptionHandlerFactory(testToneStream) }
        : {}),
      userAgentString: "talk-back-receiver",
      // Reconnection is handled here (SIP.js default reconnectionAttempts is 0)
      logBuiltinEnabled: false,
      logLevel: "warn",
      logConnector: (level, category, _label, content) => {
        this.events.log(level === "error" ? "error" : level === "warn" ? "warn" : "debug", `[sip.js ${category}] ${content}`);
      },
      delegate: {
        onInvite: (invitation) => this.onInvite(invitation),
        onDisconnect: (error) => this.onDisconnect(error),
      },
    });
  }

  private async connect(): Promise<void> {
    const ua = this.ua;
    if (!this.running || this.connecting || !ua) return;
    this.connecting = true;
    try {
      if (!ua.isConnected()) {
        if (ua.state === UserAgentState.Stopped) await ua.start();
        else await ua.reconnect();
      }
      await this.register();
      if (!this.running) return;
      this.attempt = 0;
      this.error = undefined;
      this.setConnection("registered");
      this.events.log("info", `已註冊 ${this.config.extension}@${this.config.domain}，等待主控端來電`);
    } catch (e) {
      if (!this.running) return;
      this.error = e instanceof Error && e.message ? e.message : "無法連線到伺服器";
      this.events.log("warn", `連線失敗：${this.error}`);
      this.setConnection(this.connection === "connecting" ? "connecting" : "reconnecting");
      this.scheduleRetry(e instanceof AuthError ? AUTH_RETRY_MS : undefined);
    } finally {
      this.connecting = false;
    }
  }

  /**
   * Sends REGISTER and resolves once the server accepts it. One Registerer is
   * reused for the life of the UA: disposing it would send an un-REGISTER for
   * the contact being registered again.
   */
  private register(): Promise<void> {
    const ua = this.ua!;
    if (!this.registerer) {
      const registerer = new Registerer(ua, { expires: REGISTER_EXPIRES_S });
      registerer.stateChange.addListener((s) => {
        // A refresh was rejected (e.g. password changed on the server)
        if (s === RegistererState.Unregistered && this.registerer === registerer && this.connection === "registered") {
          this.events.log("warn", "註冊已失效，重新註冊");
          this.setConnection("reconnecting");
          this.scheduleRetry();
        }
      });
      this.registerer = registerer;
    }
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
                  ? new AuthError("分機或密碼錯誤")
                  : new Error(`註冊失敗（${code} ${response.message.reasonPhrase ?? ""}）`.trim()),
              );
            },
          },
        })
        .catch(() => reject(new Error("註冊失敗")));
    });
  }

  private onDisconnect(error?: Error): void {
    if (!this.running || !error) return;
    // The WebSocket dropped: the server ends any call and forgets the contact
    this.events.log("warn", `與伺服器的連線中斷：${error.message}`);
    if (this.session) {
      const s = this.session;
      this.finishCall();
      s.dispose().catch(() => undefined);
    }
    this.error = "與伺服器的連線中斷";
    this.setConnection("reconnecting");
    this.scheduleRetry();
  }

  private readonly onOnline = (): void => {
    if (!this.running || this.connection === "registered") return;
    this.events.log("info", "網路已恢復，立即重新連線");
    this.clearRetry();
    this.attempt = 0;
    void this.connect();
  };

  private scheduleRetry(delayMs?: number): void {
    if (!this.running || this.retryTimer !== undefined) return;
    const delay = delayMs ?? RETRY_DELAYS_MS[Math.min(this.attempt, RETRY_DELAYS_MS.length - 1)];
    this.attempt++;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = undefined;
      void this.connect();
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryTimer === undefined) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  // ------------------------------------------------------------ calls

  private onInvite(invitation: Invitation): void {
    if (this.session || this.connection !== "registered") {
      void invitation.reject({ statusCode: 486 }).catch(() => undefined);
      return;
    }
    const remote = invitation.remoteIdentity.uri.user ?? "unknown";
    const remoteName = invitation.remoteIdentity.displayName || undefined;
    const autoAnswer = /answer-after=0/i.test(invitation.request.getHeader("Call-Info") ?? "");
    this.events.log("info", `主控端 ${remote} 來電，自動接聽${autoAnswer ? "" : "（未帶 auto-answer 標頭）"}`);

    this.session = invitation;
    invitation.stateChange.addListener((s) => {
      if (this.session !== invitation) return;
      if (s === SessionState.Established) {
        this.attachRemoteAudio(invitation);
        this.call = { remote, remoteName, since: Date.now() };
        this.emitStatus();
      } else if (s === SessionState.Terminated) {
        this.finishCall();
      }
    });

    const input = this.config.audio.inputDeviceId;
    invitation
      .accept({
        sessionDescriptionHandlerOptions: {
          constraints: { audio: input ? { deviceId: { ideal: input } } : true, video: false },
        },
      })
      .catch((e: unknown) => {
        this.events.log("error", `無法接聽：${e instanceof Error ? e.message : String(e)}`);
        if (this.session === invitation && invitation.state !== SessionState.Terminated) {
          void invitation.dispose().catch(() => undefined);
        }
      });
  }

  private attachRemoteAudio(invitation: Invitation): void {
    const sdh = invitation.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined;
    if (!sdh) return;
    const output = this.config.audio.outputDeviceId;
    if (output) {
      this.audio.setSinkId(output).catch((e: unknown) => {
        this.events.log("warn", `無法切換喇叭裝置，使用預設裝置：${e instanceof Error ? e.message : String(e)}`);
      });
    }
    this.audio.srcObject = sdh.remoteMediaStream;
    this.audio.play().catch((e: unknown) => {
      this.events.log("error", `無法播放通話聲音：${e instanceof Error ? e.message : String(e)}`);
    });
  }

  private finishCall(): void {
    if (!this.session) return;
    this.session = undefined;
    this.call = null;
    this.audio.srcObject = null;
    this.emitStatus();
  }

  // ------------------------------------------------------------ status

  private setConnection(state: ConnectionState): void {
    this.connection = state;
    this.emitStatus();
  }

  private emitStatus(): void {
    this.events.status({ connection: this.connection, error: this.error, call: this.call && { ...this.call } });
  }
}

let toneContext: AudioContext | undefined;

/** MediaStream factory that sends a quiet 440 Hz tone (testing without a microphone). */
function testToneStream(): Promise<MediaStream> {
  toneContext ??= new AudioContext();
  const osc = toneContext.createOscillator();
  const gain = toneContext.createGain();
  const dest = toneContext.createMediaStreamDestination();
  osc.frequency.value = 440;
  gain.gain.value = 0.1;
  osc.connect(gain).connect(dest);
  osc.start();
  dest.stream.getAudioTracks()[0]?.addEventListener("ended", () => osc.stop());
  return Promise.resolve(dest.stream);
}

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  return Promise.race([p, new Promise<void>((resolve) => setTimeout(resolve, ms))]);
}
