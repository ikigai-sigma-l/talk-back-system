# Talk-back 服務端（Asterisk）

Asterisk 20 LTS 的 Docker 部署，負責主控端（central）和收話端（receiver）的註冊與通話。

- 只有主控端能撥號。收話端只負責接聽，撥打任何號碼都會被拒絕（404）。
- 主控端撥打收話端時，Asterisk 會在 INVITE 加上 `Call-Info: <sip:…>;answer-after=0` 和 `Alert-Info: <sip:…>;info=alert-autoanswer`，收話端看到這兩個標頭就會直接接聽。
- 主控端可以一次呼叫多個收話端，開成會議（見下方「多人通話」）。
- 主控端可以訂閱每個收話端的在線狀態（見下方「在線狀態」）。

## 目錄結構

```
server/
├── docker-compose.yml
├── Dockerfile
├── docker-entrypoint.sh      # 啟動時產生設定檔、帳號和憑證
├── .env.example              # 複製成 .env 後修改
├── config/users.csv.example  # 複製成 users.csv 後修改
├── certs/                    # 放 asterisk.crt / asterisk.key（留空則自動產生自簽憑證）
└── asterisk/                 # Asterisk 設定範本
    ├── pjsip.conf            # WSS 傳輸、WebRTC 端點範本
    ├── extensions.conf       # 撥號規則（intercom 自動接聽）
    ├── http.conf             # WebSocket 伺服器
    ├── rtp.conf              # 媒體埠、ICE 位址對應
    ├── logger.conf
    └── modules.conf
```

## 部署步驟

1. 建立設定檔：

   ```bash
   cp .env.example .env
   ```

   ```bash
   cp config/users.csv.example config/users.csv
   ```

2. 編輯 `.env`，把 `PUBLIC_IP` 設成**用戶端連到這台主機時使用的 IP**（區網 IP 或公網 IP）。

3. 編輯 `config/users.csv`，設定分機、角色和密碼（密碼至少 8 個字元）：

   ```
   1001,central,<強密碼>,Central 1
   2001,receiver,<強密碼>,Receiver 1
   ```

4. 啟動：

   ```bash
   docker compose up -d --build
   ```

5. 查看狀態：

   ```bash
   docker compose logs -f
   ```

   ```bash
   docker exec talk-back-asterisk asterisk -rx "pjsip show contacts"
   ```

修改 `users.csv` 或 `.env` 之後，執行 `docker compose up -d --force-recreate` 讓設定生效。

## 用戶端連線資訊

| 項目 | 值 |
|---|---|
| WebSocket | `wss://<SERVER_NAME 或 PUBLIC_IP>:8089/ws` |
| SIP 網域 | `<SERVER_NAME 或 PUBLIC_IP>` |
| 帳號 / 密碼 | `users.csv` 中的分機和密碼 |

## 主控端撥號方式

### 單一收話端

直接撥收話端的分機（例如 `sip:2001@<SIP 網域>`）。

| 結果 | SIP 回應 |
|---|---|
| 收話端自動接聽 | 200 |
| 收話端離線 | 480 |
| 收話端通話中或響鈴中 | 486 |
| 分機不是收話端 | 404 |

### 多人通話

撥 `sip:group@<SIP 網域>`，並在 INVITE 加上 `X-Targets` 標頭，列出要呼叫的收話端分機。分機用逗號分隔，不能有空白，最多 50 個：

```
X-Targets: 2001,2002,2003
```

- Asterisk 會先接起主控端的來電（200），再同時呼叫清單中所有閒置的收話端，收話端會自動接聽，不會有提示音。
- 所有人都在同一個會議裡，會聽到其他人送進來的聲音。收話端設成只收聽（`audio.listenOnly`）時不送出聲音，所以收話端只聽得到主控端；主控端改由媒體伺服器直接播放收話端的聲音，見 `central/README.md`。主控端掛斷後會議結束；收話端掛斷只會讓自己離開。
- 離線或通話中的收話端會被略過。
- 清單中只要有一個不是收話端的分機、格式錯誤或沒有帶標頭，整通電話會被拒絕（403）。
- 清單中的收話端全部離線時回 480；沒有人可以呼叫、而且至少一個在通話中時回 486。
- 通話開始後不能再加入其他收話端；要加人的話，需要掛斷後重撥。

### 異常中斷的通話

用戶端當掉或斷網時，Asterisk 收不到掛斷通知。任何一端連續 30 秒沒有送出語音封包，就會自動掛斷（`asterisk/pjsip.conf` 的 `rtp_timeout`）。靜音和只收聽時仍會送出靜音封包，不受影響。

如果收話端一直顯示通話中，可以查詢並手動掛斷：

```bash
docker exec talk-back-asterisk asterisk -rx "core show channels verbose"
```

```bash
docker exec talk-back-asterisk asterisk -rx "channel request hangup <通道名稱>"
```

## 在線狀態

主控端可以對每個收話端分機送 `SUBSCRIBE`（`Event: presence`、`Accept: application/pidf+xml`），例如 `sip:2001@<SIP 網域>`，取得即時狀態：

| PIDF 內容 | 意義 |
|---|---|
| `<basic>closed</basic>` | 離線（沒有註冊） |
| `<basic>open</basic>`，`<note>Ready</note>` | 在線、閒置 |
| `<basic>open</basic>`，`<note>` 為 `On the phone` 或 `Ringing` | 通話中（不能再被呼叫） |

判斷是否閒置時，請以 `<note>Ready</note>` 為準。

收話端不能訂閱任何狀態。

## 需要開放的連接埠

| 埠 | 協定 | 用途 |
|---|---|---|
| 8089 | TCP | SIP over WSS（信令） |
| 10000–10099 | UDP | 語音 / 視訊媒體（DTLS-SRTP） |

媒體埠範圍由 `.env` 的 `RTP_START` / `RTP_END` 控制，大約每通電話使用 2 個埠。範圍不要設太大，Docker 對映大量埠會讓啟動變慢。

## TLS 憑證

- `certs/` 是空的時，會自動產生自簽憑證。瀏覽器版主控端第一次使用前，要先在瀏覽器開啟 `https://<主機>:8089/httpstatus`，手動接受這張憑證，否則 WSS 會連不上。
- 正式環境建議使用網域名稱和正式憑證（例如 Let's Encrypt）：把檔案放成 `certs/asterisk.crt`（完整憑證鏈）和 `certs/asterisk.key`，並在 `.env` 設定 `SERVER_NAME=<網域>`。

## 網路說明

Asterisk 在容器內的 IP 外部連不到，所以啟動時會在 `rtp.conf` 把 ICE 候選位址從容器 IP 改寫成 `PUBLIC_IP`，同時把 SDP 中的位址設為 `PUBLIC_IP`。

- 主控端和收話端都要能用 UDP 連到 `PUBLIC_IP` 的媒體埠。
- 如果用戶端分散在不同 NAT 網路後面，而且無法直接連到伺服器，就需要再加一台 TURN 伺服器（例如 coturn）。
- Linux 主機也可以改用 `network_mode: host`，就不需要埠對映。

## 安全注意事項

- `.env`、`config/users.csv` 和 `certs/` 已列在 `.gitignore`，**不要提交到 Git**。
- 只對外開放 8089/TCP 和媒體 UDP 埠。AMI、ARI 和純 HTTP（8088）都沒有對外開放。
- 對外網開放時，建議在防火牆限制來源 IP。
