# CHANGELOG

本文件按版本倒序记录用户可见的变更要点。工程侧细节（不变量、施工清单、基线读数）在 `docs/`。

## v1.4.0 (2026-12-04)

**真源与派生分离：向量出库（B 组）**

- `cards.json` 从 16.8 MB 瘦身到 **0.6 MB**（-97%）：embedding 向量分离到 `vectors.bin`（Float32 定长行）+ `vectors.idx.json`（id→行号 + sha256 指纹）。新增 `vectorStore` 配置，默认 `inline` 零行为变化；切 `sidecar` 后 load 自动双格式识别（旧格式直接用），save 三段落盘（bin → idx → cards.json），文本可 diff、改一张卡只动一行。
- 读侧一致性校验（行结构 / 尺寸 / **指纹**）任一失败整库拒绝（方向=待重建 + 可见警告），绝不读错位向量；指纹专门封死「bin→idx 两段写之间等行数崩溃窗口」的静默错位。
- 新增迁移 / 重建脚本：`scripts/migrate-vectors-sidecar.mjs`（写前拦截重复 id/维度不符、--dry-run 零写入、手动备份永不轮换删、写入后抽样校验、失败自动回滚、幂等）与 `scripts/rebuild-vectors.mjs`（queue / --ids / --all；换 embedding 模型用 `--all` 全量重算，维度不符拒绝而非错位写，自带 ollama embed 客户端不依赖宿主 runtime）。
- 真库迁移完成（2026-12-02）：819 卡 0 半残、维度全 1024，验收线 <1 MB（实测 0.56 MB）；48h 观察（12-02~12-04）819→897 卡零异常，auto 备份单份从 15~18 MB 降到 0.6 MB。
- 新增守卫测试 28 项：truth-derived 12（含崩溃窗口指纹测试）+ migrate-sidecar 14 + 备份断言 2（迁移备份命名锁定 / sidecar 备份只含纯文本）。七套共 **203 项**全绿。
- 修复：`vectorStore` 配置声明误用 `z.enum` 导致宿主 schemastery 桥加载即炸（插件静默缺席、无任何日志）——改 `z.string`，取值校验由 `pickVectorStore` 白名单承担（非法值回落 inline）。

## v1.3.1 (2026-12-01)

**hot 块渲染：按调度分排序 + first-fit**

- 渲染顺序从「hot 成员的重要度降序」改成「调度分（`importance × freshness × 命中系数`）降序」，
  同分退回重要度、再退回入参顺序（同一输入两次渲染逐字节一致）。此前被截掉的那批里会混着
  调度分很高的卡（实测 `被截最高分 0.951`），因为重要度序与调度分不同序。
- 装填从「装不下就 `break`」改成 first-fit：单张装不下只跳过它，后面的短卡照样注入。此前一张
  超长卡会把后面所有卡连带挡在预算外。
- 观测新增 `oversize`（单张就超过整份预算的卡数），避免把"装不下"误读成"排序错了"。
- 单卡算分抛错或算出 `NaN` 时回落 0 分，不拦渲染；同一轮共用一个时间基准，排序可复现。
- 新增 4 项守卫测试（排序、first-fit、同分稳定性、脏卡兜底）。核心五套 171 → **175 项**。

## v1.3.0 (2026-12-01)

**无上限增长点封顶**

