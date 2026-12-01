/**
 * 后台维护 —— 衰减无需计算（freshness 是纯函数），只做分层重算。
 *
 * 调度规则（三家都没有的确定性升降级）：
 *  1. 全局降级：score < demote 线 → 降 cold 写归档（hot 成员也不例外；pinned 豁免）
 *  2. 热层重装：剩余 hot 成员按分装入字符预算，装不下的回 warm
 *  3. 升级：非 hot 中 score ≥ promote 线且 hot 有空位 → 升 hot
 *
 * @module dsh-memory/lib/maintenance
 */

import { cosine, decayImportance, scheduleScore, Status, Tier } from './models.js';
import { extractJson } from './llm.js';
import { GENERAL_WORKSPACE } from './workspace.js';

/**
 * @param {import('./store.js').MemoryStore} store
 * @param {import('./tiers.js').TierManager} tiers
 * @param {object} config
 * @returns {Promise<{promoted: number, demoted: number, evicted: number}>}
 */
export async function recomputeTiers(store, tiers, config) {
	const stats = { promoted: 0, demoted: 0, evicted: 0, tenureOut: 0, decayed: 0 };
	const cards = store.all([Status.ACTIVE, Status.PINNED]);
	if (cards.length === 0) return stats;

	const now = Date.now();
	// T5（v1.1.0 淘汰加速）：importance 回落——轻量步，零 token。先落后算分，
	// 本轮调度直接用回落后的值。pinned 豁免（用户显式记住的不松动）。
	for (const card of cards) {
		if (card.status === Status.PINNED) continue;
		if (decayImportance(card, config, now)) {
			store.put(card, { dirty: false }); // 调度状态写入不算脏（dream-C1）
			stats.decayed += 1;
		}
	}
	const scored = cards
		.map((card) => ({ card, score: scheduleScore(card, config, now) }))
		.sort((a, b) => b.score - a.score);

	// ---- 1) 全局降级：分数跌破线就出局，热层不搞终身制 ----
	for (const { card, score } of scored) {
		if (card.status === Status.PINNED) continue; // 用户显式记住的，永不进冷层
		if (score < config.demoteScore && card.tier !== Tier.COLD) {
			card.tier = Tier.COLD;
			store.put(card);
			await tiers.archive(card, 'demoted');
			stats.demoted += 1;
		}
	}

	// ---- 2)+3) 热层重装与升级（v0.6.0 起按工作区分组装配）----
	// 每个工作区（含 '*' 通用域）各享一份 hotBudgetChars/hotMaxCards：
	// 否则一个活跃项目的进展卡会吃光全局热预算，别的目录开聊只剩空块。
	// IM 卡（scope=im）不参与 hot——热块只渲染 global scope（v0.3 起不变）。
	const byWs = new Map();
	for (const entry of scored) {
		if ((entry.card.scope ?? 'global') !== 'global') continue;
		const key = entry.card.ws ?? GENERAL_WORKSPACE;
		let group = byWs.get(key);
		if (!group) {
			group = [];
			byWs.set(key, group);
		}
		group.push(entry);
	}
	// T3（v1.1.0 MemOS 对照）：hot 任期——常驻不搞终身制。闲置超过任期的卡让出席位，
	// 老卡回 hot 只能靠召回刷新 lastAccessed（实证：hot 注入不刷新它，任期判定不被
	// "注入即召回"自我抵消）。任期出局只回 warm 不写归档——数据无损，只是不再常驻。
	const tenureMs = Math.max(1, Number(config.hotTenureDays ?? 7)) * 86400000;
	for (const group of byWs.values()) {
		const hotMembers = [];
		// 2) 重装：任期到期的先出局 → 剩余按分装预算，装不下的回 warm
		for (const { card } of group) {
			if (card.tier !== Tier.HOT) continue;
			const idle = now - (card.lastAccessed ?? card.createdAt ?? now);
			if (idle > tenureMs) {
				card.tier = Tier.WARM;
				store.put(card, { dirty: false }); // 调度状态写入不算脏（dream-C1）
				stats.tenureOut += 1;
				continue;
			}
			if (tiers.fitsHot(hotMembers, card)) {
				hotMembers.push(card);
			} else {
				card.tier = Tier.WARM;
				store.put(card, { dirty: false }); // 调度状态写入不算脏（dream-C1）
				stats.evicted += 1;
			}
		}
		// 3) 升级：够分、任期内（闲置超期的卡不直升——防"出局又高分回巢"震荡）、热层有空位
		for (const { card, score } of group) {
			const idle = now - (card.lastAccessed ?? card.createdAt ?? now);
			if (
				card.tier !== Tier.HOT &&
				idle <= tenureMs &&
				score >= config.promoteScore &&
				tiers.fitsHot(hotMembers, card)
			) {
				card.tier = Tier.HOT;
				store.put(card, { dirty: false }); // 调度状态写入不算脏（dream-C1）
				hotMembers.push(card);
				stats.promoted += 1;
			}
		}
	}

	if (stats.promoted || stats.demoted || stats.evicted || stats.tenureOut) {
		// 维护周期结束，重置本轮命中计数（下一轮重新累计）
		for (const { card } of scored) {
			if (card.hitCount && (card.status === Status.ACTIVE || card.status === Status.PINNED)) {
				card.hitCount = 0;
				store.put(card, { dirty: false }); // 调度状态写入不算脏（dream-C1）
			}
		}
	}

	await store.save();
	return stats;
}

