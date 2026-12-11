# 发布与订阅：A 发布会话，B 订阅接手

本文档是实施计划，不是已完成的东西。每条标了状态，按依赖顺序排定。

## 要解决的问题

现在的模型是「B 从 A 那里拉」：B 勾选一个会话，我们生成一份交接包推给 B。这有三个问题：

| 问题 | 后果 |
| --- | --- |
| 权限方向反了 | B 能翻 A 的所有会话。正确的是 A 决定公开哪一条 |
| 一次性 | 送出的是快照。A 继续做，B 不知道 |
| 没有订阅源 | B 无从知道「现在有哪些可接的任务」 |

要改成：**A 发布，B 订阅**。

```
A 侧 Agent 调 relay_publish()
        ↓
发布台账（~/.rakko-memo/published/）
        ↓
只轮询已发布的会话，增量镜像
        ↓
B 侧：relay_subscribed_list() / read() / 订阅文件路径
```

## 三条设计决定（已定）

**1. 广播，不做定向。** 发布即本机任何 Agent 可读。定向需要维护「谁能读什么」的状态，本机单人使用该状态没有收益，只多一个会出错的地方。UI 上必须明写「已发布 = 本机任何 Agent 可读」。

**2. 发布是持续的，但只在源会话仍存在时持续。** A 的会话被删或 compact 后，转为静态快照，并标注「源已不存在，以下是发布时的镜像」。

**3. 撤销不彻底，且必须说明。** `relay_unpublish()` 只能让 B 之后读不到，已经读到内容的 B 收不回来。界面上不能假装撤销是彻底的。

---

## 第 1 步：归档改为追加式写入

**状态**：✅ 已完成（`test/archive-append.test.js`，9 个测试） · **风险**：低 · **前置**：无

### 为什么这一步排第一，而且理由不是性能

现在 `writeArchive` 的最后一行是 `fs.writeFileSync(file, body)`——整份重写。这会让「持续发布」在架构上不可能：

- 一次写 5 MB，中途被杀则文件截断
- 截断后 `readArchive` 把坏行当作不可解析，会话看起来少了一半
- 而我们的宣传是「归档是唯一可靠的副本」

追加式写入已经落盘的行不会被重写，崩溃最多丢最后一行。**这是「持续」的地基，不是优化。**

顺带的性能收益：实测两个会话各 5 MB，每次 handoff 都在重写它们。

### 要做的

1. 先把「已写到第几个 turn」记进归档的 header 之外，作为一个独立的索引文件（不改 header 格式，避免动到既有读取方）：
   ```
   ~/.rakko-memo/archive/<harness>/<id>.state.json
   { "turns": 4034, "lastAt": 1795659848854, "truncated": false }
   ```
2. `writeArchive` 改为：
   - state 不存在 → 全量写（与现在行为一致）
   - 源轮数 **≥** state.turns → 只追加第 `state.turns` 之后的行
   - 源轮数 **<** state.turns → **不追加**，整份重写并置 `truncated: true`
3. 追加时以 `appendFileSync` 写，并且**先追加、后更新 state**：顺序反了会让崩溃后的 state 声称有、文件却没有

### 第 3 条规则为什么重要

源会话被 compact 后轮数会变少。如果盲目追加，我们就会把 compact 后的内容接在旧的 4034 轮后面，拼出一份**在任何地方都不存在过的对话**。这是本设计里最容易做错、后果最严重的一点。

### 验收

- 同会话重复归档两次，文件里不得出现重复轮次 ✅
- 模拟「写到一半进程退出」：已写行完好，可被 `readArchive` 读出 ✅
- 源轮数变少时，整份重写且 `truncated: true` ✅
- 现有 `test/archive.test.js`(14) 与 `test/archive-audit.test.js`(15) 全过 ✅

### 实际做出来与计划不同的两处

**1. 旧归档没有 state 文件，不能当作空。**
计划里假定 state 存在。实际上升级前的归档只有 transcript。首次运行若无条件当成空，
会把每一份旧归档重写一遍——正是本步要消除的行为。现在 state 缺失就从文件里数
`type:"turn"` 行数兜底（只读一次）。

**2. state 写入放在字节之后，且"重复写"是可接受的失败。**
如果进程在 `appendFileSync` 与写 state 之间被杀，下次会从更早的位置重写，
结果是**重复几轮**而不是**少几轮**。这个方向是刻意选的：重复可以事后清理，
缺失不可恢复。测试里固定了这个行为。

### 真实数据实测

cindy 会话（4034 轮，4.9 MB）：

| 操作 | 耗时 | 结果 |
| --- | --- | --- |
| 首次写入前 1000 轮 | 37 ms | 全量 |
| 重复同样 1000 轮 | **4 ms** | 0 新行，文件字节不变 |
| 增至 1500 轮 | 15 ms | 只写 500 行 |

