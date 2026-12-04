/**
 * TS 核心 smoke 测试 —— 不需要 ollama，假 embedding + 假 chat 全覆盖。
 *
 * 跑法（runtime 自带 node）：
 *   node --test test/smoke.test.mjs
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBackend, PythonBackend } from '../lib/backend.js';
import { fixedConfig, pickChatRoute, SCALAR_DEFAULTS, STRING_DEFAULTS } from '../lib/config.js';
import { createDebugAppender, DEFAULT_DEBUG_LOG_MAX_BYTES, normalizeMaxBytes, rotateIfTooLarge } from '../lib/debuglog.js';
import { applyLegacyWsMap, MemoryEngine } from '../lib/engine.js';
import { autoExportMemory, exportStore } from '../lib/exporter.js';
import { expireStaleFacts, purgeStale } from '../lib/gc.js';
import { sameFactNormalized } from '../lib/ingest.js';
import { classifySession, IM_SENDER_RE, isUsefulLine, senderIdsOf } from '../lib/im.js';
import { extractJson, makeDshChatFn, parseFallbackModels, stripThink } from '../lib/llm.js';
import { Category, createCard, decayImportance, reinforce, Status, Tier } from '../lib/models.js';
import { bigramsOf, MemoryStore } from '../lib/store.js';
import { collectModelCatalog, parseRuntimeList, stripV1 } from '../lib/model-catalog.js';
import { drainRetryQueue, enqueueRetry, loadRetryQueue, saveRetryQueue } from '../lib/retry.js';
import {
	GENERAL_WORKSPACE,
	resolveWorkspaceKey,
	shortHash,
	workspaceKeyOf,
	workspaceVisible
} from '../lib/workspace.js';

/** 造一个只在第 idx 维为 1 的单位向量（手工控制余弦用）。 */
function unitVec(idx) {
	const v = new Array(DIM).fill(0);
	v[idx] = 1;
	return v;
}

// ----------------------------------------------------------------------
// fakes
// ----------------------------------------------------------------------
const DIM = 128;

/** 字符 unigram 哈希向量：共享字面字的文本有余弦相似（测机制够用）。 */
function bigramEmbed(texts) {
	return texts.map((text) => {
		const vec = new Array(DIM).fill(0);
		for (const ch of String(text)) {
			let h = 0;
			for (const c of ch) h = (h * 31 + c.codePointAt(0)) >>> 0;
			vec[h % DIM] += 1;
		}
		const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
		return vec.map((v) => v / norm);
	});
}

/** 按调用序号吐预置响应的假 chat。 */
function makeFakeChat(script) {
	let n = 0;
	const chat = async () => script[Math.min(n++, script.length - 1)];
	chat.calls = () => n;
	return chat;
}

function makeConfig(overrides = {}) {
	return {
		backend: 'local',
		hotBudgetChars: 2000,
		hotMaxCards: 15,
		halfLifeDays: 7,
		hotTenureDays: 7,
		hotTenureReview: true,
		promoteScore: 0.55,
		demoteScore: 0.12,
		halfLifeBoostMax: 30,
		importanceDecay: 0.05,
		pinnedImportance: 0.8,
		wRelevance: 0.5,
		wImportance: 0.3,
		wFreshness: 0.2,
		backupKeep: 5,
		// dream 组（qwen-code 借鉴施工清单）：存量测试锁定**旧行为**——
		// dirtyGate:false = 维护期每轮全量跑 LLM 步；dreamManifest:false = 旧两两
		// 合并（fake chat 脚本是 MERGE_PROMPT 格式）。新协议行为由 dream.test.mjs 锁定。
		dirtyGate: false,
		dreamManifest: false,
		...overrides
	};
}

async function makeEngine(overrides = {}, chat = null) {
	const dataDir = await mkdtemp(join(tmpdir(), 'dshmem-'));
	const engine = new MemoryEngine(makeConfig(overrides), {
		dataDir,
		chat,
		embed: bigramEmbed
	});
	await engine.init();
	return { engine, dataDir };
}

function seed(engine, content, category, importance, pinned = false) {
	const card = createCard({
		content,
		category,
		importance,
		embedding: bigramEmbed([content])[0],
		status: pinned ? Status.PINNED : Status.ACTIVE
	});
	if (pinned) card.importance = Math.max(card.importance, 0.8);
	engine.store.put(card);
	return card;
}

function age(engine, card, days) {
	card.lastAccessed = Date.now() - days * 86400000;
	engine.store.put(card);
}

/** 手工二维单位向量（前两维非零）：与查询向量的余弦可精确控制（v0.4.8 用例）。 */
function vec2(a, b) {
	const v = new Array(DIM).fill(0);
	v[0] = a;
	v[1] = b;
	return v;
}

/** 直接指定 embedding 造卡（不经过 bigramEmbed，向量可控）。 */
function seedVec(engine, content, category, importance, embedding, createdAt) {
	const card = createCard({ content, category, importance, embedding, status: Status.ACTIVE, createdAt });
	engine.store.put(card);
	return card;
}

// ----------------------------------------------------------------------
test('召回命中并强化（v1.1.0：延寿不涨重要度、计数刷新）', async () => {
	const { engine } = await makeEngine();
	const card = seed(engine, '周三数学考试范围是二次函数', Category.FACT, 0.5);
	const hits = await engine.recall('数学考试', 3);
	assert.ok(hits.length > 0);
	assert.equal(hits[0].card.id, card.id);
	assert.equal(hits[0].card.importance, 0.5);       // importance 不再上涨（防全员顶格通胀）
	assert.ok(hits[0].card.halfLifeBoost > 0);        // 强化改为命中延寿（MemoryBank S+1）
	assert.equal(hits[0].card.accessCount, 1);
});

test('高分工升 hot，闲置后降 cold 并写归档', async () => {
	const { engine, dataDir } = await makeEngine({ promoteScore: 0.5, demoteScore: 0.1 });
	const card = seed(engine, '周三数学考试范围是二次函数', Category.FACT, 0.9);
	const stats = await engine.maintenance();
	assert.equal(stats.promoted, 1);
	assert.match(engine.hotBlock(), /二次函数/);

	age(engine, card, 30);
	const stats2 = await engine.maintenance();
	assert.equal(stats2.demoted, 1);
	assert.doesNotMatch(engine.hotBlock(), /二次函数/);
	const archive = await engine.searchCold('二次函数');
	assert.match(archive, /二次函数/);
	void dataDir;
});

test('v1.1.0 承诺卡与事实卡一视同仁衰减；命中延寿才是长寿之道', async () => {
	const { engine } = await makeEngine({ demoteScore: 0.12 });
	const fact = seed(engine, '周三数学考试范围是二次函数', Category.FACT, 0.6);
	const promise = seed(engine, '周五前帮Poka整理错题本', Category.COMMITMENT, 0.6);
	age(engine, fact, 21);
	age(engine, promise, 21);
	await engine.maintenance();
	// 类别豁免已废除（Poka 拍板一视同仁）：21 天闲置双双跌破降级线
	assert.equal(engine.store.get(fact.id).tier, Tier.COLD);
	assert.equal(engine.store.get(promise.id).tier, Tier.COLD);

	// 对照：反复被召回的卡靠 halfLifeBoost 活得更久（MemoryBank spacing effect）
	const { engine: e2 } = await makeEngine({ demoteScore: 0.12 });
	const used = seed(e2, '用户的长期约定样本', Category.FACT, 0.6);
	used.halfLifeBoost = 10; // 相当于被召回 10 次
	e2.store.put(used);
	age(e2, used, 21);
	await e2.maintenance();
	assert.equal(e2.store.get(used.id).tier, Tier.WARM); // 半衰期 17 天：21 天未跌破降级线
});

test('pinned 卡不被降冷层', async () => {
	const { engine } = await makeEngine({ demoteScore: 0.9, promoteScore: 0.99 });
	const card = seed(engine, 'Poka 是初中生', Category.FACT, 0.5, true);
	await engine.maintenance();
	assert.equal(engine.store.get(card.id).tier, Tier.WARM);
	assert.ok(engine.store.get(card.id).importance >= 0.8);
});

test('hot 预算按调度分逐出', async () => {
	const { engine } = await makeEngine({ hotBudgetChars: 15, promoteScore: 0.3 });
	const a = seed(engine, '甲卡：数学考试二次函数', Category.FACT, 0.9);
	const b = seed(engine, '乙卡：喜欢简洁回复风格', Category.PREFERENCE, 0.85);
	await engine.maintenance();
	const hotIds = engine.store.hot().map((c) => c.id);
	assert.ok(hotIds.includes(a.id));
	assert.ok(!hotIds.includes(b.id));
});

test('写入管线：ADD 全量、DELETE 软删入归档', async () => {
	const extract = JSON.stringify({
		facts: [{ content: 'Poka不喜欢芝士披萨', category: 'preference', importance: 0.7 }]
	});
	const { engine } = await makeEngine({}, makeFakeChat([extract]));
	const old = seed(engine, 'Poka喜欢芝士披萨', Category.PREFERENCE, 0.6);

	// 第二次调用（决策）：DELETE 旧卡
	engine.chat = makeFakeChat([
		extract,
		JSON.stringify({ decisions: [{ action: 'DELETE', fact_index: 0, card_id: old.id }] })
	]);
	const report = await engine.remember([{ role: 'user', content: '我其实不吃芝士披萨了' }]);
	assert.deepEqual(report.deleted, [old.id]);
	assert.equal(engine.store.get(old.id).status, Status.SUPERSEDED);
	assert.match(await engine.searchCold('披萨'), /芝士披萨/);
	assert.equal((await engine.recall('披萨', 5)).length, 0);
});

test('写入管线：UPDATE 保持 id 并重嵌入', async () => {
	const extract = JSON.stringify({
		facts: [{ content: 'Poka在准备期中考试', category: 'fact', importance: 0.6 }]
	});
	const { engine } = await makeEngine();
	const old = seed(engine, 'Poka在准备期中考试', Category.FACT, 0.6);
	engine.chat = makeFakeChat([
		extract,
		JSON.stringify({
			decisions: [
				{
					action: 'UPDATE',
					fact_index: 0,
					card_id: old.id,
					content: 'Poka的期中考试结束了，下一步准备月考'
				}
			]
		})
	]);
	const report = await engine.remember([{ role: 'user', content: '期中考完了哦' }]);
	assert.deepEqual(report.updated, [old.id]);
	const card = engine.store.get(old.id);
	assert.equal(card.id, old.id);
	assert.match(card.content, /月考/);
	const hits = await engine.recall('月考', 1);
	assert.equal(hits[0]?.card.id, old.id);
});

test('JSON 容错：think 剥离 / 代码围栏 / 夹杂废话', () => {
	assert.equal(stripThink('<think>嗯…</think>{"a":1}'), '{"a":1}');
	assert.deepEqual(extractJson('```json\n{"a": 1}\n```'), { a: 1 });
	assert.deepEqual(extractJson('好的，结果如下：{"a": [1,2]} 以上。'), { a: [1, 2] });
});

test('数据落盘并可重载', async () => {
	const { engine, dataDir } = await makeEngine();
	seed(engine, '测试持久化', Category.FACT, 0.7);
	await engine.dispose();

	const engine2 = new MemoryEngine(makeConfig(), {
		dataDir,
		chat: null,
		embed: bigramEmbed
	});
	await engine2.init();
	assert.ok([...engine2.store.cards.values()].some((c) => c.content === '测试持久化'));
});

// ----------------------------------------------------------------------
// v0.2.1~v0.2.4 防线（2026-10-23 清债补测）
// ----------------------------------------------------------------------
test('IM 双闸判据：cwd 与 [名字 (ID)] 前缀缺一不可', () => {
	const prefixed = [{ role: 'user', content: '[PokaNeko (5F2AAE298C6C1056E50ABFDB9A9B53EA)] 早啊各位' }];
	const plain = [{ role: 'user', content: '早啊，随便聊聊' }];
	// 本 GUI 实况：cwd 不含 profiles 但消息无前缀 → 桌面（v0.2.4 修的就是这个误判）
	assert.equal(classifySession('C:\\Users\\alice\\.dsh\\workspace', plain), 'desktop');
	// QQ：cwd 不含 profiles 且带桥前缀 → IM
	assert.equal(classifySession('C:\\Users\\alice\\.dsh\\workspace', prefixed), 'im');
	// profiles 目录下必是桌面
	assert.equal(classifySession('C:\\Users\\alice\\.dsh\\profiles\\desktop', plain), 'desktop');
	// 无 cwd / 异常输入保守护栏
	assert.equal(classifySession('', prefixed), 'desktop');
	assert.equal(classifySession('C:\\work', null), 'desktop');
	assert.ok(IM_SENDER_RE.test('[Alice (988AAF26863FEDF4ED3A5A397C43B211)] 在吗'));
	assert.ok(!IM_SENDER_RE.test('普通消息 (123)'));
});

