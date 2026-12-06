# 归档 + 按需查询路线图

本文档记录「全量归档 + 精简投递 + 按需查询」的设计决策与实现顺序。
**它是一份计划，不是已完成的实现** —— 每条都标了状态，方便后续渐进增强时有据可依。

## 背景：为什么要做这个

当前实现只保存**压缩后**的交接包（`~/.sessionbus/wiki/sessions/*.md`，约 13–20 KB），
原始转录**从未被 sessionbus 复制**。源 Harness 的数据库是只读的，sessionbus 不写它。
后果：

- 源 Harness 数据被清理、或会话被 compact 后，上下文**真的没了**
- 交接包做过 `pickInformativeTurns` 筛选，丢弃的片段无法找回
- `renderTranscript()` 对超长会话做头 35% / 尾 65% 的**机械截断**，中间段不是智能压缩

同时存在两个已知缺陷（见文末「已知缺陷」）：

1. **跨会话不累积** —— `store.turnsFor(key)` 只取单个会话（且默认上限 `maxTurns = 400`）；
   `renderProjectPage()` 不读旧页，每次 handoff **整页覆盖**。
   一个项目的 5 个相关会话只转接第 5 个，前 4 个的决策全部丢失。
2. **无关内容会被备份** —— `scoreTurn()` 对 user turn 无条件加分，
   「中午吃什么」和真正的项目目标得分几乎一样高；无相关性判别。

## 设计原则

| 原则 | 含义 |
| --- | --- |
| **存档与投递分离** | 存档求忠实（完整、可回放）；投递求干练（结论 + 查询入口）。两者服务不同读者 |
| **可查询，不预载** | B Agent 拿到「索引卡」，需要细节时自己查，而不是一口气读 13 KB |
| **脱敏在生成阶段** | 归档与交接包共用 `redactDeep()`，写盘前完成，不依赖下游自觉 |
| **保留策略 ≠ 备份** | 保留策略决定「留多久」，备份决定「存什么」。默认**不删**，删档需显式开启 |
| **无 embedding 也能用** | 先做关键词 + 片段定位；语义检索作为可选增强，不作为前置依赖 |

## 三层数据模型

```
~/.sessionbus/
├── archive/                  ← 第 1 层：全量原始转录（新增）
│   └── <harness>/<sessionId>.jsonl
├── wiki/                     ← 第 2 层：项目级提炼（已存在）
│   ├── INDEX.md
│   ├── projects/<slug>.md    ← 决策 / 状态 / 未完成 / 注意事项
│   └── sessions/<key>.md     ← 交接包存档（瘦身版）
└── .relay/handoffs/          ← 第 3 层：投递物（项目内，已存在）
```

| 层 | 内容 | 读者 | 是否 LLM 参与 |
| --- | --- | --- | --- |
| 归档 | 完整转录，JSONL，忠实可回放 | 未来的人类 / 审计 / B Agent 按需查 | **否** |
| 提炼 | 项目级结论，跨会话累积 | B Agent 首次接手 | 是（有确定性兜底） |
| 投递 | 精简索引卡 + 查询入口 | B Agent | 是（有确定性兜底） |

## 实现顺序

**顺序原则：先能查，再敢删。** 任何「减少投递内容」的动作都必须排在查询通道就位之后 ——
否则删掉的是唯一副本，而不是冗余。下面的顺序按这条原则排定。

### 1. 全量归档（JSONL）

**状态**：✅ 已实现（`src/archive.js`，18 个测试）

- handoff 时把脱敏后的完整转录写入 `~/.sessionbus/archive/<harness>/<sessionId>.jsonl`
- 每行一个 JSON 记录，一行一个 turn，**不做任何截断或筛选**
- **首行是 session header**（`type: "header"`）：`cwd` / `title` / `model` / `turns`。
  没有它 `relay_search` 的 `project` 过滤就没有依据 —— cwd 是会话属性，不属于任何 turn
- 记录保留原始字段：`role` / `at` / `error` / `parts[]`，便于按 turn 定位
- 写入前强制 `redactDeep()`，与交接包同一路径（header 的 title / cwd 同样脱敏）
- **默认不删**；超过 200 MB 软上限时**只提醒，不自动清理**

