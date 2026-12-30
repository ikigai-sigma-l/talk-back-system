// Turns PCM decoded elsewhere (see StreamDecoder) into a track for the call.
import { PCM_SAMPLE_RATE, type StreamDecoder } from "../shared";
import { NO_AUDIO_TIMEOUT_MS, StreamAudioSource, sleep, type AudioSourceOptions } from "./source";

const POLL_MS = 200;
/**
 * Audio arrives in bursts (about 170 ms each with AAC in MPEG-TS), so playback
 * starts a little later than it could.
 */
const MARGIN_S = 0.12;
/** Audio that is always at least this early is needless delay: skip it. */
const MAX_SPARE_S = 0.25;
const SPARE_WINDOW_S = 3;
/** Servers send a backlog at first; never queue more than this. */
const MAX_QUEUE_S = 0.8;

export class PcmAudioSource extends StreamAudioSource {
  constructor(
    url: string,
    private readonly decoder: StreamDecoder,
    output: AudioSourceOptions,
  ) {
    super(url, output);
  }

  protected async play(onAudio: (track: MediaStreamTrack) => void): Promise<void> {
    const { signal } = this.abort;
    const context = new AudioContext({ sampleRate: PCM_SAMPLE_RATE });
    const destination = context.createMediaStreamDestination();
    const player = new PcmPlayer(context, destination);
    let lastAudio = performance.now();
    let playing = false;
    let error: string | undefined;

    const stop = this.decoder.start({
      data: (pcm) => {
        if (signal.aborted) return;
        lastAudio = performance.now();
        player.push(pcm);
        if (playing) return;
        playing = true;
        onAudio(destination.stream.getAudioTracks()[0]!);
      },
      end: (e) => (error = e),
    });
    try {
      while (!signal.aborted) {
        if (error !== undefined) throw new Error(error);
        if (performance.now() - lastAudio > NO_AUDIO_TIMEOUT_MS) {
          throw new Error(playing ? "聲音中斷" : `無法從 ${this.name} 收到聲音，可能還沒開始上傳`);
        }
        await sleep(POLL_MS, signal);
      }
    } finally {
      stop();
      void context.close();
    }
  }
}

/** Plays consecutive chunks without gaps, staying close to real time. */
class PcmPlayer {
  /** Context time at which the next chunk starts */
  private next = 0;
  private windowEnd = 0;
  /** Least time a chunk arrived ahead of its start in the current window */
  private spare = Infinity;
  private skip = 0;

  constructor(
    private readonly context: AudioContext,
    private readonly output: AudioNode,
  ) {}

  push(pcm: Uint8Array): void {
    const now = this.context.currentTime;
    // First chunk, or it ran dry: start over with the margin
    if (this.next < now) this.restart(now);
    const ahead = this.next - now;
    if (ahead > MAX_QUEUE_S) return;

    this.spare = Math.min(this.spare, ahead);
    if (now > this.windowEnd) {
      if (this.spare > MAX_SPARE_S) this.skip = Math.round((this.spare - MARGIN_S) * PCM_SAMPLE_RATE);
      this.spare = Infinity;
      this.windowEnd = now + SPARE_WINDOW_S;
    }

    const total = pcm.byteLength >> 1;
    const skipped = Math.min(this.skip, total);
    this.skip -= skipped;
    const length = total - skipped;
    if (length === 0) return;

    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const buffer = this.context.createBuffer(1, length, PCM_SAMPLE_RATE);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) samples[i] = view.getInt16((skipped + i) * 2, true) / 32768;
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.output);
    node.start(this.next);
    this.next += length / PCM_SAMPLE_RATE;
  }

  private restart(now: number): void {
    this.next = now + MARGIN_S;
    this.spare = Infinity;
    this.windowEnd = now + SPARE_WINDOW_S;
    this.skip = 0;
  }
}
