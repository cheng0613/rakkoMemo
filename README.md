# rakko-memo

**共享的项目记忆体。** 读本机所有 Harness 的会话，整理成可查询的记忆，让多个
agent 同时读写同一个项目的判断、决策和踩过的坑。

它和别的记忆产品的差别只有一条，但是结构性的：**记忆已经在硬盘上了。**
本机 929 天、580 个会话、47 个项目、75096 轮对话，其他记忆产品都读不到——
因为它们要求 agent 主动写入，而这个项目直接读 harness 的本地存储。

> **整体方案（唯一的当前 plan）：[`docs/PLAN.md`](docs/PLAN.md)**

> **改 UI 或写设计稿之前，先读 [`docs/DEVELOPMENT-RULES.md`](docs/DEVELOPMENT-RULES.md)。**
> 这个项目曾连续三轮"修复"了只存在于设计稿、从未在代码里存在过的问题。
> 那份文件记了每一次的具体形状，以及防止再发生的四条规则。

## 桌面壳

`npm run desktop` 启动 Electron。壳本身不含业务逻辑 —— 它在主进程里直接跑现有的
`Store` + `createServer`，再把窗口指向它，所以面板行为与 `rakko-memo serve` 完全一致。

- **全局热键 `Ctrl+Alt+J`** —— 唤起窗口并聚焦转接控件。可用 `SESSIONBUS_HOTKEY` 覆盖。
  如果默认热键被别的应用占用，会自动降级到 `Ctrl+Alt+K` 并在日志里说明。
- **托盘常驻** —— 左键/双击唤起窗口；右键菜单列出建议转接的会话（点击直接跳转）、
  当前摘要器模式、退出。
- **关窗口不退出** —— 隐藏到托盘。退出只能从托盘菜单，因为一个常驻转接站不该因为
  误关窗口就消失。
- **单实例** —— 重复启动只会唤起已有窗口，不会出现两个托盘或两次热键注册。

窗口每 15 秒刷新一次托盘菜单，所以建议转接的会话会自动出现在里面。

### 日志

主进程日志走 stdout，带 ISO 时间戳。每次热键触发、每次窗口唤起都会记一行：

```
[2026-12-06T11:05:23.906Z] hotkey registered: Ctrl+Alt+J
[2026-12-06T11:05:24.152Z] window shown (initial)
[2026-12-06T11:07:10.331Z] hotkey fired: Ctrl+Alt+J
[2026-12-06T11:07:10.332Z] window shown (was hidden)
```

这样“注册成功但从未触发”和“根本没注册上”可以区分开。排查热键问题时把输出重定向到文件：

```bash
npm run desktop > /tmp/rakko-memo.log 2>&1
```

### 端口冲突

壳会独占 `127.0.0.1:4317`。如果该端口已被 `rakko-memo serve` 占用，壳会**报错退出**，
而不是悄悄连到别人的 server 上 —— 后者会让你以为在操作自己的数据，实际不是。

## 为什么是"通用"的

不按 Harness 写死，而是按**存储形态**分类。实测下来所有 Harness 的会话存储只有四种：

| 形态 | 代表 | 读取方式 |
| --- | --- | --- |
| SQLite 表 | OpenCode、Cindy | 声明式 SQL |
| JSONL 追加日志 | Claude Code、pi | 声明式逐行解析 |
| 每条消息一个 JSON 文件 | CodeBuddy | 声明式目录树遍历 |
| SQLite + JSONL | Codex | 组合 |

前三种靠 **manifest（JSON 配置）** 接入，不写代码。所以新增一个 Harness = 加一个
`manifests/xxx.json`。目前 5/5 已支持的 Harness 全部走 manifest。

### `jsondir`：每条消息一个文件

CodeBuddy 是第四种形态：会话不是表也不是日志流，而是

```
<base64(工作区路径)>/history/<工作区哈希>/
  index.json              ← 会话列表：id, name, createdAt, lastMessageAt
  <conversationId>/
    messages/<uuid>.json  ← 每条消息一个文件
```

`sqlite` 和 `jsonl` 都假设“一个文件 = 一张表或一串行”，都不适配。硬塞进 JSONL 就得
伪造一个拼接步骤，所以加了第三种存储类型。

两个坑值得记下来：

- **文件名是 uuid，顺序无意义。** 必须按 `createdAt` 排序，否则转录会被静默打乱。
- **`message` 字段是 JSON 字符串**，内部才是 `{role, content[]}`。需要 `openai` 信封
  把它拆开，否则整个信封会被当成一个 block，里面的内容全丢。

工作目录不在 index 里。旧 profile 把路径 base64 编码成目录名；新的用 UUID，所以
额外支持从消息里的 `<user_info>` 提取（`cwdFromText`）。

## 快速开始

