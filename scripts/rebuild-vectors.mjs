#!/usr/bin/env node
/**
 * B4 向量重建：对 rebuild-queue.json（半残卡）/ 指定 id / 全库重新计算向量，
 * 写回 vectors.bin + vectors.idx.json。
 *
 *   node scripts/rebuild-vectors.mjs <dataDir> [--ids <id,id,...>] [--all]
 *        [--ollama <url>] [--embed-model <model>]
 *
 * 目标集（互斥）：
 *   无参数     = rebuild-queue.json 里的 id（迁移脚本生成的半残卡清单）
 *   --ids a,b  = 指定卡
 *   --all      = cards.json 里的全部卡（bin 损坏后的全量重建）
 *
 * bin 健康时：旧行保留、目标行覆盖/追加，整库重写（writeSidecar），所有模式都
 * 顺带清掉孤儿行（库里已删卡的行）。
 * bin 缺失/损坏时：只允许 --all（读不回旧行，部分重建没法保全库）。
 * 本脚本只写脚本 + 桩测；真实跑在步骤 M 之后与 Poka 在场时做。
 *
 * @module dsh-memory/scripts/rebuild-vectors
 */

import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readSidecar, writeSidecar } from '../lib/vector-store.js';

const EMBED_BATCH = 16;

/**
 * ollama 原生 /api/embed 客户端。
 * 刻意不复用 lib/llm.js 的 makeEmbedFn：那个文件顶层 import 宿主包
 * （@deepseek-ai/dsh-llm/message），本脚本按 usage 是裸 node 直跑（步骤 M 的用法），
 * 没有宿主 loader 会 ERR_MODULE_NOT_FOUND。请求形状与 makeEmbedFn 的 ollama 原生
 * 分支保持一致（POST /api/embed {model, input, keep_alive}），embed 口径不变。
 * @param {object} cfg - { baseUrl, embedModel, keepAlive?, timeoutMs? }
 * @returns {(texts: string[]) => Promise<number[][]>}
 */
function makeOllamaEmbed(cfg) {
	return async function embed(texts) {
		const res = await fetch(`${cfg.baseUrl}/api/embed`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model: cfg.embedModel, input: texts, keep_alive: cfg.keepAlive ?? '5m' }),
			signal: AbortSignal.timeout(cfg.timeoutMs ?? 120000)
		});
		if (!res.ok) {
			throw new Error(`ollama embed HTTP ${res.status}（${cfg.baseUrl}/api/embed，model=${cfg.embedModel}）`);
		}
		const data = await res.json();
		return (data.embeddings ?? []).map((vec) => vec.map(Number));
	};
}

/**
 * 重建主流程（纯函数，CLI 只是壳）。
 * @param {string} dataDir
 * @param {object} opts
 * @param {string[]} [opts.ids] - 指定重建的卡 id（与 all 互斥）
 * @param {boolean} [opts.all=false] - 全库重建
 * @param {(texts: string[]) => Promise<number[][]>} opts.embed - embed 函数（CLI 用 makeOllamaEmbed；测试注入桩）
 * @param {(msg: string) => void} [opts.log]
 * @param {number} [opts.batch=16]
 * @returns {Promise<object>} { ok, mode, rebuilt, skipped, dim?, binBytes?, idxCount?, failures, warnings }
 */
