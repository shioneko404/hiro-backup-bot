# 📸 二階堂希羅（伺服器結構備份機器人）

> 粉絲自製，與《魔法少女ノ魔女裁判》官方無關；角色圖片版權屬於原作，這裡不附頭像。其他魔女在 [witch-bots](https://github.com/shioneko404/witch-bots)。

定期把伺服器的頻道、分類和身分組「拍」下來，被亂刪時可以補回來；有人短時間內大量刪除時會發出警報。

## 怎麼運作

- 每 6 小時拍一張伺服器結構快照（頻道、分類、身分組、權限），最多保留 20 張。
- 同一個人 10 秒內刪掉 3 個以上的頻道或身分組，希羅會在警報頻道發出告警（要先用 `/hiro-setup set` 設定）。
- 快照只記「結構」，**不會備份訊息內容**。

## 指令

都需要「管理伺服器」權限。

| 指令 | 說明 |
|---|---|
| `/hiro-setup set 頻道 [通知身分組]` | 設定告警發到哪個頻道、要標註誰 |
| `/hiro-setup off` / `status` | 停止告警／查看設定 |
| `/hiro snapshot` | 立刻拍一張快照 |
| `/hiro list` | 列出保存的快照 |
| `/hiro restore [file]` | 用快照補回缺少的頻道和身分組（不會刪除現有的；不填就用最新一張） |

## 架設

照 [共通架設教學](https://github.com/shioneko404/witch-bots#共通架設教學nodejs-的機器人) 做，這隻要注意：

- **特權 Intent**：不用開（看刪除紀錄用的是一般的 Guild Moderation）。
- **邀請權限數字**：`268455056`（管理頻道、管理身分組、檢視審核紀錄、看頻道）
- `.env` 填 `DISCORD_TOKEN`、`CLIENT_ID`。
- **希羅的身分組要拖到最上面附近**，她只能補回比自己低的身分組。

## 設定檔與資料

- `config.json`：`snapshotIntervalHours`（幾小時拍一次）、`maxSnapshots`（保留幾張）、`massDeleteWindowMs` 和 `massDeleteThreshold`（幾毫秒內刪幾個算大量刪除）。`logChannelId`、`alertRoleId` 是舊版設定，不用填。
- 快照存在 `snapshots/` 資料夾，各伺服器設定存在 `guildConfig.json`。

## 授權

MIT