test('IM 前置闸：剥前缀后过滤短消息与纯数字/符号', () => {
	assert.ok(isUsefulLine('[Alice (988AAF26863FEDF4ED3A5A397C43B211)] 明天数学考试范围说一下'));
	assert.ok(!isUsefulLine('[Alice (988AAF26863FEDF4ED3A5A397C43B211)] apt'));    // 剥前缀后 3 字符
	assert.ok(!isUsefulLine('[Alice (988AAF26863FEDF4ED3A5A397C43B211)] 123123')); // 纯数字
	assert.ok(!isUsefulLine('短的'));                                              // 无前缀短消息
});

test('跨表述查重：人称归一同实相等，反例不误并', () => {
	assert.ok(sameFactNormalized('PokaNeko喜欢喝碳酸饮料', '我喜欢喝碳酸饮料'));
	assert.ok(!sameFactNormalized('用户喜欢喝碳酸饮料', '用户讨厌喝碳酸饮料')); // 喜欢≠讨厌
	assert.ok(!sameFactNormalized('群友Alice是课代表', '群友Bob是课代表'));     // 群友名字是身份
	assert.ok(!sameFactNormalized('我', '我'));                                 // 归一后为空不判重
	assert.ok(sameFactNormalized('用户当前体温比平时高零点几度，未发烧（36.8度）', '体温比平时高零点几度，未发烧')); // 富化变体（v0.2.6 实战）
	assert.ok(sameFactNormalized('用户喜欢喝碳酸饮料（无糖）', '用户喜欢喝碳酸饮料')); // 前后缀富化 → 判重；中间插词的变体交给 DECIDE 走 UPDATE
});

test('写入管线：跨表述重复被人称归一兜底拦截（v0.2.4 实战场景回放）', async () => {
	const extract = JSON.stringify({
		facts: [{ content: 'PokaNeko喜欢喝碳酸饮料', category: 'preference', importance: 0.55 }]
	});
	const decide = JSON.stringify({
		decisions: [{ action: 'ADD', fact_index: 0, card_id: null, content: null }]
	});
	const { engine } = await makeEngine();
	seed(engine, '我喜欢喝碳酸饮料', Category.PREFERENCE, 0.65);
	engine.chat = makeFakeChat([extract, decide]);
	const report = await engine.remember(
		[{ role: 'user', content: '[PokaNeko (5F2AAE298C6C1056E50ABFDB9A9B53EA)] 我喜欢喝碳酸饮料' }],
		{ groupMode: true }
	);
	assert.equal(report.added.length, 0);
	assert.equal(report.deduped, 1);
});

test('强化门槛：相关度不到线的命中不喂重要度', async () => {
	const { engine } = await makeEngine({ reinforceMinRelevance: 0.99 });
	const card = seed(engine, '周三数学考试范围是二次函数', Category.FACT, 0.5);
	const hits = await engine.recall('数学考试', 3);
	assert.ok(hits.length > 0);
	assert.equal(hits[0].card.id, card.id);
	assert.equal(hits[0].card.importance, 0.5); // 门槛 0.99 挡住：不加
});

// ----------------------------------------------------------------------
// v0.4.8 召回公平性：强化下放 / trivia 席位 / diag 出参
// ----------------------------------------------------------------------
test('v0.4.8 强化下放：注入位之外的达标候选也被延寿（v1.1.0）', async () => {
	const { engine } = await makeEngine();
	const qv = vec2(1, 0);
	engine.embed = (texts) => texts.map(() => qv); // 查询向量恒定，卡向量手工控制
	const inside = seedVec(engine, '甲占位卡', Category.FACT, 0.9, vec2(1, 0));                    // sim 1.00
	const outside = seedVec(engine, '乙落选卡', Category.FACT, 0.5, vec2(0.55, Math.sqrt(1 - 0.55 ** 2))); // sim 0.55
	const diag = {};
	const hits = await engine.recall('查询', 1, { diag });
	assert.equal(hits.length, 1);
	assert.equal(hits[0].card.id, inside.id);        // 注入位给满分卡（旧逻辑到此为止）
	assert.equal(outside.importance, 0.5);           // importance 不再上涨
	assert.ok((outside.halfLifeBoost ?? 0) > 0);     // 落选但相关度 ≥0.5 → 强化照拿（延寿版）
	assert.equal(diag.candidates, 2);
	assert.equal(diag.reinforced, 2);
	assert.equal(diag.pool, 2);
	assert.equal(diag.triviaSeat, false);
});

test('v0.4.8 trivia 席位：相关度达标的近期欲望必占一席', async () => {
	const { engine } = await makeEngine();
	const qv = vec2(1, 0);
	engine.embed = (texts) => texts.map(() => qv);
	const trivia = seedVec(engine, '用户想吃米线', Category.TRIVIA, 0.3, vec2(0.6, 0.8));
	seedVec(engine, '甲满分卡一', Category.FACT, 1.0, vec2(0.44, Math.sqrt(1 - 0.44 ** 2)));  // 综合 0.72
	seedVec(engine, '乙满分卡二', Category.FACT, 1.0, vec2(0.44, -Math.sqrt(1 - 0.44 ** 2))); // 综合 0.72
	const diag = {};
	const hits = await engine.recall('查询', 2, { diag });
	// trivia 综合 0.65（有效重要度 0.5）排第三，按分进不了 top2——席位换掉末位
	assert.equal(hits.length, 2);
	assert.ok(hits.some((h) => h.card.id === trivia.id));
	assert.equal(diag.triviaSeat, true);
	assert.equal(trivia.importance, 0.3);        // v1.1.0：importance 不再上涨（防全员顶格通胀）
	assert.ok((trivia.halfLifeBoost ?? 0) > 0);  // 强化改为命中延寿（MemoryBank S+1）
});

test('v0.4.8 trivia 席位随 7 天生命周期失效', async () => {
	const { engine } = await makeEngine();
	const qv = vec2(1, 0);
	engine.embed = (texts) => texts.map(() => qv);
	const stale = seedVec(
		engine,
		'用户想吃米线',
		Category.TRIVIA,
		0.3,
		vec2(0.6, 0.8),
		Date.now() - 8 * 86400000 // 超 7 天生命周期：过期前夕，gc 即将接管
	);
	seedVec(engine, '甲满分卡一', Category.FACT, 1.0, vec2(0.44, Math.sqrt(1 - 0.44 ** 2)));
	seedVec(engine, '乙满分卡二', Category.FACT, 1.0, vec2(0.44, -Math.sqrt(1 - 0.44 ** 2)));
	const diag = {};
	const hits = await engine.recall('查询', 2, { diag });
	assert.ok(!hits.some((h) => h.card.id === stale.id)); // 席位不照顾过期卡
	assert.equal(diag.triviaSeat, false);
});

// ----------------------------------------------------------------------
// v0.4.9 混合检索（BM25 字面路 + RRF 融合）与时间线字段
// ----------------------------------------------------------------------
test('v0.4.9 bigramsOf：中文切二元、空白归零、附词频总数', () => {
	const g = bigramsOf('米线米线');
	assert.equal(g.get('米线'), 2);      // 重复 gram 计数
	assert.equal(g.total, 3);            // 米线/线米/米线
	assert.equal(bigramsOf('a b').get('ab'), 1); // 空白剔除后成对
	assert.equal(bigramsOf('  ').total, 0);      // 无有效 gram
	assert.equal(bigramsOf('').total, 0);
});

test('v0.4.9 bm25Search：字面命中排序，罕见词压过高频词', async () => {
	const { engine } = await makeEngine();
	seed(engine, '用户想吃米线', Category.TRIVIA, 0.3);
	seed(engine, '用户档案用户的用户', Category.FACT, 0.5); // 高频词"用户"堆料
	const hits = engine.store.bm25Search('米线', 5);
	assert.ok(hits.length > 0);
	assert.equal(hits[0].card.content, '用户想吃米线'); // "米线"gram 罕见 → IDF 高
	const noise = engine.store.bm25Search('不存在的词组', 5);
	assert.equal(noise.length, 0); // 无字面命中
});

test('v0.4.9 RRF 融合：双路命中压过单路语义第一，纯字面卡带 bm25 分', async () => {
	const { engine } = await makeEngine();
	const qv = vec2(1, 0);
	engine.embed = (texts) => texts.map(() => qv);
	// 双路卡：余弦 0.9 + 字面"米线"命中
	const both = seedVec(engine, '甲米线主题卡', Category.FACT, 0.4, vec2(0.9, Math.sqrt(1 - 0.81)));
	// 单路语义卡：余弦 0.44，重要度满分撑综合分，字面无命中
	const semOnly = seedVec(engine, '乙高分旧卡', Category.FACT, 1.0, vec2(0.44, Math.sqrt(1 - 0.44 ** 2)));
	// 纯字面卡：余弦 0（正交），字面强命中
	const literalOnly = seedVec(engine, '丙米线 Archives', Category.FACT, 0.4, vec2(0, 1));
	const diag = {};
	const hits = await engine.recall('米线', 3, { diag });
	assert.equal(hits[0].card.id, both.id);        // 双路第一：fusion=1.0
	assert.ok(hits.some((h) => h.card.id === semOnly.id));
	const lit = hits.find((h) => h.card.id === literalOnly.id);
	assert.ok(lit, '纯字面卡应进入候选');
	assert.equal(lit.relevance, 0);                // 余弦为零：语义上确实不相关
	assert.ok(lit.bm25 > 0);                       // 字面分在场，调用侧按 bm25MinRelevance 放行
	assert.equal(diag.bm25Candidates > 0, true);
});

test('v0.4.9 时间线：UPDATE 旧值落归档、validFrom 刷新', async () => {
	const { engine, dataDir } = await makeEngine({ promoteScore: 0.99 });
	const oldDays = Date.now() - 10 * 86400000;
	const card = seed(engine, '用户计划618期间检查内存价格', Category.FACT, 0.6);
	card.validFrom = oldDays;
	engine.store.put(card);
	const extract = JSON.stringify({
		facts: [{ content: '用户计划年后装机买内存', category: 'fact', importance: 0.6 }]
	});
	const decide = JSON.stringify({
		decisions: [{ action: 'UPDATE', fact_index: 0, card_id: card.id, content: '用户计划年后装机买内存' }]
	});
	engine.chat = makeFakeChat([extract, decide]);
	await engine.remember([{ role: 'user', content: '改主意了，年后再装' }]);
	const updated = engine.store.get(card.id);
	assert.equal(updated.content, '用户计划年后装机买内存');
	assert.equal(updated.validTo, null);                          // 活跃卡无失效时间
	assert.ok(updated.validFrom > oldDays);                      // 时间线前移到本次更新
	const archive = await readFile(join(dataDir, 'cold', 'archive.md'), 'utf8');
	assert.match(archive, /旧版归档/);
	assert.match(archive, /618期间检查内存价格/);                 // 旧文本留底
	assert.match(archive, /#\w+/);                                // 带卡 id（演化链锚点）
});

test('v0.4.9 旧卡回填：validFrom 缺省取 createdAt', () => {
	const created = Date.now() - 5 * 86400000;
	const card = createCard({ content: 'x', createdAt: created });
	assert.equal(card.validFrom, created);
	assert.equal(card.validTo, null);
});

// ----------------------------------------------------------------------
// v0.3 scope 隔离
// ----------------------------------------------------------------------
test('scope 隔离：IM 卡不进桌面召回与热块，IM 召回可查', async () => {
	const { engine } = await makeEngine();
	seed(engine, '用户喜欢喝碳酸饮料', Category.PREFERENCE, 0.6);
	const imCard = seed(engine, '群友Alice是班里的课代表', Category.FACT, 0.9);
	imCard.scope = 'im';
	engine.store.put(imCard); // 保持 warm——search 只扫 warm 层，热卡常驻提示词不参与搜索
	const all = await engine.recall('班里课代表是谁', 5, {}); // 不限 scope（对照组：查得到）
	assert.ok(all.some((h) => h.card.id === imCard.id));
	const desk = await engine.recall('班里课代表是谁', 5, { scopes: ['global'] });
	assert.ok(desk.every((h) => h.card.id !== imCard.id));  // 桌面查不到
	const im = await engine.recall('班里课代表是谁', 5, { scopes: ['global', 'im'] });
	assert.ok(im.some((h) => h.card.id === imCard.id));     // IM 会话查得到
	imCard.tier = 'hot';
	engine.store.put(imCard);
	assert.ok(!engine.store.hot().some((c) => c.id === imCard.id)); // hot() 只出 global
	assert.doesNotMatch(engine.hotBlock(), /Alice/);                // 热块无 IM 卡
});

test('群聊模式写入的卡自动带 im scope', async () => {
	const extract = JSON.stringify({
		facts: [{ content: '群友Bob喜欢钓鱼', category: 'preference', importance: 0.5 }]
	});
	const decide = JSON.stringify({
		decisions: [{ action: 'ADD', fact_index: 0, card_id: null, content: null }]
	});
	const { engine } = await makeEngine();
	engine.chat = makeFakeChat([extract, decide]);
	await engine.remember(
		[{ role: 'user', content: '[Bob (12345678ABCDEF0123456789ABCDEF01)] 周末去钓鱼吗' }],
		{ groupMode: true }
	);
	const added = engine.store.all().find((c) => c.content.includes('钓鱼'));
	assert.ok(added, '应有新卡');
	assert.equal(added.scope, 'im');
});

test('自动轮换备份：首备成功、24h 内节流', async () => {
	const { engine, dataDir } = await makeEngine();
	seed(engine, '备份测试卡', Category.FACT, 0.5);
	await engine.store.save();
	assert.equal(await engine.store.backupRotating(5), true);  // 首次备份
	assert.equal(await engine.store.backupRotating(5), false); // 24h 内节流
	const files = (await readdir(join(dataDir, 'backup'))).filter((f) => f.startsWith('auto-'));
	assert.equal(files.length, 1);
});

// ----------------------------------------------------------------------
// v1.3.0 无上限增长点：debug.log 轮转 + auto 备份保留上限 + hot 预算观测
// ----------------------------------------------------------------------
test('debug.log 轮转：超限改名成 .1，旧 .1 被新内容顶掉', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'dshlog-'));
	const file = join(dir, 'debug.log');
	await writeFile(file, 'x'.repeat(4096), 'utf8');
	await writeFile(`${file}.1`, 'old', 'utf8');
	assert.equal(await rotateIfTooLarge(file, 1024), true);
	assert.equal(await readFile(`${file}.1`, 'utf8'), 'x'.repeat(4096)); // 旧 .1 被替换，只留一份
	assert.equal(existsSync(file), false); // 原名腾空，下一次 append 重建
});

