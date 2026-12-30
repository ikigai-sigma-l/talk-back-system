import {
  Invitation,
  Registerer,
  RegistererState,
  SessionState,
  URI,
  UserAgent,
  UserAgentState,
  Web,
} from "sip.js";
import { AudioDevices } from "./devices";
import { PcmAudioSource } from "./pcm";
import type { AudioSourceOptions, StreamAudioSource } from "./source";
import { WhepAudioSource } from "./whep";
import {
  needsDecoder,
  type CallStatus,
  type ConnectionState,
  type IntercomConfig,
  type IntercomStatus,
  type LogLevel,
  type StreamDecoder,
} from "../shared";

export interface PhoneOptions {
  /** Send a 440 Hz test tone instead of the microphone */
  testTone?: boolean;
  /** Needed for srt:// and rtmp:// input streams */
  decoder?: StreamDecoder;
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
const REGISTER_TIMEOUT_MS = 10000;
/** Dead connections are noticed within interval + timeout. */
const ALIVE_INTERVAL_MS = 20000;
const ALIVE_TIMEOUT_MS = 10000;
const STOP_TIMEOUT_MS = 1500;

class AuthError extends Error {}
class TimeoutError extends Error {}

/**
 * SIP client of a receiver. It only answers:
 *
 * - registers to Asterisk and keeps the registration alive forever
 *   (reconnects with backoff after network loss, server restart, sleep…,
 *   and pings the server to notice a connection that died silently);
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
  /** Stream sent in the current call instead of the microphone, if configured */
  private inputStream?: StreamAudioSource;
  private inputTrack?: MediaStreamTrack;
  private call: CallStatus | null = null;
  private connection: ConnectionState = "stopped";
  private error?: string;
  private running = false;
  private connecting = false;
  private attempt = 0;
  private retryTimer?: number;
  private aliveTimer?: number;
  /** Identifies the check in progress; a newer one replaces it */
  private aliveCheck?: object;
  private serverAnswersPing = false;
  private pingWarned = false;
  private readonly audio = new Audio();
  private readonly devices: AudioDevices;

  constructor(
    private readonly config: IntercomConfig,
    private readonly events: PhoneEvents,
    private readonly options: PhoneOptions = {},
  ) {
    this.audio.autoplay = true;
    this.devices = new AudioDevices(config.audio, (level, message) => events.log(level, message));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.ua = this.createUserAgent();
    window.addEventListener("online", this.onOnline);
    this.devices.watch();
    if (this.config.audio.listenOnly && !this.options.testTone) {
      this.events.log("info", "只收聽模式：不開啟麥克風，也不送出聲音");
    }
    this.setConnection("connecting");
    void this.connect();
  }

