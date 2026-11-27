# 陳秉均(機器人世界線)

用 Discord 表情收藏伺服器金句。成員可以用 `/sig 抽籤` 抽一句，也可以用 `/sig 抽圖` 抽圖配人。每個安裝各自使用一個 Discord 伺服器、一個 Cloudflare Worker 和一個 D1 資料庫。部署後由 Cloudflare 執行每分鐘排程，你可以關掉自己的電腦。

本專案的機器人程式可下載、自行執行並部署到你的伺服器。英雄聯盟相關資料的來源與使用條款列在下方的增幅說明。

## 先在本機試跑

安裝 Node.js 24 LTS 和 Git 後，可用下列指令啟動。

```sh
git clone https://github.com/minrui-z/sigma-quote-bot.git
cd sigma-quote-bot
npm ci
npm run db:local
npm run dev
```

開啟終端機顯示的本機網址，在結尾加上 `/health`。看到 `"ok": true` 就代表程式已啟動。此時可先不填任何金鑰。在另一個終端機執行 `npm run check`，會做型別檢查、自動測試及部署前打包，測試使用模擬的 Discord 訊息。

## 接到自己的 Discord

### 1. 建立機器人

在 Discord Developer Portal 建立一個名為「陳秉均(機器人世界線)」的 Application，並設定頭像。在 **Bot → Privileged Gateway Intents** 開啟 **Message Content Intent** 與 **Server Members Intent**。這兩項分別用來讀取啟用頻道的聊天與附件、讀取抽圖所需的成員名單。[Discord Developer Portal](https://discord.com/developers/applications) · [Discord 入門文件](https://docs.discord.com/developers/quick-start/getting-started)

把 `.dev.vars.example` 複製為 `.dev.vars`，用文字編輯器填入四個值。這個檔案已列入 Git 忽略清單，Bot Token 請只留在自己的電腦與 Cloudflare Secrets。

| 欄位 | 到哪裡取得 |
|---|---|
| `DISCORD_APPLICATION_ID` | Developer Portal → General Information → Application ID |
| `DISCORD_PUBLIC_KEY` | 同頁的 Public Key |
| `DISCORD_BOT_TOKEN` | Developer Portal → Bot → Token；新機器人可用 Reset Token 產生 |
| `DISCORD_GUILD_ID` | 在 Discord 開啟開發者模式，對自己的伺服器按右鍵，選「複製伺服器 ID」 |

執行 `npm run preflight`，開啟輸出的邀請連結，把 Bot 加到該伺服器。在要啟用的頻道允許它查看頻道、讀取訊息歷史、傳送訊息及附加檔案。段位功能需要管理身分組權限，請把 Bot 自己的身分組排在六個段位角色上方。

### 2. 建立資料庫並部署

登入自己的 Cloudflare 帳號，建立這個機器人專用的 D1 資料庫。

```sh
npx wrangler login
npx wrangler d1 create sigma-quote-bot --no-update-config
```

把輸出的資料庫 UUID 填進 `wrangler.jsonc` 的 `d1_databases[0].database_id`，取代全零的範例值。帳號裡如果已經有同名服務，請選未使用的 Worker 名稱和資料庫名稱，分別更新頂層 `name` 與 `d1_databases[0].database_name`，並保留資料庫的 binding 名稱 `DB`。[Cloudflare D1 入門](https://developers.cloudflare.com/d1/get-started/)

```sh
npm run db:remote
npm run deploy
npx wrangler secret bulk .dev.vars
npm run register
```

已有 Discord Bot 的話，可用 `npm run register -- --rename` 同步更新 Bot 名稱及它在這個伺服器的暱稱。

`deploy` 會印出你自己的 HTTPS 網址。回到 Developer Portal，在 **General Information → Interactions Endpoint URL** 填入該網址加上 `/interactions`，儲存後 Discord 會驗證連線。想再核對 Bot 帳號與身分組權限，可執行 `npm run preflight -- --remote`。[Cloudflare Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

### 3. 選擇金句頻道

第一次使用時，請有「管理伺服器」權限的成員在 Discord 完成以下設定。

1. `/sig 設定` → **啟用聊天頻道** → 選要蒐集金句的頻道。需要多個頻道時可重複這步。
2. `/sig 設定` → **設定殿堂頻道**，再用 **設定考古頻道** 選擇每日分享的位置。
3. `/sig 設定` → **建立段位身分組**，或選 **綁定段位身分組** 使用原有角色。
4. 用 `/sig 狀態` 確認收錄進度。新資料庫從空池開始，啟用後會逐批回掃最近 90 天。收錄第一則後即可用 `/sig 抽籤` 試抽。

## 成員可以玩什麼

| 指令或玩法 | 規則 |
|---|---|
| 金句與 `/sig 抽籤` | 指定頻道的原訊息累積兩個真人表情即可收錄，支援文字、圖片和 GIF。抽完整輪才重複，含標記或揪活動的訊息會略過。 |
| `/sig 抽圖 [成員] [時間]` | 兩個選項都可省略。隨機人選來自名為「馬鈴薯」的身分組，指定時可選其他真人。想隨機抽人，先建立「馬鈴薯」身分組並把成員加進去。 |
| `/sig 封神榜`、`/sig 殿堂` | 原訊息與公開抽出副本都能投票，補按及取消會在同步後反映。當週首次收錄的金句競逐週冠軍，殿堂最多保留 20 則。 |
| 段位、插話與考古 | 聊天和投票累積 XP，升段會更新角色。管理員可設定隨機插話、關鍵字回覆或每天台灣時間 20:00 的考古。 |
| `/sig 抽增幅` | 依選用率加權抽台服大混戰增幅，另有四個自訂選項。[資料來源與署名](docs/AUGMENTS.md) |

啟用頻道後，機器人會保存已收錄金句的文字快照、原訊息與作者識別資料。圖片在要貼出時向 Discord 讀取，原附件消失後可能無法再次顯示。管理員可用 `/sig 撤選` 或 `/sig 撤圖` 處理不適合繼續抽出的內容。

「抽增幅」是玩家自製功能，依 Riot Games 的粉絲創作政策使用遊戲資料，未獲 Riot Games 背書或贊助。選用率資料來自 arammayhem.com，依 CC BY 4.0 授權使用。[Riot Games 粉絲創作政策](https://www.riotgames.com/en/legal) · [資料署名及改作說明](docs/AUGMENTS.md)

## 後續更新

取得新版後，執行 `npm ci`、`npm run check`、`npm run db:remote`、`npm run deploy`。若指令選單有更新，再執行 `npm run register`。GitHub Actions 在每次推送及拉取請求時跑測試，正式部署由各自的 Cloudflare 帳號操作。
