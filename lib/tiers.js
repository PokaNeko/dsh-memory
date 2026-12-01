/**
 * 分层管理 —— hot 块渲染 / cold 归档文件。
 *
 * hot  : 常驻系统提示的限额块（字符预算即冷热边界）
 * warm : 向量检索主战场（store.search）
 * cold : 人可读的 Markdown 归档
 *
 * @module dsh-memory/lib/tiers
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { scheduleScore, stalenessCaveat } from './models.js';

export class TierManager {
	/**
	 * @param {object} config - 插件配置（hotBudgetChars / hotMaxCards 等）
	 * @param {string} dataDir - 数据目录
	 */
	constructor(config, dataDir) {
		this.config = config;
		this.archivePath = join(dataDir, 'cold', 'archive.md');
	}

	/**
	 * 降入冷层：追加一行到归档文件。不删除任何数据。
	 * v0.4.9：reason='updated'（UPDATE 前的旧值快照）带 validFrom→validTo 有效区间，
	 * 同一卡 id 的多行归档自然构成演化链。
	 */
	async archive(card, reason) {
		const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
		const tag = reason === 'superseded'
			? '已被取代'
			: reason === 'forgotten'
				? '手动删除'
				: reason === 'expired'
					? '已过期'
					: reason === 'updated'
						? '旧版归档'
						: '淡忘归档';
		const span = reason === 'updated'
			? `·${fmtDay(card.validFrom ?? card.createdAt)}→${fmtDay(card.validTo ?? Date.now())}`
			: '';
		await mkdir(dirname(this.archivePath), { recursive: true });
		await appendFile(
			this.archivePath,
			`- [${stamp}] (${tag}/${card.category}${span}) ${card.content}  \`#${card.id}\`\n`,
			'utf8'
		);
	}

	/** 读冷层全文。 */
	async readArchive() {
		try {
			return await readFile(this.archivePath, 'utf8');
		} catch (error) {
			if (error?.code === 'ENOENT') return '';
			throw error;
		}
	}

	/** 按关键词翻冷层。 */
	async searchArchive(keyword) {
		const text = await this.readArchive();
		if (!text) return '';
		const needle = String(keyword ?? '').trim();
		const lines = text.split('\n').filter((line) => needle && line.includes(needle));
		return lines.join('\n');
	}

	/**
	 * 渲染常驻系统提示的记忆块（带用量可视化 + A5 渲染期硬预算 + dream-A1 告诫）。
	 * @param {Array<object>} hotCards - 候选 hot 卡（入参顺序无关：渲染前按调度分降序重排）
	 * @param {(stats: {candidates: number, injected: number, dropped: number, used: number, budget: number, highestDroppedScore: number}) => void} [onStats]
	 *   v1.3.0 观测回调（步骤 5）：把本轮预算用量与被截情况吐给调用方记日志，不影响渲染结果。
	 */
	renderHotBlock(hotCards, onStats) {
		// 观测是旁路：算分/回调抛错都绝不能变成渲染抛错（否则"只加日志"就成了改行为）。
		// 统一收 thunk——连统计对象本身的构造都在保护范围内。
		const emitStats = (build) => {
			if (typeof onStats !== 'function') return;
			try {
				onStats(build());
			} catch {
				/* 观测失败静默 */
			}
		};
		if (!Array.isArray(hotCards) || hotCards.length === 0) {
			emitStats(() => ({ candidates: 0, injected: 0, dropped: 0, oversize: 0, used: 0, budget: this.config.hotBudgetChars, highestDroppedScore: 0 }));
			return '[长期记忆]（空）';
		}
		const budget = this.config.hotBudgetChars;
		// 同一轮渲染共用一个时间基准：逐卡取 Date.now() 会让同分卡在不同毫秒算出的 freshness
		// 出现微小差异，排序就不再可复现。
		const now = Date.now();
		// A5（施工清单）：准入（fitsHot）只管增量——预算调小、卡片 UPDATE 变长时
		// 存量仍可能超。渲染期装到装不下为止，装不下的不渲染，并提示模型用 recall 查。
		//
		// v1.3.1：装填顺序从「store.hot 的重要度序」改成「调度分降序」+ first-fit。
		// 实测（2026-12-01，预算 2000 / 3500 两次）被截的那批里最高调度分含 0.951 的卡：
		// 重要度序与调度分（importance × freshness × 命中系数）不同序，高分卡会排在尾巴被
		// 整段切掉；且原实现一遇装不下就 break，一张超长卡会连带挡掉后面所有短卡。
		const scored = hotCards.map((card) => {
			let score = 0;
			try {
				score = scheduleScore(card, this.config, now);
			} catch {
				/* 算分抛错不拦渲染：回落 0，其余卡照常排序 */
			}
			// scheduleScore 依赖 lastAccessed / importance 等字段，脏卡会算出 NaN；
			// NaN 参与减法比较会让顺序退化成引擎实现细节，这里直接归零。
			if (!Number.isFinite(score)) score = 0;
			return { card, score };
		});
		const ordered = scored
			.map((entry, index) => ({ ...entry, index }))
			.sort((a, b) => b.score - a.score || b.card.importance - a.card.importance || a.index - b.index)
			.map((entry) => entry.card);
		const scoreOf = new Map(scored.map((entry) => [entry.card, entry.score]));
		const lines = [`[长期记忆]（自动维护，共 ${hotCards.length} 条）`];
		const rendered = [];
		const droppedCards = [];
		let used = 0;
		for (const card of ordered) {
			if (used + card.content.length > budget) {
				droppedCards.push(card);
				continue;
			}
			rendered.push(card);
			lines.push(`- ${card.content}`);
			used += card.content.length;
		}
		const dropped = droppedCards.length;
		// 单张就超过整份预算的"超长卡"：它必然被跳过，且分数可能很高（review N3 探针：1.0 分 30 字
		// vs 预算 20 → 被截分高于已注入）。单独计数，免得把"装不下"误读成"排序错了"。
		const oversize = droppedCards.filter((card) => card.content.length > budget).length;
		// 步骤 5 观测：被截的那批里调度分最高的一张。first-fit 之后它通常低于已注入的最低分；
		// 例外就是上面那种超长卡（分数再高也装不进），所以配合 oversize 一起看。
		// 整段都走 emitStats：连算分本身抛错也不能把渲染带崩。
		if (typeof onStats === 'function') {
			emitStats(() => {
				const highestDroppedScore = droppedCards.reduce(
					(max, card) => Math.max(max, scoreOf.get(card) ?? 0),
					0
				);
				return {
					candidates: hotCards.length,
					injected: rendered.length,
					dropped,
					oversize,
					used,
					budget,
					highestDroppedScore
				};
			});
		}
		// dream-A1（qwen-code 借鉴）：常驻块含超 1 天旧卡时附一行时点告诫——
		// 模型不会做日期算术，让它对旧记忆自动打折靠的是这句人话。stalenessCaveat
		// 对全是新卡的情况返回空串（不加行，零成本）。开关 freshnessCaveat 默认开。
		if (this.config.freshnessCaveat !== false) {
			const warn = stalenessCaveat(rendered);
			if (warn) lines.push(warn);
		}
		if (dropped > 0) {
			lines.push(`（还有 ${dropped} 条因字符预算未展示，需要时用 /memory recall <关键词> 查询）`);
		}
		lines.push(`[长期记忆结束] ${used}/${budget} 字符`);
		return lines.join('\n');
	}

	/** hot 预算是否装得下这张卡。 */
	fitsHot(hotCards, extra) {
		const used = hotCards.reduce((sum, c) => sum + c.content.length, 0) + extra.content.length;
		return used <= this.config.hotBudgetChars && hotCards.length + 1 <= this.config.hotMaxCards;
	}
}

/** MM-dd 短日期（归档行的有效区间标注用）。 */
function fmtDay(ms) {
	const d = new Date(Number(ms ?? 0));
	const pad = (n) => String(n).padStart(2, '0');
	return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
