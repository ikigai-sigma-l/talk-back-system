// Main process: decodes an SRT or RTMP stream to PCM with ffmpeg, for audio
// that WebRTC cannot play (AAC). The engine window is sandboxed, so it cannot
// run ffmpeg itself.
import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import path from "node:path";
import { PCM_SAMPLE_RATE } from "./shared";

/** Apps started from Finder do not get the shell's PATH. */
const EXTRA_PATHS = process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

export interface DecoderHandlers {
  /** Mono signed 16-bit little-endian samples at PCM_SAMPLE_RATE */
  data(pcm: Uint8Array): void;
  /** ffmpeg ended by itself; not called after stopping */
  end(error: string): void;
}

/** Starts decoding and returns a function that stops it. */
export function decodeStream(url: string, ffmpegPath: string | undefined, handlers: DecoderHandlers): () => void {
  let stopped = false;
  let kill = (): void => undefined;
  const end = (error: string): void => {
    if (stopped) return;
    stopped = true;
    handlers.end(error);
  };

  void findFfmpeg(ffmpegPath).then((ffmpeg) => {
    if (stopped) return;
    // No shell involved, so nothing in the URL needs escaping
    const child = spawn(
      ffmpeg,
      [
        ...["-hide_banner", "-nostdin", "-loglevel", "error"],
        // Start quickly; the defaults analyse 5 s of audio first
        ...["-fflags", "nobuffer", "-flags", "low_delay", "-probesize", "32768", "-analyzeduration", "500000"],
        ...["-i", url, "-map", "0:a:0"],
        ...["-ac", "1", "-ar", String(PCM_SAMPLE_RATE), "-f", "s16le", "-flush_packets", "1", "pipe:1"],
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    // Blocked on the network, ffmpeg ignores SIGTERM and would outlive the app
    kill = () => void child.kill("SIGKILL");

    let odd: Buffer | undefined;
    child.stdout.on("data", (chunk: Buffer) => {
      if (stopped) return;
      const pcm = odd ? Buffer.concat([odd, chunk]) : chunk;
      const even = pcm.length & ~1;
      odd = even < pcm.length ? pcm.subarray(even) : undefined;
      if (even > 0) handlers.data(pcm.subarray(0, even));
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      // The URL may hold a secret: keep it out of the log
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on("error", (e: NodeJS.ErrnoException) => {
      end(
        e.code === "ENOENT"
          ? `找不到 ffmpeg（${ffmpeg}），請先安裝，或用 audio.ffmpegPath 指定路徑`
          : `無法執行 ffmpeg：${e.message}`,
      );
    });
    child.on("close", () => {
      const reason = stderr.replaceAll(url, "串流").trim().split("\n").at(-1);
      end(reason ? `ffmpeg 已結束（${reason}）` : "串流已結束");
    });
  });

  return () => {
    stopped = true;
    kill();
  };
}

async function findFfmpeg(configured?: string): Promise<string> {
  if (configured) return configured;
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), ...EXTRA_PATHS].filter(Boolean);
  for (const dir of dirs) {
    const file = path.join(dir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
    if (await access(file, constants.X_OK).then(() => true, () => false)) return file;
  }
  return "ffmpeg";
}