test('debug.log 轮转：未超限不动、没有文件也不报错', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'dshlog2-'));
	const file = join(dir, 'debug.log');
	await writeFile(file, 'y'.repeat(512), 'utf8');
	assert.equal(await rotateIfTooLarge(file, 1024), false);
	assert.equal(existsSync(`${file}.1`), false);
	assert.equal(existsSync(file), true);
	assert.equal(await rotateIfTooLarge(join(dir, 'nope.log'), 1024), false); // 还没有日志
});

test('debug.log 轮转：旧 .1 删不掉就放弃轮转，当前行照样写进去（不吞日志）', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'dshlog4-'));
	const file = join(dir, 'debug.log');
	await writeFile(file, 'z'.repeat(2048), 'utf8');
	await mkdir(`${file}.1`, { recursive: true }); // 把 .1 占成目录：rm(force) 不递归，删目录必抛
	const appender = createDebugAppender(file, () => 1024, { checkEvery: 1 });
	assert.equal(await appender('line-not-swallowed\n'), true, '轮转失败不能让追加失败');
	const written = await readFile(file, 'utf8');
	assert.ok(written.endsWith('line-not-swallowed\n'), '当前行必须落在原文件里');
	assert.equal(await rotateIfTooLarge(file, 1024), false, '删不掉旧 .1 时返回 false 而不是抛');
});

test('debugLogMaxBytes 兜底：非法值回落默认 5 MB，合法值向下取整', () => {
	assert.equal(normalizeMaxBytes(0), DEFAULT_DEBUG_LOG_MAX_BYTES);
	assert.equal(normalizeMaxBytes(-5), DEFAULT_DEBUG_LOG_MAX_BYTES);
	assert.equal(normalizeMaxBytes(Number.NaN), DEFAULT_DEBUG_LOG_MAX_BYTES);
	assert.equal(normalizeMaxBytes(undefined), DEFAULT_DEBUG_LOG_MAX_BYTES);
	assert.equal(normalizeMaxBytes(512), DEFAULT_DEBUG_LOG_MAX_BYTES, '低于下限 1 KB 回落默认值');
	assert.equal(normalizeMaxBytes(2048.9), 2048);
});

test('debug appender：抽样检查到超限就轮转，新写入落在新文件', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'dshlog3-'));
	const file = join(dir, 'debug.log');
	const appender = createDebugAppender(file, () => 1024, { checkEvery: 1 });
	assert.equal(await appender('first\n'), true);
	await writeFile(file, 'z'.repeat(2048), 'utf8'); // 手塞超限
	assert.equal(await appender('second\n'), true);
	assert.equal((await readFile(`${file}.1`, 'utf8')).length, 2048); // 旧内容整份进 .1
	assert.equal(await readFile(file, 'utf8'), 'second\n');           // 新行写进新文件
});

test('auto 备份保留上限：7 份 auto + 2 份手动，keep=5 → 5 auto + 2 手动', async () => {
	const { engine, dataDir } = await makeEngine();
	const dir = join(dataDir, 'backup');
	await mkdir(dir, { recursive: true });
	const base = Date.now() - 30 * 86400000;
	const manuals = ['cards-预ws分离-20261103.json', 'cards-20261028-v034.json'];
	// 7 份旧 auto，mtime 递增——最老的应被淘汰
	for (let i = 1; i <= 7; i += 1) {
		const name = `auto-2026110${i}-1200.json`;
		await writeFile(join(dir, name), '{}', 'utf8');
		await utimes(join(dir, name), new Date(base + i * 1000), new Date(base + i * 1000));
	}
	for (const name of manuals) await writeFile(join(dir, name), '{}', 'utf8');
	await engine.store.save();
	assert.equal(await engine.store.backupRotating(5), true);
	const left = (await readdir(dir)).filter((f) => f.startsWith('auto-'));
	assert.equal(left.length, 5);
	assert.ok(!left.includes('auto-20261101-1200.json'), '最老的一份应被淘汰');
	assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith('cards-')).sort(), [...manuals].sort());
});

test('auto 备份保留上限：keep=1 也只删 auto-*，手动备份永远不碰', async () => {
	const { engine, dataDir } = await makeEngine();
	const dir = join(dataDir, 'backup');
	await mkdir(dir, { recursive: true });
	const base = Date.now() - 30 * 86400000;
	for (const name of ['auto-20261101-1200.json', 'auto-20261102-1200.json', 'auto-20261103-1200.json']) {
		await writeFile(join(dir, name), '{}', 'utf8');
		await utimes(join(dir, name), new Date(base), new Date(base));
	}
	await writeFile(join(dir, 'cards-manual-20261103.json'), '{}', 'utf8');
	await engine.store.save();
	assert.equal(await engine.store.backupRotating(1), true);
	const names = await readdir(dir);
	assert.equal(names.filter((f) => f.startsWith('auto-')).length, 1);
	assert.deepEqual(names.filter((f) => f.startsWith('cards-')), ['cards-manual-20261103.json']);
});

// CL-B3（B 组收口）：迁移备份命名锁定 + sidecar 备份覆盖语义
test('CL-B3：迁移手动备份 cards-预sidecar迁移-* 不被 auto 轮换误删（真实命名模式锁定）', async () => {
	const { engine, dataDir } = await makeEngine();
	const dir = join(dataDir, 'backup');
	await mkdir(dir, { recursive: true });
	const base = Date.now() - 30 * 86400000;
	for (const name of ['auto-20261201-1600.json', 'auto-20261202-1600.json']) {
		await writeFile(join(dir, name), '{}', 'utf8');
		await utimes(join(dir, name), new Date(base), new Date(base));
	}
	// 步骤 M 实际产出的迁移备份命名：cards-预sidecar迁移-YYYYMMDD-HHMMSS.json（秒精度、中文段、无 auto- 前缀）
	const migration = 'cards-预sidecar迁移-20261202-151511.json';
	await writeFile(join(dir, migration), '{}', 'utf8');
	await engine.store.save();
	assert.equal(await engine.store.backupRotating(1), true);
	const names = await readdir(dir);
	assert.equal(names.filter((f) => f.startsWith('auto-')).length, 1, '旧 auto 只留 keep 份');
	assert.ok(names.includes(migration), '迁移备份（中文后缀、无 auto- 前缀）永不轮换删除');
});

test('CL-B3：sidecar 库的 auto 备份只含 cards.json 纯文本，向量不进备份（派生数据 rebuild 可重建）', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'dshmem-b3-'));
	const store = new MemoryStore(join(dir, 'cards.json'), { vectorStore: () => 'sidecar' });
	await store.load();
	const card = createCard({ content: 'CL-B3 备份覆盖语义', embedding: new Array(128).fill(0.5), status: Status.ACTIVE });
	store.put(card);
	await store.save(); // sidecar 写 vectors.bin/idx + 纯文本 cards.json
	assert.equal(existsSync(join(dir, 'vectors.bin')), true, '前置：sidecar 产物在场');
	assert.equal(await store.backupRotating(5), true);
	const backupDir = join(dir, 'backup');
	const names = await readdir(backupDir);
	const backupName = names.find((f) => f.startsWith('auto-') && f.endsWith('.json'));
	assert.ok(backupName, 'auto 备份已生成');
	assert.equal(names.filter((f) => f.startsWith('vectors.')).length, 0, 'bin/idx 是派生数据，不进备份（rebuild --all 可重建）');
	const backupCards = JSON.parse(await readFile(join(backupDir, backupName), 'utf8'));
	const arr = Array.isArray(backupCards) ? backupCards : backupCards.cards;
	assert.equal(arr.filter((c) => 'embedding' in c).length, 0, '备份里的卡不带向量（纯文本）');
});

test('hot 预算观测：渲染统计给出候选/注入/截断数与被截最高分', async () => {
	// 30 字预算 + 每卡 10 字 → 只装得下前 3 张，剩下的进 dropped
	const { engine } = await makeEngine({ hotBudgetChars: 30 });
	for (const [text, importance] of [['AAAAAAAAAA', 0.9], ['BBBBBBBBBB', 0.8], ['CCCCCCCCCC', 0.7], ['DDDDDDDDDD', 0.6]]) {
		seed(engine, text, Category.FACT, importance).tier = Tier.HOT;
	}
	let stats = null;
	const text = engine.tiers.renderHotBlock(engine.store.hot(), (s) => { stats = s; });
	assert.equal(stats.candidates, 4);
	assert.equal(stats.dropped, 1);
	assert.equal(stats.injected, 3);
	assert.equal(stats.budget, 30);
	assert.ok(stats.highestDroppedScore > 0, '被截的最高分应是正数');
	assert.match(text, /还有 1 条因字符预算未展示/);
});

test('hot 预算观测：engine.hotBlock 把截断统计交给日志钩子', async () => {
	const dataDir = await mkdtemp(join(tmpdir(), 'dshmem-'));
	const lines = [];
	const engine = new MemoryEngine(makeConfig({ hotBudgetChars: 30 }), {
		dataDir,
		chat: null,
		embed: bigramEmbed,
		log: (line) => lines.push(line)
	});
	await engine.init();
	for (const [text, importance] of [['AAAAAAAAAA', 0.9], ['BBBBBBBBBB', 0.8], ['CCCCCCCCCC', 0.7], ['DDDDDDDDDD', 0.6]]) {
		seed(engine, text, Category.FACT, importance).tier = Tier.HOT;
	}
	engine.hotBlock();
	assert.equal(lines.length, 1);
	assert.match(lines[0], /ws=\*/);
	assert.match(lines[0], /候选4/);
	assert.match(lines[0], /截断1/);
	assert.match(lines[0], /用量30\/30/);
});

test('hot 预算观测是旁路：onStats 抛错不影响渲染结果', async () => {
	const { engine } = await makeEngine({ hotBudgetChars: 30 });
	for (const [text, importance] of [['AAAAAAAAAA', 0.9], ['BBBBBBBBBB', 0.8], ['CCCCCCCCCC', 0.7], ['DDDDDDDDDD', 0.6]]) {
		seed(engine, text, Category.FACT, importance).tier = Tier.HOT;
	}
	const cards = engine.store.hot();
	const text = engine.tiers.renderHotBlock(cards, () => {
		throw new Error('观测回调炸了');
	});
	assert.match(text, /AAAAAAAAAA/, '回调抛错不能把渲染带崩');
	assert.match(text, /还有 1 条因字符预算未展示/);
	// 空卡片分支同样走 emitStats：回调抛错也不能让"空记忆"渲染失败
	const emptyText = engine.tiers.renderHotBlock([], () => {
		throw new Error('空分支回调也炸');
	});
	assert.equal(emptyText, '[长期记忆]（空）');
});