```bash
node bin/rakko-memo.js doctor            # 哪些 Harness 可读
node bin/rakko-memo.js scan              # 列出本机所有会话 + 正在运行的客户端
node bin/rakko-memo.js clients           # 只看客户端：端口、版本、HTTP 状态
node bin/rakko-memo.js serve             # 面板 + JSON API（默认 4317）
node --test test/                        # 533 个测试

# 桌面壳（托盘常驻 + 全局热键）
npm run desktop

# 生成交接包并转接到另一个 Agent
node bin/rakko-memo.js handoff --key opencode:ses_xxx --target opencode
node bin/rakko-memo.js handoff --key cindy:4610fe50 --target opencode --dry-run
```

依赖：Node ≥ 22.5（用内置 `node:sqlite`）。核心功能零 npm 依赖；
`opencode-ai`（A 档注入器运行时）和 `electron`（桌面壳）都装在 `node_modules/`，被 gitignore。

### 安装 Electron（需要镜像）

Electron 的二进制是从 GitHub Releases 下载的。**如果你的网络访问不了 GitHub**，
安装会卡住（npm registry 通，但二进制下不来），需要指定镜像：

```bash
ELECTRON_MIRROR="https://registry.npmmirror.com/-/binary/electron/" npm install
```

验证：`./node_modules/electron/dist/electron.exe --version` 应该输出版本号。
如果 `node_modules/electron/dist/` 不存在，说明二进制没下下来，重跑上面的命令并加上镜像变量。

### 启用 LLM 摘要（可选）

```bash
cp relay.config.example.json relay.config.json   # 然后填入 apiKey
```

`relay.config.json` 含密钥，已 gitignore。**不配置也能用** —— 交接包会自动降级为
确定性内容（git 状态 + 目标 + 最近对话 + 工具记录），不调任何 LLM。
这一点是刻意的：你最需要转接的时刻，往往正是源 Harness 没额度的时候。

打开 http://127.0.0.1:4317 看面板：左边是跨 Harness 的会话列表，右边是转录。
建议转接的会话（上下文将满 / 额度耗尽 / 中断）会高亮并置顶。

## 客户端发现

`scan` 和 `clients` 除了读会话，还会扫描本机正在监听的 Agent 客户端。这部分**不需要任何 Harness 配合**，直接问操作系统：

```bash
node bin/rakko-memo.js clients
```

```
  Cindy  v0.1.160  pid 6760
    可读 2 个会话
    :54139  401  存活，需要鉴权
    :56862  400  存活，非 REST 或要求特定协议
  Warp  v0.2026...  pid 38816
    不可读（无 manifest）
    :9277   404  存活，此路径不存在
```

为什么需要它：manifest 只能描述**已经产生会话**的 Harness。一个客户端可以在运行、在监听、握着鉴权 API，却还没有任何会话落盘，或者它的会话存在我们读不了的地方。端口扫描是唯一不需要对方配合的信号。

**它能告诉你什么，不能告诉你什么。** 能：进程存在、监听哪个端口、版本号、HTTP 表面是否应答。不能：Agent 在想什么。`401` 的意思是「活着，需要鉴权」，不是「健康」——所以代码里的措辞刻意不出现“健康/正常/就绪”，并有测试盯着这一点。

被排除的进程：`node`（模型代理和 rakko-memo 自身）、`electron`（自己的桌面壳）和一堆系统进程，否则每次都要在一堆噪声里找。

### 局限

- 只能看到**监听端口**的客户端。纯 stdio 的 CLI（如 `claude -p`）不监听，所以扫不到。
- 进程名列表需要跟着市面上的客户端更新；新的客户端名默认认不出来。
- 状态码只代表 HTTP 表面，不代表 Agent 状态。真实状态仍然来自 manifest 读到的错误字段。

## 安全边界

**这个进程对任何 Harness 的数据库都只读。** SQLite 一律以 `mode=ro` 打开。
它不会修改、迁移或写入 OpenCode / Cindy / 任何其他 Harness 的存储。
（OpenCode 的库里还有账号 token —— 更没有理由去写它。）

面板只监听 `127.0.0.1`。

交接前先把完整会话归档到 `~/.rakko-memo/archive/`，保存 Wiki 后再投递。自动投递会通过目标 Harness 的接口新建会话。项目目录中的历史 .relay 文件原样保留。

选段单独保存在 `wiki/selections/`，手动投递另写 `wiki/inbox/LATEST.md`。旧默认配置沿用新入口。自定义 packet.dir 只影响手动入口，相对路径从数据目录解析。

⚠️ **`opencode serve` 的 `/config` 端点会明文返回 provider 的 apiKey。**
注入器只用 `/session` 相关端点；不要把 serve 端口暴露到本机以外。

## 交接包

Session ID 在 Harness 之间不共通，也不该共通（消息结构、工具协议、快照机制全不一样，
硬转只会得到一个坏掉的会话）。真正可移植的是三样东西：**目标与约束**、**代码现状**
（git 是最可靠的事实源）、**未完成的下一步**。

交接包是一个 Markdown 文档，落在 `~/.rakko-memo/wiki/sessions/<项目>_<来源>_<会话>.md`，同一会话再次交接时更新：