> 归档必须用**无上限**读取（`maxTurns: Infinity`），不能用 `store.turnsFor(key)` 的默认
> 400 上限——那个上限是为投递设计的。早期实现没区分两者，432 条消息的会话被截成 400 轮
> 归档，且 `turnsFor` 的缓存键不含 `maxTurns`，导致先读有界再读无界会拿到有界缓存。
> 现已修复，并由 `test/archive-audit.test.js` 固定：归档不得含截断标记。

#### 附件的四种形态

归档按 manifest 声明的 `source` 分别处理：

| source | 含义 | 是否复制 |
| --- | --- | --- |
| `inline` | base64 在 transcript 里（pi 图片） | ✅ 写 blob —— 这是唯一副本 |
| `path+content` | transcript 里有文本快照（Claude 上传） | ✅ 写 blob（先脱敏） |
| `blobUrl` | Harness 自带内容寻址库，按 URL 引用（Cindy 图片） | ✅ 写 blob |
| `path` | 只引用用户项目文件（Cindy docx） | ❌ 不复制，只记路径 |

**`blobUrl`（Cindy `cindy_process_media`）**：形态为
`{"text":"","cindy_process_media":[{"kind":"image","url":"cindy-media://blobs/<sha>.<ext>"}]}`。
`text` 为空导致整行被丢弃（真实会话因此少 9 轮）。payload 不在 transcript 里，
而在 `Cindy/cindy-media/blobs/<sha前2位>/<sha>.<ext>`。**复制它**：该库属于 Harness，
清理节奏不由我们控制 —— 删会话并不是丢失图片的唯一途径。

manifest 声明（存储布局差异保持在 JSON 里，不为每个 Harness 写 adapter）：

```json
"attachments": {
  "envelopeFields": {
    "cindy_process_media": { "source": "blobUrl", "urlPath": "url" }
  },
  "blobStore": {
    "dir": "{appData}/Cindy/cindy-media/blobs",
    "scheme": "cindy-media://blobs/",
    "shard": 2
  }
}
```

安全边界：URL 里的 digest **只当线索，不当地址**。`resolveBlobUrl()` 只接受
`^([0-9a-f]{16,})(\.<ext>)?$`，拒绝路径穿越；`writeBlob()` 始终重新哈希**实际写入字节**。
若实际哈希与 URL digest 不一致，记录 `urlDigestMismatch: true` 而不是采信 URL。
无法定位时记 `unresolved: true` 并保留 URL —— 读不到的附件不能看起来像本来就不存在。

> **修正一个早期结论**：曾认为「删会话即删附件」。对 pi 成立（内联 base64），
> 但 Cindy 图片在独立 blob 库里，**删会话不会删图片**。

配置项（已加入 `src/config.js` 的 `DEFAULT_CONFIG`）：

```js
archive: {
  dir: null,              // null = ~/.sessionbus/archive
  softLimitMb: 200,       // 转录软上限，超过则提醒，不自动删
  blobLimitMb: 2048,      // 附件 blob 软上限，与转录分开计量
}
```

**没有保留期/过期设置。** 曾声明过 `retentionDays`，但全仓库无任何实现 —— 现已移除。
一个未被实现的开关比没有开关更糟：用户会以为设了数字就会生效。
归档保留到用户手动删除为止。

理由：200 MB 约等于 1000–2000 个会话，普通使用几年内不会触及。
**软上限是提醒而非硬限** —— 自动删档会让「归档」失去意义，而用户可能并不清楚哪些该留。

### 2. MCP 查询工具

**状态**：✅ 已实现（`src/search.js` + `apps/mcp/server.mjs`，29 个测试）

**为什么排在第 3 条之前**：交接包瘦身要做的事是「删内容」——把关键原文从 6 轮压到
2–3 轮。在没有任何查询通道的时候，那 3 轮删掉的原文就是**唯一副本**，删了就是永久损失。
`relay_search` 一旦可用，同样的删除才仅仅是「不再预载」，而不是「丢掉」。
所以本条的完成是第 3 条的**前置条件**，不是它的后续补强。

这也说明第 2 层（wiki）和第 1 层（archive）的分工：提炼层负责把 Agent 送上正确的路，
查询层负责让它在细节上不再依赖提炼层的准确性。**投递物的准确性上限由提炼质量决定，
但交接后的可靠下限由查询通道决定。**

