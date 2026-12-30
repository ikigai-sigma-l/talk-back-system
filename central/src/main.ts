import "./style.css";
import { ConfigError, loadConfig, type AppConfig, type Receiver } from "./config";
import { CentralPhone, ConnectError, MAX_GROUP_SIZE, type CallInfo, type ConnectionState } from "./phone";
import type { ReceiverStatus } from "./presence";
import { StreamPlayer, type StreamPhase, type StreamState } from "./whep";

// ------------------------------------------------------------------ helpers

type Child = Node | string | null | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") {
      el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (key === "class") {
      el.className = String(value);
    } else if (key in el && typeof value !== "string") {
      (el as unknown as Record<string, unknown>)[key] = value;
    } else {
      el.setAttribute(key, value === true ? "" : String(value));
    }
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

const STATUS_LABEL: Record<ReceiverStatus, string> = {
  unknown: "狀態未知",
  offline: "離線",
  idle: "可呼叫",
  busy: "通話中",
};

const STREAM_LABEL: Record<StreamPhase, string> = {
  connecting: "聲音連線中…",
  playing: "聲音播放中",
  failed: "沒有聲音",
};

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  disconnected: "未連線",
  connecting: "連線中…",
  registered: "已連線",
  reconnecting: "重新連線中…",
};

