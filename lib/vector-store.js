/**
 * 向量 sidecar（B 组：真源与派生分离）——vectors.bin / vectors.idx.json 的纯读写函数。
 *
 * 数据布局：
 *   vectors.bin        Float32 定长行，每行 dim × 4 字节，无头部（纯数据）
 *   vectors.idx.json   { version: 1, dim, rows: { "<cardId>": <行号> } }
 *
 * 两个文件都是**派生数据**：删掉任何一项都能由 cards.json + embed 模型重建
 * （scripts/rebuild-vectors.mjs）。任何读侧异常的方向都是「安全失败」——返回空
 * 向量集（卡视为 embedding:null 待重建），绝不把错位向量当成真向量喂给检索。
 *
 * 一致性不变量（读侧校验，破坏即整库拒绝）：
 *   idx.version 受支持；
 *   bin 行数 = idx 最大行号 + 1（紧凑、无悬空行）；
 *   bin 大小 = 行数 × dim × 4；
 *   idx.sha 指纹 = 盘上 bin 的 sha256 前 16 hex（bin 与 idx 是同一次写入的产物）。
 * 写入顺序 bin → idx（idx 是提交点）：两次 rename 之间崩溃时，盘上是「新 bin 配旧 idx」。
 * 等行数替换（删一卡增一卡、卡数不变的整库重写——日常高频）下行数与尺寸都可能恰好
 * 通过，指纹是识破这种错位组合的唯一关卡；其余组合被行数/尺寸校验兜住。任何一条
 * 不过 → 整库拒绝（安全失败=待重建），绝不把错位向量当成真向量喂给检索。
 *
 * 无宿主依赖、无状态，方便独立测试与迁移脚本复用。
 *
 * @module dsh-memory/lib/vector-store
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const VECTOR_BIN = 'vectors.bin';
export const VECTOR_IDX = 'vectors.idx.json';
const IDX_VERSION = 1;

/**
 * bin 内容指纹（sha256 前 16 hex）：写侧算好存进 idx，读侧对盘上 bin 重算比对。
 * 这是「bin 与 idx 是同一次写入的产物」的判据——没有它，等行数替换（删一卡增一卡、
 * 卡数不变的整库重写，日常高频）的崩溃窗口里，新 bin 行数恰好等于旧 idx 最大行号+1、
 * 尺寸也相符，「行数+尺寸」两条校验全过，旧 idx 行号配新 bin 行会**静默喂出错位向量**
 * （B 拿到 C 的向量）。指纹不符 → 整库拒绝（安全方向=待重建）。
 */
function binFingerprint(bin) {
	return createHash('sha256').update(bin).digest('hex').slice(0, 16);
}

/**
 * 读 sidecar。
 * @param {string} dataDir - 数据目录（cards.json 所在目录）
 * @returns {Promise<{vectors: Map<string, number[]>, warnings: string[]}>}
 *   vectors: id → 普通数组（f32 精度）。刻意不用 Float32Array：models.js 的 cosine()
 *   用 Array.isArray 判参，typed array 会被静默判 0（检索全失效），内存形态必须与
 *   inline 格式（JSON 来的 number[]）完全同构。
 *   warnings: 可诊断信息（损坏 / 不一致），调用方决定打不打日志。
 */
export async function readSidecar(dataDir) {
	const warnings = [];
	const vectors = new Map();
	const binPath = join(dataDir, VECTOR_BIN);
	const idxPath = join(dataDir, VECTOR_IDX);

	let idx;
	try {
		idx = JSON.parse(await readFile(idxPath, 'utf8'));
	} catch (error) {
		if (error?.code === 'ENOENT') return { vectors, warnings }; // 从未写过 sidecar：合法态
		warnings.push(`vectors.idx.json 不可解析（${error?.message ?? error}），向量视为缺失`);
		return { vectors, warnings };
	}

	if (idx?.version !== IDX_VERSION) {
		warnings.push(`vectors.idx.json version ${String(idx?.version)} 不受支持（本实现认 ${IDX_VERSION}），向量视为缺失`);
		return { vectors, warnings };
	}
	const dim = Number(idx?.dim);
	const rows = idx?.rows;
	if (!rows || typeof rows !== 'object') {
		warnings.push('vectors.idx.json 结构不合法（缺 rows），向量视为缺失');
		return { vectors, warnings };
	}
	if (Object.keys(rows).length === 0) return { vectors, warnings }; // 空库（dim 可为 0）：合法态
	if (!Number.isInteger(dim) || dim <= 0) {
		warnings.push('vectors.idx.json 结构不合法（dim 非正整数），向量视为缺失');
		return { vectors, warnings };
	}

	const rowBytes = dim * 4;
	const ids = Object.keys(rows);

	let bin;
	try {
		bin = await readFile(binPath);
	} catch (error) {
		if (error?.code === 'ENOENT') {
			warnings.push('vectors.idx.json 存在但 vectors.bin 缺失，向量视为缺失');
			return { vectors, warnings };
		}
		throw error;
	}

	const rowCount = bin.length / rowBytes;
	if (!Number.isInteger(rowCount) || rowCount <= 0) {
		warnings.push(`vectors.bin 大小 ${bin.length} B 不是 ${rowBytes} B 的整数倍，整库视为损坏`);
		return { vectors, warnings };
	}
	const maxLine = ids.reduce((m, id) => Math.max(m, Number(rows[id])), -1);
	if (maxLine + 1 !== rowCount) {
		warnings.push(`bin 行数 ${rowCount} ≠ idx 最大行号+1（${Number.isNaN(maxLine + 1) ? 'NaN（行号含非数字）' : maxLine + 1}），两次写入之间被中断或文件损坏，整库视为缺失`);
		return { vectors, warnings };
	}
	// 指纹比对：bin 与 idx 必须是同一次写入的产物。等行数替换的崩溃窗口里
	// 「行数+尺寸」都可能恰好通过，只有指纹能识破旧 idx 配新 bin 的错位组合。
	if (idx.sha !== binFingerprint(bin)) {
		warnings.push('vectors.bin 与 vectors.idx.json 指纹不符（写入被中断或两文件被单独改动），整库视为缺失');
		return { vectors, warnings };
	}

	for (const id of ids) {
		const line = Number(rows[id]);
		if (!Number.isInteger(line) || line < 0 || line >= rowCount) {
			// 指纹通过后不可达，防御保留：单行坏只跳过该 id
			warnings.push(`行号不合法（${id} → ${JSON.stringify(rows[id])}），跳过`);
			continue;
		}
		const row = new Float32Array(bin.buffer, bin.byteOffset + line * rowBytes, dim);
		vectors.set(id, Array.from(row));
	}
	return { vectors, warnings };
}

