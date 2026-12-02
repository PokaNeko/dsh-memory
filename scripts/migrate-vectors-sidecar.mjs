#!/usr/bin/env node
/**
 * B4 一次性迁移：cards.json（inline 向量）→ sidecar 双文件。
 *
 *   node scripts/migrate-vectors-sidecar.mjs <dataDir> [--dry-run]
 *
 * 数据流向：
 *   cards.json（含 embedding）──备份──→ backup/cards-预sidecar迁移-<时间>.json（手动备份，无 auto- 前缀，永不轮换删除）
 *   embedding ──→ vectors.bin（Float32 定长行）+ vectors.idx.json（id→行号）
 *   cards.json ──重写（剥离 embedding，indent=2 可 diff）
 *   embedding:null 的半残卡 ──→ rebuild-queue.json（供 rebuild-vectors.mjs 重算）
 *
 * 每步失败即停、保留现场；校验失败自动用备份还原 cards.json 并删除新写的
 * bin/idx，退出码非零。幂等：cards.json 已无 embedding 且 bin/idx 在场时直接
 * 退出 0，不重复迁移。
 *
 * 范围决定：计划签名中的 `--keep-source` 不实现——预生成索引模式下 store.load
 * 的 hasInline 判定仍优先用 cards.json 里的向量，该参数没有实际效果；保留源
 * 文件的需求由备份步骤承担（完整副本、含向量）。
 *
 * @module dsh-memory/scripts/migrate-vectors-sidecar
 */

import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cosine } from '../lib/models.js';
import { readSidecar, stripEmbeddings, VECTOR_BIN, VECTOR_IDX, writeSidecar } from '../lib/vector-store.js';

const FORMAT_VERSION = 1;

/**
 * 迁移主流程（纯函数，CLI 只是壳）。任何写入前的前置失败（文件缺失 / 维度不一致）
 * 都不动目录里的任何文件。
 * @param {string} dataDir - 含 cards.json 的数据目录
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun=false] - 只统计与预告产物大小，不写任何文件
 * @param {number} [opts.sampleSize=20] - 校验抽样张数（不足则全抽）
 * @param {typeof writeSidecar} [opts.writeSidecarFn] - 注入点（测试用它模拟写入损坏）
 * @param {(msg: string) => void} [opts.log] - 进度输出
 * @param {() => number} [opts.now] - 时间源（备份文件名 / savedAt）
 * @returns {Promise<object>} { ok, alreadySidecar?, dryRun?, stats, backupPath?, queuePath?, binBytes?, idxCount?, failures?, warnings }
 *   stats: { total, withVec, nullVec, dimCounts: Record<dim, count>, binBytesEstimate }
 */