const LAST_EXTENSION_KEY = "talk-back-central:extension";

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** https://host:port/httpstatus of the WSS server, to accept a self-signed certificate. */
function certificateUrl(server: string): string | null {
  try {
    const u = new URL(server);
    u.protocol = u.protocol === "wss:" ? "https:" : "http:";
    u.pathname = "/httpstatus";
    u.search = "";
    return u.toString();
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ app

const root = document.getElementById("app")!;
const remoteAudio = document.getElementById("remote-audio") as HTMLAudioElement;

class App {
  private phone: CentralPhone;
  private extension = "";
  private status = new Map<string, ReceiverStatus>();
  private selected = new Set<string>();
  private call: CallInfo | null = null;
  private connection: ConnectionState = "disconnected";
  private timer?: number;
  private busyStarting = false;
  /** Sound of the receivers in the current call, by extension */
  private streams = new Map<string, { player: StreamPlayer; state: StreamState }>();

  // Elements of the main view
  private tiles = new Map<string, HTMLButtonElement>();
  private connectionPill?: HTMLElement;
  private summary?: HTMLElement;
  private actionBar?: HTMLElement;
  private banner?: HTMLElement;

  constructor(private readonly config: AppConfig) {
    for (const r of config.receivers) this.status.set(r.extension, "unknown");
    this.phone = new CentralPhone(config, remoteAudio, {
      connection: (s) => {
        this.connection = s;
        this.renderConnection();
        this.renderActionBar();
      },
      presence: (ext, s) => {
        this.status.set(ext, s);
        this.syncStreams();
        this.renderTile(ext);
        this.renderSummary();
        this.renderActionBar();
      },
      call: (info) => {
        this.call = info;
        this.syncStreams();
        this.renderAllTiles();
        this.renderActionBar();
        this.updateTimer();
      },
      callEnded: (message) => {
        if (message) this.showBanner(message, "error");
      },
    });

    window.addEventListener("beforeunload", (e) => {
      if (this.phone.inCall) e.preventDefault();
    });
    window.addEventListener("pagehide", () => void this.phone.disconnect());
  }

  // ---------------------------------------------------------------- login

  showLogin(error?: { message: string; certUrl?: string | null }): void {
    const extInput = h("input", {
      id: "ext",
      name: "username",
      inputmode: "numeric",
      autocomplete: "username",
      required: true,
      pattern: "[0-9]+",
      value: this.extension || localStorage.getItem(LAST_EXTENSION_KEY) || "",
    });
    const pwInput = h("input", {
      id: "pw",
      name: "password",
      type: "password",
      autocomplete: "current-password",
      required: true,
    });
    const submit = h("button", { type: "submit", class: "btn btn-primary btn-block" }, "登入");

    const errorBox = error
      ? h(
          "div",
          { class: "alert alert-error", role: "alert" },
          h("p", {}, error.message),
          error.certUrl &&
            h(
              "p",
              { class: "alert-hint" },
              "如果伺服器使用自簽憑證，請先",
              h("a", { href: error.certUrl, target: "_blank", rel: "noopener" }, "開啟這個網址"),
              "並接受憑證，再回到這裡重新登入。",
            ),
        )
      : null;

    const form = h(
      "form",
      {
        class: "login-card",
        onsubmit: async (e: Event) => {
          e.preventDefault();
          const ext = extInput.value.trim();
          const pw = pwInput.value;
          if (!/^[0-9]+$/.test(ext) || !pw) return;
          submit.disabled = true;
          submit.textContent = "連線中…";
          this.extension = ext;
          try {
            await this.phone.connect(ext, pw);
            localStorage.setItem(LAST_EXTENSION_KEY, ext);
            this.showMain();
          } catch (err) {
            const message = err instanceof Error ? err.message : "連線失敗";
            const certUrl =
              err instanceof ConnectError && err.kind === "transport" ? certificateUrl(this.config.server) : null;
            this.showLogin({ message, certUrl });
          }
        },
      },
      h("div", { class: "login-brand" }, h("span", { class: "brand-mark", "aria-hidden": "true" }), "Talk-back 主控端"),
      h("p", { class: "login-server" }, "伺服器　", h("code", {}, this.config.server)),
      errorBox,
      h("label", { for: "ext" }, "分機"),
      extInput,
      h("label", { for: "pw" }, "密碼"),
      pwInput,
      submit,
    );

    root.replaceChildren(h("main", { class: "login-wrap" }, form));
    (extInput.value ? pwInput : extInput).focus();
  }

  // ---------------------------------------------------------------- main view

  private showMain(): void {
    this.tiles.clear();
    this.connectionPill = h("span", { class: "pill" });
    this.summary = h("span", { class: "summary" });
    this.actionBar = h("div", { class: "action-bar" });
    this.banner = h("div", { class: "banner-slot", "aria-live": "polite" });

    const header = h(
      "header",
      { class: "topbar" },
      h("div", { class: "brand" }, h("span", { class: "brand-mark", "aria-hidden": "true" }), "Talk-back 主控端"),
      h(
        "div",
        { class: "topbar-right" },
        this.connectionPill,
        h("span", { class: "me" }, `分機 ${this.extension}`),
        h("button", { class: "btn btn-ghost", onclick: () => void this.logout() }, "登出"),
      ),
    );

    const grid = h("div", { class: "grid", role: "group", "aria-label": "收話端" });
    for (const r of this.config.receivers) {
      const tile = this.createTile(r);
      this.tiles.set(r.extension, tile);
      grid.append(tile);
    }

    const toolbar = h(
      "div",
      { class: "toolbar" },
      h("h2", {}, "收話端"),
      this.summary,
      h(
        "div",
        { class: "toolbar-actions" },
        h("button", { class: "btn btn-ghost", onclick: () => this.selectAllIdle() }, "選取全部可呼叫"),
        h("button", { class: "btn btn-ghost", onclick: () => this.clearSelection() }, "清除選取"),
      ),
    );

    root.replaceChildren(
      header,
      h("main", { class: "content" }, this.banner, toolbar, grid),
      this.actionBar,
    );
    this.renderConnection();
    this.renderAllTiles();
    this.renderSummary();
    this.renderActionBar();
  }

  private createTile(r: Receiver): HTMLButtonElement {
    return h(
      "button",
      {
        type: "button",
        class: "tile",
        "data-ext": r.extension,
        onclick: () => this.toggle(r.extension),
      },
      h("span", { class: "tile-check", "aria-hidden": "true" }),
      h("span", { class: "tile-name" }, r.name),
      h("span", { class: "tile-ext" }, r.extension),
      h("span", { class: "tile-status" }, h("span", { class: "dot", "aria-hidden": "true" }), h("span", { class: "status-text" })),
      h("span", { class: "tile-stream", hidden: true }),
    );
  }

  private renderTile(ext: string): void {
    const tile = this.tiles.get(ext);
    if (!tile) return;
    const status = this.status.get(ext) ?? "unknown";
    const inThisCall = this.call?.targets.includes(ext) ?? false;
    const selected = this.selected.has(ext);
    tile.dataset.status = status;
    tile.classList.toggle("selected", selected);
    tile.classList.toggle("in-call", inThisCall);
    tile.setAttribute("aria-pressed", String(selected));
    tile.disabled = this.call !== null || (status !== "idle" && !selected);
    tile.querySelector(".status-text")!.textContent = inThisCall && this.call?.phase === "active" && status === "busy"
      ? "對話中"
      : STATUS_LABEL[status];

    const stream = this.streams.get(ext)?.state;
    const line = tile.querySelector<HTMLElement>(".tile-stream")!;
    line.hidden = !stream;
    line.dataset.phase = stream?.phase ?? "";
    line.textContent = stream ? STREAM_LABEL[stream.phase] + (stream.error ? `：${stream.error}` : "") : "";
  }

  private renderAllTiles(): void {
    for (const ext of this.tiles.keys()) this.renderTile(ext);
  }

  private renderSummary(): void {
    if (!this.summary) return;
    const values = [...this.status.values()];
    const online = values.filter((s) => s === "idle" || s === "busy").length;
    const idle = values.filter((s) => s === "idle").length;
    this.summary.textContent = `在線 ${online} / ${values.length}　可呼叫 ${idle}`;
  }

  private renderConnection(): void {
    if (!this.connectionPill) return;
    this.connectionPill.dataset.state = this.connection;
    this.connectionPill.textContent = CONNECTION_LABEL[this.connection];
  }

  private callableSelection(): string[] {
    return this.config.receivers
      .map((r) => r.extension)
      .filter((ext) => this.selected.has(ext) && this.status.get(ext) === "idle");
  }

  private renderActionBar(): void {
    const bar = this.actionBar;
    if (!bar) return;

    if (this.call) {
      const names = this.call.targets.map((ext) => this.nameOf(ext)).join("、");
      const statusText =
        this.call.phase === "calling"
          ? "呼叫中…"
          : `通話中　${formatDuration(Date.now() - (this.call.answeredAt ?? Date.now()))}`;
      const muted = this.call.muted;
      bar.className = "action-bar in-call";
      bar.replaceChildren(
        h(
          "div",
          { class: "call-info" },
          h("span", { class: "call-status", "data-timer": "" }, statusText),
          h("span", { class: "call-targets", title: names }, `${this.call.targets.length} 個收話端：${names}`),
        ),
        h(
          "div",
          { class: "call-actions" },
          h(
            "button",
            {
              class: `btn ${muted ? "btn-warning" : "btn-secondary"}`,
              "aria-pressed": String(muted),
              disabled: this.call.phase !== "active",
              onclick: () => this.phone.setMuted(!muted),
            },
            muted ? "取消靜音" : "靜音",
          ),
          h("button", { class: "btn btn-danger", onclick: () => this.phone.hangup() }, "結束通話"),
        ),
      );
      return;
    }

    const callable = this.callableSelection();
    const skipped = this.selected.size - callable.length;
    const tooMany = callable.length > MAX_GROUP_SIZE;
    const canCall = this.connection === "registered" && callable.length > 0 && !tooMany && !this.busyStarting;

    let hint: string;
    if (this.connection !== "registered") hint = "尚未連線到伺服器";
    else if (this.selected.size === 0) hint = "請選擇要對話的收話端";
    else if (tooMany) hint = `一次最多呼叫 ${MAX_GROUP_SIZE} 個收話端`;
    else if (skipped > 0) hint = `已選 ${this.selected.size} 個，其中 ${skipped} 個目前無法呼叫，會略過`;
    else hint = `已選 ${callable.length} 個收話端`;

    bar.className = "action-bar";
    bar.replaceChildren(
      h("div", { class: "call-info" }, h("span", { class: "hint" }, hint)),
      h(
        "div",
        { class: "call-actions" },
        h(
          "button",
          { class: "btn btn-primary btn-lg", disabled: !canCall, onclick: () => void this.startCall() },
          this.busyStarting ? "準備中…" : callable.length > 1 ? `開始對話（${callable.length}）` : "開始對話",
        ),
      ),
    );
  }

  private updateTimer(): void {
    const active = this.call?.phase === "active";
    if (active && this.timer === undefined) {
      this.timer = window.setInterval(() => {
        const el = this.actionBar?.querySelector<HTMLElement>("[data-timer]");
        if (el && this.call?.answeredAt) el.textContent = `通話中　${formatDuration(Date.now() - this.call.answeredAt)}`;
      }, 1000);
    } else if (!active && this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  // ---------------------------------------------------------------- streams

  /** Plays the streams of the receivers that are in the current call, and no others. */
  private syncStreams(): void {
    for (const { extension, streamUrl } of this.config.receivers) {
      if (!streamUrl) continue;
      const current = this.streams.get(extension);
      const wanted = this.isListening(extension, current !== undefined);
      if (wanted && !current) {
        const player = new StreamPlayer(streamUrl, this.config.iceServers, (state) => {
          this.streams.set(extension, { player, state });
          this.renderTile(extension);
        });
        this.streams.set(extension, { player, state: { phase: "connecting" } });
        player.start();
      } else if (!wanted && current) {
        current.player.stop();
        this.streams.delete(extension);
        this.renderTile(extension);
      }
    }
  }

  private isListening(ext: string, playing: boolean): boolean {
    if (this.call?.phase !== "active" || !this.call.targets.includes(ext)) return false;
    if (this.call.targets.length === 1) return true;
    // The server answers a group call before the receivers do and skips those
    // it cannot reach, so only their presence tells who joined.
    const status = this.status.get(ext);
    return status === "busy" || (status === "unknown" && playing);
  }

  // ---------------------------------------------------------------- actions

  private toggle(ext: string): void {
    if (this.call) return;
    if (this.selected.has(ext)) this.selected.delete(ext);
    else if (this.status.get(ext) === "idle") this.selected.add(ext);
    this.renderTile(ext);
    this.renderActionBar();
  }

  private selectAllIdle(): void {
    if (this.call) return;
    for (const [ext, s] of this.status) if (s === "idle") this.selected.add(ext);
    this.renderAllTiles();
    this.renderActionBar();
  }

  private clearSelection(): void {
    if (this.call) return;
    this.selected.clear();
    this.renderAllTiles();
    this.renderActionBar();
  }

  private async startCall(): Promise<void> {
    const targets = this.callableSelection();
    if (targets.length === 0) return;
    this.clearBanner();
    this.busyStarting = true;
    this.renderActionBar();
    try {
      await this.phone.startCall(targets);
    } catch (e) {
      this.showBanner(e instanceof Error ? e.message : "無法開始通話", "error");
    } finally {
      this.busyStarting = false;
      this.renderActionBar();
    }
  }

  private async logout(): Promise<void> {
    if (this.phone.inCall && !confirm("目前正在通話中，登出會結束通話。確定要登出嗎？")) return;
    await this.phone.disconnect();
    this.selected.clear();
    this.call = null;
    this.syncStreams();
    this.updateTimer();
    this.showLogin();
  }

  private nameOf(ext: string): string {
    return this.config.receivers.find((r) => r.extension === ext)?.name ?? ext;
  }

  private showBanner(message: string, kind: "error" | "info"): void {
    if (!this.banner) return;
    this.banner.replaceChildren(
      h(
        "div",
        { class: `alert alert-${kind}`, role: kind === "error" ? "alert" : "status" },
        h("p", {}, message),
        h("button", { class: "alert-close", "aria-label": "關閉", onclick: () => this.clearBanner() }, "×"),
      ),
    );
  }

  private clearBanner(): void {
    this.banner?.replaceChildren();
  }
}

// ------------------------------------------------------------------ start

async function start(): Promise<void> {
  try {
    const config = await loadConfig();
    new App(config).showLogin();
  } catch (e) {
    const message = e instanceof ConfigError ? e.message : "無法啟動主控端";
    root.replaceChildren(
      h(
        "main",
        { class: "login-wrap" },
        h("div", { class: "login-card" }, h("div", { class: "alert alert-error", role: "alert" }, h("p", {}, message))),
      ),
    );
  }
}

void start();
