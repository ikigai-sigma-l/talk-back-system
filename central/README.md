# Talk-back 主控端（Central）

主控端網頁。用瀏覽器登入 server 上的 central 分機後，可以看到每個收話端的即時狀態，選取一個或多個收話端開始對話。收話端會自動接聽，並聽到主控端的聲音；收話端之間不需要互相聽到。

收話端的聲音由主控端直接向媒體伺服器（MediaMTX 或 SRS）拉取，不經過 Asterisk，延遲較低（見「收話端的聲音串流」）。

使用 Vite + TypeScript + [SIP.js](https://sipjs.com/)，沒有其他前端框架。

## 功能

- 用 `users.csv` 中 role 為 `central` 的分機和密碼登入。
- 收話端列表會顯示每個收話端的狀態：可呼叫、通話中、離線、狀態未知。狀態透過 SIP SUBSCRIBE（presence）即時更新。
- 選取收話端後按「開始對話」：
  - 選一個：直接撥該分機。
  - 選多個：撥 `group`，並用 `X-Targets` 標頭帶上分機清單，由 server 開會議。最多 50 個。
  - 已選取但目前離線或通話中的收話端會被略過。
- 通話中，每個收話端會顯示聲音狀態：連線中、播放中，或沒有聲音及其原因。
- 通話中可以靜音、結束通話。收話端不能掛斷，通話只能由主控端結束。
- 與伺服器的連線中斷時，會自動重新連線並重新註冊；進行中的通話會結束。
- 主控端不接受來電。

## 設定

所有設定都在 `public/config.json`（不提交到 Git），從範例複製後修改：

```bash
cp public/config.example.json public/config.json
```

| 欄位 | 說明 |
|---|---|
| `server` | server 的 WSS 位址，例如 `wss://192.168.1.100:8089/ws` |
| `domain` | SIP 網域，等於 server `.env` 的 `SERVER_NAME`（沒設定時是 `PUBLIC_IP`） |
| `iceServers` | 選填，STUN / TURN 伺服器，格式同 `RTCPeerConnection` 的 `iceServers` |
| `receivers` | 收話端清單：`{ "extension": "2001", "name": "顯示名稱", "streamUrl": "…" }`。`streamUrl` 選填，見下方「收話端的聲音串流」。分機要和 server `users.csv` 中的 receiver 一致 |

`receivers` 中如果有 server 不認得的分機，該收話端會一直顯示「狀態未知」，也無法選取。

### 收話端的聲音串流

```
主控端麥克風 ──SIP──> Asterisk ──SIP──> 收話端喇叭
收話端麥克風 ──> 收音程式 ──> MediaMTX / SRS ──WHEP──> 主控端瀏覽器
```

收話端的 `streamUrl` 填它的 WHEP 網址。通話接通後開始播放，通話結束就停止；中斷時會一直重試。

| 伺服器 | `MEDIA_SERVER` | `streamUrl` |
|---|---|---|
| MediaMTX | `http://192.168.1.100:8889` | `/streams/串流名稱/whep` |
| SRS | `http://192.168.1.100:1985` | `/streams/rtc/v1/whep/?app=live&stream=串流名稱` |

- **`/streams/`**：網頁是 HTTPS，瀏覽器不允許它連到 `http://` 的媒體伺服器，所以由主控端的網頁伺服器轉送到 `MEDIA_SERVER`。如果媒體伺服器本身有受信任的 HTTPS，也可以直接填 `https://` 網址，不需要 `MEDIA_SERVER`。
- **聲音不經過轉送**：轉送的只有建立連線的請求，聲音由媒體伺服器直接傳到瀏覽器，所以瀏覽器必須連得到媒體伺服器的 WebRTC 埠（MediaMTX 預設 UDP 8189，SRS 預設 UDP 8000），媒體伺服器也要設定正確的對外 IP。
- **必須是 Opus**：瀏覽器的 WebRTC 不支援 AAC。串流是 AAC 時會顯示「請確認串流是 Opus（400）」。
- **收話端要設成只收聽**：receiver 的 `config.json` 設定 `"audio": { "listenOnly": true }`。
- **沒填 `streamUrl` 的收話端**：照舊播放 SIP 通話裡的聲音。同一通群組通話最好不要混用：只要有一個收話端沒填，就會播放整個會議的聲音，沒有設成只收聽的收話端會聽到兩次。
- **群組通話**：只拉已經接通的收話端，依在線狀態判斷。
- **存取權限**：`/streams/` 沒有驗證，連得到主控端網頁的人，不在通話中也能拉到聲音。請只開放給信任的網路。
- **回音**：主控端的聲音會從收話端的喇叭進入它的麥克風，再傳回主控端。請在收音程式做回音消除，或讓收話端使用耳機。

## 開發

```bash
npm install
```

```bash
npm run dev
```

開發伺服器使用自簽 HTTPS（瀏覽器只允許在 HTTPS 或 localhost 使用麥克風），並監聽區網位址，方便用其他電腦測試。

```bash
npm run build
```

要播放聲音串流時，加上媒體伺服器的位址：

```bash
MEDIA_SERVER=http://192.168.1.100:8889 npm run dev
```

`npm run build` 會先做型別檢查，再把網頁輸出到 `dist/`。

## 部署（Docker）

用 nginx 以 HTTPS 提供網頁：

1. 建立 `public/config.json`（見上方「設定」）。
2. 啟動：

   ```bash
   SERVER_NAME=192.168.1.100 MEDIA_SERVER=http://192.168.1.100:8889 docker compose up -d --build
   ```

3. 用瀏覽器開啟 `https://<主機>:8443/`。

| 環境變數 | 預設值 | 說明 |
|---|---|---|
| `HTTPS_PORT` | `8443` | 對外的 HTTPS 埠 |
| `SERVER_NAME` | `localhost` | 自動產生的自簽憑證要使用的名稱或 IP |
| `MEDIA_SERVER` | （空） | 媒體伺服器的位址，只含主機和埠。`streamUrl` 使用 `/streams/…` 時必填 |

修改 `config.json` 不需要重新建置，重新整理網頁即可。

### 憑證

- `certs/` 是空的時，容器會自動產生自簽憑證 `certs/central.crt` / `certs/central.key`。
- 正式環境請放入網域的正式憑證（完整憑證鏈）並使用同樣的檔名。
- 如果 server 也是自簽憑證，使用者第一次登入前，還要在瀏覽器開啟 `https://<server>:8089/httpstatus` 接受 server 的憑證，否則 WSS 會連不上。登入失敗時，頁面會顯示這個網址。

## 檔案結構

```
central/
├── index.html
├── public/config.example.json   # 複製成 config.json 後修改
├── src/
│   ├── main.ts       # 介面（登入、收話端列表、通話列）
│   ├── phone.ts      # SIP：註冊、重新連線、狀態訂閱、撥號
│   ├── whep.ts       # 播放收話端的聲音串流（WHEP）
│   ├── presence.ts   # 解析 Asterisk 的 PIDF 狀態
│   ├── config.ts     # 讀取並驗證 config.json
│   └── style.css
├── deploy/           # nginx 設定、自簽憑證和媒體伺服器轉送的腳本
├── Dockerfile
└── docker-compose.yml
```
