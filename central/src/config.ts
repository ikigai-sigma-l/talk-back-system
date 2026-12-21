export interface Receiver {
  extension: string;
  name: string;
}

export interface AppConfig {
  /** WSS URL of the Asterisk server, e.g. wss://192.168.1.100:8089/ws */
  server: string;
  /** SIP domain, normally SERVER_NAME or PUBLIC_IP of the server */
  domain: string;
  /** Optional STUN / TURN servers */
  iceServers: RTCIceServer[];
  /** Receivers that can be called; must match users.csv on the server */
  receivers: Receiver[];
}

export class ConfigError extends Error {}

/** Loads config.json, which is served next to index.html. */
export async function loadConfig(): Promise<AppConfig> {
  let res: Response;
  try {
    res = await fetch(`${import.meta.env.BASE_URL}config.json`, { cache: "no-store" });
  } catch {
    throw new ConfigError("無法讀取 config.json");
  }
  if (!res.ok) {
    throw new ConfigError(`找不到 config.json（HTTP ${res.status}），請參考 config.example.json 建立`);
  }

  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw new ConfigError("config.json 不是有效的 JSON");
  }
  return validate(raw);
}

function validate(raw: unknown): AppConfig {
  if (!raw || typeof raw !== "object") throw new ConfigError("config.json 格式錯誤");
  const c = raw as Record<string, unknown>;

  if (typeof c.server !== "string" || !/^wss?:\/\//.test(c.server)) {
    throw new ConfigError("config.json 的 server 必須是 wss:// 開頭的網址");
  }
  if (typeof c.domain !== "string" || c.domain.trim() === "") {
    throw new ConfigError("config.json 缺少 domain");
  }
  if (!Array.isArray(c.receivers) || c.receivers.length === 0) {
    throw new ConfigError("config.json 的 receivers 至少要有一個收話端");
  }

  const seen = new Set<string>();
  const receivers: Receiver[] = c.receivers.map((r, i) => {
    const item = (r ?? {}) as Record<string, unknown>;
    const extension = String(item.extension ?? "").trim();
    if (!/^[0-9]+$/.test(extension)) {
      throw new ConfigError(`config.json 第 ${i + 1} 個收話端的 extension 必須是數字`);
    }
    if (seen.has(extension)) throw new ConfigError(`config.json 的分機 ${extension} 重複`);
    seen.add(extension);
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : extension;
    return { extension, name };
  });

  return {
    server: c.server,
    domain: c.domain.trim(),
    iceServers: Array.isArray(c.iceServers) ? (c.iceServers as RTCIceServer[]) : [],
    receivers,
  };
}
