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

### 1. 全量归档（JSONL）

**状态**：✅ 已实现（`src/archive.js`，18 个测试）

- handoff 时把脱敏后的完整转录写入 `~/.sessionbus/archive/<harness>/<sessionId>.jsonl`
- 每行一个 JSON 记录，一行一个 turn，**不做任何截断或筛选**
- 记录保留原始字段：`role` / `at` / `error` / `parts[]`，便于按 turn 定位
- 写入前强制 `redactDeep()`，与交接包同一路径
- **默认不删**；超过 200 MB 软上限时**只提醒，不自动清理**

配置项（待加入 `DEFAULT_CONFIG`）：

```js
archive: {
  dir: null,              // null = ~/.sessionbus/archive
  softLimitMb: 200,       // 超过则提醒，不自动删
  retentionDays: null,    // null = 永久保留；设数字才启用过期清理
}
```

理由：200 MB 约等于 1000–2000 个会话，普通使用几年内不会触及。
**软上限是提醒而非硬限** —— 自动删档会让「归档」失去意义，而用户可能并不清楚哪些该留。

### 2. 交接包瘦身 + 「如何深入」段

**状态**：未实现 · 依赖第 1 条（已完成）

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
| 关键原文 | 6 轮 → **2–3 轮**，只留决策性原文 | 缩减 |
| **如何深入** | 新增 | 查询入口 |

新增章节示例：

```markdown
## 如何深入

完整原始会话已归档（未压缩）。按需查询，不要一次性读取：

- relay_search(query="...", project="sessionBus-76ln7c")
- relay_archive(session="cindy:4610fe50", around="electron")

归档位置：~/.sessionbus/archive/cindy/4610fe50-....jsonl
```

同时去掉交接包里重复的计划复述（`## Plan:` / `## 计划：` 章节在长会话里常出现多次）。

### 3. MCP 查询工具

**状态**：✅ 已实现（`src/search.js` + `apps/mcp/server.mjs`，29 个测试）

当前 MCP 只有 3 个工具（`relay_status` / `relay_wiki` / `relay_note`），
`readWiki()` 只读 `INDEX.md` 和 `projects/*.md`，**够不到归档，也没有检索**。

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
- **片段而非整轮**：返回命中处约 160 字符窗口，不是整个 turn。
- **附件名可搜**，但 payload 永不出现在片段里。
- **坏行不中断扫描**：单行 JSON 损坏不影响其余结果。

并给 `relay_wiki` 加 `section` 参数（`decisions` / `pending` / `state`），
避免整页灌给 Agent。

**检索实现：关键词 + 片段定位**

- 逐行扫描归档 JSONL，对每行文本做大小写不敏感的词频匹配
- 命中后返回该 turn 的上下文窗口（前后各 1–2 turn）而非整段
- 排序：命中词数 × 词频衰减；标题/决策类字段加权
- **不引入 embedding**：无新依赖、离线可用、无索引体积、无 provider 成本
- 已知局限：同义表达（`Electron` vs `桌面壳`）无法匹配。
  后续若要提升召回，再引入向量检索作为**可选增强**，不改变接口

### 4. `relay_wiki` 加 section 参数

**状态**：未实现

让 Agent 只取需要的部分，而不是整页。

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
| 3 | 超长会话中间段机械截断（头 35% / 尾 65%） | 不是智能压缩，中间决策可能丢 | 全量归档后，此问题转为「投递层取舍」，可接受 |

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
| `src/packet.js` | `buildPacket` / `pickInformativeTurns` / `renderTranscript` |
| `src/wiki.js` | `wikiRoot` / `renderProjectPage` / `writeWiki` / `readWiki` |
| `src/config.js` | `DEFAULT_CONFIG`（待加 `archive` 段） |
| `apps/mcp/server.mjs` | MCP 工具（待加 `relay_search` / `relay_archive`） |
