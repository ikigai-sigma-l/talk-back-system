export type StreamPhase =
  /** Connecting, or connected and waiting for the first audio */
  | "connecting"
  | "playing"
  /** No audio at the moment; retrying */
  | "failed";

export interface StreamState {
  phase: StreamPhase;
  /** Why there is no audio (phase "failed") */
  error?: string;
}

const RETRY_DELAYS_MS = [1000, 2000, 5000];
const REQUEST_TIMEOUT_MS = 8000;
/** WHEP servers answer once, so all candidates go into the offer. */
const ICE_GATHERING_TIMEOUT_MS = 2000;
/** Without audio for this long, start over. */
const NO_AUDIO_TIMEOUT_MS = 5000;
const POLL_MS = 200;

/**
 * Plays the sound of one receiver, which another program publishes to
 * MediaMTX or SRS, over WHEP. Keeps retrying from start() until stop().
 */
export class StreamPlayer {
  private readonly abort = new AbortController();
  private readonly audio = new Audio();

  constructor(
    private readonly url: string,
    private readonly iceServers: RTCIceServer[],
    private readonly onState: (state: StreamState) => void,
  ) {
    this.audio.autoplay = true;
  }

  start(): void {
    void this.run();
  }

  /** Final: a stopped player does not call onState again. */
  stop(): void {
    this.abort.abort();
    this.audio.srcObject = null;
  }

  private async run(): Promise<void> {
    const { signal } = this.abort;
    this.onState({ phase: "connecting" });
    for (let attempt = 0; !signal.aborted; attempt++) {
      try {
        await this.play(() => {
          attempt = 0;
          this.onState({ phase: "playing" });
        });
      } catch (e) {
        if (signal.aborted) return;
        this.audio.srcObject = null;
        // Stays "failed" while retrying, so the state does not flicker
        this.onState({ phase: "failed", error: e instanceof Error ? e.message : String(e) });
      }
      await sleep(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]!, signal);
    }
  }

  /** One WHEP session. Throws when it cannot start or the audio stops; returns once aborted. */
  private async play(onPlaying: () => void): Promise<void> {
    const { signal } = this.abort;
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    let resource: string | undefined;
    let playing = false;
    try {
      const { receiver } = pc.addTransceiver("audio", { direction: "recvonly" });
      await pc.setLocalDescription();
      await gathered(pc, signal);
      if (signal.aborted) return;

      let response: Response;
      try {
        // Not aborted by stop(): the session it may create has to be released
        response = await fetch(this.url, {
          method: "POST",
          headers: { "Content-Type": "application/sdp" },
          body: pc.localDescription!.sdp,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch {
        throw new Error("無法連線到媒體伺服器");
      }
      const location = response.headers.get("Location");
      if (location) resource = new URL(location, response.url).href;
      if (!response.ok) throw new Error(describeStatus(response.status));
      const sdp = await response.text();
      if (signal.aborted) return;
      try {
        await pc.setRemoteDescription({ type: "answer", sdp });
      } catch {
        throw new Error("媒體伺服器的回應無效，請檢查 streamUrl");
      }

      let packets = 0;
      let lastAudio = performance.now();
      while (!signal.aborted) {
        const received = await packetsReceived(receiver);
        if (signal.aborted) return;
        if (received > packets) {
          packets = received;
          lastAudio = performance.now();
          if (!playing) {
            this.audio.srcObject = new MediaStream([receiver.track]);
            try {
              await this.audio.play();
            } catch {
              if (signal.aborted) return;
              throw new Error("瀏覽器不允許播放聲音");
            }
            if (signal.aborted) return;
            playing = true;
            onPlaying();
          }
        } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
          throw new Error(playing ? "連線中斷" : "無法建立 WebRTC 連線");
        } else if (performance.now() - lastAudio > NO_AUDIO_TIMEOUT_MS) {
          // Also when the publisher left but the session stays open (SRS)
          throw new Error(playing ? "聲音中斷" : "已連線，但沒有收到聲音");
        }
        await sleep(POLL_MS, signal);
      }
    } finally {
      pc.close();
      if (resource) this.release(resource);
    }
  }

  /** Tells the server at once that the session is over; it would time out anyway. */
  private release(resource: string): void {
    if (new URL(resource).origin !== new URL(this.url).origin) return;
    fetch(resource, { method: "DELETE", keepalive: true }).catch(() => undefined);
  }
}

function describeStatus(status: number): string {
  // MediaMTX answers 400 when the browser supports none of the stream's codecs
  if (status === 400) return "媒體伺服器拒絕播放，請確認串流是 Opus（400）";
  if (status === 401 || status === 403) return `媒體伺服器拒絕存取（${status}）`;
  if (status === 404) return "找不到串流，可能還沒開始上傳（404）";
  return `媒體伺服器拒絕播放（${status}）`;
}

async function packetsReceived(receiver: RTCRtpReceiver): Promise<number> {
  let packets = 0;
  (await receiver.getStats()).forEach((s) => {
    if (s.type === "inbound-rtp") packets += s.packetsReceived ?? 0;
  });
  return packets;
}

function gathered(pc: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") resolve();
    });
    void sleep(ICE_GATHERING_TIMEOUT_MS, signal).then(resolve);
  });
}

/** Resolves early when aborted. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}