```markdown
---
source: opencode/build
source_session: ses_fe0f7db0...
target: opencode
cwd: C:/Users/Cheng/Desktop/expo
created: 2026-12-06T10:26:01.983Z
context_at_handoff: 321958
---
# 交接：Expo 54横屏应用跨平台方案
## 目标        ← LLM 摘要（或从首个用户消息确定性提取）
## 已定决策    ← LLM 摘要
## 当前状态    ← LLM 摘要
## 未完成      ← LLM 摘要
## 注意事项    ← LLM 摘要
## 代码状态    ← git 分支 / 最近提交 / 未提交改动 / diff --stat
## 工具使用    ← 工具调用统计 + 最近的失败调用
## 最近 6 轮原文 ← 逐字，供接手的 Agent 核对
```

摘要 prompt 强制"只陈述转录中出现的事实，不确定就写'未确认'"，避免把幻觉传给下一个 Agent。
超长转录按**头尾保留、中间省略**截断（开头是目标，结尾是现状，中间信息密度最低）。

## 注入器：四档自动降级

| 档 | 方式 | 适用 | 实测 |
| --- | --- | --- | --- |
| A `http` | 起 headless server → 建会话 → 发消息 | OpenCode | ✅ 已验证 |
| A `rpc` | 起 `--mode rpc` 子进程 → 发 JSONL 命令 | pi | ✅ 已验证 |
| B `cli` | 喂给 headless CLI（stdin） | Claude Code / Codex | ✅ 已验证 |
| C `file` | 写 `~/.rakko-memo/wiki/inbox/LATEST.md` + 复制到剪贴板 | **任何 Harness** | ✅ 已验证 |

C 档会显示文件路径。复制成功后可直接粘贴，否则请打开该文件复制内容。
CodeBuddy 和 Cindy 就走这一档。

A 档 `http` 用 `noReply: true` —— 注入的是**上下文**，不是新任务，由你决定何时让目标 Agent 开工。
注入器只停掉**自己启动**的 server，绝不动你已经在跑的那个。

### A 档 `rpc`：pi

pi 自带 CLI，`pi --mode rpc` 在 stdin/stdout 上说 JSONL。这是官方入口，不是逆向出来的：

```json
{"id": "handoff", "type": "prompt", "message": "<交接包>"}
```

响应 `success: true` 只表示**提示被接受**，`agent_settled` 事件才表示运行结束。两个都要等——只等响应会在 Agent 产出之前就返回。

两个必须注意的点：

- **pi 需要 `models.json`** 才能找到模型。注入器在临时 agent 目录里写一份（provider 名固定为 `rakko-memo`，与 `--provider` 参数对应），不碰 Cindy 管理的那个目录。
- **会话落在 `inject.pi.sessionDir`**，不在 Cindy 当前任务里——因为这是注入器自己起的 pi 进程。`manifests/pi.json` 因此同时读两个目录，否则转接出去的会话 rakko-memo 自己读不回来。

RPC 没有 `noReply` 等价物，所以和 B 档一样会触发一轮回复，并复用同一个尾注。

### B 档的两个坑

- **`claude -p` / `codex exec` 都会真的跑一轮。** 没有 `noReply` 等价物，所以返回值带 `replied: true`，并在包尾加一句“以上是交接上下文，不是任务指令……等待用户指示”。不谎称“仅注入”。
- **交接包不能放 argv。** 包以 `---` 开头，会被 codex 的参数解析当成 flag 报错 `unexpected argument`；走 stdin 同时避开了 Windows 命令行长度限制。
- **认证失败会 exit 0。** `claude -p` 未登录时照样返回 0，所以必须匹配 CLI 自身的错误文本。但匹配不能太宽——交接包正文里经常出现 `UnauthorizedAccess`、`HTTP 401` 这类讨论，误判会把成功的注入降级成手动。

### C 档手动流程：Cindy

Cindy 只能走 C 档。**这是 Harness 的属性，不是 rakko-memo 未实现。** 已查过的三条路都堵死：

| 路径 | 结果 |
| --- | --- |
| CLI | 安装目录只有 `Cindy.exe` 和 updater / elevate / uninstall，没有可执行入口 |
| deep link | `cindy://session/<id>` 只能打开**已有**任务，不接受 query / hash，没有能带 prompt 新建会话的 URL |
| 本地端口 | 54139 / 56866 要鉴权，56862 是私有 RPC（全部 `400`），没有 REST 接口 |
| 进程 IPC | 5 个进程都是 Electron 内部角色（renderer / gpu / network），不对外 |

所以转接到 Cindy 时，rakko-memo 做它能做的那部分（生成交接包、写盘、复制到剪贴板），**剩下的必须由你手动完成**。返回值会带 `manual: true` 和 `sessionId: null`，UI 也会明确显示“未自动注入”——不会把“写了文件”报成“已转接”。

#### 操作步骤

