# dsh-memory 工程文档

面向维护者（人类 + Agent）的工程侧文档。**功能怎么用**看仓库根 `README.md`；**为什么这样改、改动不能破坏什么**看这里。

## 文档

| 文件 | 回答什么问题 | 什么时候读 |
|---|---|---|
| [注入面契约.md](注入面契约.md) | 什么文本允许进入 prompt？净化在哪一层做？哪些不变量一旦破了就是线上事故？ | 任何要碰注入路径、卡内容渲染、截断、日志回显的改动 |
| [施工清单-20261112-注入面与真源.md](施工清单-20261112-注入面与真源.md) | 现在有哪些已知缺陷/债？分批怎么改？每批的验收与回滚是什么？ | 排期、动手前、验收前 |
| [验收清单-v0.8.0.md](验收清单-v0.8.0.md) | 重启宿主后逐项验什么？异常怎么回滚？ | **每次改完入口代码、重启宿主后** |

三份文件的关系：**契约定义「不许破坏什么」，清单定义「要改什么」，验收清单定义「怎么确认真的改好了」**。清单里的每一项都必须指回契约的某条不变量；指不回去的改动默认不做。

## 现状基线（2026-12-04 实测 · sidecar 模式，48h 观察期通过）

B 组（真源与派生分离）落地后的读数。上一代（inline 时代）基线保留在下节，便于复盘对比。

| 项 | 读数 | 测法 |
|---|---|---|
| 版本 | 发布仓 `1.4.0` | `package.json` |
| 测试 | 七套 **203 项全绿**：smoke 91 / injection-surface 25 / write-semantics 12 / write-boundary 17 / dream 32 / truth-derived 12 / migrate-sidecar 14 | 跑法同下节 |
| 卡片数 | 897 张（12-02 迁移 819 → 两天 +78） | `data/cards.json` |
| cards.json | **629,648 B ≈ 0.6 MB**（纯文本真源，无 embedding 键） | 文件字节数 |
| vectors.bin | **3,674,112 B**（=897 行 × 1024 维 × 4 B） | 文件字节数 |
| vectors.idx.json | 22,394 B（897 条 + sha256 前 16 hex 指纹） | 文件字节数 |
| auto 备份单份 | **0.6 MB 级**（inline 时代为 15~18 MB 级） | `data/backup/auto-*` |
| 写入落盘 | sidecar：bin → idx → cards.json 三段（idx 是提交点）；inline 路径保持整库 stringify 不变 | `lib/store.js#save / saveSidecar` |
| 检索 | 召回候选=语义12+字面12，最高相关度 0.62~0.68 | `debug.log` 召回行 |

## 上一代基线（2026-12-01 实测 · inline 时代）

测量命令与读数都记在这里，便于下批复盘对比。

| 项 | 读数 | 测法 |
|---|---|---|
| 版本 | 发布仓 `1.3.0`（v1.0.0 = dream 离线整理，v1.1.0 = 淘汰加速，v1.1.1 = 校验误报修复，v1.2.0 = dsh 路由备选模型轮换，v1.3.0 = 无上限增长点封顶）；运行副本同为 `1.3.0` | 各自 `package.json` |
| 代码量 | `index.js` 66,466 B（1,202 行）／ `client.js` 37,459 B（751 行）／ `lib/` 18 个模块合计 3,931 行 | `Get-ChildItem` + 行数统计 |
| 测试 | 核心五套 **171 项全绿**：smoke 85 / injection-surface 25 / write-semantics 12 / write-boundary 17 / dream 32；另 client-smoke 9 项（需 React 环境）。核心五套**不经过入口 `index.js`**（不经 `../dsh-api-stable` 导入；`register.mjs` 桩加载器只换 `schemastery` 与 `dsh-llm/message` 两个宿主包），**公开仓根目录即可直接跑**；只有 `test/apply-stub/run.mjs`（apply 链路，走真实入口）需要同级 `dsh-api-stable` 与宿主 `node_modules` 在位 | `node --import ./test/apply-stub/register.mjs test/<套名>.test.mjs`（**直接跑文件**；`node --test` 在受限沙箱里 spawn 会 EPERM） |
| 卡片数 | 741 张 | `data/cards.json` → `cards.length` |
| 增速 | 约 **18 张/天**（41 天 741 张） | 按 `createdAt` 分组 |
| cards.json | **16.05 MiB**（16,825,323 B） | 文件字节数 |
| 卡片正文合计 | **72,639 字符**（UTF-8 163,452 B ≈ 160 KiB） | `Σ content.length` / `Σ Buffer.byteLength(content)` |
| 单卡 embedding | 1024 维，存于卡片内 | `cards[0].embedding.length` |
| 文件体积构成 | **约 99.0% 是 embedding**（正文只占 0.97%：163,452 B ÷ 16,825,323 B） | 文件字节数 vs `Σ Buffer.byteLength(content)` |
| `data/` 总量 | **106.1 MiB**，其中 `backup/` 86.5 MiB（5 份 `auto-*` 74.6 MiB + 11 份手动 11.9 MiB） | 目录递归求和 |
| 写入落盘 | 每次整库 `JSON.stringify(…, null, 2)` + `tmp → rename` | `lib/store.js#save` |
| `save()` 调用点 | `engine.js` 87/250、`ingest.js` 483、`maintenance.js` 118/276；维护期另有回滚锚点与提交点（`engine.js` 289/314/354/367/399/443） | grep |

