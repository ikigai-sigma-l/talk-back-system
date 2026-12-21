// Loads the demo app's config.json. A host app that embeds the intercom
// module builds IntercomConfig its own way and does not need this file.
import { app } from "electron";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { IntercomConfigError, parseIntercomConfig, parseTlsOptions, type IntercomConfig, type TlsOptions } from "../intercom";

export interface ReceiverAppConfig {
  file: string;
  intercom: IntercomConfig;
  tls: TlsOptions;
}

/** Search order: $RECEIVER_CONFIG, <userData>/config.json, <app>/config.json */
export function configCandidates(): string[] {
  const list = [path.join(app.getPath("userData"), "config.json"), path.join(app.getAppPath(), "config.json")];
  const env = process.env.RECEIVER_CONFIG;
  return env ? [path.resolve(env)] : list;
}

export async function loadReceiverConfig(): Promise<ReceiverAppConfig> {
  const candidates = configCandidates();
  for (const file of candidates) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new IntercomConfigError(`${file} 不是有效的 JSON`);
    }
    try {
      return {
        file,
        intercom: parseIntercomConfig(raw),
        tls: parseTlsOptions((raw as Record<string, unknown>).tls),
      };
    } catch (e) {
      throw new IntercomConfigError(`${file}：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new IntercomConfigError(`找不到設定檔，請建立其中一個：\n${candidates.join("\n")}`);
}