  /** Leaves any call, unregisters and closes the connection. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.connecting = false;
    window.removeEventListener("online", this.onOnline);
    this.devices.unwatch();
    this.clearRetry();
    this.clearAliveCheck();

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

    // Undefined while the constructor runs, which already logs
    let ua: UserAgent | undefined;
    ua = new UserAgent({
      uri,
      authorizationUsername: config.extension,
      authorizationPassword: config.password,
      transportOptions: {
        server: config.server,
        connectionTimeout: 8,
      },
      sessionDescriptionHandlerFactoryOptions: {
        peerConnectionConfiguration: { iceServers: config.iceServers },
        iceGatheringTimeout: 3000,
      },
      // Picks the microphone itself, so the constraints SIP.js passes are unused
      sessionDescriptionHandlerFactory: Web.defaultSessionDescriptionHandlerFactory(async () => {
        if (this.options.testTone) return this.devices.openTestTone();
        // For a stream: answer with silence at once; sendInputTrack() swaps it in
        if (config.audio.listenOnly || config.audio.inputStreamUrl) return this.devices.openSilence();
        return this.devices.openMicrophone();
      }),
      userAgentString: "talk-back-receiver",
      // Reconnection is handled here (SIP.js default reconnectionAttempts is 0)
      logBuiltinEnabled: false,
      logLevel: "warn",
      logConnector: (level, category, _label, content) => {
        // Errors of a UA that was already given up are expected
        const shown = this.ua === ua && (level === "error" || level === "warn") ? level : "debug";
        this.events.log(shown, `[sip.js ${category}] ${content}`);
      },
      delegate: {
        onInvite: (invitation) => {
          if (this.ua === ua) this.onInvite(invitation);
        },
        onDisconnect: (error) => {
          if (this.ua === ua) this.onDisconnect(error);
        },
      },
    });
    return ua;
  }

  private async connect(): Promise<void> {
    const ua = this.ua;
    if (!this.running || this.connecting || !ua) return;
    this.connecting = true;
    // False once this attempt was overtaken by stop() or loseConnection()
    const current = () => this.running && this.ua === ua;
    try {
      if (!ua.isConnected()) {
        if (ua.state === UserAgentState.Stopped) await ua.start();
        else await ua.reconnect();
        if (!current()) return;
      }
      await this.register(ua);
      if (!current()) return;
      this.attempt = 0;
      this.error = undefined;
      this.setConnection("registered");
      this.events.log("info", `已註冊 ${this.config.extension}@${this.config.domain}，等待主控端來電`);
      void this.checkAlive();
    } catch (e) {
      if (!current()) return;
      const message = e instanceof Error && e.message ? e.message : "無法連線到伺服器";
      if (e instanceof TimeoutError) {
        this.loseConnection(message);
        return;
      }
      this.error = message;
      this.events.log("warn", `連線失敗：${message}`);
      this.setConnection(this.connection === "connecting" ? "connecting" : "reconnecting");
      this.scheduleRetry(e instanceof AuthError ? AUTH_RETRY_MS : undefined);
    } finally {
      if (this.ua === ua) this.connecting = false;
    }
  }

  /**
   * Sends REGISTER and resolves once the server accepts it. One Registerer is
   * reused for the life of the UA: disposing it would send an un-REGISTER for
   * the contact being registered again.
   */
  private register(ua: UserAgent): Promise<void> {
    if (!this.registerer) {
      const registerer = new Registerer(ua, { expires: REGISTER_EXPIRES_S });
      registerer.stateChange.addListener((s) => {
        // A refresh was rejected (e.g. password changed on the server)
        if (s === RegistererState.Unregistered && this.registerer === registerer && this.connection === "registered") {
          this.events.log("warn", "註冊已失效，重新註冊");
          this.clearAliveCheck();
          this.setConnection("reconnecting");
          this.scheduleRetry();
        }
      });
      this.registerer = registerer;
    }
    const registerer = this.registerer;

    return new Promise<void>((resolve, reject) => {
      // SIP.js itself would wait 32 s
      const timer = setTimeout(() => reject(new TimeoutError("註冊逾時，伺服器沒有回應")), REGISTER_TIMEOUT_MS);
      registerer
        .register({
          requestDelegate: {
            onAccept: () => {
              clearTimeout(timer);
              resolve();
            },
            onReject: (response) => {
              clearTimeout(timer);
              const code = response.message.statusCode ?? 0;
              reject(
                code === 401 || code === 403 || code === 407
                  ? new AuthError("分機或密碼錯誤")
                  : new Error(`註冊失敗（${code} ${response.message.reasonPhrase ?? ""}）`.trim()),
              );
            },
          },
        })
        .catch(() => {
          clearTimeout(timer);
          reject(new Error("註冊失敗"));
        });
    });
  }

  private onDisconnect(error?: Error): void {
    if (!this.running || !error) return;
    // Failed connection attempts are handled by connect()
    this.loseConnection(`與伺服器的連線中斷：${error.message}`);
  }

  /**
   * The connection is gone, or no longer answers: ends any call (the server
   * side of it is lost too) and starts over with a new UserAgent. The old one
   * is not reused because its unanswered requests would block registering again
   * for up to 32 s, and because its dead WebSocket still counts as connected.
   */
  private loseConnection(reason: string): void {
    this.events.log("warn", reason);
    this.clearAliveCheck();
    this.clearRetry();

    const ua = this.ua;
    const session = this.session;
    this.ua = this.createUserAgent();
    this.registerer = undefined;
    this.connecting = false;

    if (session) {
      this.finishCall();
      session.dispose().catch(() => undefined);
    }
    // Close first, so nothing below waits for a server that does not answer
    ua?.transport.disconnect().catch(() => undefined);
    ua?.stop().catch(() => undefined);

    this.error = reason;
    this.setConnection("reconnecting");
    this.scheduleRetry();
  }

  // ------------------------------------------------------------ dead connection

  /**
   * Checks at once whether the server still answers, or reconnects at once if
   * already disconnected. For moments when the network may have changed.
   */
  checkConnection(reason: string): void {
    if (!this.running) return;
    if (this.connection === "registered") {
      this.events.log("debug", `${reason}，檢查連線`);
      void this.checkAlive();
      return;
    }
    this.events.log("info", `${reason}，立即重新連線`);
    this.clearRetry();
    this.attempt = 0;
    void this.connect();
  }

  private readonly onOnline = (): void => this.checkConnection("網路已恢復");