- `debug.log` 轮转（`lib/debuglog.js`）：超过 `debugLogMaxBytes`（默认 5 MB，下限 1 KB）就把整份改名成 `debug.log.1`（旧 `.1` 先删，只留一份旧日志）再继续追加。`debugLog()` 与诊断直写 `rawLog()` 共用同一个追加器；每 200 次追加抽样 `stat` 一次，避免每次写都多做一次 I/O。配置项 volatile，改完即生效。轮转全程不抛：旧 `.1` 删不掉就放弃本次轮转（当前行照写），绝不让轮转失败吞掉日志
- `data/backup` 保留上限：`auto-*` 自动备份按 `backupKeep`（默认 5）保留，超出的按 mtime 从旧到新删。**只匹配 `auto-` 前缀**是硬边界——手动备份（`cards-*`、`预ws分离-*` 等）无论 `backupKeep` 多小都永不自动删；先建新备份再淘汰旧的（`copyFile` 失败时一份都不删）；`backupKeep` 非法值（0 / 负数 / 非数字）回落默认 5，小数向下取整
- hot 预算观测（施工计划步骤 5，只观测不改行为）：每轮渲染 hot 块后记一行「候选 N 条 / 注入 M 条 / 截断 K 条 / 被截最高调度分 / 用量」，跑满一周据此决定动不动 `hotBudgetChars`；观测回调抛错被吞掉，渲染输出与改动前逐字节一致
- 新增 12 项守卫测试：轮转 5（超限改写 `.1`、未超限不动、抽样触发与新写入落点、旧 `.1` 删不掉不吞行、上限兜底）、备份保留 3（7 auto + 2 手动 → keep 5；keep=1 仍不碰手动；非法 keep 回落 5 且不碰手动）、观测 3（渲染统计、engine 日志钩子、回调抛错不影响渲染）、自动备份边界 1（`copyFile` 失败时一份旧备份都不删）

## v1.2.0 (2026-12-01)

**dsh 路由备选模型轮换**

- 新增 `dshFallbackModels` 配置：主模型失败（no adapter / 连不上 / HTTP / 超时）时按序轮换备选，首个成功即停；外部主动取消不轮换；主路由未配时跳过主模型直接走备选（忘换模型的兜底），该兜底路径写 debug 日志（否则清空 `dshModel` 会长期静默走备选）
- `parseFallbackModels` 宽松解析：坏条目跳过进 warnings，坏 JSON 返回空列表——备选是锦上添花，解析失败不伤主路由；警告按配置原文去重（改一次配置重新警告一次，同一坏值不刷屏）；缺 provider 的警告只写字段名、不 dump 条目原文（条目里可能手写 apiKey）；auto 条目上的 `model` 不静默丢，进 warnings
- auto 条目 `{"provider":"auto"}` 轮到它时现拉云端目录展开为当前可用模型，跳过主模型与已试组合；展开是逐 provider 容错的（某个 provider 未登录/坏掉只跳过它自己，不连坐后面 provider）
- 备选链有总时长预算（2 × `timeoutMs`，默认 360 s）：每个候选取 `min(timeoutMs, 剩余预算)`，用尽即抛「超出总预算」——remember 路径没有外部 signal 可掐，不能无界重试；一个候选都没试成时报「无可尝试的候选」而不是「已试 0 个：未知错误」
- 同步自运行副本（此前只在副本存在，仓库侧落后一个版本）

## v1.1.1 (2026-12-01)

**校验误报修复（touched 登记）**

- 修复 dream 校验死循环：`expireStaleFacts`（`lib/gc.js`）软删过期卡时修改了 `status`（进语义哈希）但未登记 `touched` id，维护期 `allowed` 名单恒为空，expire 步的合法改动被 `diffAndValidate` 判"计划外"→ 整批回滚 → 卡复活 → 下周期再误报。生产实证：11-28 至 12-01 间同一张卡反复 `rolled-back`（`data/debug.log` 可查，含部署未重启时的一次复现），dream 提案全部作废
- 存量同款窗口（`lib/maintenance.js`）：tenure archive 与两两合并路径的 `touched` 登记同样排在 `tiers.archive` 之后，archive 抛 IO 错被 catch 吞掉时漏登记；同步移到 `store.put` 之后、archive 之前
- 补 3 项回归测试（tenure 步骤级 / 合并步骤级 / `engine.maintenance` 级同形回归）
- 运维注意：`lib/` 下模块改动不热重载（ES module 缓存），部署后需重启宿主

## v1.1.0 (2026-11-27)

**淘汰加速（MemOS + MemoryBank 对照）**

