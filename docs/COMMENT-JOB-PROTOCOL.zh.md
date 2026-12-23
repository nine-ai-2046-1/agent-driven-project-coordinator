# 用 Comment 派工：`[JOB]` 協議（可重用隊列）

> 用途：同一個 project 想用**一條長期卡 + comment**做工作隊列，唔使每件事開一張新卡。
> 狀態：2026-12-23 定案（Linear NIN-843），豆包講課 project 已實跑（NIN-850 `note-178`）。

## 一、三個角色

| 角色 | 做乜 | 邊個 |
| --- | --- | --- |
| 派工方（dispatcher） | 貼 `[JOB]`、收貨貼 `[ACCEPTED]`／退貨貼 `[REJECTED]` | 人（白名單帳號，例如飛比） |
| 接單方（worker） | 接一個 job、做、喺該 job thread 交貨 | adpc watcher 派出的 headless session |
| 長期卡（job card） | 承載所有 job comment 的那一張 issue | 該 project 內、assignee 係你、長期 `InProgress` |

唔用 issue status 做進度：一張卡長期 `InProgress`，進度全部睇 marker。

## 二、五個 marker（只認**首行、獨佔一行**）

| Marker | 邊個貼 | 位置 | 意思 |
| --- | --- | --- | --- |
| `[JOB <note-id>]` | 派工方 | **新 top-level comment** | 一單工作；下面三欄：**要做乜** / **交乜**（格式、長度、檔名）/ **點算收貨** |
| `[DELIVERY <note-id>]` | worker | 喺該 job comment **reply** | 交貨：成品連結（CDN 或路徑）、用時、做唔到嘅位 |
| `[FAILED <note-id>]` | worker | 同上 reply | 做唔到：卡住原因 + 點樣可解 |
| `[ACCEPTED <note-id>]` | 派工方 | reply | **唯一**收貨信號；冇呢個就當未完成 |
| `[REJECTED <note-id>]` | 派工方 | reply | 退貨；重做會以新 top-level `[JOB <note-id>-r2]` 發，並寫 `replaces: <note-id>` |

`note-id` 格式：`[a-z0-9][a-z0-9-]{2,40}`（例：`note-178`、`test-0003`）。

## 三、紀律（協議 v1，違反就算 bug）

1. **一次一單**：watcher 一個 tick 只派一張卡、一個 job。
2. **FIFO**：brief 的 `pending jobs:` 列出多張時，做**最舊、未交貨**那張。唔准揀最新那張「順手」做（曾因咁樣跳過 `test-0002`）。
3. **job 永遠開新 top-level**：唔准插入舊 thread 中間；插入會被當成補充說明。
4. **交貨一定 reply 喺該 job thread**：`linear comment reply <job-comment-id>`，唔好另開 top-level。
5. **`[ACCEPTED]` 之前唔算完成**：worker 唔准自行收貨、唔准因為交咗貨就改卡做 `Done`。
6. **mention 只係人情**：`@某人` 唔係觸發器，機器只認 marker（唔靠 Linear 通知，因為 CLI raw markdown 冇證實會發通知）。
7. **發咗嘅 marker 唔准編輯／刪除**；退貨要重做就開新 job（`-r2`，寫 `replaces:`），原 thread 留作審計。
8. **同一個 `note-id` 最多 3 次嘗試**。

## 四、一輪完整流程

```
派工方                          watcher（每 5 分鐘）              worker session
  │ 貼 [JOB note-178]  ───────────▶ 見到新 comment（作者在白名單）
  │                                  ├ 檢查卡：project 對、status 在 feedback 名單
  │                                  ├ brief 內附 pending jobs 清單
  │                                  └ spawn / resume doubao，–p 餵 brief
  │                                                        └ 做工作
  │ ◀──────────── reply [DELIVERY note-178]（喺 job thread）┘
  │ 貼 [ACCEPTED note-178]
  └ 下一張 job 就可以派
```

實測（2026-12-23，`adpc 0.4.3`）：`[JOB note-178]` 05:30 → 05:32 派工（session 建立、`exit 0`、`verdict success`）→ 05:41 reply `[DELIVERY note-178]`（五欄齊 + mp3 連結）。全程零人手。

## 五、起一個新隊列（換 project／換職能照做）

1. **開長期卡**：同一 project，標題寫清楚職能（例：「豆包朗讀派工（長期）」），assignee = 你，status = `InProgress`。卡描述寫明「工作以 comment `[JOB]` 派入，交貨 reply 喺 job thread」。
2. **寫白名單**：在該 project 的 `.project-coordinator/watcher-runtime.json`：
   ```json
   {"dispatcherAuthors": ["<派工方 Linear user id>"]}
   ```
   只有名單內作者的新 comment 才會被當成派工；作者為空（`author: null`）一律不放行。
3. **起 watcher**：
   ```sh
   adpc watcher start --harness doubao --every 5m \
     --project-id <project UUID>
   adpc watcher status --json      # 要見 status: running、lastError: null
   ```
   注意：`--harness` 預設係 opencode，用豆包一定要寫 `doubao`；`--project-id` 收 Linear project UUID（0.4.1 起）。
4. **驗一次 e2e**：派工方貼一條真 `[JOB]`（內容可以係「讀一次本卡，回報 pending jobs 有幾張」），睇 5 分鐘內有冇 deliver，然後貼 `[ACCEPTED]`。
5. **文件化**：把「要做乜／交乜／點算收貨」寫入 job 內文，唔好寫喺聊天——worker 只讀卡。

## 六、已知限制（唔係 bug，係設計邊界）

- Linear comment **冇 status、冇 assignee、冇 reaction 讀寫**：所以收貨只能靠文字 marker，`Resolve`／emoji 唔可靠。
- comment 可以被編輯或刪除，Linear 冇審計軌跡；協議靠「唔准改已發 marker」自律。
- 輪詢有延遲：最壞 5 分鐘（`--every`）+ 派工執行時間。
- Linear API 限流 2500 req/hour；CLI 回 `RATE_LIMITED`／假 `NOT_FOUND` 時要重讀核實，唔好即刻重試寫入。
- **第一次派工靜默失敗**（spawn 未寫入 session id 就死掉）會令該卡停在 `UNVERIFIED`，要人手清 `agent-registry.json` 內該 record 才可恢復；0.4.3 已修好「spawn intent 未寫 pid」的死鎖，但「靜默失敗要人手決定」仍然保留（安全取向）。
- 卡片若被改成 `ReadyForReview` 等不在 policy `feedback` 名單的 status，comment 會被當成惰性、唔會派工。

## 七、排查

| 症狀 | 睇邊 |
| --- | --- |
| 貼了 `[JOB]` 但唔派 | `adpc watcher status --json`（是否 running）、log 尾段有冇 `refusing …`、卡 status 是否 `InProgress`、作者是否在白名單 |
| `refusing … UNVERIFIED` | `agent-registry.json` 該卡 record 是否 `sessionId: null` 且 `lastRun: null`；備份後刪該 record 再等下一個 tick |
| `refusing … RECORD_DEFECTIVE` | 同上，record 有殘缺欄位 |
| 連 `--scope` 都錯 | 確認 adpc ≥ 0.4.3，`--project-id` 用 UUID；舊版只收 `P-NIN-xx` |

log 位置：`${XDG_STATE_HOME:-~/.local/state}/adpc/logs/<projectKey>/watcher.log`。