1. **生成交接包**

   ```bash
   node bin/rakko-memo.js handoff --key cindy:<sessionId> --target cindy
   ```

   或者在面板里选源会话、目标选 `cindy（需手动粘贴）`。

2. **看输出里的两个关键信息**

   ```
   packet   ~/.rakko-memo/wiki/sessions/project-abc_cindy_4610fe50.md
   result   wrote ~/.rakko-memo/wiki/inbox/LATEST.md and copied to clipboard
   next     在目标 Agent 里新建会话，粘贴剪贴板内容（Ctrl+V）
   ```

   - `packet` 是本次的完整交接包，`LATEST.md` 是固定入口（方便反复使用）。
   - 剪贴板里已经是包的内容，**直接 Ctrl+V 即可**，不用去开文件。

3. **在 Cindy 里新建会话，粘贴**

   务必**新建**，不要粘到已有会话里——否则交接包会和旧上下文混在一起，目标 Agent 会被历史带偏。

4. **如果提示工作目录不存在**

   ```
   next  ⚠ 源会话工作目录 C:/Users/Cheng/Desktop/expo 不存在，交接包只能写在 D:\codespace\sessionBus
   ```

   这说明源项目已被删除或搬走。交接包**不在原项目里**，所以你得告诉目标 Agent 真正的代码位置，否则它会去错误的地方找文件。这种情况包里已经有 `## ⚠ 工作目录已不存在` 一节。

#### 为什么不能直接写 Cindy 的数据库

技术上可行（它是 SQLite），但 rakko-memo 对**所有源 Harness 数据库只读**（`file:...?mode=ro`）。直接写会有三个问题：绕过 Cindy 自己的状态机与快照逻辑、可能破坏正在运行的会话、且 Cindy 升级后随时失效。本地归档和 Wiki 默认保存在 `~/.rakko-memo/`。

#### 一个替代方案

Cindy 能读文件，所以**它可以读 wiki**——只是不会自己知道 wiki 存在。如果频繁往 Cindy 转接，可以把托盘里的「复制『先读 Wiki』指路句」当成固定动作：新建会话后先粘指路句（约 175 字符），Agent 自己会去读完整 wiki，比每次粘 13 KB 的交接包轻得多。

## 路线图

全量归档 + 精简投递 + 按需查询（`relay_search` / `relay_archive`）的设计决策、
实现顺序与已知缺陷见 [docs/ARCHIVE-QUERY-PLAN.md](docs/ARCHIVE-QUERY-PLAN.md)。

下一步方向是**A 发布会话、B 订阅**，取代现在"B 从 A 拉"的模型。计划、
依赖顺序与三条已定设计决定见 [docs/PUBLISH-SUBSCRIBE-PLAN.md](docs/PUBLISH-SUBSCRIBE-PLAN.md)。

当前状态：归档 / wiki / 按需查询 / 会话库 / 归档统计均已实现；
**发布与订阅尚未开始**。

## 按需查询

MCP 提供三个归档工具，让接手 Agent **查**而不是一口气读全量：

| 工具 | 作用 |
| --- | --- |
| `relay_archive_list` | 有哪些会话被归档、turn 数、附件名 |
| `relay_search` | 关键词检索，返回**片段** + turn 定位 |
| `relay_archive` | 读某会话的原始转录，可指定 turn 窗口 |
| `relay_session` | 某会话在归档 / 压缩 / wiki / 转接四层里各到什么状态，哪些已失效 |

检索是**关键词 + 片段定位**，刻意不用 embedding：无新依赖、无 provider 成本、
离线可用——而额度耗尽正是这个功能要服务的场景。已知局限是同义词
（搜 `Electron` 找不到写「桌面壳」的 turn），后续向量检索可作为同接口下的可选增强。

`relay_archive_list` 不是附属品：归档只在 handoff 时写入，没有它 Agent 无从得知
哪些 session id 存在。

## 会话对象视图

`src/session-view.js` 回答一个此前没有地方能答的问题：**这个会话现在到哪一层了。**

一个会话会经过几个各自独立建立的层，而每层都不知道其余几层存在：

| 层 | 在哪里 | 回答什么 |
| --- | --- | --- |
| `archive` | `archive/<harness>/<id>.jsonl` | 有没有逐字转录，多少轮 |
| `compressed` | `compressed/<harness>/<id>.json` | 有没有分层摘要，**是否已过期** |
| `wiki` | `wiki/projects/<slug>.md` | 项目页是否存在，是否**真的提到**这个会话 |
| `transferred` | `transfers.json` | 有没有发出过，发给谁、哪一档 |

`stage` 取**可用的最远一层**，不是「存在的最远一层」：一份从旧转录压缩出来的缓存
会标成 `stale`，且**不**把 stage 推进到 `compressed` —— 否则读者会以为有可用的摘要。

三条刻意约束：

- **只读**。它只组合磁盘上已经有的事实，从不压缩、不写盘。测试会对目录做前后快照，
  必须逐字节一致。一个能修改被描述对象的视图，就是第五个真相源。
