# dsh-memory

给 [dsh（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 会话做的**长期记忆层**：
每轮对话自动召回相关记忆注入上下文，轮末把值得记的事提炼进本地记忆库，冷热分层调度，并按工作区
隔离。所有数据都在你自己的 `data/` 目录里，不上传、不外发。

写入管线拼装自三家，冷热升降级与工作区隔离是自研的确定性调度：

- [mem0](https://github.com/mem0ai/mem0) —— 提取 → 事件决策（ADD/UPDATE/DELETE/NONE）→ 确定性执行
- [NAMS](https://github.com/Reezxy/Neural-AI-Memory-system) —— 权重闭环：重要度 × 新鲜度 × 命中强化
- [Letta](https://github.com/letta-ai/letta) —— 限额热层：一小块常驻系统提示的"置顶记忆"

## 它能做什么

- **自动召回**：按用户这句话检索相关记忆，作为 `[memory recall]` 块注入本轮
- **自动写入**：轮末从对话里提炼事实（粗粒度主题卡优先，宁少勿滥），两步 LLM 决策后落库
- **dream 离线整理**（v1.0.0）：维护期批量合并/拆分杂卡——LLM 只出提案，运行时校验后确定性执行，失败整批回滚
- **写入三道闸**（v1.0.0）：密钥扫描（凭据特征拒写）、字符预算（超限重压缩/截断）、注入副本新鲜度标注（"N天前" + 时点告诫）
- **两级存储**：hot（常驻系统提示，有字符预算）/ cold（归档，`/memory cold` 可翻）
- **混合检索**：余弦语义（bge-m3）+ BM25 字面（中文二元组，零分词依赖），RRF 融合
- **工作区隔离**：个人偏好处处可见，项目进展只在对应目录的会话里出现
- **IM 群聊**：QQ/微信桥的群聊按静默窗口攒批提炼，群友身份与本人事实分开记
- **Web 设置页**：「设置 → 记忆」里管模型路由、阈值、导出

## 环境要求

| 项 | 要求 |
|---|---|
| dsh | 能在 `profiles/plugins/` 下挂载本地插件（含 `agent/pre-step`、`systemPrompt.context` 等钩子） |
| [dsh-api-stable](https://github.com/PokaNeko/dsh-api-stable) | **必需**，v1。本插件从它取配置读取与版本门面，必须放在**同级目录** |
| Node.js | ≥ 22（ESM + `node:test`） |
| ollama | 本地 embedding 模型 `bge-m3`（**嵌入模型不可随路由切换——一换就等于换了整个向量库**） |
| 对话模型 | 本地 `qwen3:4b` 起步，或云端任意 OpenAI 兼容端点（DeepSeek / 通义 / GLM 等） |

## 安装

目录布局必须是同级，因为 `index.js` 用 `../dsh-api-stable` 相对导入：

```
~/.dsh/profiles/plugins/
├── dsh-api-stable/     # 依赖：版本化稳定门面（v1）
│   └── lib/index.js
└── dsh-memory/         # 本插件
    ├── index.js
    └── ...
```

```bash
cd ~/.dsh/profiles/plugins
git clone https://github.com/PokaNeko/dsh-api-stable.git
git clone https://github.com/PokaNeko/dsh-memory.git
```

然后在对应 profile 的 `cordis.patch.yml` 里挂上插件（相对 specifier 按 profile 目录解析，
即 `profiles/<profile>/../plugins/`，跨平台通用）：

```yaml
- insert:
    - id: dsh-memory
      name: '../plugins/dsh-memory/index.js'
      config:
        backend: local
        chatModel: qwen3:4b
        embedModel: bge-m3
```

重启 dsh。首次启动会在插件目录下生成 `data/`（含 `cards.json`、`debug.log`）。

> `data/` 已经在 `.gitignore` 里，别把它提交——那是你自己的对话记忆。

## 配置

全量字段在「设置 → 记忆」里（悬停有说明），也可直接写在上面的 `config:` 段。常用：

| 字段 | 默认 | 说明 |
|---|---|---|
| `backend` | `local` | `local`=插件内一体化引擎（主力）；`python`=转调本机 HTTP 服务（备用，本仓库不含服务端） |
| `ollamaBaseUrl` | `http://127.0.0.1:11434/v1` | ollama 的 OpenAI 兼容端点 |
| `chatModel` | `qwen3:4b` | 提取/决策用的对话模型（local 路由） |
| `embedModel` | `bge-m3` | 嵌入模型，**固定本地** |
| `chatRoute` | `local` | `local` / `openai`（任意兼容端点）/ `dsh`（借宿主「设置 → 模型」里的云端账号） |
| `dshFallbackModels` | `[]` | dsh 路由备选模型（v1.2.0，**仅 `chatRoute=dsh` 生效**）：主模型失败时按序轮换、首个成功即停。条目 `{"provider":"路由名","model":"模型id"}` 静态指定，或 `{"provider":"auto"}` 动态展开为当前可用云端模型（逐 provider 容错，坏 provider 只跳过自己）。整条链有总时长预算 = 2 × 单次调用超时（插件内单次 180 s，即最坏 360 s），用尽即报错（文案带未尝试的候选数），不会无限轮换。例：`[{"provider":"auto"}]` |
| `localRuntimes` | `[]` | 本地 OpenAI 兼容运行时目录（JSON），供模型下拉列表用；`apiKey` 字段可选 |
| `recallTopK` | `3` | 单轮注入条数上限 |
| `recallMinRelevance` | `0.35` | 余弦放行线 |
| `bm25MinRelevance` | `0.3` | 字面路放行线（两路各救各的盲区） |
| `wRelevance` / `wImportance` / `wFreshness` | `0.5/0.3/0.2` | 排序三权重，建议合计 ≈1 |
| `autoRemember` | `true` | 轮末自动提炼写入 |
| `rememberThrottleSeconds` | `45` | 桌面会话两次写入的最小间隔 |
| `imSelfNames` | `''` | **你在 IM 里的昵称**（逗号分隔，如 `小明,阿鱼`）。群聊里这些名字视为"用户本人"，其余按群友记；留空 = 默认按 `PokaNeko` 识别 |
| `imRememberMode` | `group` | IM 写入模式：`off` / `pinned-only`（只记显式 remember）/ `group`（攒批提炼） |
| `secretScan` | `true` | 写入面密钥扫描：提取产物命中凭据特征（云 AK/SK、GitHub PAT、私钥头等）整条拒写 |
| `writeBudget` | `true` | 写入预算：单卡超 1200 字打回 LLM 重压缩一次，仍超安全截断 |
| `dreamManifest` / `dreamDryRun` | `true` / `true` | dream 离线整理；干跑模式只出提案不执行，验收提案质量后关掉才真正自动合并 |
| `dirtyGate` / `dirtyThreshold` | `true` / `20` | 脏度门控：库没有新写入时维护期跳过 LLM 步，不烧 token |
| `noopSkip` | `false` | 提取节奏：连续零产出时跳过提取（连跳上限 3 轮、窗口满即恢复）；默认关 |
| `hotTenureDays` / `hotTenureReview` | `7` / `true` | 淘汰加速（v1.1.0）：hot 层任期制——成员闲置超 `hotTenureDays` 天让出席位，闲置老卡不得直升 hot（防震荡）；`hotTenureReview` 开启时维护期让 LLM 对到期卡三选一 keep（重置任期）/ demote（降 warm）/ archive（归档），受脏度门控 |
| `halfLifeBoostMax` / `importanceDecay` | `30` / `0.05` | 命中延寿 + 回落（v1.1.0）：召回命中不再涨 importance，改为有效半衰期 +1 天（封顶 `halfLifeBoostMax`）；闲置超一个半衰期的卡 importance 每轮回落 `importanceDecay`，下限为写入初值 |
| `wsIsolation` | `true` | 工作区记忆分离 |
| `exportDir` | `''` | 记忆快照导出目录，留空 = 不导出 |
| `debug` | `false` | `data/debug.log` 里记写入/维护明细（召回结论始终记录） |
| `debugLogMaxBytes` | `5242880` | `debug.log` 大小上限（v1.3.0，字节）：超限整份改名成 `debug.log.1`（只留一份旧日志）后继续写，堵住无上限增长；每 200 次追加抽样检查一次大小 |
| `backupKeep` | `5` | `data/backup` 里 `auto-*` 自动备份保留份数（v1.3.0）；**手动备份（文件名不带 `auto-` 前缀）永不自动删** |

> `imSelfNames` 是给 QQ/微信桥用的。群聊里 `user` 消息带 `[名字 (ID)]` 身份前缀，插件靠它区分
> "你"和"群友"。留空默认按 `PokaNeko` 识别；昵称不同就填上，否则你自己在群里的发言会被当成群友事实。

## 工作方式

### 召回

`agent/pre-step` 每轮触发一次：查询 = 最后一条用户文本 → 余弦（bge-m3）+ BM25 → RRF 融合
（K=60）→ `综合分 = wRelevance×融合 + wImportance×有效重要度 + wFreshness×新鲜度` → 取 topK。

放行双保险：余弦 ≥ `recallMinRelevance` **或** BM25 ≥ `bm25MinRelevance`。

防重复三件套：24h 跨轮注入冷却（消息含"记得/记忆/remember"时放行）+ `[memory recall]` 围栏与
查重 + 已注入卡排序降权（×0.6，冷却结束后 24h 线性恢复）。

命中延寿（v1.1.0）：被召回的卡**不涨 importance**（单向只涨会让全员顶格、排序分失去区分度），
改为 `halfLifeBoost +1`——有效半衰期 = `halfLifeDays + boost`，封顶 `halfLifeBoostMax`。
"被反复提起的记忆才配长寿"，且封顶保证没有永久豁免；commitment 与 fact 一视同仁，活多久由行为决定。

### 写入

`agent/turn-stopping` 触发。桌面用**游标增量**（只喂上次之后的新消息），IM 攒批。
两步 LLM：① 提炼事实（带分类、重要度、是否跨工作区通用）② 逐条对照相似旧卡决策
ADD / UPDATE / DELETE / NONE；执行是纯代码，可审计、可回放。

三条硬规矩：**只信原文**（压缩摘要、`<system-reminder>`、自家召回块不进提取）、
**时间写绝对日期**（禁"昨天/下周"）、**游标增量**（锚点失效则回退尾部窗口，宁重喂不漏喂）。

兜底：NONE 误判时相似度全低于 `noneAddThreshold` 强制 ADD；查重 = 人称归一字符串比对 +
余弦 0.92；LLM 失败进重试队列（最多 5 次 / 48h）。

### 工作区分离

卡片带 `ws` 标签，取值是会话 cwd 的**末级目录名**（如 `notes`、`project-a`；`*` = 跨区通用），
与 `scope`（`global` 桌面 / `im` 群聊）正交。提取时让 LLM 顺手判 `general` true/false
（缺省 true：宁误通用不误隔离；偏好与约定强制通用）。热层按工作区**分组装配**，各区各享预算。

> 升级后存量卡默认全部归 `*`（处处可见）。想让老卡归到具体工作区，参考 `scripts/ws-map.example.json`：
> 复制成 `scripts/ws-map.json` 填卡片 id，重启时一次性打标（或宿主停机时手动跑 `scripts/ws-migrate.mjs`）。

### IM 会话

双闸判定：cwd 不含 `profiles` **且**用户消息带 `[名字 (ID)]` 前缀。群聊卡进 `im` 域
（桌面召回/热块只查 `global`，IM 会话两者都查）。攒批：静默 5 分钟或满 20 条触发一次。

## `/memory` 命令

```
/memory                    状态（后端/统计/hot 块）
/memory list               卡片清单
/memory recall <q>         检索 top5
/memory remember <内容>     显式记住（重要度 ≥0.8）
/memory forget <词|id>      软删入归档
/memory maintenance        手动维护（衰减/合并/清理/备份）
/memory merge [--apply]    dream 整理提案（默认干跑只看提案；--apply 才执行）
/memory cold <q>           翻归档
/memory export             导出快照
```

## 数据与隐私

| 文件 | 内容 |
|---|---|
| `data/cards.json` | 记忆卡本体（纯文本真源，v1.4.0 起默认 `vectorStore: inline` 时含向量；sidecar 模式下只剩原文与元数据，≈0.70 MB/千卡）。原子写：tmp + rename；自动轮换备份 ×5，24h 节流 |
| `data/vectors.bin` + `data/vectors.idx.json` | sidecar 模式的派生向量（Float32 定长行 + id→行号索引，含 sha256 指纹）。不进备份——换 embedding 模型用 `node scripts/rebuild-vectors.mjs --all` 全量重建 |
| `data/cold/archive.md` | 软删 / 降冷 / 过期 / 合并落败者的人可读归档 |
| `data/debug.log` | 召回结论（`debug:true` 时加写入与维护明细） |
| `data/workspaces.json` | 同名工作区目录的去歧义注册表 |
| `data/retry-queue.json` | 写入失败待重放的对话窗 |

全部在本机。插件本身**没有任何联网上报**；唯一的网络请求是你在配置里指定的模型端点
（本地 ollama，或你自己填的云端 API）。

> 仓库里不含任何真实凭据。云端 API Key 通过「设置 → 记忆」的输入框写进**你自己的** profile
> 配置（`cordis.patch.yml`），那个文件不要提交、不要贴进 issue。

## 测试

```bash
# 核心五套：先注册宿主包解析桩（不需要装 dsh / ollama），再跑对应套件
node --import ./test/apply-stub/register.mjs test/smoke.test.mjs              # 89 项：召回/写入/分层/GC/导出/工作区/IM/淘汰加速/备选轮换/增长点封顶/hot 渲染排序/后端桥等核心机制（假向量 + 假 LLM）
node --import ./test/apply-stub/register.mjs test/injection-surface.test.mjs  # 25 项：注入面净化守卫（{{ 打断 / 不可信边界 / 真源不被污染 / 接线）
node --import ./test/apply-stub/register.mjs test/write-semantics.test.mjs    # 12 项：写入语义守卫（落盘判据 / 嵌入齐备 / 重试幂等 / 安全截断）
node --import ./test/apply-stub/register.mjs test/write-boundary.test.mjs     # 17 项：写入面边界 + 查询面声明（含端到端提示词接线、$ 替换模式守卫与 imSelfNames 切换）
node --import ./test/apply-stub/register.mjs test/dream.test.mjs              # 32 项：dream 组守卫（密钥闸 / 预算 / 词表 / 清单协议 / 快照回滚 / 脏度门控 / 提取节奏 / touched 登记补丁）
node test/client-smoke.test.mjs        # 9 项：设置页渲染与模型列表逻辑（需 React 环境）
node test/apply-stub/run.mjs           # apply() 链路：桩宿主 + 桩 schemastery，验证注册与钩子不炸
node test/live-smoke.mjs               # 端到端（需要真 ollama + bge-m3）
```

核心五套既不需要 ollama，也不需要装 dsh —— 它们**不经过入口 `index.js`**（不经 `../dsh-api-stable` 导入；
桩加载器 `register.mjs` 只把 `schemastery` 与 `dsh-llm/message` 换成本地桩），公开仓根目录即可直接跑。
只有 `test/apply-stub/run.mjs`（apply 链路，走真实入口）需要同级 `dsh-api-stable` 与宿主 `node_modules` 在位；
`live-smoke.mjs` 才会真的调模型。

> 工程侧文档（不变量、施工清单、基线读数）在 [`docs/`](docs/README.md)。要改注入路径或存储层
> 之前，先读 [注入面契约](docs/注入面契约.md) 的 I1–I7。

## 已知边界

- 冷却与降权是**会话级内存态**，宿主重启清零（重启后同一张卡可能再注入一次）。
- 跨表述查重靠字符串归一：实测真重复对向量相似度只有 0.75~0.80，而"喜欢×讨厌"这类反例对可达
  0.85——余弦分不清真假重复，只能靠文本归一兜底。
- `python` 后端缺 diag 出参、export、list 与已注入降权，仅作备用。
- 群聊目前按单桶 `im` 域，per-group 细分还在观察（`im-group` 埋点已就位）。
- 4B 级本地模型的提取质量明显不如云端；写入频繁的话建议 `chatRoute: dsh` 借一个 flash 级云端模型。
- 注入面（v0.7.0 已加固）：hot 块出口会打断 `{{…}}`（宿主模板对完整组一律抛错，否则该会话每轮
  失败），召回块会带 `<untrusted-memory>` 边界与声明。守卫见 `test/injection-surface.test.mjs`；
  残留风险与取舍写在 [契约 §7](docs/注入面契约.md)。

## 版本史

| 版本 | 要点 |
|---|---|
| v1.4.0 | **真源与派生分离（B 组）**：embedding 向量出库到 `vectors.bin`（Float32 定长行）+ `vectors.idx.json`（id→行号 + sha256 指纹），`cards.json` 从 16.8 MB 瘦身到 **0.6 MB**（-97%）。新增 `vectorStore` 配置（默认 `inline` 零行为变化）；sidecar 下 load 自动双格式识别、save 三段落盘（bin → idx → cards.json），读侧一致性校验（行结构/尺寸/**指纹**）任一失败整库拒绝（方向=待重建 + 警告），绝不读错位向量。新增迁移脚本（备份/校验/自动回滚/幂等/--dry-run）与重建脚本（换 embedding 模型 `--all` 全量重算）。真库迁移 819 卡 0 半残、48h 观察 819→897 卡零异常、auto 备份单份 15~18 MB → 0.6 MB。新增守卫测试 28 项（truth-derived 12 + migrate-sidecar 14 + 备份断言 2），七套 203 全绿。修 vectorStore 声明 `z.enum` 在宿主 schemastery 桥加载即炸的问题（改 `z.string`，白名单校验在 `pickVectorStore`） |
| v1.3.1 | hot 块渲染修「高分卡被截」：装填顺序从 hot 成员的重要度序改成**调度分**（`importance × freshness × 命中系数`）降序，同分退回重要度与入参顺序；装填从「装不下就 break」改成 **first-fit**（超长卡只跳过它自己，不再连带挡掉后面的短卡）。观测新增 `oversize`（单张超预算的卡数）；单卡算分抛错/NaN 回落 0 不拦渲染。真库模拟（30 张 hot、正文 4,088 字符、预算 3,500）：注入 19 → 20，被截 11 → 10；预算抬到 4,100 则 0 截断。新增 4 项守卫测试 |
| v1.3.0 | 无上限增长点封顶：`debug.log` 按 `debugLogMaxBytes`（默认 5 MB）轮转成 `debug.log.1`（只留一份旧日志，每 200 次追加抽样检查，`lib/debuglog.js`）；`data/backup` 的 `auto-*` 备份按 `backupKeep`（默认 5）保留，**手动备份永不自动删**（`lib/store.js` 里 `auto-` 前缀是硬边界）；新增 hot 预算观测日志（步骤 5，只观测不改行为）：每轮渲染记「候选 / 注入 / 截断 / 被截最高调度分 / 用量」。新增 12 项守卫测试（轮转 5 + 备份保留 3 + 观测 3 + copyFile 失败不删 1） |
| v1.2.0 | dsh 路由备选轮换：`dshFallbackModels` 配置（静态条目 / `{"provider":"auto"}` 动态展开当前可用云端模型）——主模型失败（no adapter / 连不上 / 超时）按序轮换、首个成功即停，外部主动取消不轮换；主路由未配时跳过主模型走备选（忘换模型的兜底）。`parseFallbackModels` 宽松解析（坏条目跳过、坏 JSON 不伤主路由），切换过程走 debug 日志。 |
| v1.1.1 | 校验误报修复：expire / tenure / 合并三处维护路径软删卡时未登记 `touched`，合法改动被 dream 校验判"计划外"整批回滚（生产实证：11-28 至 12-01 间同一张卡反复回滚）。修复：改动入 store 即登记 touched（`lib/gc.js` + `lib/maintenance.js`），补 3 项回归测试；核心五套 144 项全绿。 |
| v1.1.0 | 淘汰加速（MemOS + MemoryBank 对照）：**commitment 一视同仁**——不再按类别豁免半衰期，`commitmentHalfLifeDays` 废弃，提取提示词收紧 commitment 仅限"助手尚未完成的承诺/待办"（用户决定/批准一律 fact）；**hot 任期制**（MemOS）——成员闲置超 `hotTenureDays` 让出席位，闲置老卡不得直升 hot，防"出局后下轮又高分直升"的震荡；**任期复核**——`hotTenureReview` 开启时维护期 LLM 对到期卡三选一 keep/demote/archive，受脏度门控；**S+1 命中延寿**（MemoryBank）——reinforce 不再涨 importance，改 `halfLifeBoost +1` 封顶 `halfLifeBoostMax`，`reinforceDelta` 废弃；**importance 回落**——闲置超一个半衰期的卡每轮降 `importanceDecay`，下限 `initialImportance`（旧卡回填 min(当前, 0.7)）。`smoke` 49→58 项、`injection-surface` 24→25 项，全量 148 项 |
| v1.0.0 | dream 组（qwen-code 借鉴，十件）：写入面密钥扫描（11 条凭据特征，命中整条拒写）；写入预算（单卡 1200 字超限打回重压缩、仍超安全截断；召回块 2000 字按名次裁）；新鲜度人话注入（"N天前" + 时点告诫，只改注入副本）；提取词表对齐库内高频词；dream 离线整理（批量 dedupe/split 清单协议：LLM 只提案、运行时校验违规整单作废、先归档后生效、`/memory merge [--apply]`）；快照事后校验（按库实际状态 diff，计划外改动整批回滚）；执行预算（≤2 次提案调用 + 90s 超时）；脏度门控（无新写入维护期跳过 LLM 步）；提取 noop 节奏（默认关）。新增 `lib/dream.js` 与 27 项守卫测试；补全 v0.6.1 `imSelfNames`（实现 `setSelfNames`：群聊身份段 / 决策人称换算 / 别名归一随配置切换，缺省保持 PokaNeko——修复仓库 index.js 自 v0.6.1 起的悬空导入）；移除实机临时诊断包装；测试入口统一 `register.mjs` 桩注册 |
| v0.9.0 | 写入面与查询面边界（A6/A7）：提取（桌面/群聊）与决策提示词的对话素材统一包 `<untrusted-dialog>` + 「数据非指令」声明，调优标准零改动；修 `String.replace` 字符串形式的 **$ 替换模式展开**漏洞（群友可借此把提示词前文复制进素材），三处改函数形式；`/memory recall / list / cold / forget` 四处加一行声明并清孤立代理；状态面板热块改用与系统提示同一套边界 |
| v0.8.0 | 写入语义（C 组）：`save()` 落盘后校验字节数 + 读回尾部（失败即抛，交重试队列，不再「rename 完就当成功」）；嵌入返回不齐备时整批不写，杜绝「没有向量的半残卡」；`/memory` 状态新增三项告警（写入失败次数 / 重试队列深度 / 缺向量卡数）。另修 A3：`/memory forget` 回显改用不劈代理对的安全截断 |
| v0.7.0 | 注入面加固（A 组）：hot 块出口 `{{` 打断 + 孤立代理清理（宿主模板对完整 `{{x}}` 组抛错，命中即会话永久失败）；召回块加 `<untrusted-memory>` 边界与声明句，载荷内伪造的边界标记（含全角/零宽/实体变体）先被打断；新增 `lib/prompt-safety.js` 与 24 项守卫测试；hot 块同时套不可信边界 |
| v0.6.1 | 开源整理：IM 本人昵称由硬编码改为 `imSelfNames` 配置项；补齐 `apply-stub` 测试（桩 schemastery + 桩宿主 `inject`）；新增 `ws-map` 示例与本 README |
| v0.6.0 | 工作区分离：`ws` 标签 + LLM 判 general + 召回/热块分区过滤 + 热层分组装配 + 存量卡一次性归类 |
| v0.5.0 | 跨轮冷却 + 逃生门 / 围栏 + 查重 / 提取只信原文 / 游标增量 / 热块硬预算 / 绝对日期 / 已注入降权 |
| v0.4.9 | 混合检索（余弦 + BM25，RRF 融合、双保险放行）；时间线 `validFrom/validTo`；UPDATE 非破坏归档 |
| v0.4.8 | 召回公平性：强化下放、trivia 席位 + 有效重要度、三权重进配置 |
| v0.4.7 | 即时欲望记 trivia 卡（重要度 0.3，7 天过期） |
| v0.4.6 | 粗粒度主题卡提取标准、召回日志落盘 |
| v0.3 ~ v0.4.5 | scope 隔离 / 自动合并 / GC / 重试队列 / 导出 / 设置页 / 模型三档路由 |

## 许可

[MIT](./LICENSE) © 2026 Poka