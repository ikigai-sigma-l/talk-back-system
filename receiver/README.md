# Talk-back 收話端（Electron）

收話端開啟後會自動連線並註冊到服務端，然後等待主控端來電：

- 來電立即接通：沒有鈴聲，也無法拒絕。
- 不能撥號，也不能掛斷，通話一律由主控端結束。
- 斷線、伺服器重啟或電腦休眠醒來後，會自動重新連線並重新註冊。

這個目錄有兩部分：

| 部分 | 位置 | 說明 |
|---|---|---|
| **intercom 模組** | `src/intercom/` | 可移植的核心，之後會搬進其他 Electron 程式 |
| **示範宿主 app** | `src/app/` | 一個空白視窗加上 intercom 模組，也就是目前的收話端 |

## 架構

```
receiver/
├── config.example.json        # 複製成 config.json 後修改
├── scripts/build.mjs          # esbuild：產生 dist/
└── src/
    ├── intercom/              # ← 可移植模組，整個資料夾複製過去即可
    │   ├── index.ts           # 主程序 API：createIntercom()（宿主唯一需要 import 的檔案）
    │   ├── shared.ts          # 型別、IPC 頻道名稱、設定驗證（不依賴 Electron）
    │   ├── decoder.ts         # 主程序：用 ffmpeg 解碼 SRT / RTMP 串流
    │   ├── preload.ts         # 引擎視窗的 preload（只開放幾個呼叫）
    │   └── engine/
    │       ├── engine.html    # 引擎頁面
    │       ├── devices.ts     # 麥克風、喇叭的挑選（純瀏覽器程式碼）
    │       ├── engine.ts      # 引擎進入點：把 phone 接到 IPC
    │       ├── source.ts      # 聲音串流的共用部分：重試、中斷處理
    │       ├── pcm.ts         # 播放 ffmpeg 解碼後的聲音，取代麥克風
    │       ├── whep.ts        # 用 WebRTC（WHEP）接收聲音，取代麥克風
    │       └── phone.ts       # SIP.js 自動接聽邏輯（純瀏覽器程式碼，不依賴 Electron）
    └── app/                   # 示範宿主
        ├── main.ts            # 空白視窗、單一實例、結束前取消註冊
        ├── config.ts          # 讀取 config.json
        └── index.html         # 空白頁
```

SIP 和 WebRTC 必須在 Chromium 裡執行，所以 intercom 模組會自己開一個**隱藏視窗**作為通話引擎。宿主程式只要在主程序呼叫 `createIntercom()`，不需要修改自己的視窗、preload 或頁面。

這樣設計是為了不干擾宿主程式：

- **獨立的 session partition**（預設 `persist:talkback-intercom`）：麥克風權限、憑證例外和 Cookie 都只作用在引擎視窗，不會改到宿主的 default session。
- **IPC 走 `webContents.ipc`**：只在引擎視窗自己的 webContents 上註冊，不使用全域的 `ipcMain`，頻道名稱不會和宿主衝突。
- **引擎視窗的安全設定**：sandbox、contextIsolation，preload 只開放少數幾個呼叫，並禁止開新視窗和跳轉頁面。
- **自動復原**：引擎 renderer 當掉或被關閉時，2 秒後自動重建。
- **`phone.ts` 不依賴 Electron**：同一份程式碼也可以在一般網頁裡測試或重用。

```
宿主主程序 ──createIntercom()──▶ Intercom（index.ts）
                                     │ webContents.ipc（init / status / log / resume / stop）
                                     ▼
                     隱藏視窗：preload.ts ─▶ engine.ts ─▶ phone.ts（SIP.js）
                                                              │ WSS + WebRTC
                                                              ▼
                                                    Asterisk（server/）
```

## 設定

```bash
cp config.example.json config.json
```

| 欄位 | 說明 |
|---|---|
| `server` | Asterisk WebSocket，例如 `wss://192.168.1.100:8089/ws` |
| `domain` | SIP 網域，可省略（預設為 `server` 的主機名稱） |
| `extension` / `password` | `server/config/users.csv` 中角色為 `receiver` 的分機和密碼 |
| `iceServers` | WebRTC ICE 伺服器，區網內通常留空 |
| `audio.listenOnly` | `true` 時只播放主控端的聲音，不送出任何聲音（見下方「只收聽」） |
| `audio.inputDevice` / `audio.outputDevice` | 指定麥克風或喇叭的名稱，留空就用系統預設（見下方「麥克風與喇叭」） |
| `audio.inputDeviceId` / `audio.outputDeviceId` | 改用 Chromium 的 deviceId 指定，優先於名稱，通常不需要 |
| `audio.inputStreamUrl` | 改用這個串流（SRT、RTMP 或 WHEP）的聲音，不開麥克風（見下方「用串流取代麥克風」） |
| `audio.inputStreamToken` | WHEP 串流的 Bearer token，不需要驗證時留空 |
| `audio.ffmpegPath` | ffmpeg 的路徑，只有 SRT / RTMP 需要。留空就從 `PATH` 和常見位置尋找 |
| `tls.trustedFingerprints` | 要信任的伺服器憑證指紋（見下方「憑證」） |
| `tls.allowInvalidCertificate` | 接受伺服器的任何憑證，**只限測試** |

