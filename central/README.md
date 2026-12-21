# Talk-back 主控端（Central）

主控端網頁。用瀏覽器登入 server 上的 central 分機後，可以看到每個收話端的即時狀態，選取一個或多個收話端開始對話。收話端會自動接聽，所有人在同一個對話中互相聽得到。

使用 Vite + TypeScript + [SIP.js](https://sipjs.com/)，沒有其他前端框架。

## 功能

- 用 `users.csv` 中 role 為 `central` 的分機和密碼登入。
- 收話端列表會顯示每個收話端的狀態：可呼叫、通話中、離線、狀態未知。狀態透過 SIP SUBSCRIBE（presence）即時更新。
- 選取收話端後按「開始對話」：
  - 選一個：直接撥該分機。
  - 選多個：撥 `group`，並用 `X-Targets` 標頭帶上分機清單，由 server 開會議。最多 50 個。
  - 已選取但目前離線或通話中的收話端會被略過。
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
| `receivers` | 收話端清單：`{ "extension": "2001", "name": "顯示名稱" }`。分機要和 server `users.csv` 中的 receiver 一致 |

`receivers` 中如果有 server 不認得的分機，該收話端會一直顯示「狀態未知」，也無法選取。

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

`npm run build` 會先做型別檢查，再把網頁輸出到 `dist/`。

## 部署（Docker）

用 nginx 以 HTTPS 提供網頁：

1. 建立 `public/config.json`（見上方「設定」）。
2. 啟動：

   ```bash
   SERVER_NAME=192.168.1.100 docker compose up -d --build
   ```

3. 用瀏覽器開啟 `https://<主機>:8443/`。

| 環境變數 | 預設值 | 說明 |
|---|---|---|
| `HTTPS_PORT` | `8443` | 對外的 HTTPS 埠 |
| `SERVER_NAME` | `localhost` | 自動產生的自簽憑證要使用的名稱或 IP |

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
│   ├── presence.ts   # 解析 Asterisk 的 PIDF 狀態
│   ├── config.ts     # 讀取並驗證 config.json
│   └── style.css
├── deploy/           # nginx 設定、自簽憑證腳本
├── Dockerfile
└── docker-compose.yml
```
