// Microphone / speaker selection of the engine. Browser-only.
import type { IntercomConfig, LogLevel } from "../shared";

type Log = (level: LogLevel, message: string) => void;
type AudioKind = "audioinput" | "audiooutput";

/** Opening a microphone can hang, e.g. on an unanswered system prompt. */
const OPEN_MIC_TIMEOUT_MS = 5000;

const KIND_NAME: Record<AudioKind, string> = { audioinput: "麥克風", audiooutput: "喇叭" };

export class AudioDevices {
  private lastListing = "";
  private context?: AudioContext;
  private silentTrack?: MediaStreamTrack;
  private toneTrack?: MediaStreamTrack;

  constructor(
    private readonly config: IntercomConfig["audio"],
    private readonly log: Log,
  ) {}

  /** Logs the available devices now and whenever they change. */
  watch(): void {
    navigator.mediaDevices.addEventListener("devicechange", this.logDevices);
    void this.logDevices();
  }

  unwatch(): void {
    navigator.mediaDevices.removeEventListener("devicechange", this.logDevices);
  }

  /**
   * Opens the configured microphone, else the system default. Never fails: a
   * receiver must answer anyway, so without a microphone it sends silence.
   */
  async openMicrophone(): Promise<MediaStream> {
    const id = await this.resolve("audioinput", this.config.inputDeviceId, this.config.inputDevice);
    if (id !== undefined) {
      try {
        return this.opened(await openWithTimeout({ deviceId: { exact: id } }));
      } catch (e) {
        this.log("warn", `無法開啟指定的麥克風，改用系統預設：${describe(e)}`);
      }
    }
    try {
      return this.opened(await openWithTimeout(true));
    } catch (e) {
      this.log("error", `無法使用麥克風，仍會接通，但對方聽不到這一端的聲音：${describe(e)}`);
      return this.openSilence();
    }
  }

  openSilence(): MediaStream {
    this.silentTrack ??= this.createTrack(0);
    return new MediaStream([this.silentTrack.clone()]);
  }

  /** A quiet 440 Hz tone, for testing without a microphone. */
  async openTestTone(): Promise<MediaStream> {
    this.log("info", "使用 440 Hz 測試音，不開啟麥克風");
    this.toneTrack ??= this.createTrack(0.1);
    return new MediaStream([this.toneTrack.clone()]);
  }

  /** deviceId of the configured speaker, or undefined for the system default. */
  findSpeaker(): Promise<string | undefined> {
    return this.resolve("audiooutput", this.config.outputDeviceId, this.config.outputDevice);
  }

  // ------------------------------------------------------------ internal

  private readonly logDevices = async (): Promise<void> => {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const lines = (["audioinput", "audiooutput"] as const).map((kind) => {
        const names = all.filter((d) => d.kind === kind && !isAlias(d)).map((d) => d.label || "（名稱不明，可能沒有麥克風權限）");
        return `可用的${KIND_NAME[kind]}：${names.length > 0 ? names.join("、") : "無"}`;
      });
      const listing = lines.join("\n");
      // One plug or unplug can fire several events
      if (listing === this.lastListing) return;
      this.lastListing = listing;
      for (const line of lines) this.log("info", line);
    } catch (e) {
      this.log("warn", `無法列出音訊裝置：${describe(e)}`);
    }
  };

  private async resolve(kind: AudioKind, id?: string, name?: string): Promise<string | undefined> {
    if (!id && !name) return undefined;
    let devices: MediaDeviceInfo[];
    try {
      devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === kind);
    } catch (e) {
      this.log("warn", `無法列出音訊裝置，${KIND_NAME[kind]}改用系統預設：${describe(e)}`);
      return undefined;
    }
    const found = findDevice(devices, id, name);
    if (!found) this.log("warn", `找不到指定的${KIND_NAME[kind]}「${id ?? name}」，改用系統預設`);
    return found?.deviceId;
  }

  private opened(stream: MediaStream): MediaStream {
    this.log("info", `使用麥克風：${stream.getAudioTracks()[0]?.label || "（名稱不明）"}`);
    return stream;
  }

  /** Track of a constant tone; gain 0 gives silence. Callers send clones of it. */
  private createTrack(volume: number): MediaStreamTrack {
    this.context ??= new AudioContext();
    const osc = this.context.createOscillator();
    const gain = this.context.createGain();
    const dest = this.context.createMediaStreamDestination();
    osc.frequency.value = 440;
    gain.gain.value = volume;
    osc.connect(gain).connect(dest);
    osc.start();
    return dest.stream.getAudioTracks()[0]!;
  }
}

/**
 * Finds a device by id, else by name: the exact label first, then a label that
 * contains the name (Chromium adds suffixes such as "(Built-in)").
 */
export function findDevice<T extends Pick<MediaDeviceInfo, "deviceId" | "label">>(
  devices: T[],
  id?: string,
  name?: string,
): T | undefined {
  if (id) return devices.find((d) => d.deviceId === id);
  const wanted = name?.trim().toLowerCase();
  if (!wanted) return undefined;
  const real = devices.filter((d) => !isAlias(d));
  return (
    real.find((d) => d.label.toLowerCase() === wanted) ?? real.find((d) => d.label.toLowerCase().includes(wanted))
  );
}

/** Chromium lists the default device a second time under these ids. */
function isAlias(d: Pick<MediaDeviceInfo, "deviceId">): boolean {
  return d.deviceId === "default" || d.deviceId === "communications";
}

function openWithTimeout(audio: MediaTrackConstraints | true): Promise<MediaStream> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("開啟麥克風逾時"));
    }, OPEN_MIC_TIMEOUT_MS);
    navigator.mediaDevices.getUserMedia({ audio, video: false }).then(
      (stream) => {
        clearTimeout(timer);
        // Too late: the call already goes on without it
        if (timedOut) stream.getTracks().forEach((t) => t.stop());
        else resolve(stream);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function describe(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  switch (e.name) {
    case "NotAllowedError":
      return "沒有麥克風權限";
    case "NotFoundError":
      return "找不到麥克風";
    case "NotReadableError":
      return "麥克風被其他程式占用或無法讀取";
    default:
      return e.message || e.name;
  }
}