- **缺失的层也列出来**。「没有归档」和「未提及」是不同的信息：前者说明这个会话
  搜不到、也无法带全量历史转接。
- **归档里存在、store 已忘记的会话也会列**。Harness 删掉或 compact 掉的会话恰恰是
  归档存在的理由，只从 store 列举会把最该保留的记录藏起来。

用法：`GET /api/session-view[?key=harness:id]`（面板详情页的 `layer` 行），
或 MCP 的 `relay_session`。列表默认只显示 40 条（`limit` / `touched=true` 可调），
因为一台机器上几百个从未处理过的会话会把读者上下文吃光，而总数在首行已经说明了。

## 原文优先读归档

`GET /api/session` 现在先读**归档**，归档不存在时才回退到源 Harness 数据库。

理由：归档是我们自己的副本，源数据库是别人的只读镜像。Harness 清理或 compact 会话后，
面板不应该突然只能看到一半的对话——显示的应该是 B 读到的同一份。响应里的
`transcriptSource`（`archive` / `live`）说明这份是哪一份，因为它决定「能不能信任它」：
`archive` 是可核查的完整副本，`live` 是随时会变的镜像。

## 两层 wiki

wiki 现在有两层，回答两个不同的问题：

| 页 | 位置 | 回答 | 数据源 |
| --- | --- | --- | --- |
| 项目页 | `wiki/projects/<slug>.md` | 「这个项目是什么」跨会话累积 | handoff 摘要 + 决策抽取 |
| 会话页 | `wiki/sessions/pages/<harness>_<id>.md` | 「这一次对话说了什么」 | **压缩缓存**（不额外调模型） |

**为什么必须是两层**：项目页是「摘要的摘要」，必然丢掉会话级细节；只有项目页时，
一个项目的 5 个会话只能读到一个，其余 4 个除了翻归档无路可读。会话页补的就是这个。

会话页的几条规则：

- **每段都标原始轮次**（`## 第 1–12 轮`），所以每条结论都能用 `relay_archive` 核对
- **压缩失败的片段会写出来**，不静默省略——缺一段的页读起来像它覆盖了全部
- **没有压缩就不写页**。空页比没页更坏：它看起来像「处理过了，但什么也没有」
- **页首声明它描述的是会话当时**，不是代码现状
- 红笔在写盘前完成，与交接包同一路径

项目页多了一节 `## 会话页`，链接到同项目的每一会话页，当前这次排第一。
链接从**文件里的 `project:` 字段**反查，所以手删一页它就从列表消失。

`relay_wiki` 新增两个参数：

```
relay_wiki(project="...", section="未完成")   ← 只要一节，不是整页
relay_wiki(session="cindy:75ba7d5e")          ← 直接读会话页
relay_wiki(session="...", section="总览")      ← 两者可组合
```

找错节名时返回**现有节名列表**而不是空字符串：空结果读起来像「这页没说这件事」。

## 选段送入 Agent

除了整会话转接，还可以**只选一段**作为上下文：

| 来源 | 怎么选 | 适合什么 |
| --- | --- | --- |
| 转录文本 | 选中文字 → 浮出的「+ 加入上下文」 | 报错原文、命令、一句决策 |
| 导图分支 | 工具栏「选分支」后点节点（或 Alt+点击） | 一整条思路；导图是摘要结构 |

两者进入右下角的**选取篮**，可加一句说明、选目标，然后送出。

走的是与交接包**同一个** `inject` 通道（`POST /api/send-selection`），所以「怎么到达目标」
只有一个答案。区别在载荷：交接包是一个会话的完整故事，选区只是几段摘录，而且**第一行就
声明它不是完整包**，否则接手方会以为它就是全部而停止查找。

每条摘录都带**来源会话与轮次**；没有来源的会被丢弃而不是裸渲染——无法核查的摘录
正是本项目要避免的东西。送出后每个参与的会话都记一条台账（`tier` 为 `selection:*`），
所以「这个会话发过没有」仍然只有一个答案。送达失败不记台账。

## 归档

`~/.rakko-memo/archive/` 保存**完整**转录，与 wiki 的压缩包分开：

```
~/.rakko-memo/archive/
├── <harness>/<sessionId>.jsonl   ← 一行一个 turn，不截断、不筛选、不经 LLM
└── blobs/<sha256>.<ext>          ← 附件，按内容哈希去重
```

归档在注入**之前**写入：注入失败可以重试，源会话被 compact 或删除则不可恢复。

三种附件形态处理不同：

| 形态 | 做法 | 理由 |
| --- | --- | --- |
| `inline`（pi 图片） | 解出存 blob | 转录是唯一副本，删会话即删图 |
| `path+content`（Claude 文件） | 存内联快照 | 快照是当时所见；磁盘文件可能已改 |
| `path`（工具读过项目文件） | **只记路径和哈希，不复制** | 不写用户项目，且可能很大 |