在此之前 MCP 只有 3 个工具（`relay_status` / `relay_wiki` / `relay_note`），
`readWiki()` 只读 `INDEX.md` 和 `projects/*.md`，**够不到归档，也没有检索** ——
第 1 条已经把原始转录完整写盘了，但没有一条通道能把它读回来。本条补的就是这个缺口。

新增（已实现）：

```
relay_search       { query, harness?, project?, limit? }
                   关键词检索，返回片段 + 来源定位（turn 号）
relay_archive      { harness, session, around?, before?, after?, limit? }
                   读原始转录，可指定 turn 窗口
relay_archive_list { harness? }
                   列出已归档会话、turn 数和附件名
```

`relay_archive_list` 是必需的：归档只在 handoff 时写入，没有它 Agent 无从得知
哪些 session id 存在。

实现细节：

- **AND 而非 OR**：所有 term 必须在同一 turn 出现。OR 会让「为什么选 Electron」
  被每个含「为什么」的 turn 淹没。
- **`project` 按 session header 的 cwd / title 过滤，不扫 turn 文本**。
  早期实现因为归档没存 cwd，只能拿 project 字符串去匹配 turn 文本和文件名 ——
  结果是**静默错误**：一个属于 A 项目但提到 B 路径的会话会被当成 B 项目。
  现在无法确认归属的会话（无 header / 无 cwd）被**排除**，而不是猜测。
- **片段而非整轮**：返回命中处约 160 字符窗口，不是整个 turn。
- **附件名可搜**，但 payload 永不出现在片段里。
- **坏行不中断扫描**：单行 JSON 损坏不影响其余结果。

并给 `relay_wiki` 加 `section` 参数（`decisions` / `pending` / `state`），
避免整页灌给 Agent —— 这条尚未实现，见第 4 条。

**检索实现：关键词 + 片段定位**

- 逐行扫描归档 JSONL，对每行文本做大小写不敏感的词频匹配
- 命中后返回该 turn 的上下文窗口（前后各 1–2 turn）而非整段
- 排序：命中词数 + role 加权（user +1 / assistant +0.5）
- **不引入 embedding**：无新依赖、离线可用、无索引体积、无 provider 成本
- 已知局限：同义表达（`Electron` vs `桌面壳`）无法匹配。
  后续若要提升召回，再引入向量检索作为**可选增强**，不改变接口

### 3. 交接包瘦身 + 「如何深入」段

**状态**：未实现 · 依赖第 1 条（已实现）、第 2 条（已实现）

**这是唯一一条「删内容」的改动，所以它必须排在最后。** 交接包里原有的关键原文是
A 会话里唯一被预载的部分；第 1 条归档和第 2 条查询都就位之后，删减才等价于
「从预载改成按需取」，否则等价于「删除」。这一条做完，投递物才真正变成索引卡。

交接包从「尽量全」改成「索引卡」：

| 章节 | 目标规模 | 变化 |
| --- | --- | --- |
| 目标 | 2–3 句 | 不变 |
| 已定决策 | ≤ 8 条，每条一行 | 不变 |
| 当前状态 | ≤ 5 行 | 不变 |
| 未完成 | ≤ 5 条 | 不变 |
| 注意事项 | ≤ 4 条 | 不变 |
| 代码状态 | git 摘要 | 不变 |
| 工具使用 | 计数 + 最近失败 | 不变 |
| 关键原文 | 6 轮 → **2–3 轮**，只留决策性原文 | 缩减（依赖第 2 条兜底） |
| **如何深入** | 新增 | 查询入口 |

新增章节示例（**调用形式必须与第 2 条已实现的签名一致**，否则 B Agent 照着卡片调用会失败）：

```markdown
## 如何深入

完整原始会话已归档（未压缩）。按需查询，不要一次性读取：

- relay_search(query="electron", harness="cindy")
- relay_archive 以 relay_search 返回的 session / turn 为参数
- 不确定有哪些会话时，先 relay_archive_list()

归档位置：~/.sessionbus/archive/cindy/4610fe50-....jsonl
```