/**
 * 整库重写 sidecar（tmp → rename 原子写，与 cards.json 同策略）。
 * @param {string} dataDir
 * @param {Array<{id: string, vec: Float32Array | number[]}>} entries
 * @returns {Promise<{binBytes: number, idxCount: number}>}
 *   741 卡约 3.0 MB 整库重写；save 频率一天几十次，可接受。按行追加留作后续优化。
 */
export async function writeSidecar(dataDir, entries) {
	const list = Array.isArray(entries) ? entries : [];
	let dim = 0;
	for (const e of list) {
		const len = e?.vec?.length ?? 0;
		if (dim === 0) dim = len;
		else if (len !== dim) {
			// 混合维度没法定行宽，错位写入比拒绝更危险——抛错保护现场
			throw new Error(`向量维度不一致：期望 ${dim}，卡 ${e?.id ?? '?'} 是 ${len}`);
		}
	}

	await mkdir(dataDir, { recursive: true });
	const rowBytes = dim * 4;
	const bin = Buffer.alloc(list.length * rowBytes);
	const rows = {};
	list.forEach((e, i) => {
		if (dim > 0) Buffer.from(Float32Array.from(e.vec).buffer).copy(bin, i * rowBytes);
		rows[e.id] = i;
	});
	const idxPayload = `${JSON.stringify({ version: IDX_VERSION, dim, sha: binFingerprint(bin), rows }, null, 2)}\n`;

	// bin 先、idx 后（idx 是提交点）：见模块头「一致性不变量」。
	// 崩溃窗口的识破靠 idx.sha 指纹——等行数替换时行数/尺寸校验都可能恰好通过。
	await atomicWrite(join(dataDir, VECTOR_BIN), bin);
	await atomicWrite(join(dataDir, VECTOR_IDX), idxPayload, 'utf8');
	return { binBytes: bin.length, idxCount: list.length };
}

/** tmp → rename 原子写（store.save 同策略）。 */
async function atomicWrite(filePath, data, encoding) {
	const tmp = `${filePath}.tmp`;
	await writeFile(tmp, data, encoding);
	await rename(tmp, filePath);
}

/**
 * 剥离 embedding：cards.json 只留真源字段，向量拎成 entries。
 * 刻意不动原卡对象（浅拷贝去键）——内存里的向量还要留着供检索与重试。
 * @param {Array<object>} cards
 * @returns {{cards: Array<object>, entries: Array<{id: string, vec: Float32Array}>}}
 */
export function stripEmbeddings(cards) {
	const list = Array.isArray(cards) ? cards : [];
	const stripped = [];
	const entries = [];
	for (const card of list) {
		if (Array.isArray(card?.embedding) && card.embedding.length > 0) {
			entries.push({ id: card.id, vec: Float32Array.from(card.embedding) });
		}
		const clone = { ...card };
		delete clone.embedding; // null / 空数组 / 带向量一律不落 cards.json（sidecar 格式统一无此键）
		stripped.push(clone);
	}
	return { cards: stripped, entries };
}

/**
 * 合并向量进卡（原位）。未命中的卡保持原 embedding（load 场景 createCard 已归 null，
 * 即「待重建」）；idx 里库中不存在的孤儿 id（删卡残留）直接忽略。
 * @param {Array<object>} cards
 * @param {Map<string, number[]>} vectors
 * @returns {Array<object>} 原数组（方便链式与断言）
 */
export function mergeEmbeddings(cards, vectors) {
	for (const card of cards) {
		card.embedding = vectors.get(card.id) ?? card.embedding ?? null;
	}
	return cards;
}