// ----------------------------------------------------------------------
// v1.3.1：hot 渲染按调度分排序 + first-fit（治「高分卡被截」与「超长卡挡路」）
// ----------------------------------------------------------------------
test('v1.3.1 hot 渲染按调度分排序：新而轻的卡挤掉老而重的卡，被截的是最低分', async () => {
	// 预算只够 1 张（每卡 10 字）：排序若还按重要度，注入的会是 0.9 那张老卡
	const { engine } = await makeEngine({ hotBudgetChars: 10 });
	const stale = seed(engine, 'AAAAAAAAAA', Category.FACT, 0.9);
	stale.tier = Tier.HOT;
	// freshness 以 lastAccessed 计龄（models.js#freshness），validFrom 只影响"人话机龄"
	const old = Date.now() - 60 * 86400000;
	stale.lastAccessed = old;
	stale.validFrom = old;
	const fresh = seed(engine, 'BBBBBBBBBB', Category.FACT, 0.6);
	fresh.tier = Tier.HOT;

	let stats = null;
	const text = engine.tiers.renderHotBlock(engine.store.hot(), (s) => { stats = s; });
	assert.match(text, /BBBBBBBBBB/, '新卡调度分更高，应优先注入');
	assert.doesNotMatch(text, /- AAAAAAAAAA/, '老而重的卡调度分更低，应被截');
	assert.equal(stats.injected, 1);
	assert.equal(stats.dropped, 1);
	// 被截的是最低分那张：它的分必须低于已注入的
	assert.ok(stats.highestDroppedScore > 0, '被截卡的分应是正数');
	assert.ok(stats.highestDroppedScore < 0.6, `被截分应低于注入卡的分（实际 ${stats.highestDroppedScore}）`);
});

test('v1.3.1 hot 渲染 first-fit：一张超长卡跳过，后面的短卡照样注入', async () => {
	// 预算 25：A(10) 装得下 → B(40) 装不下跳过 → C(10) 仍应装进去
	const { engine } = await makeEngine({ hotBudgetChars: 25 });
	for (const [text, importance] of [['AAAAAAAAAA', 0.9], ['B'.repeat(40), 0.8], ['CCCCCCCCCC', 0.7]]) {
		seed(engine, text, Category.FACT, importance).tier = Tier.HOT;
	}
	let stats = null;
	const text = engine.tiers.renderHotBlock(engine.store.hot(), (s) => { stats = s; });
	assert.match(text, /AAAAAAAAAA/);
	assert.match(text, /CCCCCCCCCC/, '超长卡不该连带挡掉后面的短卡（旧实现 break 会全丢）');
	assert.doesNotMatch(text, /B{40}/, '装不下的那张不渲染');
	assert.equal(stats.candidates, 3);
	assert.equal(stats.injected, 2);
	assert.equal(stats.dropped, 1);
	assert.equal(stats.oversize, 1, 'B 自己就超过整份预算 → 计入 oversize');
	assert.equal(stats.used, 20);
	// 恒等式：注入 + 被截 = 候选（统计口径不能漂）
	assert.equal(stats.injected + stats.dropped, stats.candidates);
	// 同一输入两次渲染逐字节一致（注入面露在外面，不能每次顺序都变）
	assert.equal(engine.tiers.renderHotBlock(engine.store.hot()), text);
});

test('v1.3.1 hot 渲染：调度分相同的卡退回重要度、再退回入参顺序（稳定且可复现）', async () => {
	const { engine } = await makeEngine({ hotBudgetChars: 20 });
	// review N1：seed 各取一次 Date.now()，跨毫秒时三张卡的 lastAccessed 不同 → freshness 有差，
	// 排序就不再是"同分"，断言会偶发红。这里显式钉死同一时刻。
	const at = Date.now();
	const cards = [];
	for (const [text, importance] of [['AAAAAAAAAA', 0.8], ['BBBBBBBBBB', 0.8], ['CCCCCCCCCC', 0.8]]) {
		const card = seed(engine, text, Category.FACT, importance);
		card.lastAccessed = at;
		card.tier = Tier.HOT;
		cards.push(card);
	}
	const first = engine.tiers.renderHotBlock(engine.store.hot());
	const second = engine.tiers.renderHotBlock(engine.store.hot());
	assert.equal(first, second, '同分同重要度时顺序必须稳定');
	assert.match(first, /AAAAAAAAAA/);
	assert.match(first, /BBBBBBBBBB/);
	assert.doesNotMatch(first, /CCCCCCCCCC/, '第 3 张超出预算');
});

test('v1.3.1 hot 渲染：脏卡算分抛错/算出 NaN 都回落 0，不拦渲染（review N6）', async () => {
	const { engine } = await makeEngine({ hotBudgetChars: 100 });
	const good = seed(engine, 'GOOD-CARD', Category.FACT, 0.7);
	good.tier = Tier.HOT;
	const angry = seed(engine, 'ANGRY-CARD', Category.FACT, 0.9);
	angry.tier = Tier.HOT;
	// 让 scheduleScore 内部（importance * fresh * hitFactor）抛错。
	// 注意不能用 importance：store.hot() 自己按 importance 排序，会在渲染前就抛出去。
	Object.defineProperty(angry, 'hitCount', {
		get() {
			throw new Error('hitCount 炸了');
		}
	});
	const nanCard = seed(engine, 'NAN-CARD', Category.FACT, 0.5);
	nanCard.tier = Tier.HOT;
	nanCard.lastAccessed = Number.NaN; // freshness → NaN
	let stats = null;
	const text = engine.tiers.renderHotBlock(engine.store.hot(), (s) => { stats = s; });
	assert.match(text, /GOOD-CARD/, '算分抛错不能把整块渲染带崩');
	assert.match(text, /ANGRY-CARD/, '算分抛错的卡回落 0 分，但仍然渲染');
	assert.match(text, /NAN-CARD/, 'NaN 分同样回落 0，顺序可复现');
	assert.equal(stats.candidates, 3);
	assert.equal(stats.injected, 3);
	assert.equal(stats.injected + stats.dropped, stats.candidates);
});

test('auto 备份：copyFile 失败时一份旧备份都不删（先建后删的边界）', async () => {
	// 直接用 store 指向一个不存在的 cards.json：copyFile 必抛 ENOENT
	const dir = await mkdtemp(join(tmpdir(), 'dshbak-'));
	const store = new MemoryStore(join(dir, 'cards.json'));
	const backupDir = join(dir, 'backup');
	await mkdir(backupDir, { recursive: true });
	const base = Date.now() - 30 * 86400000;
	for (const name of ['auto-20261101-1200.json', 'auto-20261102-1200.json', 'auto-20261103-1200.json']) {
		await writeFile(join(backupDir, name), '{}', 'utf8');
		await utimes(join(backupDir, name), new Date(base), new Date(base));
	}
	assert.equal(await store.backupRotating(1), false, '源文件不在 → 备份失败');
	assert.deepEqual(
		(await readdir(backupDir)).sort(),
		['auto-20261101-1200.json', 'auto-20261102-1200.json', 'auto-20261103-1200.json'],
		'copy 失败不能先删旧备份'
	);
});

test('backupKeep 兜底：非法值回落 5，且不因此删掉手动备份', async () => {
	const { engine, dataDir } = await makeEngine();
	const dir = join(dataDir, 'backup');
	await mkdir(dir, { recursive: true });
	const base = Date.now() - 30 * 86400000;
	for (let i = 1; i <= 7; i += 1) {
		const name = `auto-2026110${i}-1200.json`;
		await writeFile(join(dir, name), '{}', 'utf8');
		await utimes(join(dir, name), new Date(base + i * 1000), new Date(base + i * 1000));
	}
	await writeFile(join(dir, 'cards-manual.json'), '{}', 'utf8');
	await engine.store.save();
	assert.equal(await engine.store.backupRotating(0), true, 'keep=0 不是"全删"，按默认 5 处理');
	const names = await readdir(dir);
	assert.equal(names.filter((f) => f.startsWith('auto-')).length, 5);
	assert.deepEqual(names.filter((f) => f.startsWith('cards-')), ['cards-manual.json']);
});

// ----------------------------------------------------------------------
// v0.3.2 自动合并 + 群标识观察
// ----------------------------------------------------------------------
test('维护期自动合并：同 scope 近似对合并、跨 scope 不动、重嵌入可检索', async () => {
	const merged = JSON.stringify({ content: '便宜的内存品牌当前缺货（两条合并）' });
	// promoteScore 抬高：幸存卡留在 warm 层，方便用 recall 验证重嵌入
	const { engine } = await makeEngine({ promoteScore: 0.99 });
	const a = seed(engine, '便宜且稳定的内存品牌缺货', Category.FACT, 0.6);
	const b = seed(engine, '便宜且稳定的内存品牌缺货', Category.FACT, 0.5); // 历史遗留完全重复
	const imDup = seed(engine, '便宜且稳定的内存品牌缺货', Category.FACT, 0.9);
	imDup.scope = 'im';
	engine.store.put(imDup);
	engine.chat = makeFakeChat([merged]);
	const stats = await engine.maintenance();
	assert.equal(stats.merged, 1);                                    // 只并了 global 的 a/b
	assert.equal(engine.store.get(a.id).status, 'active');           // 幸存者=重要度高的 a
	assert.match(engine.store.get(a.id).content, /两条合并/);
	assert.equal(engine.store.get(b.id).status, 'superseded');       // 落败者软删
	assert.equal(engine.store.get(imDup.id).status, 'active');       // im 域的同文卡不动
	const hits = await engine.recall('两条合并', 3);
	assert.ok(hits.some((h) => h.card.id === a.id));                 // 合并文本重嵌入后可检索
});

test('senderIdsOf：提取去重排序的发言者 ID', () => {
	const dialog = [
		{ role: 'user', content: '[PokaNeko (5F2AAE298C6C1056E50ABFDB9A9B53EA)] 早' },
		{ role: 'assistant', content: '早上好' },
		{ role: 'user', content: '[Alice (988AAF26863FEDF4ED3A5A397C43B211)] 在吗' },
		{ role: 'user', content: '[pokaneko (5faae298c6c1056e50abfdb9a9b53ea)] 大小写归一' },
		{ role: 'user', content: '没有前缀的普通消息' }
	];
	assert.deepEqual(senderIdsOf(dialog), [
		'5F2AAE298C6C1056E50ABFDB9A9B53EA',
		'5FAAE298C6C1056E50ABFDB9A9B53EA',
		'988AAF26863FEDF4ED3A5A397C43B211'
	]);
	assert.deepEqual(senderIdsOf(null), []);
});

// ----------------------------------------------------------------------
// v0.3.4 自动清理 + 重试队列
// ----------------------------------------------------------------------
test('purgeStale：超龄 superseded/cold 硬删，新近的与 active/pinned 不动', async () => {
	const { engine } = await makeEngine();
	const oldSuperseded = seed(engine, '被合并的旧卡', Category.FACT, 0.5);
	oldSuperseded.status = Status.SUPERSEDED;
	engine.store.put(oldSuperseded);
	oldSuperseded.updatedAt = Date.now() - 20 * 86400000; // put 会刷 updatedAt，软删时间要在 put 后落
	const freshSuperseded = seed(engine, '刚被合并的卡', Category.FACT, 0.5);
	freshSuperseded.status = Status.SUPERSEDED;
	engine.store.put(freshSuperseded);
	freshSuperseded.updatedAt = Date.now() - 2 * 86400000;
	const oldCold = seed(engine, '淡忘已久的老事实', Category.FACT, 0.3);
	oldCold.tier = Tier.COLD;
	oldCold.lastAccessed = Date.now() - 40 * 86400000; // 40 天未访问 > 30 天
	engine.store.put(oldCold);
	const freshCold = seed(engine, '刚降冷的卡', Category.FACT, 0.4);
	freshCold.tier = Tier.COLD;
	freshCold.lastAccessed = Date.now() - 3 * 86400000;
	engine.store.put(freshCold);
	const pinnedCold = seed(engine, '用户显式记住的', Category.FACT, 0.8, true);
	pinnedCold.tier = Tier.COLD;
	pinnedCold.lastAccessed = Date.now() - 40 * 86400000;
	engine.store.put(pinnedCold);
	const active = seed(engine, '正常活跃卡', Category.FACT, 0.6);

	const stats = purgeStale(engine.store, {});
	assert.equal(stats.superseded, 1);
	assert.equal(stats.cold, 1);
	assert.equal(engine.store.get(oldSuperseded.id), undefined);
	assert.equal(engine.store.get(oldCold.id), undefined);
	assert.ok(engine.store.get(freshSuperseded.id)); // 14 天缓冲带内
	assert.ok(engine.store.get(freshCold.id));       // 30 天内
	assert.ok(engine.store.get(pinnedCold.id));      // pinned 豁免
	assert.ok(engine.store.get(active.id));
});