体积上限是**软的**：转录 200 MB、blob 2 GB，超过只提醒，**从不自动删除**。
自动删档会让归档失去意义——用户未必知道哪些会话重要。

### 查看归档实际占用了多少

```bash
rakko-memo archive          # 人读
rakko-memo archive --json   # 脚本
```

报告每个会话的大小与轮数（最大的排前），以及**没有任何归档引用的附件**。

孤儿附件只能扫全部归档才找得出来：blob 是内容寻址的，同一张图可能被多个会话引用，
所以「没人引用」不是一个会话能回答的问题。实测两个真实会话：7193 轮、转录 9.8 MB、
附件 103 个 8.4 MB、0 孤儿。

**孤儿只报告，不删除**。一个孤儿意味着它的归档被手改过，删掉它就是删掉某个
现在没人看得见已经缺失的附件的唯一副本。

## 会话库视图

面板顶部的「会话库」回答「我有哪些会话」，而不是「现在在跑什么」。
数据源是 `/api/library`，它把 **store 里的活会话** 与 **只在归档里的孤儿会话** 合并：

- 源 Harness 已删除或 compact 掉的会话**也在列**，并标「源已不存在」——
  那正是归档存在的理由，从活会话列举会把最该保留的记录藏起来
- 每行列出层级与证据：归档多少轮、压缩几层（失效会标出）、wiki、转给谁
- 顶部的计数可直接点选筛选（已归档 / 源已不存在 / 已压缩 / 有 wiki / 已转接）

## 安装 MCP（否则 Agent 永远调不到这些工具）

```bash
rakko-memo install-mcp --dry-run   # 先看会改哪些文件
rakko-memo install-mcp             # 写入
```

**这是必须的一步，不是可选项。** 所有 `relay_*` 工具都只经 MCP 可达。没装的话，
工具存在而任何 Agent 都不知道——这个失败看起来和「工具坏了」一模一样，因为 Agent
只是从来没调用过。

已识别的配置位置：

| Agent | 文件 | server 表 |
| --- | --- | --- |
| Claude Code | `~/.claude.json`、`~/.claude/mcp.json` | `mcpServers` |
| OpenCode | `~/.config/opencode/opencode.json` | `mcp` |
| CodeBuddy | `~/.codebuddy/mcp.json` | `mcpServers` |
| Cursor | `~/.cursor/mcp.json` | `mcpServers` |

### 写错位置不会报错

三种 shape 并存（`mcpServers` / `mcp` / `mcp.servers`）。**写错位置会解析成功、被忽略、
且不报任何错**——这是能选到的最坏结果。

所以每个文件按**它自己已有的表**分类，写回它被读出来的同一个键路径。
没有可识别表时：

- 文件带 `$schema: https://opencode.ai/config.json` → 在 `mcp` 下新建（**这是文件自己声明的事实，不是猜**）
- 否则**拒绝并报告**，不改写

非有效 JSON 的文件一律不动。写入是原子的，因为半写的 Agent 配置比没装更糟。

安装是幂等的：第二次运行不会重写任何文件。命令用**绝对 node 路径**，
因为从 GUI 启动的 Agent 的 PATH 未必包含你安装本工具时用的那个 node。

## 发布会话与订阅

「B 从 A 拉」已经改成 **「A 发布，B 订阅」**。

| | B 勾选（旧） | A 发布（新） |
| --- | --- | --- |
| 谁决定 | B 想读什么 | **A 决定公开哪一条** |
| 权限方向 | B 能翻 A 的所有会话 | A 只交出它选择的那一个 |
| 关系生命周期 | B 的兴趣 | A 的任务存在期间 |

```bash
rakko-memo publish --key cindy:abc123 --note "UI 重构，可以接手"
rakko-memo published          # 本机任何 Agent 可读的会话
rakko-memo unpublish --key cindy:abc123
```

产物是**订阅源 + 镜像**：

```
~/.rakko-memo/published/
├── index.json                       ← B 只需读这一个文件
└── <harness>_<id>/
    ├── meta.json                    标题、发布者、轮数、源是否还在
    ├── digest.md                    给只能读文件的 Agent
    └── archive/<harness>/<id>.jsonl 镜像，随会话增长而追加
```

面板上也能发布：会话库里每行有「发布 / 取消发布」，顶部有「已发布」筛选。
发布前会二次确认，提示语里写明**本机任何 Agent 可读**且**已读的收不回来**。

MCP 侧（能调工具的 Agent）：

```
relay_subscribed_list()
relay_subscribed_read(key, since?, limit?)   ← 读后更新 cursor，下次续读
relay_publish(action, key?, note?)
```

三条必须知道的语义：

- **广播**：发布即本机任何 Agent 可读。没有「只给某个 B」的定向权限——那需要维护
  「谁能读什么」的状态，本机单人使用只增加出错面。UI/MCP 都明说「任何本机 Agent 可读」。