示範 app 依下列順序尋找設定檔，使用第一個找到的：

1. 環境變數 `RECEIVER_CONFIG` 指定的路徑（有設定時只看這一個）
2. `<userData>/config.json`（macOS 為 `~/Library/Application Support/talk-back-receiver/config.json`）
3. app 目錄下的 `config.json`（開發時就是 `receiver/config.json`）

`config.json` 含有密碼，已列在 `.gitignore`，不要 commit。

### 麥克風與喇叭

啟動時和裝置插拔時，log 會列出可用的裝置，接聽時會記錄實際使用的麥克風：

```
[intercom] 可用的麥克風：MacBook Pro Microphone (Built-in)、USB Audio Device
[intercom] 可用的喇叭：MacBook Pro Speakers (Built-in)
[intercom] 使用麥克風：USB Audio Device
```

把名稱填進設定檔即可指定裝置，不分大小寫，也可以只填一部分：

```json
"audio": { "inputDevice": "USB Audio Device", "outputDevice": "MacBook Pro Speakers" }
```

- 裝置在每次接聽時決定，通話中不會切換。
- 找不到指定的裝置時會記錄警告，並改用系統預設。
- 沒有麥克風、沒有權限，或 5 秒內無法開啟時，仍然會接通並聽得到主控端，但送出的是靜音，log 會記錄錯誤。

### 只收聽

主控端直接向媒體伺服器拉這台收話端的聲音時（central 的 `streamUrl`），收話端不需要再送出聲音：

```json
"audio": { "listenOnly": true }
```

這時不開麥克風、不要求麥克風權限，也不需要 ffmpeg，通話中送出的是靜音。`inputStreamUrl` 會被忽略，可以保留；改回 `false` 就恢復原本的做法。

### 用串流取代麥克風

麥克風被另一個程式獨佔時，可以讓那個程式把聲音上傳到 SRS 或 MediaMTX，收話端再取得這個聲音送給主控端：

```json
"audio": { "inputStreamUrl": "srt://192.168.1.100:10080?streamid=#!::r=audio/mic-2001,m=request" }
```

接法由網址開頭決定：

| 網址 | 音訊編碼 | 需要 ffmpeg | 範例 |
|---|---|---|---|
| `srt://` | AAC 等 ffmpeg 支援的編碼 | 要，且須支援 SRT | `srt://主機:10080?streamid=#!::r=audio/串流名稱,m=request` |
| `rtmp://` | 同上 | 要 | `rtmp://主機/audio/串流名稱` |
| `http(s)://`（WHEP） | 必須是 Opus 等 WebRTC 編碼 | 不用 | MediaMTX：`http://主機:8889/串流名稱/whep`<br>SRS：`http://主機:1985/rtc/v1/whep/?app=live&stream=串流名稱` |

上傳的是 Opus 時建議用 WHEP，延遲最低，也不必安裝 ffmpeg；上傳的是 AAC 時用 SRT 或 RTMP。

SRT 和 RTMP 需要在收話端的電腦安裝 ffmpeg。macOS：

```bash
brew install ffmpeg
```

確認 ffmpeg 支援 SRT（有列出 `srt` 就是支援）：

```bash
ffmpeg -hide_banner -protocols | grep srt
```

- 每台收話端要用各自的串流名稱。
- 設定後完全不會開啟麥克風，`inputDevice` 也不再有作用。喇叭設定不受影響。
- 來電時先以靜音接通，收到串流後立刻換上。只在通話中連線，平時不占頻寬。
- 串流不存在、中斷，或超過 5 秒沒有聲音封包時，會送出靜音並持續重試，**不會改開麥克風**。
- SRT 和 RTMP 的聲音是一批一批到達的，收話端會加上約 0.1～0.3 秒的緩衝，避免斷續。
- 用 `https://` 而且是自簽憑證時，要把它的指紋也加入 `tls.trustedFingerprints`。
- **回音**：主控端的聲音從喇叭播出後，會被另一個程式的麥克風收進去再傳回主控端，收話端無法消除。請使用耳機或有硬體回音消除的設備，或由上傳的程式處理。

## 開發與執行

```bash
npm install
```

```bash
npm start
```

視窗是空白的，標題列會顯示狀態，例如「收話端 2001 — 待命」或「收話端 2001 — 通話中（1001）」。連線紀錄會輸出到終端機。

| 環境變數 | 用途 |
|---|---|
| `RECEIVER_CONFIG=/path/config.json` | 指定設定檔 |
| `RECEIVER_TEST_TONE=1` | 用 440 Hz 測試音取代麥克風，適合沒有麥克風或還沒授權時測試 |
| `RECEIVER_DEBUG=1` | 顯示引擎視窗並開啟 DevTools |

其他指令：

- `npm run typecheck`：型別檢查
- `npm run build`：只建置到 `dist/`

### 斷線重連