test('expireStaleFacts：过期任务卡软删入归档，进行中/新卡不问 LLM', async () => {
	const { engine } = await makeEngine();
	const stale = seed(engine, '用户有健康报告待完成，睡前汇报三个数值', Category.COMMITMENT, 1);
	stale.createdAt = Date.now() - 10 * 86400000;
	engine.store.put(stale);
	const ongoing = seed(engine, '用户计划下周考数学', Category.FACT, 0.6);
	ongoing.createdAt = Date.now() - 10 * 86400000;
	engine.store.put(ongoing);
	const fresh = seed(engine, '用户需要明天带卷子', Category.FACT, 0.6); // 任务词但未满 7 天
	const noTask = seed(engine, '用户喜欢喝碳酸饮料', Category.PREFERENCE, 0.6);
	noTask.createdAt = Date.now() - 10 * 86400000;
	engine.store.put(noTask);

	engine.chat = makeFakeChat([
		JSON.stringify({ expired: true, reason: '报告已交，期限已过' }),
		JSON.stringify({ expired: false, reason: '计划仍在推进' })
	]);
	const stats = await expireStaleFacts(engine.store, engine.chat, {}, engine.tiers);
	assert.equal(stats.checked, 2);                                  // 只看满 7 天的任务词卡
	assert.equal(stats.expired, 1);
	assert.equal(engine.store.get(stale.id).status, Status.SUPERSEDED);
	assert.equal(engine.store.get(ongoing.id).status, Status.ACTIVE);
	assert.equal(engine.store.get(fresh.id).status, Status.ACTIVE);   // 未满龄没进候选
	assert.equal(engine.store.get(noTask.id).status, Status.ACTIVE);  // 非任务词没进候选
	assert.match(await engine.searchCold('健康报告'), /健康报告/);    // 过期也进归档留底
	assert.equal(engine.chat.calls(), 2);
});

test('expireStaleFacts：LLM 回包只认 expired=true，坏包不动卡', async () => {
	const { engine } = await makeEngine();
	const stale = seed(engine, '用户需将上下文从8192降至4096', Category.FACT, 0.5);
	stale.createdAt = Date.now() - 10 * 86400000;
	engine.store.put(stale);
	engine.chat = makeFakeChat(['{"expired": false, "reason": "x"}', 'not json at all']);
	await expireStaleFacts(engine.store, engine.chat, {}, engine.tiers);
	assert.equal(engine.store.get(stale.id).status, Status.ACTIVE); // 两次都没认过期
});

test('碎片吸收：短卡与近邻 0.80~0.92 也进合并候选', async () => {
	const merged = JSON.stringify({ content: '用户有感冒，伴随头痛喉咙痛（合并后）' });
	const { engine } = await makeEngine({ promoteScore: 0.99 });
	// 手工构造余弦 0.85 的单位向量：cos=0.85, sin=0.5268
	const a = seed(engine, '用户有感冒', Category.FACT, 0.7);
	const b = seed(engine, '用户有感冒伴随头痛和喉咙痛的症状记录', Category.FACT, 0.5);
	a.embedding = unitVec(0);
	b.embedding = [0.85, 0.526783, ...new Array(DIM - 2).fill(0)];
	engine.store.put(a);
	engine.store.put(b);
	engine.chat = makeFakeChat([merged]);
	const stats = await engine.maintenance();
	assert.equal(stats.merged, 1); // 旧阈值 0.92 抓不到的 0.85 对，靠短卡小灶并掉
	assert.match(engine.store.get(a.id).content, /合并后/);
});

test('重试队列：入队去重、重放计数、满次数放弃', async () => {
	const dialog = [{ role: 'user', content: '我喜欢喝碳酸饮料' }];
	let entries = [];
	const r1 = enqueueRetry(entries, { sessionId: 's1', dialog, options: {} });
	entries = r1.entries;
	assert.equal(r1.added, true);
	assert.equal(entries.length, 1);
	// 同会话同末条用户消息 → 重复失败不再堆叠
	const r2 = enqueueRetry(entries, { sessionId: 's1', dialog, options: {} });
	assert.equal(r2.added, false);
	assert.equal(r2.entries.length, 1);

	// 重放：第一回全失败（计数+1），第二回成功移除
	let failFirst = true;
	const run = async () => {
		if (failFirst) { failFirst = false; throw new Error('LLM HTTP 500'); }
	};
	const d1 = await drainRetryQueue(entries, run);
	assert.equal(d1.fail, 1);
	assert.equal(d1.entries.length, 1);
	assert.equal(d1.entries[0].attempts, 1);
	const d2 = await drainRetryQueue(d1.entries, run);
	assert.equal(d2.ok, 1);
	assert.equal(d2.entries.length, 0);

	// 5 次都失败 → 放弃出清
	entries = enqueueRetry([], { sessionId: 's2', dialog, options: {} }).entries;
	const alwaysFail = async () => { throw new Error('timeout'); };
	let d = await drainRetryQueue(entries, alwaysFail);
	d = await drainRetryQueue(d.entries, alwaysFail);
	d = await drainRetryQueue(d.entries, alwaysFail);
	d = await drainRetryQueue(d.entries, alwaysFail);
	d = await drainRetryQueue(d.entries, alwaysFail);
	assert.equal(d.entries.length, 0); // 第 5 次失败后不再保留
});

test('重试队列：文件读写往返、不存在视为空', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'dshretry-'));
	const path = join(dir, 'retry-queue.json');
	assert.deepEqual(await loadRetryQueue(path), []); // ENOENT → []
	const dialog = [{ role: 'user', content: '明天要考数学' }];
	const entries = enqueueRetry([], { sessionId: 's1', dialog, options: { groupMode: true } }).entries;
	await saveRetryQueue(path, entries);
	const loaded = await loadRetryQueue(path);
	assert.equal(loaded.length, 1);
	assert.equal(loaded[0].options.groupMode, true);
	assert.deepEqual(loaded[0].dialog, dialog);
});

