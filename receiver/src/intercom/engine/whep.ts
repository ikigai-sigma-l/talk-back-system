// Plays the audio of a WebRTC stream over WHEP (MediaMTX, SRS, …), to be used
// in a call instead of the microphone. Browser-only.
import type { IceServer } from "../shared";
import { NO_AUDIO_TIMEOUT_MS, StreamAudioSource, sleep, type AudioSourceOptions } from "./source";

const REQUEST_TIMEOUT_MS = 8000;
/** WHEP servers answer once, so all candidates go into the offer. */
const ICE_GATHERING_TIMEOUT_MS = 2000;
const POLL_MS = 200;

export interface WhepOptions extends AudioSourceOptions {
  url: string;
  /** Sent as "Authorization: Bearer …" */
  token?: string;
  iceServers: IceServer[];
}

export class WhepAudioSource extends StreamAudioSource {
  constructor(private readonly options: WhepOptions) {
    super(options.url, options);
  }

  protected async play(onAudio: (track: MediaStreamTrack) => void): Promise<void> {
    const { signal } = this.abort;
    const pc = new RTCPeerConnection({ iceServers: this.options.iceServers });
    let resource: string | undefined;
    let playing = false;
    try {
      const { receiver } = pc.addTransceiver("audio", { direction: "recvonly" });
      await pc.setLocalDescription();
      await gathered(pc, signal);
      if (signal.aborted) return;

      const response = await this.request(this.options.url, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: pc.localDescription!.sdp,
      });
      const location = response.headers.get("Location");
      if (location) resource = new URL(location, response.url || this.options.url).href;
      if (!response.ok) throw new Error(httpError(response.status));
      const sdp = await response.text();
      if (signal.aborted) return;
      try {
        await pc.setRemoteDescription({ type: "answer", sdp });
      } catch {
        throw new Error("伺服器的回應不是有效的 SDP");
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
            playing = true;
            onAudio(receiver.track);
          }
        } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
          throw new Error(playing ? "連線中斷" : "無法建立 WebRTC 連線（檢查伺服器的 UDP 連接埠和對外 IP 設定）");
        } else if (performance.now() - lastAudio > NO_AUDIO_TIMEOUT_MS) {
          // Also when the publisher left but the session stays open (SRS)
          throw new Error(playing ? "聲音中斷" : `已連上 ${this.name}，但沒有收到聲音`);
        }
        await sleep(POLL_MS, signal);
      }
    } finally {
      pc.close();
      if (resource) this.release(resource);
    }
  }

  private async request(url: string, init: RequestInit & { headers: Record<string, string> }): Promise<Response> {
    try {
      // Not aborted by stop(): the session it may create has to be released
      return await fetch(url, { ...this.authorized(init), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch {
      throw new Error(`無法連線到 ${this.name}`);
    }
  }

  /** Tells the server at once that the session is over; it would time out anyway. */
  private release(resource: string): void {
    // Never send the token to another server
    if (new URL(resource).origin !== new URL(this.options.url).origin) return;
    fetch(resource, {
      ...this.authorized({ method: "DELETE", headers: {} }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(() => undefined);
  }

  private authorized(init: RequestInit & { headers: Record<string, string> }): RequestInit {
    const { token } = this.options;
    return token ? { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } } : init;
  }
}

function httpError(status: number): string {
  if (status === 404) return "找不到串流，可能還沒開始上傳（404）";
  if (status === 401 || status === 403) return `伺服器拒絕存取，請檢查 inputStreamToken（${status}）`;
  return `伺服器拒絕播放（${status}）`;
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
