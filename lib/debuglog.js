/**
 * debug.log 追加 + 大小轮转。
 *
 * 背景（v1.3.0）：`debugLog()` / `rawLog()` 原先直接 appendFile，没有任何上限——
 * 排障期把 debug 打开一两个月就是几十 MB，而且永远没人清。这里按大小轮转：
 * 超限把当前文件改名成 `<file>.1`（只保留一份旧日志，再旧的直接丢），新写入
 * 落回 `<file>`。不压缩、不做多代历史：排障看的是最近一段，不是博物馆。
 *
 * 为什么不每次 append 都 stat：append 是高频路径（每轮召回/写入都写），每次
 * 先 stat 等于把 I/O 翻倍。改成每 N 次 append 抽样检查一次——最坏情况文件
 * 超出 N 行，对 5 MB 的量级可忽略。
 *
 * @module dsh-memory/lib/debuglog
 */

import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 默认上限 5 MB（一行约 100–200 字节，5 MB 够一个季度的排障流水）。 */
export const DEFAULT_DEBUG_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** 抽样间隔（次）：每 200 次 append 才 stat 一次。 */
export const DEBUG_LOG_ROTATE_CHECK_EVERY = 200;
/** 配置下限：再小就一直原地轮转，排障反而看不到历史。 */
export const MIN_DEBUG_LOG_MAX_BYTES = 1024;

/** 把配置给的 maxBytes 归一成合法上限（脏值回落默认值，不至于把日志立刻轮没）。 */
export function normalizeMaxBytes(maxBytes) {
	const n = Number(maxBytes);
	if (!Number.isFinite(n) || n < MIN_DEBUG_LOG_MAX_BYTES) return DEFAULT_DEBUG_LOG_MAX_BYTES;
	return Math.floor(n);
}

/**
 * 超限则轮转：`<file>` → `<file>.1`（旧 `.1` 先删掉，只保留一份旧日志）。
 *
 * 全程不抛：任何一步失败都返回 false 交给调用方继续追加。**绝不让轮转失败吞掉当前行**——
 * 日志断一行是小事，但"因为轮转出岔子导致整段排障流水没了"才是真麻烦。旧 `.1` 删不掉时
 * 放弃本次轮转、当前日志原样保留（rename 那步失败则旧 `.1` 已删、当前日志仍在，最坏只丢
 * 上一代旧日志，不会丢本次写入）。
 * @param {string} filePath - debug.log 绝对路径
 * @param {number} maxBytes - 上限（字节）
 * @returns {Promise<boolean>} 是否真的轮转了
 */
export async function rotateIfTooLarge(filePath, maxBytes) {
	const limit = normalizeMaxBytes(maxBytes);
	const archive = `${filePath}.1`;
	try {
		let size;
		try {
			size = (await stat(filePath)).size;
		} catch {
			return false; // 还没有日志文件，无可轮转
		}
		if (size < limit) return false;
		try {
			await rm(archive, { force: true }); // Windows 上 rename 不覆盖已存在的目标
		} catch {
			return false; // 旧 .1 删不掉 → 放弃本次轮转，当前日志原样保留
		}
		await rename(filePath, archive);
		return true;
	} catch {
		return false; // 轮转失败不影响本次追加
	}
}

/**
 * 造一个 debug.log 追加器。同一个文件可以有多个实例共用（轮转是幂等的：
 * 文件已被别人改名走时 stat 失败直接跳过）。
 * @param {string} filePath - debug.log 绝对路径
 * @param {() => number} getMaxBytes - 现读配置（volatile 即时生效）
 * @param {{ checkEvery?: number }} [opts] - checkEvery 只给测试用
 * @returns {(line: string) => Promise<boolean>} 写成功 true；异常一律吞掉（不影响主流程）
 */
export function createDebugAppender(filePath, getMaxBytes, { checkEvery = DEBUG_LOG_ROTATE_CHECK_EVERY } = {}) {
	let appends = 0;
	const every = Math.max(1, Math.floor(Number(checkEvery) || DEBUG_LOG_ROTATE_CHECK_EVERY));
	return async (line) => {
		try {
			await mkdir(dirname(filePath), { recursive: true });
			appends += 1;
			if (appends % every === 0) await rotateIfTooLarge(filePath, getMaxBytes());
			await appendFile(filePath, line, 'utf8');
			return true;
		} catch {
			return false; // 调试流水写失败绝不能影响主流程
		}
	};
}