export async function rebuildVectors(dataDir, opts = {}) {
	const log = opts.log ?? (() => {});
	const failures = [];
	const warnings = [];
	const skipped = [];

	if (opts.all && Array.isArray(opts.ids) && opts.ids.length > 0) {
		return { ok: false, mode: '?', rebuilt: [], skipped, failures: ['--all 与 --ids 互斥'], warnings };
	}

	// ---- 读真源与目标集 ----------------------------------------------
	let cards;
	try {
		const data = JSON.parse(await readFile(join(dataDir, 'cards.json'), 'utf8'));
		if (!Array.isArray(data?.cards)) throw new Error('cards 非数组');
		cards = data.cards;
	} catch (error) {
		return { ok: false, mode: '?', rebuilt: [], skipped, failures: [`读 cards.json 失败：${error?.message ?? error}`], warnings };
	}
	const byId = new Map(cards.map((c) => [c.id, c]));

	let targetIds;
	let mode;
	if (opts.all) {
		mode = 'all';
		targetIds = cards.map((c) => c.id);
	} else if (Array.isArray(opts.ids) && opts.ids.length > 0) {
		mode = 'ids';
		targetIds = [...new Set(opts.ids)];
	} else {
		mode = 'queue';
		let queue = [];
		try {
			const q = JSON.parse(await readFile(join(dataDir, 'rebuild-queue.json'), 'utf8'));
			queue = Array.isArray(q?.cards) ? q.cards : [];
		} catch {
			warnings.push('rebuild-queue.json 不存在或不可解析，队列为空');
		}
		targetIds = queue.map((c) => c.id);
	}

	// 目标卡必须在真源里（queue/ids 可能含已删卡的残留）
	const targets = [];
	for (const id of targetIds) {
		const card = byId.get(id);
		if (!card) {
			skipped.push({ id, reason: 'cards.json 里没有这张卡（已删？）' });
			continue;
		}
		targets.push(card);
	}
	if (targets.length === 0) {
		return { ok: true, mode, rebuilt: [], skipped, dim: undefined, failures: [], warnings: [...warnings, '没有需要重建的卡'] };
	}

	// ---- 旧向量行（bin 健康才有） -------------------------------------
	const side = await readSidecar(dataDir);
	warnings.push(...side.warnings);
	const oldRows = side.vectors;
	// 健康判据 = 读侧零警告（rows 为空是合法空库，不算缺损）；有警告 = 半坏，
	// 只有 --all（不依赖旧行）能走。
	const binHealthy = side.warnings.length === 0;
	const binPresent = binHealthy;
	if (!binHealthy && mode !== 'all') {
		return {
			ok: false, mode, rebuilt: [], skipped,
			failures: ['vectors.bin 缺失或损坏，无法保全其余行的部分重建——用 --all 全量重建', ...side.warnings],
			warnings
		};
	}
	const knownDim = binHealthy ? side.vectors.get([...side.vectors.keys()][0])?.length : undefined;

	// ---- 分批 embed ---------------------------------------------------
	const embed = opts.embed;
	const batch = Math.max(1, Number(opts.batch ?? EMBED_BATCH));
	const fresh = new Map();
	let dim = knownDim;
	for (let i = 0; i < targets.length; i += batch) {
		const slice = targets.slice(i, i + batch);
		let vecs;
		try {
			vecs = await embed(slice.map((c) => String(c.content ?? '')));
		} catch (error) {
			return { ok: false, mode, rebuilt: [], skipped, failures: [`embed 调用失败：${error?.message ?? error}`], warnings };
		}
		if (!Array.isArray(vecs) || vecs.length !== slice.length) {
			return { ok: false, mode, rebuilt: [], skipped, failures: [`embed 返回条数不符：期望 ${slice.length}，得到 ${Array.isArray(vecs) ? vecs.length : '?'}`], warnings };
		}
		for (let j = 0; j < slice.length; j += 1) {
			const vec = vecs[j];
			if (!Array.isArray(vec) || vec.length === 0) {
				skipped.push({ id: slice[j].id, reason: 'embed 返回空向量' });
				continue;
			}
			if (dim === undefined) dim = vec.length;
			if (vec.length !== dim) {
				return {
					ok: false, mode, rebuilt: [], skipped,
					failures: [`卡 ${slice[j].id} 向量维度 ${vec.length} ≠ 现库维度 ${dim}（embed 模型换过？全库请用 --all 且确认模型一致）`],
					warnings
				};
			}
			fresh.set(slice[j].id, vec);
		}
	}
	log(`已重算 ${fresh.size} 张（目标 ${targets.length}，跳过 ${skipped.length}）`);

	// ---- 合并 + 整库重写 ----------------------------------------------
	const entries = [];
	const seen = new Set();
	// 旧行在前（保行序的稳定输出），目标卡被新向量覆盖；所有模式下都顺带清掉
	// 孤儿行（库里已删卡的行，:151 的 byId.has 过滤）——孤儿本是垃圾。
	if (binPresent) {
		for (const [id, vec] of oldRows) {
			if (byId.has(id)) {
				entries.push({ id, vec: fresh.get(id) ?? vec });
				seen.add(id);
			}
		}
	}
	for (const c of targets) {
		const vec = fresh.get(c.id);
		if (!vec || seen.has(c.id)) continue;
		entries.push({ id: c.id, vec });
		seen.add(c.id);
	}

	const written = await writeSidecar(dataDir, entries).catch((error) => error);
	if (written instanceof Error) {
		// 维度冲突等写入前校验抛错：转成结构化失败，CLI 不 crash（现场安全，未落盘）
		return { ok: false, mode, rebuilt: [], skipped, failures: [`写入 sidecar 失败：${written.message}`], warnings };
	}
	return {
		ok: true,
		mode,
		rebuilt: [...fresh.keys()],
		skipped,
		dim,
		binBytes: written.binBytes,
		idxCount: written.idxCount,
		failures,
		warnings
	};
}

