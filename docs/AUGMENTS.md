# 台服大混戰增幅抽取

`/sig 抽增幅` 不需參數，普通成員可用。抽池包含 239 個台服有效具名增幅，以及海水過濾器、電鰻發電機、河豚製氧機、鯊魚攪拌機，共 243 個選項。一般增幅標示【銀】、【金】或【彩】；四個自訂增幅的專屬位階為【瘋狂水世界】。

## 選用率與抽取權重

資料來源：[Data: arammayhem.com](https://arammayhem.com/data/)，授權 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。取用公開 [26.21 增幅資料](https://arammayhem.com/data/v1/26-21/augments.json)，統計日期 2026-11-03，於 2026-11-06 擷取；[下載索引](https://arammayhem.com/data/v1/index.json) 當時 latest 仍為 26.21。完整轉換資料在 [aram-augment-pick-rates.json](../src/data/aram-augment-pick-rates.json)。

這是網站公布的有限樣本選用率，並非台服專屬或 26.22 實測。來源沒有公開 pickRate 的分母，故不把它說成「抽到時選它的比例」、勝率或遊戲內抽卡機率。名稱與階級仍以 Riot 26.22 台服遊戲資料為準。

239 個目前增幅中，204 個可信對應來源的正選用率原值，取 `round(pickRate × 100)` 為整數權重；35 個新增、未觀測、來源標成退休或存在名稱／機制歧義的項目，依目前 Riot 階級的正觀測值中位數估權：銀 1454、金 1622、彩 1324。估值不當成實測選用率。來源若有零值，資料規則以最小權重 1 保留可抽資格；本次沒有零值觀測。

依 2026-11-08 使用者調整，四個自訂增幅各與現有抽池的最高權重相同，數值 7502；其餘 239 個增幅的權重不變。全部基礎權重合計 443219，因此每個自訂增幅基礎抽取機率約 1.6926%。此設定是自訂抽取權重，不是四個自訂項目的實測選用率。質變後的追加抽取，會在符合階級的候選中重新按權重分配；此基礎機率不是包含質變追加結果後的總出現率。

來源映射逐筆對照台服原名，必要時用官方英文名稱與客戶端 key 雙重核對；不做簡繁轉換或含糊名稱近似。來源兩筆退休率及無可信對應的內部舊 key 不硬套；統計來源與目前 Riot 的兩個稀有度差異保留在 metadata，顯示階級及估權分組使用目前 Riot 階級。

## 質變

- 質變：金級本身為銀階，自動抽一個金階結果。
- 質變：稜鏡本身為金階，自動抽一個彩階結果。
- 質變：大混亂本身為彩階，依使用者指定，自動抽兩個不同、階級不限的結果。

質變結果每行加上「質變：」，例如 `質變：【金】頂尖發明家`。追加候選不含三張質變，讓普通質變只提高一階、大混亂固定輸出兩張，不遞迴擴張。「瘋狂水世界」是自訂專屬位階，不併入普通銀→金→彩的升階池；不限階級的大混亂仍可抽到它們，例如 `質變：【瘋狂水世界】鯊魚攪拌機`。追加仍使用該候選池的權重；大混亂第二張移除第一張後重新分配權重。

## 名稱與階級來源

快照日期 2026-11-06，Riot 公告版本 26.22，CommunityDragon 遊戲檔版本 16.22。名稱清單在 [aram-augments.zh-TW.json](../src/data/aram-augments.zh-TW.json)，保留 `zh_tw` 原文。

- [Riot 台服 26.22 公告](https://www.leagueoflegends.com/zh-tw/news/game-updates/league-of-legends-patch-26-22-notes/)：版本與新增名稱核對。
- [KIWI 模式清單](https://raw.communitydragon.org/16.22/plugins/rcp-be-lol-game-data/global/zh_tw/v1/augment-lists.json)：模式成員資格。
- [台服遊戲本地化名稱](https://raw.communitydragon.org/16.22/plugins/rcp-be-lol-game-data/global/zh_tw/v1/cherry-augments.json)：名稱與階級。
- [KIWI 遊戲模式資料](https://raw.communitydragon.org/16.22/game/maps/modespecificdata/kiwi.bin.json)：PlatformId 與 Enabled 旗標。

CommunityDragon 是社群提供的 Riot 遊戲資料擷取服務。KIWI 清單 242 筆全部對回遊戲 AugmentData 和本地化資料，排除 ID 1343、2109 的 Enabled=false，以及 ID 3176 的空白名稱，得到 239 個唯一 ID／名稱：銀 68、金 99、彩 72。保留具正式名稱的主秀條件型增幅；不模擬英雄、解鎖或每場選卡限制。四個自訂名稱不是 Riot 遊戲內容，其「瘋狂水世界」位階與最高權重是本機器人的設定。

另核對官方 26.21 移除的 13 個名稱皆不在清單，26.22 新增「崛起、一片歌手」均在。

## 執行與更新

名稱及權重隨 Worker 打包，抽取當下不查詢外站。使用 `crypto.getRandomValues` 抽均勻整數票券，排除 uint32 除法尾數，每個增幅占自己的權重區間。金句、圖片、一般抽籤輪次、XP 及身分組工作均不受影響；重複投遞同一 Discord 互動沿用 receipt，避免多次回覆。

結果只有階級與名稱，質變時加前綴；不另加機率說明、來源、ID 或標記。本檔為有版本快照；更新時應重新核對固定版本 KIWI 成員、Enabled、zh_tw 名稱及統計來源，更新 JSON／測試後部署。伺服器臨時開關未必反映在客戶端檔案中，不以本清單推定每一場遊戲可選項目。