- **撤销不彻底**：`unpublish` 让之后的读者看不到，但已经读到内容的收不回。transcript
  保留在盘上——「已撤销」不等于「从未存在」。
- **源消失后镜像变唯一副本**：镜像循环**只轮询已发布**的会话（不是全部 574 个）。
  源被删或 compact 后标记 `sourceGone`，并明确告诉读者**不要指望回去查原文**。

**读不到 ≠ 不存在**：harness 抛异常（`database is locked`）只算本轮失败，下一轮重试；
只有源明确消失才标 `sourceGone`。把临时故障当成永久状态，会让活着的会话被永久停止镜像。

## 归一化模型

所有 manifest 产出同一套结构，这是系统其余部分唯一理解的语言：

```
Session { id, harness, engine, title, cwd, model,
          contextUsed, contextLimit, tokensTotal, cost, updatedAt }
Turn    { role, at, error, parts[] }
Part    { kind: user|assistant|reasoning|tool_call|tool_result|patch|meta,
          text, tool, input, error }
```

`engine` 用来区分宿主内部的子 Agent —— 比如 Cindy 用 `agent_kind` 区分 `cc` / `pi` / `codex`。

## 写一个 manifest

```jsonc
{
  "id": "myharness",
  "name": "My Harness",
  "storage": { "type": "sqlite", "path": "{home}/.myharness/*.db" },
  "sessions": {
    "sql": "SELECT id, title, cwd, updated_at FROM sessions",
    "map": { "id": "id", "title": "title", "cwd": "cwd", "updatedAt": "updated_at" }
  },
  "messages": {
    "sql": "SELECT role, content, created_at FROM messages WHERE session_id = :id",
    "rolePath": "role", "contentPath": "content", "atPath": "created_at"
  }
}
```

`storage.path` 支持占位符（`{home}` `{appData}` `{appDataLocal}` `{xdgData}`
`{xdgConfig}` `{programData}`）和单段 `*` 通配。

`messages` 的关键字段：

- `rolePath` / `contentPath` / `atPath` —— 点号路径，如 `message.usage.input_tokens`
- `roleMap` —— 把 harness 的角色名映射到标准角色
- `envelope` —— 内容是 JSON 信封而非纯文本时，声明如何解包（见下）
- `groupBy` —— 一个逻辑回合跨多行时，指定合并键（OpenCode 的 `part` 表用）
- `errorPath` —— harness 自己记录的错误字段，状态机靠它判断"中断"
- `keepMeta` —— 是否保留 `meta` 回合（默认丢弃）

JSONL 型用 `sessions.scan` 声明如何从转录文件本身推导会话元数据
（很多 JSONL 存储没有独立索引）。

### 内容信封

不同 harness 的 content 字段形态差异很大，`src/schema.js` 的 `partsFromContent`
统一处理字符串与 block 数组；三种特殊信封由 `src/manifest.js` 处理：

- `cindy` —— `{kind:'thinking'}` / `{toolUseId,toolName,input}` 混合纯字符串
- `opencode` —— `{type:'text'|'reasoning'|'tool'|'patch'|'step-*'}`，
  其中 `step-start` / `step-finish` 是噪声，直接丢弃
- `openai` —— `{role, content[]}`，CodeBuddy 把整个信封存成 JSON 字符串

## 状态机

`src/status.js` 判断一个会话是否值得转接：

| 状态 | 判据 |
| --- | --- |
| `quota_dead` | 错误字段匹配 429 / quota / billing / 余额不足 |
| `near_full` | `contextUsed / contextLimit ≥ 85%` |
| `stalled` | harness 报了 abort，或最后一条 tool_result 是失败 |
| `running` | manifest 的 `signals.running`（Cindy 的 `active_turn_pid`） |
| `active` | 最近 5 分钟有更新 |
| `idle` | 其余 |

**一个刻意的取舍**：状态机只看三处 —— 标记为 error 的 part、harness 自己的
错误字段、以及**很短的**（< 200 字符）成功 tool_result 状态行。它**不**扫描
完整的工具输出。原因：Agent 读一个提到 "aborted" 的文件就会让整个会话被误判为
中断 —— 这个 bug 在开发中真实出现过，而它的输出里恰好包含 bug 自己的源码。

代价是：如果 harness 把中断信息塞进一段长的成功 tool_result 里，就检测不到。
Claude Code 的 `[Request interrupted by user]` 目前就落在这一档。已知盲区，
等真正需要时再按 harness 单独处理。

## 本机实测状态

```
OK  cindy      Cindy（SQLite，含 cc/pi/codex 三种 engine，有上下文占用）
OK  opencode   OpenCode（SQLite，session/message/part）
OK  claude     Claude Code（JSONL）
OK  pi         Pi（JSONL）
```

未接入：

- **CodeBuddy** —— 会话在 `Partitions/genie-webview/` 的 Chromium WebStorage
  blob 里，需逆向；且 `buddycn.cmd` 只是 VSCode 启动器，没有 headless agent
  入口，无法程序化注入。