// ---- CLI 壳 ----------------------------------------------------------
export function printUsage() {
	return [
		'用法：node scripts/rebuild-vectors.mjs <dataDir> [--ids <id,id,...>] [--all]',
		'           [--ollama <url>] [--embed-model <model>]',
		'  无 --ids/--all = 按 rebuild-queue.json（迁移生成的半残卡清单）重建',
		'  --ids a,b      = 重建指定卡（空格或 = 号传值均可）',
		'  --all          = 全库重建（bin 损坏后用；embed 模型必须与原库一致）',
		'  --ollama       = ollama 地址（默认 OLLAMA_BASE_URL 或 http://127.0.0.1:11434）',
		'  --embed-model  = 默认 bge-m3（与插件 embed 默认一致；换模型维度不同会拒绝）'
	].join('\n');
}

const VALUE_FLAGS = new Set(['--ids', '--ollama', '--embed-model']);

/**
 * 显式解析：带值 flag 的值不计入位置参数（否则 `--ids a,b` 的值会被当成 dataDir
 * 的兄弟参数导致 usage 拒绝——空格传值是 usage 自己示例的写法，必须可用）。
 */
export function parseArgs(argv) {
	const flags = new Set();
	const values = {};
	const positional = [];
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (!a.startsWith('--')) {
			positional.push(a);
			continue;
		}
		const eq = a.indexOf('=');
		if (eq > 2) {
			const name = a.slice(0, eq);
			if (!VALUE_FLAGS.has(name)) return { error: `未知参数 ${name}` };
			flags.add(name);
			values[name] = a.slice(eq + 1);
			continue;
		}
		if (!['--ids', '--all', '--ollama', '--embed-model'].includes(a)) {
			return { error: `未知参数 ${a}` };
		}
		flags.add(a);
		if (VALUE_FLAGS.has(a)) {
			if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
				return { error: `${a} 需要一个值` };
			}
			values[a] = argv[i + 1];
			i += 1;
		}
	}
	return { flags, values, positional };
}

export async function main(argv) {
	const parsed = parseArgs(argv);
	if (parsed.error || parsed.positional.length !== 1) {
		const head = parsed.error ? `${parsed.error}\n` : '';
		return { code: 2, output: `${head}${printUsage()}` };
	}
	const { flags, values, positional } = parsed;
	const dataDir = isAbsolute(positional[0]) ? positional[0] : resolve(positional[0]);
	const idsArg = values['--ids'];
	const ids = idsArg ? idsArg.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
	if (idsArg !== undefined && (ids === undefined || ids.length === 0)) {
		// `--ids ,` / `--ids ""` 之类：显式给了 id 列表却是空的，按用法错误处理而非静默落 queue 模式
		return { code: 2, output: `--ids 的值里没有有效 id\n${printUsage()}` };
	}
	const all = flags.has('--all');
	if (ids && all) {
		return { code: 2, output: '--all 与 --ids 互斥\n' + printUsage() };
	}
	const baseUrl = (values['--ollama'] || process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
	const embedModel = values['--embed-model'] || 'bge-m3';

	// ollama 地址可达性先探一次，失败给出可诊断文案（不烧一轮 embed 超时）
	const embed = makeOllamaEmbed({ baseUrl, embedModel, timeoutMs: 120000 });

	const result = await rebuildVectors(dataDir, { ids, all: flags.has('--all'), embed, log: console.log });
	const lines = [];
	if (!result.ok) {
		lines.push(`重建失败（mode=${result.mode}）：`, ...result.failures.map((f) => `  - ${f}`));
		if (result.skipped.length > 0) lines.push('跳过：', ...result.skipped.map((s) => `  - ${s.id}（${s.reason}）`));
		return { code: 1, output: lines.join('\n') };
	}
	lines.push(
		`重建完成（mode=${result.mode}）：${result.rebuilt.length} 张，维度 ${result.dim ?? '?'}，bin ${result.binBytes} B / idx ${result.idxCount} 条`
	);
	for (const w of result.warnings) lines.push(`警告：${w}`);
	for (const s of result.skipped) lines.push(`跳过：${s.id}（${s.reason}）`);
	return { code: 0, output: lines.join('\n') };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	const run = await main(process.argv.slice(2));
	console.log(run.output);
	process.exitCode = run.code;
}
