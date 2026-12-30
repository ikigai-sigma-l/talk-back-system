// Common part of the sources that replace the microphone in a call.
import type { LogLevel } from "../shared";

const RETRY_DELAYS_MS = [1000, 2000, 5000];
/** Without audio for this long, a source starts over. */
export const NO_AUDIO_TIMEOUT_MS = 5000;

export interface AudioSourceOptions {
  log: (level: LogLevel, message: string) => void;
  /** The track once audio arrives; undefined when it is lost */
  onTrack: (track: MediaStreamTrack | undefined) => void;
}

/** Keeps a stream playing from start() until stop(), reconnecting as needed. */
export abstract class StreamAudioSource {
  protected readonly abort = new AbortController();
  /** For the log: without the query, which may hold a secret */
  protected readonly name: string;
  private lastError = "";

  constructor(
    url: string,
    protected readonly output: AudioSourceOptions,
  ) {
    // `origin` is "null" for srt:// and rtmp://
    const { protocol, host, pathname } = new URL(url);
    this.name = `${protocol}//${host}${pathname}`;
  }

  start(): void {
    void this.run();
  }

  /** Final: a stopped source does not call onTrack again. */
  stop(): void {
    this.abort.abort();
  }

  /**
   * One session: calls onAudio when audio arrives. Throws when it cannot start
   * or when the audio stops; returns only once aborted.
   */
  protected abstract play(onAudio: (track: MediaStreamTrack) => void): Promise<void>;

  private async run(): Promise<void> {
    const { signal } = this.abort;
    for (let attempt = 0; !signal.aborted; attempt++) {
      let playing = false;
      try {
        await this.play((track) => {
          playing = true;
          attempt = 0;
          this.lastError = "";
          this.output.log("info", `使用聲音串流：${this.name}`);
          this.output.onTrack(track);
        });
      } catch (e) {
        if (signal.aborted) return;
        if (playing) this.output.onTrack(undefined);
        const message = e instanceof Error ? e.message : String(e);
        // Retrying goes on for the whole call: log each problem once
        if (message !== this.lastError) this.output.log("warn", `聲音串流：${message}，重試中，這段期間送出靜音`);
        this.lastError = message;
      }
      await sleep(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]!, signal);
    }
  }
}

/** Resolves early when aborted. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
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