斷線後會自動重試，沒有次數上限：依序等 1、2、5、10、20 秒，之後每 30 秒一次。分機或密碼錯誤時改為每 60 秒一次。

| 狀況 | 多久發現 |
|---|---|
| WebSocket 被關閉（例如伺服器重啟） | 立刻 |
| 網路無聲中斷（拔網路線、Wi-Fi 消失、路由器斷電） | 約 30 秒內 |
| 電腦從休眠醒來、系統回報網路恢復 | 立即檢查，10 秒內沒有回應就重連 |

- 無聲中斷是靠每 20 秒送一次 SIP `OPTIONS` 偵測，10 秒內沒有任何回應就視為斷線。如果伺服器從來不回應 `OPTIONS`，只會記錄警告，不會因此斷線。
- 通話中斷線時，通話會直接結束，重連後不會自動接回，要由主控端重撥。

### 關閉行為

- **通話中按視窗的關閉按鈕**：會被擋下，因為收話端不能掛斷。
- **用 Cmd+Q 結束程式或系統關機**：仍然可以結束。結束前會先離開通話並取消註冊，主控端會立刻看到這台離線。

## 憑證

Asterisk 預設使用自簽憑證，Electron 不會信任它，連線會失敗。日誌會顯示：

```
[intercom] 伺服器憑證未受信任（net::ERR_CERT_AUTHORITY_INVALID）。若確認是自己的伺服器，把指紋加入 tls.trustedFingerprints：sha256/AbCd…=
```

有兩種處理方式：

- **建議**：確認是自己的伺服器後，把這個指紋加到 `tls.trustedFingerprints`。只有 `server` 和 `audio.inputStreamUrl` 的主機、而且指紋相符的憑證會被接受；換憑證後要更新指紋。
- 改用受系統信任的憑證，例如內部 CA。這種情況不需要任何設定。

`allowInvalidCertificate: true` 會接受該主機的任何憑證，只在測試時使用。

## 移植到其他 Electron 專案

1. 把 `src/intercom/` 整個複製到新專案，並安裝 `sip.js`：

   ```bash
   npm install sip.js
   ```

2. 建置時除了宿主自己的主程序，還要另外產生 3 個檔案，放在同一個資料夾。設定可參考 `scripts/build.mjs`：

   | 產出 | 來源 | esbuild 設定 |
   |---|---|---|
   | `preload.js` | `intercom/preload.ts` | `platform: node`、`format: cjs`、`external: ["electron"]` |
   | `engine.js` | `intercom/engine/engine.ts` | `platform: browser`、`format: iife` |
   | `engine.html` | `intercom/engine/engine.html` | 直接複製 |

   預設會在「含有 `index.ts` 的主程序 bundle」旁邊的 `intercom/` 資料夾找這些檔案。放在別處時，用 `assetsDir` 指定。

3. 在主程序啟動：

   ```ts
   import { app } from "electron";
   import { createIntercom, parseIntercomConfig } from "./intercom";

   const intercom = createIntercom({
     config: parseIntercomConfig(rawConfig), // 或自行組出 IntercomConfig
     tls: { trustedFingerprints: ["sha256/…"] },
     // assetsDir: path.join(__dirname, "intercom"),
   });

   intercom.on("status", (s) => {
     // s.connection: "stopped" | "connecting" | "registered" | "reconnecting"
     // s.call: { remote, remoteName?, since } | null
     // s.error: 最近一次連線錯誤
   });

   await intercom.start();

   // 結束程式前先取消註冊
   let stopped = false;
   app.on("before-quit", (e) => {
     if (stopped) return;
     e.preventDefault();
     void intercom.stop().finally(() => {
       stopped = true;
       app.quit();
     });
   });
   ```

### 移植時要注意

- **`window-all-closed` 不會觸發**：引擎視窗是隱藏的，不算關閉。如果宿主原本靠這個事件結束程式，要改成在主視窗 `closed` 時自行呼叫 `app.quit()`。
- **一個 partition 只能有一個 Intercom**：要同時跑多個分機，請給每個 Intercom 不同的 `partition`。
- **不要讓同一個分機開兩份程式**：伺服器設定是每個分機只保留最後一個註冊，兩份程式會互相搶註冊。示範 app 用 `app.requestSingleInstanceLock()` 避免這個問題。
- **macOS 打包**：
  - `Info.plist` 要加上 `NSMicrophoneUsageDescription`。
  - 啟用 hardened runtime 時，要加上 `com.apple.security.device.audio-input` entitlement。
  - `start()` 會呼叫 `systemPreferences.askForMediaAccess("microphone")`，第一次執行時需要有人按「允許」。之後就能無人值守。
- **休眠**：通話期間模組會用 `powerSaveBlocker` 阻止 app 被暫停。如果收話端平時也不能休眠，請由宿主自行設定電源管理。
- **logger**：預設輸出到 console。可以傳入 `logger: { debug, info, warn, error }` 接到宿主的 log 系統。

## 尚未包含

- 打包和安裝檔（electron-builder 或 electron-forge）
- 開機自動啟動（`app.setLoginItemSettings`）
- 尚未在真的 Asterisk 和真的麥克風上測試