export async function migrateVectors(dataDir, opts = {}) {
	const log = opts.log ?? (() => {});
	const now = opts.now ?? Date.now;
	const cardsPath = join(dataDir, 'cards.json');
	const warnings = [];

	// ---- 1. 读与统计 -------------------------------------------------
	let oldCards;
	try {
		const raw = await readFile(cardsPath, 'utf8');
		const data = JSON.parse(raw);
		if (!Array.isArray(data?.cards)) throw new Error('cards.json 结构不合法（cards 非数组）');
		oldCards = data.cards;
	} catch (error) {
		return { ok: false, stats: null, failures: [`读 cards.json 失败：${error?.message ?? error}`], warnings };
	}

	const stats = { total: oldCards.length, withVec: 0, nullVec: 0, dimCounts: {}, binBytesEstimate: 0 };
	const ids = new Set();
	for (const c of oldCards) {
		if (ids.has(c?.id)) return { ok: false, stats, failures: [`cards.json 存在重复 id：${c?.id}`], warnings };
		ids.add(c?.id);
		if (Array.isArray(c?.embedding) && c.embedding.length > 0) {
			stats.withVec += 1;
			const d = c.embedding.length;
			stats.dimCounts[d] = (stats.dimCounts[d] ?? 0) + 1;
		} else {
			stats.nullVec += 1;
		}
	}
	const dims = Object.keys(stats.dimCounts);
	if (stats.withVec > 0 && dims.length !== 1) {
		// 行宽没法定的库不迁——停在这里，一个字节都没写
		return { ok: false, stats, failures: [`向量维度不一致（${dims.join('/')}），停下报告，未写任何文件`], warnings };
	}
	const dim = dims.length === 1 ? Number(dims[0]) : 0;
	stats.binBytesEstimate = stats.withVec * dim * 4;

	const binPath = join(dataDir, VECTOR_BIN);
	const idxPath = join(dataDir, VECTOR_IDX);
	const sidecarPresent = (
		await Promise.all([stat(binPath).then(() => true, () => false), stat(idxPath).then(() => true, () => false)])
	).every(Boolean);

	// ---- 2. 幂等出口 -------------------------------------------------
	// 再次运行：cards.json 已无向量且 bin/idx 都在且内容健康 → 什么都不做，退出 0。
	// 健康判定读内容（过一次 readSidecar 的指纹/尺寸校验）：坏组合在场就退出 0
	// 会把「写入中断的残局」误报成已迁移——那种现场应退出非零并指路 rebuild --all。
	if (stats.withVec === 0 && sidecarPresent) {
		const health = await readSidecar(dataDir);
		if (health.warnings.length === 0) {
			return { ok: true, alreadySidecar: true, stats, warnings };
		}
		return {
			ok: false, alreadySidecar: true, stats,
			failures: ['已是 sidecar 格式，但向量文件异常（见下）——请用 scripts/rebuild-vectors.mjs --all 全量重建（embed 模型须与原库一致）', ...health.warnings],
			warnings
		};
	}

	// ---- 3. dry-run 出口 ---------------------------------------------
	if (opts.dryRun) {
		return { ok: true, dryRun: true, stats, warnings };
	}

	// ---- 4. 备份（手动命名，无 auto- 前缀，永不轮换删除；精确到秒防同分钟覆盖） ----
	const t = new Date(now());
	const pad = (n) => String(n).padStart(2, '0');
	const backupPath = join(
		dataDir, 'backup',
		`cards-预sidecar迁移-${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}.json`
	);
	await mkdir(dirname(backupPath), { recursive: true });
	await copyFile(cardsPath, backupPath);
	log(`已备份：${backupPath}`);

	// ---- 5. 写 sidecar + 新 cards.json --------------------------------
	const { cards: stripped, entries } = stripEmbeddings(oldCards);
	const payload = JSON.stringify(
		{ version: FORMAT_VERSION, savedAt: now(), cards: stripped },
		null,
		2
	);
	await (opts.writeSidecarFn ?? writeSidecar)(dataDir, entries);
	const tmp = `${cardsPath}.tmp`;
	await writeFile(tmp, payload, 'utf8');
	await rename(tmp, cardsPath);
	log(`已写入 ${VECTOR_BIN} / ${VECTOR_IDX}（${entries.length} 行）与新 cards.json（${Buffer.byteLength(payload, 'utf8')} B）`);

	// ---- 6. 校验（真读盘上产物，不用内存值） ---------------------------
	const failures = [];
	try {
		const newCards = JSON.parse(await readFile(cardsPath, 'utf8'));
		if (!Array.isArray(newCards?.cards) || newCards.cards.length !== oldCards.length) {
			failures.push(`卡数不等：旧 ${oldCards.length} ≠ 新 ${Array.isArray(newCards?.cards) ? newCards.cards.length : '?'}`);
		} else {
			const newById = new Map(newCards.cards.map((c) => [c.id, c]));
			for (const old of oldCards) {
				const neu = newById.get(old.id);
				if (!neu) {
					failures.push(`卡 ${old.id} 在新文件中缺失`);
					continue;
				}
				const keys = Object.keys(old).filter((k) => k !== 'embedding');
				for (const k of keys) {
					if (!sameScalar(old[k], neu[k])) {
						failures.push(`卡 ${old.id} 字段 ${k} 不等：${JSON.stringify(old[k])} ≠ ${JSON.stringify(neu[k])}`);
					}
				}
				if ('embedding' in neu) failures.push(`卡 ${old.id} 新文件仍带 embedding 键`);
			}
			// 余弦抽样：从有向量的卡里按固定步长均匀抽（可复现；不足全抽）
			const withVec = oldCards.filter((c) => Array.isArray(c?.embedding) && c.embedding.length > 0);
			const step = Math.max(1, Math.floor(withVec.length / (opts.sampleSize ?? 20)));
			const picked = [];
			for (let i = 0; i < withVec.length; i += step) picked.push(withVec[i]);
			const { vectors } = await readSidecar(dataDir);
			for (const c of picked) {
				const row = vectors.get(c.id);
				if (!row) {
					failures.push(`抽样卡 ${c.id} 在 bin 中无对应行`);
					continue;
				}
				const sim = cosine(c.embedding, row);
				if (sim < 0.9999) failures.push(`抽样卡 ${c.id} 余弦 ${sim} < 0.9999`);
			}
		}
	} catch (error) {
		failures.push(`校验读取失败：${error?.message ?? error}`);
	}

	// ---- 7. 失败即还原（备份回写 + 删派生文件，保留现场） --------------
	if (failures.length > 0) {
		// 还原自身也要兜底：copyFile 被锁/磁盘满时异常冒出会让 CLI 崩溃且现场更乱——
		// best-effort 清理 + 把手动还原指引带给用户。
		try {
			await copyFile(backupPath, cardsPath);
			await rm(binPath, { force: true });
			await rm(idxPath, { force: true });
			warnings.push('迁移已回滚：cards.json 还原为备份，bin/idx 已删除');
		} catch (error) {
			warnings.push(`自动回滚失败（${error?.message ?? error}）：请手动用 ${backupPath} 覆盖 cards.json，并删除 ${VECTOR_BIN} / ${VECTOR_IDX}`);
		}
		return { ok: false, stats, backupPath, failures, warnings };
	}

	// ---- 8. 半残卡清单 → rebuild-queue.json ---------------------------
	const queueCards = oldCards
		.filter((c) => !(Array.isArray(c?.embedding) && c.embedding.length > 0))
		.map((c) => ({ id: c.id, preview: String(c.content ?? '').slice(0, 30) }));
	let queuePath;
	if (queueCards.length > 0) {
		queuePath = join(dataDir, 'rebuild-queue.json');
		const queueTmp = `${queuePath}.tmp`;
		await writeFile(queueTmp, `${JSON.stringify({ generatedAt: now(), cards: queueCards }, null, 2)}\n`, 'utf8');
		await rename(queueTmp, queuePath);
		log(`半残卡 ${queueCards.length} 张已列入 rebuild-queue.json`);
	}

	return { ok: true, stats, backupPath, queuePath, binBytes: stats.binBytesEstimate, idxCount: entries.length, warnings };
}