> 最初写的示例是 `relay_archive(session="cindy:4610fe50", around="electron")` ——
> `around` 实际取的是 **turn 号（number）**，不是关键词；`project` 确实可以作为
> `relay_search` 的过滤维度（"sessions mentioning this path or name"）。
> 计划里的示例必须跟着代码走，否则会误导下一个接手的人。

同时去掉交接包里重复的计划复述（`## Plan:` / `## 计划：` 章节在长会话里常出现多次）。

### 4. `relay_wiki` 加 section 参数

**状态**：未实现

让 Agent 只取需要的部分，而不是整页。这条可以晚于第 3 条 —— 它只影响 wiki 页面的
读取体积，不涉及任何删除，是纯粹的增量优化。

## 后续增强（暂不实现，记录理由）

### 相关性过滤

过滤与项目无关的内容（用户明确表示不需要备份）。规则化、不依赖 LLM：

- 命中项目词汇：cwd 路径片段、git 仓库名、文件扩展名、错误码
- 会话内重复度：某名词跨多 turn 出现 → 项目相关；只出现一次的口语 → 噪声
- 短口语惩罚：长度 < 20 字且不含项目实体
- 被采纳性：user turn 后 assistant 立即调工具 → 真实需求

**局限（诚实说明）**：真正判断「这句话和项目无关吗」需要语义理解，
确定性打分能做但不完美。取舍：LLM 可用时用 LLM 判别，不可用时退化为规则过滤。

### 跨会话聚合（修缺陷 1）

handoff 时按 `cwd` 找出该项目所有会话，喂给 LLM 的转录从 1 个变成 N 个
（按时间排序，标出各自 session id）；wiki 项目页改为**读旧页 + 合并新决策**。

**注意**：这会改变已有 wiki 的语义（覆盖 → 合并），且 handoff 会读多个会话，
更慢、更贵。需单独确认后实施。

### 结构化抽取

现在 LLM 输出是自由 Markdown，无法验证也无法合并。改成固定 JSON schema：

```
{ decisions[], open_questions[], next_steps[], irrelevant[] }
```

好处：可校验、可去重、可跨会话合并，且能**显式丢掉无关内容**。

### 向量检索

引入 embedding provider 做语义召回。前提：需确认 provider、成本和索引体积。
**关键词方案必须先能独立工作**，向量检索只作为可选增强。

## 已知缺陷（待修）

| # | 缺陷 | 影响 | 计划 |
| --- | --- | --- | --- |
| 1 | 跨会话不累积：只读单会话，wiki 项目页整页覆盖 | 同项目多会话只转最后一个，前序决策全丢 | 见「跨会话聚合」 |
| 2 | 无关内容被备份：`scoreTurn()` 对 user turn 无条件加分 | 噪声挤占关键原文名额 | 见「相关性过滤」 |
| 3 | 超长会话中间段机械截断（头 35% / 尾 65%） | 不是智能压缩，中间决策可能丢 | 全量归档后转为「投递层取舍」，可接受；进一步缩小交接包（第 3 条）须在第 2 条查询通道就位后进行 |

## 安全边界（不变）

- 所有源 Harness 数据库**只读**（SQLite 用 `file:...?mode=ro`）
- 允许写入的范围只有三处：`.relay/handoffs/`、`~/.sessionbus/wiki`、
  `~/.sessionbus/archive`（新增，同样用户级，不会被项目 git 提交）
- 归档**不存**鉴权响应体；脱敏在写盘前完成，不依赖下游
- 凭据不得出现在 argv、shell history 或日志中

## 相关文件

| 路径 | 作用 |
| --- | --- |
| `src/redact.js` | 脱敏，归档与交接包共用 |
| `src/archive.js` | 归档写入 / 列出 / 读取（第 1 条，已实现） |
| `src/search.js` | 关键词 + 片段检索（第 2 条，已实现） |
| `apps/mcp/server.mjs` | MCP 工具：`relay_search` / `relay_archive` / `relay_archive_list` 已实现；`relay_wiki(section)` 待实现 |
| `src/packet.js` | `buildPacket` / `pickInformativeTurns` / `renderTranscript`（第 3 条在此改） |
| `src/wiki.js` | `wikiRoot` / `renderProjectPage` / `writeWiki` / `readWiki`（第 4 条在此改） |
| `src/config.js` | `DEFAULT_CONFIG`（`archive` 段已加入） |