基线里最重要的一条不是数字，是比例：**16.05 MiB 里只有约 160 KiB（UTF-8 163,452 B，≈0.97%）是「记忆本身」**，其余 99% 是可由 `bge-m3` 从正文重算的派生向量。这条决定了 B 组（真源与派生分离）的优先级——见清单。**该比例问题已在 v1.4.0 由 B 组解决**（见上表与下节）。

## 数据格式与迁移（B 组，v1.4.0）

**三件套**：`cards.json`（真源：原文 + 元数据，纯文本可 diff）／ `vectors.bin`（派生：Float32 定长行）／ `vectors.idx.json`（派生索引：`{version, dim, rows: id→行号, sha}`）。

**不变量**（实现细节见 `lib/vector-store.js` 模块头）：

- 读侧一致性链：version → 行结构 → dim>0 → bin 尺寸 = 行数×dim×4 → maxLine+1 = rowCount → **idx.sha === bin 的 sha256 前 16 hex**。任何一环失败 = 整库拒绝（方向=待重建 + 可见警告），绝不读错位向量。
- 写入顺序 bin → idx → cards.json（idx 是提交点）。指纹专门封死「bin→idx 两段写之间的等行数崩溃窗口」（truth-derived ⑫ 修复前必红）。
- `vectorStore` 默认 `inline`（零行为变化）；`sidecar` 下 load 自动双格式识别，缺向量 = null 待重建。
- auto 备份只含 cards.json 纯文本；**向量不进备份**（派生数据，`rebuild --all` 可全量重建）——smoke CL-B3 断言锁定。

**换 embedding 模型**：改 `embedModel` → `node scripts/rebuild-vectors.mjs --all`（全量重算；新维度与现库不符时部分重建拒绝并指路 --all）。首次真实重建先在副本验证，执行期间插件临时禁用（避免与 save 竞写 bin）。

**部署清单（2026-12-02 步骤 M 实录教训，合并 ≠ 部署）**：

1. 宿主加载的是 `profiles/plugins/<插件>` 部署副本（独立 checkout）。推送后必须复制代码过去并**验证宿主真加载了**（init 日志 + 行为指纹），只看磁盘文件不够。
2. Config schema 声明只用宿主 schemastery 桥实证过的形态（string/boolean/number）；`z.enum` 会让插件加载即炸且无任何日志（fix `71f2370`）。测试 stub 的 z 对任意链形宽容，拦不住这类宿主差异。
3. 「部分 null + 部分真向量」混合态会触发 load 的 hasInline 判定走 inline、忽略 sidecar——保持纯态（全 inline 或全 sidecar），混合态是坑。

## 维护约定

1. 改代码前先确认改动落在哪条不变量上（契约 §4）；落不上就先讨论，不要直接写。
2. 每批改动只做一组（A/B/C/D），**不混批**。混批的验收无法归因，回滚无法定点。
3. 读数变了就更新上表，并在清单里记一笔「复测日期 + 前后值」。