/** 标量相等（卡字段除 embedding 外全是标量；来源是 JSON.parse，不会出现 undefined）。 */
function sameScalar(a, b) {
	return a === b;
}

// ---- CLI 壳 ----------------------------------------------------------
export function printUsage() {
	return [
		'用法：node scripts/migrate-vectors-sidecar.mjs <dataDir> [--dry-run]',
		'  <dataDir>   含 cards.json 的数据目录（绝对或相对路径）',
		'  --dry-run   只打印统计与预计产物大小，不写任何文件',
		'流程：备份 → 写 vectors.bin/idx → 重写 cards.json → 校验（失败自动还原）',
		'      → 半残卡清单写 rebuild-queue.json。重复运行幂等。'
	].join('\n');
}

export async function main(argv) {
	const args = argv.filter((a) => a.startsWith('--'));
	const positional = argv.filter((a) => !a.startsWith('--'));
	if (positional.length !== 1 || args.some((a) => !['--dry-run'].includes(a))) {
		return { code: 2, output: printUsage() };
	}
	const dataDir = isAbsolute(positional[0]) ? positional[0] : resolve(positional[0]);
	const result = await migrateVectors(dataDir, { dryRun: args.includes('--dry-run'), log: console.log });
	const lines = [];
	if (result.stats == null) {
		// 读 cards.json 失败（路径 typo 等）：没有统计可打，直接把诊断给出去，
		// 不能掉进统计行解引用 null 的崩溃。
		lines.push('迁移失败：', ...result.failures.map((f) => `  - ${f}`));
		return { code: 1, output: lines.join('\n') };
	}
	if (result.alreadySidecar) {
		if (result.ok) {
			lines.push('已是 sidecar 格式（cards.json 无向量且 bin/idx 在场），无需迁移。');
			lines.push(`统计：总卡 ${result.stats.total}，向量在 vectors.bin（sidecar 格式，不算半残）`);
			return { code: 0, output: lines.join('\n') };
		}
		// 幂等判定发现向量文件损坏：不静默通过，退出非零并指路 rebuild --all
		lines.push('已是 sidecar 格式，但向量文件异常：', ...result.failures.map((f) => `  - ${f}`));
		return { code: 1, output: lines.join('\n') };
	}
	lines.push(
		`统计：总卡 ${result.stats.total}，带向量 ${result.stats.withVec}，半残（embedding:null/空）${result.stats.nullVec}`,
		`维度分布：${JSON.stringify(result.stats.dimCounts)}`,
		`预计 vectors.bin：${result.stats.binBytesEstimate} B（${result.stats.withVec} 行 × ${Object.keys(result.stats.dimCounts)[0] ?? 0} 维 × 4 B）`
	);
	if (result.dryRun) {
		lines.push('--dry-run：未写任何文件。');
	} else if (result.ok) {
		lines.push(`迁移完成：bin ${result.binBytes} B / idx ${result.idxCount} 条；备份 ${result.backupPath}`);
		if (result.queuePath) lines.push(`半残卡清单：${result.queuePath}（用 scripts/rebuild-vectors.mjs 重建）`);
		else lines.push('无半残卡，无需重建。');
	} else {
		lines.push('迁移失败，已回滚：', ...result.failures.map((f) => `  - ${f}`));
		return { code: 1, output: lines.join('\n') };
	}
	return { code: 0, output: lines.join('\n') };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	const run = await main(process.argv.slice(2));
	console.log(run.output);
	process.exitCode = run.code;
}