- **Codex** —— `~/.codex/state_5.sqlite` 的 `threads` 表已就绪，但本机还没有
  任何会话，manifest 未验证。

## HTTP API

| 端点 | 说明 |
| --- | --- |
| `GET /api/health` | 各 Harness 可读状态 + 摘要器是否可用 |
| `GET /api/sessions` | 全部会话 + 状态（读转录尾部以供状态机判断） |
| `GET /api/session?key=<harness>:<id>` | 单个会话完整转录 |
| `GET /api/refresh` | 立即重扫 |
| `POST /api/handoff?key=…&target=…` | 生成交接包并注入 |

## 目录

```
manifests/   每个 Harness 一个 JSON
apps/desktop/
  main.js       Electron 主进程（托盘 + 热键 + 复用现有 server）
  preload.cjs   contextBridge，只暴露 6 个方法
  hotkey.js     热键解析（纯函数，可单测）
  icon.png      托盘图标
src/
  schema.js     归一化模型 + 内容解析
  manifest.js   manifest 解释器（sqlite / jsonl）
  glob.js       路径占位符与通配
  status.js     状态机
  store.js      只读镜像与缓存
  config.js     relay.config.json 加载与合并
  packet.js     交接包生成（LLM 摘要 + 确定性兜底）
  session-view.js  会话在归档 / 压缩 / wiki / 转接各层的只读状态
  session-page.js  会话页：把压缩结果渲染成可读的 Markdown
  selection.js  选段：把勾选的文本/分支组装成上下文块
  archive-stats.js  归档统计：每个会话占多少、哪些附件是孤儿
  publish.js    发布会话：订阅源、镜像、cursor
  mirror.js     镜像循环：只轮询已发布的会话
  mcp-install.js 把 MCP server 注册进各 Agent 配置（多 shape 识别）
  summarizer.js 摘要 provider 链（多 provider 故障转移）
  inject.js     三档注入器
  server.js     HTTP API + 静态面板
ui/          面板（无框架，原生 DOM）
bin/         CLI
test/        单元 + 针对本机真实数据的集成测试
```

## 路线

- [x] manifest 解释器 + 只读面板
- [x] 交接包生成（LLM 摘要 + 确定性兜底）
- [x] 注入器三档
- [x] Electron 壳：托盘常驻 + 全局热键 Ctrl+Alt+J
- [x] 交接包累积成项目级 Wiki，让后一个会话能读到前一个的结论
- [x] 跨会话聚合为项目简报（`src/aggregate.js`）与分层压缩（`src/compress.js`）
- [x] 批量转接界面与转接台账（`src/transfers.js`）
- [x] 全量归档（`src/archive.js`）与按需查询（`relay_search` / `relay_archive`）
- [x] 会话对象视图：一个会话到哪一层了（`src/session-view.js`）
- [x] 原文优先读归档（面板与 B 读到同一份）
- [x] 两层 wiki：会话页 + 项目页各自存在（`src/session-page.js`）
- [x] `relay_wiki(section)` 与按会话读取
- [x] 选段送入 Agent：文本片段 + 导图分支（`src/selection.js`）
- [x] 会话库视图：活会话 + 归档孤儿会话（`/api/library`）
- [x] 归档统计与孤儿检测（`rakko-memo archive`）
- [x] 归档改为追加式写入（`src/archive.js`）
- [x] A 发布 / B 订阅（`src/publish.js` + `src/mirror.js`）
- [x] `install-mcp`：把 MCP 装进各 Agent 配置（自动识别三种 shape）
- [x] 面板上的发布状态（第 4 步）
- [ ] 填 `relay.config.json` 的 key 后验证 LLM 摘要质量
- [ ] B 档 CLI 注入实测（需你提供 claude / codex 可执行文件路径）
- [ ] Codex manifest（等本机产生会话后验证）

## 改名与迁移

> **状态：一次性工具，保留给尚未迁移的安装。** 本机（CHENG）已于 2026-12 前完成，
> `~/.sessionbus` 不再存在。**日常开发不需要跑它，也不需要读它**——它和记忆树、
> 迁移注入都无关。

本项目原名 `sessionbus`，现名 `rakko-memo`。已有安装需要迁移数据目录：

```bash
node scripts/migrate-to-rakko-memo.js --dry-run   # 先看会做什么
node scripts/migrate-to-rakko-memo.js             # 执行
```

脚本做的事：

1. `~/.sessionbus` → `~/.rakko-memo`（**复制 → 逐文件校验哈希 → 才删除源目录**）
2. 把已配置的 MCP 里 `sessionbus` 服务名改为 `rakko-memo`
3. 目标目录非空时**拒绝合并**：两个归档混在一起后无法分辨哪段历史来自哪边

不改也能用：代码会优先读 `~/.rakko-memo`，没有则读 `~/.sessionbus`；
`SESSIONBUS_*` 环境变量与 `sessionbus` 命令都仍然被识别。