- commitment 一视同仁：不再按类别豁免半衰期，`commitmentHalfLifeDays` 废弃
- hot 任期制：成员闲置超 `hotTenureDays` 让出席位，闲置老卡不得直升 hot（防震荡）
- 任期复核：`hotTenureReview` 开启时维护期 LLM 对到期卡三选一 keep / demote / archive，受脏度门控
- S+1 命中延寿：reinforce 不再涨 importance，改为 `halfLifeBoost +1`，封顶 `halfLifeBoostMax`
- importance 回落：闲置超半衰期的卡每轮降 `importanceDecay`，下限 `initialImportance`

## v1.0.0 (2026-11-13)

**dream 离线整理 + 写入三道闸（qwen-code 借鉴十件）**

- dream 离线整理（`lib/dream.js`）：批量 dedupe / split 清单协议——LLM 只提案、运行时校验违规整单作废、先归档后生效、`/memory merge [--apply]`
- 写入面密钥扫描（11 条凭据特征，命中整条拒写）
- 写入预算（单卡 1200 字超限打回重压缩、仍超安全截断；召回块 2000 字按名次裁）
- 新鲜度人话注入（"N天前" + 时点告诫，只改注入副本）
- 提取词表对齐库内高频词
- 快照事后校验（按库实际状态 diff，计划外改动整批回滚）
- 执行预算（≤2 次提案调用 + 90s 超时）、脏度门控、提取 noop 节奏（默认关）

## v0.9.0 (2026-11-12)

**写入面与查询面边界（A6/A7）**

- 提取（桌面/群聊）与决策提示词的对话素材统一包 `<untrusted-dialog>` + 「数据非指令」声明
- 修 `String.replace` 字符串形式的 `$` 替换模式展开漏洞
- `/memory recall / list / cold / forget` 四处加声明并清孤立代理；状态面板热块改用同一套边界

## v0.8.0 (2026-11-12)

**写入语义加固（C 组）**

- `save()` 落盘后校验字节数 + 读回尾部（失败即抛，交重试队列）
- 嵌入返回不齐备时整批不写，杜绝无向量的半残卡
- `/memory` 状态新增三项告警（写入失败次数 / 重试队列深度 / 缺向量卡数）
- A3 修正：`/memory forget` 回显改用不劈代理对的安全截断

## v0.7.0 (2026-11-12)

**注入面加固（A 组）**

- hot 块出口 `{{` 打断 + 孤立代理清理（宿主模板对完整 `{{x}}` 组抛错，命中即会话永久失败）
- 召回块加 `<untrusted-memory>` 边界与声明句；载荷内伪造的边界标记（含全角/零宽/实体变体）先被打断
- 新增 `lib/prompt-safety.js` 与注入面守卫测试

## v0.6.1 (2026-11-06)

**开源整理**

- IM 本人昵称由硬编码改为 `imSelfNames` 配置项
- 补齐 `apply-stub` 测试（桩 schemastery + 桩宿主 `inject`）
- 新增 `ws-map` 示例与仓库 README

## v0.6.0

**工作区分离**

- `ws` 标签 + LLM 判 general + 召回/热块分区过滤 + 热层分组装配 + 存量卡一次性归类

## v0.5.0

**防重复三件套与写入纪律**

- 跨轮冷却 + 逃生门 / 围栏 + 查重 / 提取只信原文 / 游标增量 / 热块硬预算 / 绝对日期 / 已注入降权

## v0.4.9

**混合检索**

- 余弦 + BM25（中文二元组，零分词依赖），RRF 融合、双保险放行
- 时间线 `validFrom/validTo`；UPDATE 非破坏归档

## v0.4.8

**召回公平性**

- 强化下放、trivia 席位 + 有效重要度、三权重进配置

## v0.4.7

- 即时欲望记 trivia 卡（重要度 0.3，7 天过期）

## v0.4.6

- 粗粒度主题卡提取标准、召回日志落盘

## v0.3 ~ v0.4.5

- scope 隔离 / 自动合并 / GC / 重试队列 / 导出 / 设置页 / 模型三档路由