重复归档快了约 **9 倍**，而且文件内容逐字节未变。

---

## 第 2 步：发布台账与镜像循环

**状态**：✅ 已完成（`src/publish.js` + `src/mirror.js`，28 个测试） · **前置**：第 1 步（已完成）

### 存放布局

```
~/.rakko-memo/published/
├── index.json                  ← 订阅源：有哪些已发布
└── <harness>_<id>/
    ├── meta.json               ← 标题、发布者、发布时刻、状态、for
    ├── transcript.jsonl        ← 镜像（追加式，与归档同源）
    ├── digest.md               ← 压缩后的可读版
    └── cursor.json             ← 每个订阅者读到第几轮
```

`index.json` 是 B 侧唯一的入口文件，必须小到可以整份读。

### 关键约束：只轮询已发布的会话

全量轮询 574 个会话会持续烧 CPU。**只轮询 `index.json` 里的**——实际使用时可能只有几个。这是这个功能能不能常在后台跑的决定性约束。

### 镜像循环

```
每 N 秒（默认 10s）：
  for each 已发布会话:
    updatedAt 未变 → 跳过
    读源会话 → 轮数变少？ → 标记 sourceGone / truncated，停止增量
    轮数增加 → 追加新 turn 到 published/<key>/transcript.jsonl
             → 更新 digest.md（只重压新增段，见下）
             → 更新 meta.json 的 syncedAt / turnCount
```

### 压缩的增量问题

现在压缩缓存是「整个会话一份」。持续镜像会让它每 10 秒重压 4000 轮。

处理方式有两种，选其一：

- **A（简单）**：digest 只在轮数变化超过阈值（比如新增 ≥ 20 轮）或静默 ≥ 30 秒后重压
- **B（正确但贵）**：压缩缓存改为按 turn 区间分片，可续

**建议先做 A**：它不改 `compress.js` 的结构，且阈值化之后成本可接受。B 留到确认「持续发布」真的常用之后再动。

### 验收

- 发布后 `index.json` 出现该会话
- 只轮询已发布的：用一个计数器断言未发布的会话没有被读
- 源会话轮数变少时标记 `sourceGone`，不追加
- 撤销后 `index.json` 移除且目录保留（便于审计）

---

## 第 3 步：B 侧订阅

**状态**：✅ MCP 部分已完成 · 文件路径部分已完成 · **前置**：第 2 步

两条路，对应两类 B：

### 能调 MCP 的 B（claude / pi / opencode）

```
relay_subscribed_list()                  ← 有哪些可接的任务
relay_subscribed_read(key, since?)       ← 读 digest，或从第 since 轮起读原文
relay_subscribe(key) / relay_unsubscribe(key)
relay_publish_status()                   ← 我发布了没有、哪些 B 读过、读到哪
```

### 不能调 MCP 的 B（Cindy）

它会读文件，所以给稳定路径：

```
~/.rakko-memo/published/index.json                ← 自己找有哪些
~/.rakko-memo/published/<key>/digest.md           ← 直接读
```

配 `src/pointer.js` 已有的「先读这个路径」指路句。

### cursor 的语义

`cursor.json` 记录**每个订阅者**读到第几轮：

```json
{ "cindy:newtask": { "turns": 30, "at": "2026-12-11T05:00:00Z" } }
```

`relay_subscribed_read(key, since)` 用 `since` 或 cursor 决定返回增量。**读完之后才更新 cursor**——反过来会丢内容。

### 验收

- 首次读返回全量 digest，cursor 更新
- 再读且无新增时返回空，并明确说「无新增」而不是空字符串
- A 侧新增 5 轮后，B 读到第 30–35 轮的增量

---

## 第 2–3 步实现记录

### 做出来与计划不同的地方

**1. 镜像是一个「重定向了 archive 根的 archive」。**

计划里写的是「追加式镜像」，实现上直接复用 `writeArchive`，只是把 `config.archive.dir`
指到 `published/<key>/archive`。理由：写转录这件事已经有脱敏、blob、追加、截断判定，
再写一份就是第二个泄密点。

第一次写错了：写入用 `<dir>/archive/<harness>/<id>.jsonl`，而路径函数指向
`<dir>/transcript.jsonl`，于是**每次写都成功、每次读都失败**。修法是把路径也走
`transcriptPath(mirrorConfig(...))`，让写入和读取从同一个函数得到路径。

**2. `syncPublished` 需要返回 `changed`，否则循环每轮都写盘。**

首版 `mirror.tick()` 每轮无条件重建 `index.json`——一个每 15 秒被改写的文件。
现在 `syncPublished` 明确返回 `changed`，只有真的变了才重建。

**3. 「源不见了」只播报一次。**

`sourceGone` 一旦为真就一直是真。首版每轮都打日志，测试抓住了它。现在只有
`changed === true` 时才记一行——**持续存在的状态不是一串事件**，每 15 秒重复一遍
只会训练人忽略日志。