// ---- T4（v1.1.0，MemGPT/Letta 对照）：任期复核 —— agent 参与淘汰的唯一入口 ----
// 机制管确定性（任期判定/降级执行），agent 只做语义判断（这张常驻卡该留该走）。
// 模式抄 expireStaleFacts：候选→逐条问一次→代码执行；agent 只提案，不做执行。

/** 任期复核提示词：keep 保守取向（拿不准就留）。 */
export const TENURE_REVIEW_PROMPT = `你是记忆库管理员。下面这条记忆长期常驻在系统提示的热门区，但已经很久没有被实际使用（闲置超期）。请判断处置：

判断标准：
- 长期有效的稳定事实（身份、偏好、仍在生效的约定/承诺、核心配置、进行中的长期目标）→ keep（继续常驻，刷新任期）
- 一次性任务/承诺/提醒，正常情况下早已完成或失效 → archive（归档出清）
- 曾是焦点但已过时的状态/方案/进展（内容仍在库里可检索）→ demote（退出常驻）

今天距离它最后一次被使用已经过去 {days} 天。

记忆内容：{content}

只输出 JSON：{"verdict": "keep", "reason": "一句话依据"} 或 {"verdict": "demote", "reason": "..."} 或 {"verdict": "archive", "reason": "..."}`;

/**
 * 任期到期复核（v1.1.0）：hot 且闲置超任期的卡，交 LLM 判一次 keep/demote/archive。
 * keep → 刷新 lastAccessed（重置任期，下轮重装自然回席位）；demote → 回 warm；
 * archive → 软删进归档（同 expireStaleFacts 语义）。每轮上限 5 张（4B 速度约束）。
 * @returns {Promise<{checked: number, keep: number, demote: number, archive: number}>}
 */
export async function reviewTenureExpired(store, chat, config, tiers, now = Date.now()) {
	const stats = { checked: 0, keep: 0, demote: 0, archive: 0, touched: [] };
	if (config.hotTenureReview === false) return stats;
	if (typeof chat !== 'function') return stats;
	const tenureMs = Math.max(1, Number(config.hotTenureDays ?? 7)) * 86400000;
	const candidates = store.all([Status.ACTIVE]).filter((card) => {
		if (card.tier !== Tier.HOT) return false;
		return now - (card.lastAccessed ?? card.createdAt ?? now) > tenureMs;
	});
	stats.checked = candidates.length;
	for (const card of candidates.slice(0, 5)) {
		try {
			const days = Math.floor((now - (card.lastAccessed ?? card.createdAt ?? now)) / 86400000);
			const raw = await chat(
				[{ role: 'user', content: TENURE_REVIEW_PROMPT.replace('{days}', String(days)).replace('{content}', card.content) }],
				{ jsonMode: true }
			);
			const verdict = String(extractJson(raw)?.verdict ?? '').trim().toLowerCase();
			if (verdict === 'keep') {
				card.lastAccessed = now; // 复核确认长期有效 → 重置任期计时（调度状态，不算脏）
				card.updatedAt = now;
				store.put(card, { dirty: false });
				stats.keep += 1;
			} else if (verdict === 'archive') {
				card.status = Status.SUPERSEDED;
				card.tier = Tier.COLD;
				card.updatedAt = now;
				store.put(card);
				// dream-B1：改动已入内存 store（落盘在 engine 的 save），先登记 touched 再
				// archive——archive 抛错会被下方 catch 吞掉，漏登记会让 dream 校验误判
				// "计划外"整批回滚（gc.js 同款教训）。注：archive 失败时归档行缺失，
				// 14 天后由 purgeStale 硬删（与 gc 同款取舍）；archive 计数按"成功归档"计。
				stats.touched.push(card.id);
				await tiers.archive(card, 'expired');
				stats.archive += 1;
			} else if (verdict === 'demote') {
				card.tier = Tier.WARM;
				card.updatedAt = now;
				store.put(card, { dirty: false });
				stats.demote += 1;
			}
		} catch {
			/* 单张失败不阻塞整轮 */
		}
	}
	return stats;
}