  /**
   * When the network vanishes silently (cable pulled, Wi-Fi lost, router off)
   * the WebSocket stays "open" for minutes. So ask the server regularly, and
   * drop the connection when it does not answer.
   */
  private async checkAlive(): Promise<void> {
    this.clearAliveCheck();
    const ua = this.ua;
    if (!ua || this.connection !== "registered") return;
    const check = {};
    this.aliveCheck = check;
    const answered = await ping(ua, ALIVE_TIMEOUT_MS);
    if (this.aliveCheck !== check) return; // superseded or disconnected meanwhile

    if (answered) {
      this.serverAnswersPing = true;
    } else if (this.serverAnswersPing) {
      this.loseConnection(`伺服器 ${ALIVE_TIMEOUT_MS / 1000} 秒沒有回應，視為斷線`);
      return;
    } else if (!this.pingWarned) {
      // Never drop a working connection just because a server ignores OPTIONS
      this.pingWarned = true;
      this.events.log("warn", "伺服器不回應 OPTIONS，無法及早偵測網路無聲中斷");
    }
    this.aliveTimer = window.setTimeout(() => void this.checkAlive(), ALIVE_INTERVAL_MS);
  }

  private clearAliveCheck(): void {
    clearTimeout(this.aliveTimer);
    this.aliveTimer = undefined;
    this.aliveCheck = undefined;
  }

  // ------------------------------------------------------------ retry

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
        void this.attachRemoteAudio(invitation);
        if (this.inputTrack) this.sendInputTrack();
        this.call = { remote, remoteName, since: Date.now() };
        this.emitStatus();
      } else if (s === SessionState.Terminated) {
        this.finishCall();
      }
    });

    this.startInputStream();
    invitation
      .accept({
        sessionDescriptionHandlerOptions: {
          constraints: { audio: true, video: false },
        },
      })
      .catch((e: unknown) => {
        this.events.log("error", `無法接聽：${e instanceof Error ? e.message : String(e)}`);
        if (this.session === invitation && invitation.state !== SessionState.Terminated) {
          void invitation.dispose().catch(() => undefined);
        }
      });
  }

  private startInputStream(): void {
    const { listenOnly, inputStreamUrl, inputStreamToken } = this.config.audio;
    if (listenOnly || !inputStreamUrl || this.options.testTone) return;
    const output: AudioSourceOptions = {
      log: (level, message) => this.events.log(level, message),
      onTrack: (track) => {
        this.inputTrack = track;
        // Else sent as soon as the call is up
        if (this.session?.state === SessionState.Established) this.sendInputTrack();
      },
    };
    if (!needsDecoder(inputStreamUrl)) {
      const { iceServers } = this.config;
      this.inputStream = new WhepAudioSource({ url: inputStreamUrl, token: inputStreamToken, iceServers, ...output });
    } else if (this.options.decoder) {
      this.inputStream = new PcmAudioSource(inputStreamUrl, this.options.decoder, output);
    } else {
      this.events.log("error", "無法播放 srt:// 或 rtmp:// 聲音串流：沒有解碼器");
      return;
    }
    this.inputStream.start();
  }

  /** Sends the received stream to the central, or silence while there is none. */
  private sendInputTrack(): void {
    const sdh = this.session?.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined;
    const sender = sdh?.peerConnection?.getSenders().find((s) => s.track?.kind === "audio");
    const track = this.inputTrack ?? this.devices.openSilence().getAudioTracks()[0]!;
    if (!sender) {
      this.events.log("error", "無法送出聲音串流：通話沒有音訊軌");
      return;
    }
    const previous = sender.track;
    sender.replaceTrack(track).then(
      () => previous?.stop(),
      (e: unknown) => this.events.log("error", `無法送出聲音串流：${e instanceof Error ? e.message : String(e)}`),
    );
  }

  private async attachRemoteAudio(invitation: Invitation): Promise<void> {
    const sdh = invitation.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined;
    if (!sdh) return;
    const speaker = await this.devices.findSpeaker();
    // "" is the system default; also undoes the speaker of an earlier call
    await this.audio.setSinkId(speaker ?? "").catch((e: unknown) => {
      this.events.log("warn", `無法切換喇叭，沿用目前的喇叭：${e instanceof Error ? e.message : String(e)}`);
    });
    // The call may have ended meanwhile
    if (this.session !== invitation) return;
    this.audio.srcObject = sdh.remoteMediaStream;
    this.audio.play().catch((e: unknown) => {
      this.events.log("error", `無法播放通話聲音：${e instanceof Error ? e.message : String(e)}`);
    });
  }

  private finishCall(): void {
    if (!this.session) return;
    this.session = undefined;
    this.inputStream?.stop();
    this.inputStream = undefined;
    this.inputTrack = undefined;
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

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  return Promise.race([p, new Promise<void>((resolve) => setTimeout(resolve, ms))]);
}

/** Sends OPTIONS. Any answer, even an error, proves the server is reachable. */
function ping(ua: UserAgent, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    const answered = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const { uri } = ua.configuration;
    const target = new URI("sip", "", uri.host, uri.port);
    const core = ua.userAgentCore;
    core.request(core.makeOutgoingRequestMessage("OPTIONS", target, uri, target, {}), {
      onAccept: answered,
      onRedirect: answered,
      onReject: answered,
    });
  });
}