**4. 「读不到」不等于「不存在」。**

harness 写库时会抛异常（`database is locked`）。把它当成 `sourceGone` 会让一个
活着的会话被永久标记为「镜像即唯一副本」并停止镜像。现在读异常只计入 `failed`，
下一轮恢复；只有 `turnsFor` 明确返回 `null` 才判定源已消失。

**5. `tick` 必须 `await turnsFor`。**

首版直接 `turns = turnsFor(session)`，异步实现会得到一个 Promise，然后在
`turns.entries` 处抛出「不是可迭代对象」——一条完全不指向真实原因的报错。

### 实测（真实会话 cindy:ba15424d，4054 轮）

```
$ rakko-memo publish --key cindy:ba15424d-... --note "UI 重构，可以接手"
published cindy:ba15424d-...
         ...\published\cindy_ba15424d-...\archive\cindy\ba15424d-....jsonl
         4054 turns · 本机任何 Agent 可读
```

产物：

```
published/
├── index.json                                  ← 订阅源
└── cindy_ba15424d-.../
    ├── meta.json
    ├── digest.md
    └── archive/cindy/ba15424d-....jsonl
```

MCP 订阅流程实测：

```
relay_subscribed_list  → 1 个已发布会话，4054 轮
relay_subscribed_read  → turns 0-39 of 4054  (4014 more)
relay_subscribed_read  → turns 40-79 of 4054  (3974 more)   ← cursor 自动续读
```

### 仍未做

- **第 4 步 UI**：面板上看不到「已发布」，只能靠 CLI 与 MCP。
- **`relay_publish` 认不出「当前会话」**：MCP 服务器不知道自己是哪个会话启动的，
  需要环境变量 `RAKKO_MEMO_SESSION_KEY`，目前没人设置它。所以 A 侧 Agent 现在必须
  显式传 `key`。这是下一步该补的。

## 第 4 步：UI 体现发布状态

**状态**：✅ 已完成（`/api/publish` + 会话库发布按钮，8 个测试） · **前置**：第 2 步

在已实现的会话库（`/api/library`）里加：

- 每行一个「已发布 / 未发布」标记，已发布的显示轮数与最后同步时间
- 发布按钮（等价于 `relay_publish`），以及明确的「本机任何 Agent 可读」说明
- 源已不存在的发布，标「静态快照」
- 「静态快照」与「持续同步」在视觉上必须不同——这是 B 会误判的地方

### 实现说明

**发布状态一次读全表。** `/api/library` 用一次 `publishedSessions()` 目录扫描建 Map，
而不是每行调 `readMeta`——后者是 574 次 open/stat，只为回答一个目录列表就能答的问题。

**每行都带 `published` 字段，值为对象或 `null`。** 客户端因此不必区分「字段不存在」和
「未发布」，少一个能写错的分支。

**发布前二次确认，并且把受众写进提示语**：

> 发布这个会话？
> 发布后本机任何 Agent 都能读取它的完整转录。
> 之后可以取消发布，但已经读到内容的 Agent 收不回来。

按钮上只写「发布」不传递这个信息，而这正是收不回去的那部分。

**没有可读转录的会话不给发布按钮。** 服务端同样拒绝——空发布会看起来成功、实际什么都没说。

**发布后重载整个库而不是就地改行。** 发布会改变总计与排序，就地改的行会和下一次轮询不一致。

**「已发布」与「已转接」用不同颜色。** 转接是发给一个目标一次；发布是本机任何 Agent
的持续访问权。两者长得一样会掩盖后者更大的承诺。

### 顺带要修的既有问题（实测发现）

1. **`relay_session` 的 `wiki` 行夸大**：显示 `(mentions this session)`，实际只是项目页里有一行 `source_session`，不是会话详情
2. **`/api/library` 的 `wiki` 计数偏高**：按「项目页存在」算，而多个会话共享同一项目页。实测显示 18 个会话有 wiki，实际只有 2 个被归档过

---

## 不在本计划内的事

| 项 | 为什么不做 |
| --- | --- |
| 定向发布（`for: [...]`） | 本机单人使用，维护「谁能读什么」只增加出错面 |
| 压缩缓存分片 | 先用阈值化，等确认持续发布常用后再动 |
| 自动检测 B 是否已接手 | Cindy 没有可靠信号，假装能检测会让用户以为迁移成功了 |
| 「原文切块冒充会话页」的兜底 | 读起来像摘要、实际是转录，违反「知道什么时候不该自信」 |

## 依赖关系

```
第1步 归档追加 ──→ 第2步 发布台账+镜像 ──→ 第3步 B 订阅
                            └─────────────→ 第4步 UI
```

每一步都能独立验证，不存在「做完三步才能测一次」。