/** 合并提示词（v0.3.2 自动合并用）：两张高度相似的卡合成一条信息最全的陈述。 */
export const MERGE_PROMPT = `你是记忆库管理员。下面两张卡片内容高度相似，请合并成一条信息最完整的陈述。
规则：保留两张卡的全部有效信息；数值/日期取更新的；去掉重复表述；一句话、独立、完整、无代词。
卡片A：{a}
卡片B：{b}
只输出 JSON：{"content": "合并后的陈述"}`;

/**
 * 维护期自动合并（v0.3.2）：扫**存量**近似卡——写入时的防线只管新增，
 * 历史遗留的近亲对（富化变体、漏网重复）靠这趟打扫。
 *
 * 规则：同 scope 的活跃卡两两余弦 ≥ dupThreshold → LLM 合并 → 重嵌入 →
 * 落败卡软删进归档。每轮最多 maxPairs 对（4B 速度约束）；
 * 无 chat/无对/超 500 张（平方复杂度护栏）时零成本跳过。
 *
 * @returns {Promise<{checked: number, merged: number}>}
 */
export async function autoMergeSimilar(store, chat, embed, config, tiers, maxPairs = 5) {
	const stats = { checked: 0, merged: 0, touched: [] };
	if (config.autoMerge === false) return stats;
	if (typeof chat !== 'function' || typeof embed !== 'function') return stats;
	const cards = store.all();
	if (cards.length < 2 || cards.length > 500) return stats;

	const threshold = Number(config.dupThreshold ?? 0.92);
	// v0.3.4 碎片吸收：短卡（<12 字）与近邻 ≥0.80 也算候选——"用户有感冒"这类
	// 碎片被长卡覆盖时阈值 0.92 抓不到（实测这种对只有 0.5~0.7），给它们开小灶
	const FRAGMENT_MIN_CHARS = 12;
	const FRAGMENT_THRESHOLD = 0.8;
	const pairs = [];
	for (let i = 0; i < cards.length; i += 1) {
		for (let j = i + 1; j < cards.length; j += 1) {
			const a = cards[i];
			const b = cards[j];
			if ((a.scope ?? 'global') !== (b.scope ?? 'global')) continue; // 跨 scope 不并：scope 语义优先
			if ((a.ws ?? GENERAL_WORKSPACE) !== (b.ws ?? GENERAL_WORKSPACE)) continue; // v0.6.0 跨工作区不并：同名事实各存副本是隔离设计，不是重复
			if (!a.embedding || !b.embedding) continue;
			const sim = cosine(a.embedding, b.embedding);
			const shorter = Math.min(a.content.length, b.content.length);
			const hit = sim >= threshold || (shorter < FRAGMENT_MIN_CHARS && sim >= FRAGMENT_THRESHOLD);
			if (hit) pairs.push({ a, b, sim });
		}
	}
	stats.checked = pairs.length;
	if (pairs.length === 0) return stats;
	pairs.sort((x, y) => y.sim - x.sim);

	const touched = new Set();
	for (const { a, b } of pairs) {
		if (stats.merged >= maxPairs) break;
		if (touched.has(a.id) || touched.has(b.id)) continue; // 一轮一卡只参与一次，防链式合并
		try {
			const raw = await chat(
				[{ role: 'user', content: MERGE_PROMPT.replace('{a}', a.content).replace('{b}', b.content) }],
				{ jsonMode: true }
			);
			const content = String(extractJson(raw)?.content ?? '').trim();
			if (!content) continue;
			// 幸存者：重要度高者（平局取更早创建的）；落败者软删进归档
			const keepFirst = a.importance > b.importance
				|| (a.importance === b.importance && a.createdAt <= b.createdAt);
			const [keep, drop] = keepFirst ? [a, b] : [b, a];
			keep.content = content;
			keep.importance = Math.max(a.importance, b.importance);
			keep.embedding = (await embed([content]))[0]; // 用合并文本重嵌入，保证新内容可检索
			keep.lastAccessed = Date.now();
			store.put(keep);
			drop.status = Status.SUPERSEDED;
			drop.tier = Tier.COLD;
			store.put(drop);
			// dream-B1：keep/drop 双双已入内存 store，先登记再 archive——catch 吞错时不能
			// 漏；局部 touched 同理，防 archive 抛错后同一对卡再进候选。注：archive 失败时
			// 归档行缺失，14 天后由 purgeStale 硬删（与 gc 同款取舍）。
			stats.touched.push(keep.id, drop.id);
			touched.add(a.id);
			touched.add(b.id);
			await tiers.archive(drop, 'superseded');
			stats.merged += 1;
		} catch {
			/* 单对失败不阻塞整轮 */
		}
	}
	if (stats.merged > 0) await store.save();
	return stats;
}