// ----------------------------------------------------------------------
// v0.4 云端路由 + 记忆导出
// ----------------------------------------------------------------------
test('makeDshChatFn：text-delta 累积、finish error 抛错、未配置路由报清晰错误', async () => {
	const fakeLlm = {
		stream: async function* () {
			yield { type: 'text-delta', text: '{"content":' };
			yield { type: 'text-delta', text: ' "合并后"}' };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	const chat = makeDshChatFn(() => fakeLlm, () => ({ provider: 'zai-coding-cn', model: 'glm-5.3-flash' }));
	const text = await chat([{ role: 'user', content: '合并一下' }]);
	assert.equal(text, '{"content": "合并后"}');

	// finish 带 error reason → 抛错（管线会走重试队列）
	const failLlm = {
		stream: async function* () {
			yield { type: 'finish', reason: { kind: 'error', failure: { message: '余额不足' } } };
		}
	};
	const chat2 = makeDshChatFn(() => failLlm, () => ({ provider: 'p', model: 'm' }));
	await assert.rejects(chat2([{ role: 'user', content: 'x' }]), /余额不足/);

	// provider/model 缺一 → 配置指引
	const chat3 = makeDshChatFn(() => fakeLlm, () => ({ provider: '', model: '' }));
	await assert.rejects(chat3([{ role: 'user', content: 'x' }]), /dshProvider/);

	// llm 服务不可达 → 报服务未注入
	const chat4 = makeDshChatFn(() => undefined, () => ({ provider: 'p', model: 'm' }));
	await assert.rejects(chat4([{ role: 'user', content: 'x' }]), /llm 服务未注入/);
});

test('makeDshChatFn：请求带 provider/model/signal，消息转 user 线格式', async () => {
	let seen;
	const fakeLlm = {
		stream: async function* (request) {
			seen = request;
			yield { type: 'text-delta', text: 'ok' };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	const chat = makeDshChatFn(() => fakeLlm, () => ({ provider: 'qwen-token-plan-cn', model: 'qwen3-max' }));
	await chat([{ role: 'user', content: '提取事实' }]);
	assert.equal(seen.provider, 'qwen-token-plan-cn');
	assert.equal(seen.model, 'qwen3-max');
	assert.equal(seen.messages.length, 1);
	assert.equal(seen.messages[0].role, 'user');
	assert.equal(seen.messages[0].content[0].type, 'text');
	assert.equal(seen.messages[0].content[0].text, '提取事实');
	assert.ok(seen.signal); // 超时保护在场
});

test('v1.2.0 parseFallbackModels：空/缺省/空数组都返回空列表', () => {
	assert.deepEqual(parseFallbackModels(''), { list: [], warnings: [] });
	assert.deepEqual(parseFallbackModels(undefined), { list: [], warnings: [] });
	assert.deepEqual(parseFallbackModels('[]'), { list: [], warnings: [] });
});

test('v1.2.0 parseFallbackModels：静态与 auto 条目解析', () => {
	const { list, warnings } = parseFallbackModels('[{"provider":"deepseek-account","model":"deepseek-flash"},{"provider":"auto"}]');
	assert.equal(warnings.length, 0);
	assert.deepEqual(list, [
		{ provider: 'deepseek-account', model: 'deepseek-flash', auto: false },
		{ provider: 'auto', model: null, auto: true }
	]);
});

test('v1.2.0 parseFallbackModels：坏 JSON 与坏条目不抛，进 warnings', () => {
	const bad = parseFallbackModels('{不是数组');
	assert.deepEqual(bad.list, []);
	assert.ok(bad.warnings.length > 0, '坏 JSON 必须给警告');
	const items = parseFallbackModels('[{"provider":"","model":"m"},{"provider":"p","model":""},{"provider":"p2","model":"m2"}]');
	assert.equal(items.list.length, 1, '缺 provider / 缺 model 的条目跳过');
	assert.equal(items.list[0].provider, 'p2');
	assert.ok(items.warnings.length >= 2);
	// auto 条目上的 model 不静默丢：条目保留，但给警告
	const autoWithModel = parseFallbackModels('[{"provider":"auto","model":"gpt-4"}]');
	assert.deepEqual(autoWithModel.list, [{ provider: 'auto', model: null, auto: true }]);
	assert.ok(autoWithModel.warnings.some((w) => w.includes('auto')), 'auto 条目的 model 必须提示被忽略');
	// 缺 provider 的警告不得 dump 条目原文（可能含手写 apiKey）
	const secretish = parseFallbackModels('[{"apiKey":"sk-should-not-leak","model":"m"}]');
	assert.ok(secretish.warnings.every((w) => !w.includes('sk-should-not-leak')), '警告不能带出原文片段');
});

// ----------------------------------------------------------------------
// v1.2.0 dsh 路由备选轮换（审查要求：轮换主流程必须有测试）
// ----------------------------------------------------------------------
/**
 * 造一个假 llm 服务：按 "provider/model" 决定该候选的行为，并记录调用顺序。
 * behavior: 'ok'（默认）/ 'throw'（连接失败）/ 'error-reason'（finish reason=error）/ 'hang'（等 abort）
 */
function makeRotatingLlm(behaviors = {}, { providers = [], models = {} } = {}) {
	const calls = [];
	const llm = {
		calls,
		async *stream(request) {
			const key = `${request.provider}/${request.model}`;
			calls.push(key);
			const behavior = behaviors[key] ?? 'ok';
			if (behavior === 'throw') throw new Error(`${key} 连接失败`);
			if (behavior === 'error-reason') {
				yield { type: 'finish', reason: { kind: 'error', failure: { message: `${key} no adapter` } } };
				return;
			}
			if (behavior === 'hang') {
				await new Promise((resolve, reject) => {
					if (request.signal?.aborted) {
						reject(new Error('aborted'));
						return;
					}
					request.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
				});
				return;
			}
			yield { type: 'text-delta', text: `reply-${key}` };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
		listProviders: () => providers,
		listModels: async (id) => {
			const entry = models[id];
			if (entry instanceof Error) throw entry;
			return entry ?? [];
		}
	};
	return llm;
}

test('v1.2.0 轮换：主模型失败按序换备选，首个成功即停', async () => {
	const llm = makeRotatingLlm({ 'main/m1': 'throw', 'alt/a1': 'ok', 'alt/a2': 'ok' });
	const lines = [];
	const chat = makeDshChatFn(
		() => llm,
		() => ({
			provider: 'main',
			model: 'm1',
			timeoutMs: 5000,
			fallbacks: [{ provider: 'alt', model: 'a1' }, { provider: 'alt', model: 'a2' }]
		}),
		(line) => lines.push(line)
	);
	assert.equal(await chat([{ role: 'user', content: 'hi' }]), 'reply-alt/a1');
	assert.deepEqual(llm.calls, ['main/m1', 'alt/a1'], 'a2 不该被调用');
	assert.ok(lines.some((l) => l.includes('备选生效')), '切换必须留日志');
});

test('v1.2.0 轮换：同一组合不重复试（主模型也写在备选里/备选自重复）', async () => {
	const llm = makeRotatingLlm({ 'main/m1': 'error-reason', 'alt/a1': 'ok' });
	const chat = makeDshChatFn(() => llm, () => ({
		provider: 'main',
		model: 'm1',
		timeoutMs: 5000,
		fallbacks: [
			{ provider: 'main', model: 'm1' },   // 与主模型重复
			{ provider: 'alt', model: 'a1' },
			{ provider: 'alt', model: 'a1' }     // 备选自重复
		]
	}));
	assert.equal(await chat([{ role: 'user', content: 'hi' }]), 'reply-alt/a1');
	assert.deepEqual(llm.calls, ['main/m1', 'alt/a1']);
});

test('v1.2.0 轮换：主模型未配置时跳过主模型直接走备选并留日志', async () => {
	const llm = makeRotatingLlm({ 'alt/a1': 'ok' });
	const lines = [];
	const chat = makeDshChatFn(
		() => llm,
		() => ({ provider: '', model: '', timeoutMs: 5000, fallbacks: [{ provider: 'alt', model: 'a1' }] }),
		(line) => lines.push(line)
	);
	assert.equal(await chat([{ role: 'user', content: 'hi' }]), 'reply-alt/a1');
	assert.deepEqual(llm.calls, ['alt/a1']);
	assert.ok(lines.some((l) => l.includes('主模型未配置')), '兜底路径必须留痕');
});

test('v1.2.0 轮换：外部主动取消不轮换，原样抛', async () => {
	const llm = makeRotatingLlm({ 'main/m1': 'hang', 'alt/a1': 'ok' });
	const chat = makeDshChatFn(() => llm, () => ({
		provider: 'main',
		model: 'm1',
		timeoutMs: 5000,
		fallbacks: [{ provider: 'alt', model: 'a1' }]
	}));
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(() => chat([{ role: 'user', content: 'hi' }], { signal: controller.signal }));
	assert.deepEqual(llm.calls, ['main/m1'], '外部取消后不该试备选');
});

test('v1.2.0 轮换：auto 展开跳过已试组合，且单 provider 抛错不阻塞其余 provider', async () => {
	const llm = makeRotatingLlm(
		{ 'main/m1': 'throw', 'p2/y': 'ok' },
		{
			providers: [{ id: 'p1' }, { id: 'p2' }, { id: 'main' }],
			models: { p1: new Error('未登录'), p2: [{ id: 'y' }], main: [{ id: 'm1' }] }
		}
	);
	const lines = [];
	const chat = makeDshChatFn(
		() => llm,
		() => ({ provider: 'main', model: 'm1', timeoutMs: 5000, fallbacks: parseFallbackModels('[{"provider":"auto"}]').list }),
		(line) => lines.push(line)
	);
	assert.equal(await chat([{ role: 'user', content: 'hi' }]), 'reply-p2/y');
	assert.deepEqual(llm.calls, ['main/m1', 'p2/y'], 'p1 坏掉不能连坐，main/m1 已试过不再试');
	assert.ok(lines.some((l) => l.includes('p1')), '坏 provider 必须留日志');
});

test('v1.2.0 轮换：全失败文案带已试数量；auto 零候选给可诊断文案；超出总预算即停', async () => {
	// ① 全静态失败
	const allFail = makeRotatingLlm({ 'main/m1': 'throw', 'alt/a1': 'throw' });
	const chatAll = makeDshChatFn(() => allFail, () => ({
		provider: 'main',
		model: 'm1',
		timeoutMs: 5000,
		fallbacks: [{ provider: 'alt', model: 'a1' }]
	}));
	await assert.rejects(() => chatAll([{ role: 'user', content: 'x' }]), /已试 2 个/);

	// ② 主模型未配 + auto 一个候选都拉不到 → 可诊断文案（不是「已试 0 个：未知错误」）
	const noCatalog = makeRotatingLlm({}, { providers: [] });
	const chatEmpty = makeDshChatFn(() => noCatalog, () => ({
		provider: '',
		model: '',
		timeoutMs: 5000,
		fallbacks: parseFallbackModels('[{"provider":"auto"}]').list
	}));
	await assert.rejects(() => chatEmpty([{ role: 'user', content: 'x' }]), /无可尝试的候选/);

	// ③ 四个候选全挂起：总预算 2×timeout 用尽即抛，不会 N×timeout 无限等
	const hanging = makeRotatingLlm({ 'a/1': 'hang', 'a/2': 'hang', 'a/3': 'hang', 'a/4': 'hang' });
	const chatBudget = makeDshChatFn(() => hanging, () => ({
		provider: 'a',
		model: '1',
		timeoutMs: 40,
		fallbacks: [{ provider: 'a', model: '2' }, { provider: 'a', model: '3' }, { provider: 'a', model: '4' }]
	}));
	await assert.rejects(() => chatBudget([{ role: 'user', content: 'x' }]), /总预算/);
	// 预算 = 2 × 40ms：两次尝试各吃满 40ms 就该停手，第 3/4 个候选不再发起
	// （把 budgetMs 改成 1× 或去掉预算都该让这条变红）
	assert.equal(hanging.calls.length, 2, '预算用尽后不该再发起注定失败的尝试');
});

test('导出：md 按 scope/tier 分节、json 同构可回读', async () => {
	const { engine } = await makeEngine();
	const g1 = seed(engine, '用户喜欢喝碳酸饮料', Category.PREFERENCE, 0.65);
	g1.tier = Tier.HOT;
	engine.store.put(g1);
	const im1 = seed(engine, '群友Alice是班里的课代表', Category.FACT, 0.6);
	im1.scope = 'im';
	engine.store.put(im1);
	const dead = seed(engine, '被合并的旧卡', Category.FACT, 0.3);
	dead.status = Status.SUPERSEDED;
	engine.store.put(dead);

	const dir = await mkdtemp(join(tmpdir(), 'dshexport-'));
	const md = await exportStore(engine.store, dir, 'md');
	assert.match(md.path, /memory-export-\d{8}-\d{4}\.md$/);
	const mdText = await readFile(md.path, 'utf8');
	assert.match(mdText, /## 桌面\/全局记忆/);
	assert.match(mdText, /### 热层/);
	assert.match(mdText, /用户喜欢喝碳酸饮料/);
	assert.match(mdText, /## 群聊\/IM 记忆/);
	assert.doesNotMatch(mdText, /被合并的旧卡/); // 只导活跃卡
	assert.equal(md.count, 2);

	const js = await exportStore(engine.store, dir, 'json');
	const parsed = JSON.parse(await readFile(js.path, 'utf8'));
	assert.equal(parsed.cards.length, 2); // superseded 不导
	assert.ok(parsed.cards.every((c) => c.content && Array.isArray(c.embedding)));
});

test('自动导出：未配目录不动、24h 内节流、过期补导', async () => {
	const { engine } = await makeEngine();
	seed(engine, '导出节流测试卡', Category.FACT, 0.5);
	const dir = await mkdtemp(join(tmpdir(), 'dshautoexp-'));

	// 未配置 → 不动
	assert.equal((await autoExportMemory(engine.store, { exportDir: '' }, 'x')).exported, false);
	// 首次 → 导出
	const first = await autoExportMemory(engine.store, { exportDir: dir, exportFormat: 'md' }, 'x');
	assert.equal(first.exported, true);
	// 刚导过 → 节流
	assert.equal((await autoExportMemory(engine.store, { exportDir: dir, exportFormat: 'md' }, 'x')).exported, false);
	// 把导出件 mtime 拨回 25h 前 → 再导
	const files = (await readdir(dir)).filter((f) => f.endsWith('.md'));
	const old = new Date(Date.now() - 25 * 3600 * 1000);
	await utimes(join(dir, files[0]), old, old);
	assert.equal((await autoExportMemory(engine.store, { exportDir: dir, exportFormat: 'md' }, 'x')).exported, true);
});

// ----------------------------------------------------------------------
// v0.4.4 模型目录聚合（host 侧）
// ----------------------------------------------------------------------
test('collectModelCatalog：三源聚合、空 provider 隐藏、不可达降级', async () => {
	const fetchImpl = async (url) => {
		if (url.endsWith('/api/tags')) {
			return { json: async () => ({ models: [{ name: 'qwen3:4b' }, { model: 'bge-m3' }] }) };
		}
		if (url.endsWith('/v1/models')) {
			if (url.includes('8080')) return { json: async () => ({ data: [{ id: 'qwen3.6-35b-a3b' }] }) };
			throw new Error('ECONNREFUSED');
		}
		throw new Error('unexpected ' + url);
	};
	const llm = {
		listProviders: () => [
			{ id: 'deepseek-account', name: 'DeepSeek Account' },
			{ id: 'zai-coding-cn', name: '智谱' },
			{ id: 'offline-x', name: 'X' }
		],
		listModels: async (id) => {
			if (id === 'deepseek-account') return [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }];
			if (id === 'zai-coding-cn') return [{ id: 'glm-5.3-flash', name: 'GLM' }, { id: 'glm-5.3' }];
			if (id === 'offline-x') return [];
			throw new Error('no');
		}
	};
	const catalog = await collectModelCatalog({
		ollamaBaseUrl: 'http://127.0.0.1:11434/v1',
		runtimes: [{ id: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080' }],
		llm,
		fetchImpl
	});
	assert.equal(catalog.ollama.ok, true);
	assert.deepEqual(catalog.ollama.models, ['qwen3:4b', 'bge-m3']);
	assert.equal(catalog.runtimes[0].ok, true);
	assert.deepEqual(catalog.runtimes[0].models, ['qwen3.6-35b-a3b']);
	// 空列表的 provider 被隐藏（= 未激活），其余按 listProviders 顺序保留
	assert.deepEqual(catalog.cloud.map((c) => c.provider), ['deepseek-account', 'zai-coding-cn']);
	assert.equal(catalog.cloud[0].models[0].id, 'deepseek-flash');
});

test('collectModelCatalog：全不可达时降级不抛错（ollama/运行时/cloud 空）', async () => {
	const fetchImpl = async () => { throw new Error('refused'); };
	const catalog = await collectModelCatalog({
		ollamaBaseUrl: 'http://127.0.0.1:11434/v1',
		runtimes: [{ id: 'a', baseUrl: 'http://127.0.0.1:9999' }],
		llm: null,
		fetchImpl
	});
	assert.equal(catalog.ollama.ok, false);
	assert.equal(catalog.runtimes[0].ok, false);
	assert.deepEqual(catalog.cloud, []);
});

test('parseRuntimeList/stripV1：解析容错、apiKey 归一与端点归一', () => {
	assert.deepEqual(parseRuntimeList(''), []);
	assert.deepEqual(parseRuntimeList('bad json'), []);
	assert.deepEqual(parseRuntimeList('[{"id":"llama.cpp","baseUrl":"http://127.0.0.1:8080"}]'),
		[{ id: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080', apiKey: '' }]);
	assert.deepEqual(parseRuntimeList('[{"id":"deepseek","baseUrl":"https://api.deepseek.com/v1","apiKey":"sk-123"}]'),
		[{ id: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-123' }]);
	assert.equal(stripV1('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434');
	assert.equal(stripV1('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
	assert.equal(stripV1(''), '');
});

test('collectModelCatalog：端点 apiKey 走 Authorization 头拉模型', async () => {
	let seenHeaders;
	const fetchImpl = async (url, options) => {
		if (url.endsWith('/v1/models')) {
			seenHeaders = options?.headers;
			return { json: async () => ({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }) };
		}
		throw new Error('refused');
	};
	const catalog = await collectModelCatalog({
		ollamaBaseUrl: 'http://127.0.0.1:11434/v1',
		runtimes: [{ id: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-abc' }],
		llm: null,
		fetchImpl
	});
	assert.equal(catalog.runtimes[0].ok, true);
	assert.deepEqual(catalog.runtimes[0].models, ['deepseek-chat', 'deepseek-reasoner']);
	assert.deepEqual(seenHeaders, { Authorization: 'Bearer sk-abc' });
});

// ----------------------------------------------------------------------
// v0.6.0 工作区分离
// ----------------------------------------------------------------------
test('workspaceKeyOf/resolveWorkspaceKey：末级目录名归一、同名去歧义、异常输入兜底', () => {
	assert.equal(workspaceKeyOf('C:\\Users\\alice\\.dsh\\workspace\\dsh-memory'), 'dsh-memory');
	assert.equal(workspaceKeyOf('E:\\notes'), 'notes');
	assert.equal(workspaceKeyOf('C:\\Users\\alice\\.dsh\\workspace'), 'workspace');
	assert.equal(workspaceKeyOf(''), GENERAL_WORKSPACE);          // 空 cwd
	assert.equal(workspaceKeyOf('D:\\'), GENERAL_WORKSPACE);       // 纯盘符
	assert.equal(workspaceKeyOf(null), GENERAL_WORKSPACE);         // 异常输入
	// 大小写与分隔符变体归同一个键
	assert.equal(workspaceKeyOf('C:/USERS/ALICE/.dsh/workspace/Notes/'), 'notes');
	// 同名目录去歧义：不同路径的 notes，后来者加短 hash 后缀
	const registry = new Map();
	assert.equal(resolveWorkspaceKey('E:\\notes', registry), 'notes');
	assert.equal(resolveWorkspaceKey('C:\\doc\\notes', registry), 'notes~' + shortHash('c:/doc/notes'));
	assert.equal(resolveWorkspaceKey('E:\\notes', registry), 'notes'); // 原键稳定复用
});

test('workspaceVisible：通用卡处处可见，工作区卡只在本区可见，null 不过滤', () => {
	assert.equal(workspaceVisible('*', 'notes'), true);
	assert.equal(workspaceVisible(undefined, 'notes'), true); // 旧卡缺字段按通用
	assert.equal(workspaceVisible('notes', 'notes'), true);
	assert.equal(workspaceVisible('workspace', 'notes'), false);
	assert.equal(workspaceVisible('notes', null), true);      // null = 不做工作区过滤
	assert.equal(workspaceVisible('notes', GENERAL_WORKSPACE), true); // 未识别 cwd 全放行
});

test('工作区分离：召回按 ws 过滤，热块按工作区渲染', async () => {
	const { engine } = await makeEngine();
	const gen = seed(engine, '用户喜欢喝碳酸饮料', Category.PREFERENCE, 0.9);
	const wsCard = seed(engine, 'dsh-memory 插件正在开发 v0.6.0 工作区分离', Category.FACT, 0.9);
	wsCard.ws = 'workspace';
	engine.store.put(wsCard);
	// notes 会话：只召回通用卡（查询与两张卡都字面重合，确保余弦>0）
	const query = '用户喜欢喝什么饮料？顺便问下插件开发进度';
	const notes = await engine.recall(query, 5, { workspace: 'notes' });
	assert.ok(notes.length > 0);
	assert.ok(notes.every((h) => h.card.ws !== 'workspace'));
	// workspace 会话：两张都可见
	const wsHits = await engine.recall(query, 5, { workspace: 'workspace' });
	assert.ok(wsHits.some((h) => h.card.id === wsCard.id));
	assert.ok(wsHits.some((h) => h.card.id === gen.id));
	// 不过滤（IM/隔离关闭）：全可见
	const all = await engine.recall(query, 5, { workspace: null });
	assert.ok(all.some((h) => h.card.id === wsCard.id));
	// 热块：hot 层分区渲染
	gen.tier = 'hot';
	wsCard.tier = 'hot';
	engine.store.put(gen);
	engine.store.put(wsCard);
	assert.match(engine.hotBlock('workspace'), /v0\.6\.0/);
	assert.doesNotMatch(engine.hotBlock('notes'), /v0\.6\.0/);
	assert.match(engine.hotBlock('notes'), /碳酸饮料/); // 通用卡处处在
});

test('写入打标：general=true 归通用，false 挂当前工作区；偏好/约定强制通用', async () => {
	const extract = JSON.stringify({
		facts: [
			{ content: '用户喜欢喝碳酸饮料', category: 'preference', importance: 0.5, general: false }, // 偏好强制通用
			{ content: 'dsh-memory v0.6.0 已完成工作区分离', category: 'fact', importance: 0.6, general: false },
			{ content: '用户在自学 bash 命令', category: 'fact', importance: 0.5 } // 缺省 general=true
		]
	});
	const decide = JSON.stringify({
		decisions: [
			{ action: 'ADD', fact_index: 0, card_id: null, content: null },
			{ action: 'ADD', fact_index: 1, card_id: null, content: null },
			{ action: 'ADD', fact_index: 2, card_id: null, content: null }
		]
	});
	const { engine } = await makeEngine();
	engine.chat = makeFakeChat([extract, decide]);
	await engine.remember([{ role: 'user', content: '聊聊近况' }], { workspace: 'workspace' });
	const byContent = (kw) => engine.store.all().find((c) => c.content.includes(kw));
	assert.equal(byContent('碳酸饮料').ws, '*');       // 偏好强制通用
	assert.equal(byContent('v0.6.0').ws, 'workspace'); // 项目卡挂当前工作区
	assert.equal(byContent('bash').ws, '*');           // 缺省按通用
});

test('跨工作区去重隔离：别的工作区同名事实不压制本区 ADD', async () => {
	const extract = JSON.stringify({
		facts: [{ content: '便宜且稳定的内存品牌缺货', category: 'fact', importance: 0.6, general: false }]
	});
	const decide = JSON.stringify({
		decisions: [{ action: 'ADD', fact_index: 0, card_id: null, content: null }]
	});
	const { engine } = await makeEngine();
	const elsewhere = seed(engine, '便宜且稳定的内存品牌缺货', Category.FACT, 0.9);
	elsewhere.ws = 'notes';
	engine.store.put(elsewhere);
	engine.chat = makeFakeChat([extract, decide]);
	const report = await engine.remember([{ role: 'user', content: '内存到货没' }], { workspace: 'workspace' });
	assert.equal(report.added.length, 1); // 没被 notes 区的同文卡去重掉
	assert.equal(engine.store.get(report.added[0]).ws, 'workspace');
	// 同工作区内仍会被确定性去重挡住
	engine.chat = makeFakeChat([extract, decide]);
	const again = await engine.remember([{ role: 'user', content: '再说一次' }], { workspace: 'workspace' });
	assert.equal(again.added.length, 0);
	assert.equal(again.deduped, 1);
});

test('维护期热层按工作区分组装配：一个区吃满预算不挤占另一个区', async () => {
	// 小预算让分组效果可见：每区 maxCards=2
	const { engine } = await makeEngine({ hotBudgetChars: 1000, hotMaxCards: 2, promoteScore: 0.3, demoteScore: 0.01 });
	for (let i = 0; i < 3; i += 1) {
		const c = seed(engine, `workspace 区项目进展卡编号${i}号内容`, Category.FACT, 0.9);
		c.ws = 'workspace';
		engine.store.put(c);
	}
	const gen = seed(engine, '用户喜欢喝碳酸饮料通用偏好卡', Category.PREFERENCE, 0.9); // 通用区只有 1 张
	await engine.maintenance();
	// hot('workspace') 视图 = 通用卡 + workspace 卡；只数 workspace 卡验证分组预算
	const wsHot = engine.store.hot('workspace').filter((c) => c.ws === 'workspace');
	const genHot = engine.store.hot('notes'); // notes 视图 = 通用区
	assert.equal(wsHot.length, 2);            // workspace 区自己的预算只装 2 张
	assert.equal(engine.store.all().filter((c) => c.ws === 'workspace' && c.tier === 'warm').length, 1); // 第 3 张留在 warm
	assert.ok(genHot.some((c) => c.id === gen.id)); // 通用区的卡没被 workspace 区挤出热层
});

test('维护期自动合并：跨工作区的近似对不合并', async () => {
	const merged = JSON.stringify({ content: '合并后的陈述' });
	const { engine } = await makeEngine({ promoteScore: 0.99 });
	const a = seed(engine, '插件进展重复陈述卡', Category.FACT, 0.6);
	const b = seed(engine, '插件进展重复陈述卡', Category.FACT, 0.5);
	a.ws = 'workspace';
	b.ws = 'notes'; // 同文不同区
	engine.store.put(a);
	engine.store.put(b);
	engine.chat = makeFakeChat([merged]);
	const stats = await engine.maintenance();
	assert.equal(stats.merged, 0); // 跨 ws 不并：隔离优先于去重
	assert.equal(engine.store.get(a.id).status, 'active');
	assert.equal(engine.store.get(b.id).status, 'active');
});

test('applyLegacyWsMap：按映射打标、标记幂等、坏表/无表零作用', async () => {
	const { engine, dataDir } = await makeEngine();
	const mapped1 = seed(engine, '插件项目进展卡一', Category.FACT, 0.6);
	const mapped2 = seed(engine, '插件项目进展卡二', Category.FACT, 0.6);
	const other = seed(engine, '用户喜欢喝碳酸饮料', Category.PREFERENCE, 0.6);
	const mapPath = join(dataDir, 'ws-map.json');
	const markerPath = join(dataDir, '.ws-migrated');
	const { writeFile } = await import('node:fs/promises');
	await writeFile(mapPath, JSON.stringify({ workspace: [mapped1.id, mapped2.id] }), 'utf8');
	const tagged = await applyLegacyWsMap(engine.store, mapPath, markerPath);
	assert.equal(tagged, 3); // 全库都过了一遍（表外 → '*'）
	assert.equal(engine.store.get(mapped1.id).ws, 'workspace');
	assert.equal(engine.store.get(mapped2.id).ws, 'workspace');
	assert.equal(engine.store.get(other.id).ws, '*');
	// 标记文件存在 → 幂等跳过（改映射也不重打）
	await writeFile(mapPath, JSON.stringify({ notes: [other.id] }), 'utf8');
	assert.equal(await applyLegacyWsMap(engine.store, mapPath, markerPath), 0);
	assert.equal(engine.store.get(other.id).ws, '*');
	// 坏表 / 无表 → 零作用
	const { engine: e2, dataDir: d2 } = await makeEngine();
	seed(e2, '无映射场景卡', Category.FACT, 0.5);
	await writeFile(join(d2, 'ws-map.json'), '{bad json', 'utf8');
	assert.equal(await applyLegacyWsMap(e2.store, join(d2, 'ws-map.json'), join(d2, '.ws-migrated')), 0);
	assert.equal(await applyLegacyWsMap(e2.store, join(d2, 'nope.json'), join(d2, '.ws-migrated')), 0);
});

// ----------------------------------------------------------------------
// v1.1.0 淘汰加速：任期制（MemOS）/ 任期复核（agent 唯一决策点）/ S+1（MemoryBank）
// 依据：《记忆淘汰机制调研-2026-11-22.md》，Poka 2026-11-22 拍板。
// ----------------------------------------------------------------------

test('v1.1.0 任期制：闲置超期的 hot 卡让出席位回 warm，promote 不接回（防震荡）', async () => {
	const { engine } = await makeEngine({ promoteScore: 0.3 });
	const card = seed(engine, '长期未用的高分常驻卡样本', Category.FACT, 0.9);
	card.tier = Tier.HOT;
	engine.store.put(card);
	age(engine, card, 10); // idle 10 天 > 任期 7 天
	const stats = await engine.maintenance();
	assert.equal(stats.tenureOut, 1);
	assert.equal(engine.store.get(card.id).tier, Tier.WARM); // 让出席位，不降 cold 不写归档
	// 分数仍过 promote 线（0.9×fresh(10d)≈0.33 > 0.3）但 idle 约束禁止直升——防"出局又回巢"
	const stats2 = await engine.maintenance();
	assert.equal(stats2.promoted, 0);
	assert.equal(engine.store.get(card.id).tier, Tier.WARM);
});

test('v1.1.0 任期出局后：召回刷新 lastAccessed 才能重回 hot（行为换席位）', async () => {
	const { engine } = await makeEngine({ promoteScore: 0.3 });
	const card = seed(engine, '被再次提起的记忆卡', Category.FACT, 0.9);
	card.tier = Tier.HOT;
	engine.store.put(card);
	age(engine, card, 10);
	await engine.maintenance();
	assert.equal(engine.store.get(card.id).tier, Tier.WARM);
	await engine.recall('记忆卡', 3); // 真被用到：lastAccessed 刷新 + halfLifeBoost+1
	const refreshed = engine.store.get(card.id);
	assert.ok(Date.now() - refreshed.lastAccessed < 60000);
	assert.ok(refreshed.halfLifeBoost > 0);
	await engine.maintenance(); // 重装：idle 已重置 → 凭分回 hot
	assert.equal(engine.store.get(card.id).tier, Tier.HOT);
});

test('v1.1.0 任期复核 keep：agent 判长期有效 → 刷新任期，继续常驻', async () => {
	const chat = makeFakeChat([JSON.stringify({ verdict: 'keep', reason: '长期偏好' })]);
	const { engine } = await makeEngine({ promoteScore: 0.3 }, chat);
	const card = seed(engine, '用户的核心长期偏好陈述', Category.FACT, 0.9);
	card.tier = Tier.HOT;
	engine.store.put(card);
	age(engine, card, 10);
	const stats = await engine.maintenance();
	assert.equal(stats.tenureChecked, 1);
	assert.equal(stats.tenureKeep, 1);
	const after = engine.store.get(card.id);
	assert.ok(Date.now() - after.lastAccessed < 60000); // 任期计时已重置
	assert.equal(after.tier, Tier.HOT); // 复核 keep → 重装仍在席位
});

test('v1.1.0 任期复核 archive：agent 判已失效 → 软删进归档', async () => {
	const chat = makeFakeChat([JSON.stringify({ verdict: 'archive', reason: '早已完成' })]);
	const { engine, dataDir } = await makeEngine({ promoteScore: 0.3 }, chat);
	const card = seed(engine, '早已完成的一次性待办事项卡', Category.FACT, 0.9);
	card.tier = Tier.HOT;
	engine.store.put(card);
	age(engine, card, 10);
	const stats = await engine.maintenance();
	assert.equal(stats.tenureArchived, 1);
	const after = engine.store.get(card.id);
	assert.equal(after.status, Status.SUPERSEDED);
	assert.equal(after.tier, Tier.COLD);
	const archive = await readFile(join(dataDir, 'cold', 'archive.md'), 'utf8');
	assert.match(archive, /一次性待办/);
});

test('v1.1.0 任期复核 demote：agent 判过时焦点 → 回 warm 待检索', async () => {
	const chat = makeFakeChat([JSON.stringify({ verdict: 'demote', reason: '曾是焦点' })]);
	const { engine } = await makeEngine({ promoteScore: 0.3 }, chat);
	const card = seed(engine, '曾经的项目焦点状态陈述卡', Category.FACT, 0.9);
	card.tier = Tier.HOT;
	engine.store.put(card);
	age(engine, card, 10);
	const stats = await engine.maintenance();
	assert.equal(stats.tenureDemote, 1);
	assert.equal(engine.store.get(card.id).tier, Tier.WARM);
	assert.equal(engine.store.get(card.id).status, Status.ACTIVE); // 不软删，检索可达
});

test('v1.1.0 任期复核关闭：纯机械任期降级，零 LLM 调用', async () => {
	const chat = makeFakeChat([JSON.stringify({ verdict: 'keep', reason: '不会被用到' })]);
	const { engine } = await makeEngine({ promoteScore: 0.3, hotTenureReview: false }, chat);
	const card = seed(engine, '关闭复核时的机械降级样本卡', Category.FACT, 0.9);
	card.tier = Tier.HOT;
	engine.store.put(card);
	age(engine, card, 10);
	const stats = await engine.maintenance();
	assert.equal(stats.tenureChecked, 0); // 复核没跑
	assert.equal(stats.tenureOut, 1);     // 机械任期照常出局
	assert.equal(chat.calls(), 0);        // 零 LLM 调用
	assert.equal(engine.store.get(card.id).tier, Tier.WARM);
});

test('v1.1.0 旧卡字段回填：initialImportance 上限 0.7、halfLifeBoost 归零', () => {
	const legacy = createCard({ content: '无新字段的旧卡', importance: 1 });
	assert.equal(legacy.initialImportance, 0.7); // 存量顶格卡回填保守下限，回落留空间
	assert.equal(legacy.halfLifeBoost, 0);
	const modern = createCard({ content: '带新字段的卡', importance: 0.5, initialImportance: 0.5, halfLifeBoost: 3 });
	assert.equal(modern.initialImportance, 0.5);
	assert.equal(modern.halfLifeBoost, 3);
});

test('v1.1.0 reinforce 封顶：halfLifeBoost 不超过 halfLifeBoostMax - halfLifeDays', () => {
	const config = { halfLifeDays: 7, halfLifeBoostMax: 30 };
	const card = createCard({ content: '反复被用的卡', importance: 0.5 });
	for (let i = 0; i < 50; i += 1) reinforce(card, config);
	assert.equal(card.halfLifeBoost, 23); // 30 - 7：有效半衰期封顶 30 天，无永久豁免
	assert.equal(card.importance, 0.5);   // importance 永不上涨（防通胀）
	assert.ok(card.accessCount === 50);
});

test('v1.1.0 importance 回落：闲置超半衰期缓降、下限 initialImportance、pinned 豁免', async () => {
	const { engine } = await makeEngine();
	const card = seed(engine, '曾经很火如今闲置的样本记忆', Category.FACT, 1); // reinforce 时代顶到 1
	const pinned = seed(engine, '用户显式记住的持久陈述', Category.FACT, 1, true);
	age(engine, card, 10);
	age(engine, pinned, 10);
	const stats = await engine.maintenance();
	assert.ok(stats.decayed >= 1);
	assert.ok(engine.store.get(card.id).importance < 1);      // 回落了一步（0.05）
	assert.equal(engine.store.get(pinned.id).importance, 1);  // pinned 不回落
	// 多轮回落后收敛到下限不再动
	for (let i = 0; i < 20; i += 1) await engine.maintenance();
	assert.ok(engine.store.get(card.id).importance >= 0.7);   // 下限 initialImportance=0.7
});

// ----------------------------------------------------------------------
// apply() 拆分批 1：配置层抽到 lib/config.js
// ----------------------------------------------------------------------
test('config 默认值表：关键字段与文档一致，两张表不重键', () => {
	// 抽查几个「文档里承诺过默认值」的字段，防止搬表时手抖改值
	assert.equal(SCALAR_DEFAULTS.backupKeep, 5);
	assert.equal(SCALAR_DEFAULTS.debugLogMaxBytes, 5 * 1024 * 1024);
	assert.equal(SCALAR_DEFAULTS.dirtyThreshold, 20);
	assert.equal(SCALAR_DEFAULTS.hotBudgetChars, 2000);
	assert.equal(STRING_DEFAULTS.chatRoute, 'local');
	assert.equal(STRING_DEFAULTS.localRuntimes, '[]');
	assert.equal(STRING_DEFAULTS.dshFallbackModels, '[]');
	assert.equal(STRING_DEFAULTS.exportFormat, 'md');
	assert.equal(STRING_DEFAULTS.vectorStore, 'inline'); // B1：默认 inline=旧格式，合并即零行为变化
	// 表不能空也不能被整段搬丢：搬表最容易的事故是「整个键消失」，抽查抓不住
	assert.ok(Object.keys(SCALAR_DEFAULTS).length >= 30, '标量表键数异常（搬丢了？）');
	assert.ok(Object.keys(STRING_DEFAULTS).length >= 10, '字符串表键数异常（搬丢了？）');
	// 同一字段同时出现在两张表里会让 syncConfig 的覆盖顺序决定行为——禁止
	// 用 Object.hasOwn：`in` 会命中原型链（toString 之类）
	const overlap = Object.keys(SCALAR_DEFAULTS).filter((key) => Object.hasOwn(STRING_DEFAULTS, key));
	assert.deepEqual(overlap, [], '标量表与字符串表不能有重键');
	// 固定参数不暴露为配置
	assert.deepEqual(fixedConfig('D:/mem'), { dataDir: 'D:/mem', pythonTimeoutMs: 180000 });
});

test('pickChatRoute：只认白名单（含空白与大小写），返回值恒在域内', () => {
	const cases = [
		['dsh', 'dsh'],
		[' openai ', 'openai'],
		['   ', 'local'],   // 纯空白：trim 后为空串，是「二次 trim 幂等」的等价前提
		['local', 'local'],
		['cloud', 'local'],
		['DSH', 'local'],   // 大小写不宽容：配错就是配错
		['', 'local'],
		[undefined, 'local'],
		[null, 'local']
	];
	for (const [input, expected] of cases) {
		const route = pickChatRoute(input);
		assert.equal(route, expected, `pickChatRoute(${JSON.stringify(input)})`);
		// 返回值域必须是三档之一——闭包里所有比较点都靠它
		assert.ok(['local', 'openai', 'dsh'].includes(route));
	}
});

// ----------------------------------------------------------------------
// CL-5：python 后端 HTTP 桥（lib/backend.js，此前零覆盖）
// ----------------------------------------------------------------------
/** 用临时 fetch 桩跑一段代码，结束后恢复真 fetch（绝不能永久替换全局）。 */
async function withFetchStub(impl, run) {
	const original = globalThis.fetch;
	globalThis.fetch = impl;
	try {
		return await run();
	} finally {
		globalThis.fetch = original;
	}
}

test('python 后端：HTTP 非 2xx 抛「HTTP <状态> <路径>」；响应体不可解析时异常向上传播', async () => {
	const backend = new PythonBackend({ pythonUrl: 'http://127.0.0.1:65530' }, null);
	await withFetchStub(async () => ({ ok: false, status: 503, json: async () => ({}) }), async () => {
		await assert.rejects(() => backend.recall('q', 3), /python 后端 HTTP 503 .*\/recall/);
		await assert.rejects(() => backend.hotBlock(), /python 后端 HTTP 503 .*\/hot/);
	});
	// json() 自己失败不是后端包装的错，但也不能被静默吞成空结果
	await withFetchStub(async () => ({ ok: true, json: async () => { throw new SyntaxError('Unexpected token <'); } }), async () => {
		await assert.rejects(() => backend.searchCold('k'), /Unexpected token/);
	});
});

test('python 后端：空响应字段回落默认值，URL 尾斜杠归一', async () => {
	const backend = new PythonBackend({ pythonUrl: 'http://127.0.0.1:65530//' }, null);
	assert.equal(backend.url, 'http://127.0.0.1:65530', '构造时把尾斜杠全部去掉');
	const urls = [];
	await withFetchStub(
		async (url) => {
			urls.push(String(url));
			return { ok: true, json: async () => ({}) };
		},
		async () => {
			assert.deepEqual(await backend.recall('q', 3), []);
			assert.equal(await backend.hotBlock(), '[长期记忆]（空）');
			assert.equal(await backend.searchCold('k'), '');
			assert.deepEqual(await backend.forget('x'), []);
		}
	);
	// 一次断言直接锁住「拼接后没有双斜杠」：正反两个方向都查
	for (const url of urls) {
		assert.ok(url.startsWith('http://127.0.0.1:65530/'), `URL 前缀不对：${url}`);
		assert.ok(!url.includes('//', 'http://'.length), `拼接后出现双斜杠：${url}`);
	}
});

test('python 后端 init：自动启动门控与「没配脚本」两条早退路径都不 spawn', async () => {
	const warnings = [];
	const logger = { warn: (m) => warnings.push(m), info: () => {} };
	// ① autoStart=false + 脚本已配：门控必须拦住（否则这里真的会去 spawn python）
	const gated = new PythonBackend(
		{ pythonUrl: 'http://127.0.0.1:65530', pythonAutoStart: false, pythonScript: 'D:/不存在/http_server.py' },
		logger
	);
	await withFetchStub(async () => { throw new Error('ECONNREFUSED'); }, async () => {
		await gated.init(); // 健康检查失败不是错误路径，不该抛
		assert.equal(gated.child, null, 'pythonAutoStart=false 时不该 spawn');
	});
	assert.equal(warnings.length, 0, '门控拦住时连警告都不该有');
	// ② autoStart=true 但没配 pythonScript：只警告不 spawn
	const noScript = new PythonBackend({ pythonUrl: 'http://127.0.0.1:65530', pythonAutoStart: true }, logger);
	await withFetchStub(async () => { throw new Error('ECONNREFUSED'); }, async () => {
		await noScript.init();
		assert.equal(noScript.child, null, '没配 pythonScript 就不该 spawn');
	});
	assert.ok(warnings.some((w) => w.includes('pythonScript')), '要留一条可诊断的警告');
});

test('createBackend：按 backend 配置选实现（python 档不需要引擎依赖）', () => {
	const py = createBackend({ backend: 'python', pythonUrl: 'http://127.0.0.1:8765' }, {}, null);
	assert.equal(py.kind, 'python');
	assert.equal(typeof py.recall, 'function');
	const local = createBackend({ backend: 'local' }, { dataDir: 'D:/x', chat: null, embed: null }, null);
	assert.equal(local.kind, 'local');
});
