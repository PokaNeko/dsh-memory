/**
 * B4 —— 迁移脚本 migrate-vectors-sidecar.mjs + 重建脚本 rebuild-vectors.mjs。
 *
 * ①–⑥ 来自 `workspace\dsh-memory-施工计划-三档B组.md` CL-B4 测试表；
 * r1/r2 是 rebuild 的桩测（假 embed 返回确定性向量，不碰真 ollama）。
 * 测试直接调导出的 migrateVectors / rebuildVectors 纯函数（CLI 只是壳），
 * 端到端「bin 写坏 1 字节」靠注入包装 writeSidecarFn 实现。
 *
 * 跑法（仓库根目录，逐文件，不要 node --test——沙箱里 spawn 会 EPERM）：
 *   node --import ./test/apply-stub/register.mjs test/migrate-sidecar.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCard } from '../lib/models.js';
import { readSidecar, writeSidecar } from '../lib/vector-store.js';
import { main as migrateCli, migrateVectors } from '../scripts/migrate-vectors-sidecar.mjs';
import { main as rebuildCli, rebuildVectors } from '../scripts/rebuild-vectors.mjs';

const DIM = 8;
const ROW_BYTES = DIM * 4;
const PALETTE = [0.5, -0.25, 1, -1, 0.75, -0.5, 0.25, 0];

function f32Vec(seed) {
	return Array.from({ length: DIM }, (_, i) => PALETTE[(seed + i) % PALETTE.length]);
}

/** 由 content 确定性生成向量（rebuild 桩 embed 用）。 */
function vecFor(text) {
	const s = String(text);
	return Array.from({ length: DIM }, (_, i) => PALETTE[(s.charCodeAt(i % s.length) + i) % PALETTE.length]);
}

const fakeEmbed = async (texts) => texts.map(vecFor);

let seq = 0;
function makeCard(text, vec) {
	seq += 1;
	return createCard({ id: `m${String(seq).padStart(3, '0')}`, content: text, embedding: vec ?? null });
}

/** 10 卡 inline fixture：8 张带 8 维向量 + 2 张半残（embedding:null）。 */
function tenCards() {
	const cards = [];
	for (let i = 0; i < 8; i += 1) cards.push(makeCard(`卡${i}正文`, f32Vec(i)));
	cards.push(makeCard('半残甲', null));
	cards.push(makeCard('半残乙', null));
	return cards;
}

/** 在临时目录落一份 inline 格式的 cards.json。 */
async function seedInline(dir, cards, { savedAt = 1700000000000 } = {}) {
	const payload = JSON.stringify({ version: 1, savedAt, cards }, null, 2);
	await writeFile(join(dir, 'cards.json'), payload, 'utf8');
	return payload;
}

async function withTempDir(run) {
	const dir = await mkdtemp(join(tmpdir(), 'dshmmig-'));
	try {
		return await run(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const mtimeOf = async (p) => (await stat(p)).mtimeMs;

// ----------------------------------------------------------------------
// ①–⑥：迁移脚本（计划测试表）
// ----------------------------------------------------------------------

test('① 迁移后 cards.json 无 embedding、bin = 带向量卡数×行宽、idx = 带向量卡数、备份在场', async () => {
	await withTempDir(async (dir) => {
		const cards = tenCards();
		const original = await seedInline(dir, cards);
		const result = await migrateVectors(dir, { now: () => 1700000100000 });
		assert.equal(result.ok, true, `迁移应成功：${JSON.stringify(result.failures ?? [])}`);

		const data = JSON.parse(await readFile(join(dir, 'cards.json'), 'utf8'));
		assert.equal(data.cards.length, 10);
		for (const c of data.cards) assert.ok(!('embedding' in c), `${c.id} 仍带 embedding 键`);
		const binStat = await stat(join(dir, 'vectors.bin'));
		assert.equal(binStat.size, 8 * ROW_BYTES, 'bin = 8 张带向量卡 × 32 B');
		const idx = JSON.parse(await readFile(join(dir, 'vectors.idx.json'), 'utf8'));
		assert.equal(Object.keys(idx.rows).length, 8, 'idx 只含带向量的卡');
		// 备份：手动命名（无 auto- 前缀）、精确到秒（同分钟二次迁移不覆盖上一份）、内容 = 迁移前原文字节级
		assert.match(result.backupPath, /cards-预sidecar迁移-\d{8}-\d{6}\.json$/);
		assert.ok(!result.backupPath.includes('auto-'), '备份不得带 auto- 前缀');
		assert.equal(await readFile(result.backupPath, 'utf8'), original);
	});
});

test('② 正常迁移 ok；注入「写坏 1 字节」的 writeSidecar → 失败退出、cards.json 字节级还原、bin/idx 被删', async () => {
	await withTempDir(async (dir) => {
		const cards = tenCards();
		const original = await seedInline(dir, cards);

		// 2a：正常路径
		const good = await migrateVectors(dir, { now: () => 1700000100000 });
		assert.equal(good.ok, true);
		const okRound = await readSidecar(dir);
		assert.equal(okRound.vectors.size, 8);

		// 还原现场：备份回写 + 删 sidecar，模拟「迁移前」状态
		await writeFile(join(dir, 'cards.json'), original, 'utf8');
		await rm(join(dir, 'vectors.bin'), { force: true });
		await rm(join(dir, 'vectors.idx.json'), { force: true });
		await rm(join(dir, 'rebuild-queue.json'), { force: true });

		// 2b：注入坏写入——writeSidecar 落盘后把 bin 的最后一个字节翻转。
		// （选最后 1 字节=某 float32 的 MSB（小端序）：第 0 字节是尾数最低位，翻转仅
		//   ~1e-7 量级，余弦仍在阈值内；且现在 readSidecar 的指纹校验会先于余弦拒绝。）
		const badWrite = async (d, entries) => {
			const r = await writeSidecar(d, entries);
			const buf = await readFile(join(d, 'vectors.bin'));
			buf[buf.length - 1] ^= 0xff;
			await writeFile(join(d, 'vectors.bin'), buf);
			return r;
		};
		const bad = await migrateVectors(dir, { writeSidecarFn: badWrite, now: () => 1700000200000 });
		// bin 被翻转 → readSidecar 指纹校验拒绝（整库空 Map）→ 抽样卡全部「无对应行」→ 回滚。
		// 断言只锁本质（校验抓到损坏 / cards.json 字节级还原 / 派生文件删净），不锁失败文案细节。
		assert.equal(bad.ok, false, '校验必须抓到写入损坏');
		assert.ok(bad.failures.length > 0, `要有失败项：${JSON.stringify(bad.failures)}`);
		// cards.json 被还原成原文件（字节级）：直接比较文本
		assert.equal(await readFile(join(dir, 'cards.json'), 'utf8'), original);
		// 新写的 bin/idx 已删除
		assert.equal(await stat(join(dir, 'vectors.bin')).then(() => true, () => false), false);
		assert.equal(await stat(join(dir, 'vectors.idx.json')).then(() => true, () => false), false);
	});
});

test('③ 幂等：已是 sidecar 格式再跑 → alreadySidecar 退出 0，所有文件 mtime 不变', async () => {
	await withTempDir(async (dir) => {
		await seedInline(dir, tenCards());
		const first = await migrateVectors(dir, { now: () => 1700000100000 });
		assert.equal(first.ok, true);

		const before = {
			cards: await mtimeOf(join(dir, 'cards.json')),
			bin: await mtimeOf(join(dir, 'vectors.bin')),
			idx: await mtimeOf(join(dir, 'vectors.idx.json'))
		};
		const second = await migrateVectors(dir, { now: () => 1700000900000 });
		assert.equal(second.ok, true);
		assert.equal(second.alreadySidecar, true, '第二次应识别为已是 sidecar');
		assert.equal(await mtimeOf(join(dir, 'cards.json')), before.cards, 'cards.json 不该被碰');
		assert.equal(await mtimeOf(join(dir, 'vectors.bin')), before.bin);
		assert.equal(await mtimeOf(join(dir, 'vectors.idx.json')), before.idx);
	});
});

test('④ 含 2 张 embedding:null → 迁移成功且 rebuild-queue.json 恰好 2 条（id 对得上）', async () => {
	await withTempDir(async (dir) => {
		const cards = tenCards();
		await seedInline(dir, cards);
		const result = await migrateVectors(dir, { now: () => 1700000100000 });
		assert.equal(result.ok, true);
		const queue = JSON.parse(await readFile(result.queuePath, 'utf8'));
		assert.equal(queue.cards.length, 2);
		const halfBrokenIds = cards.filter((c) => c.embedding === null).map((c) => c.id).sort();
		assert.deepEqual(queue.cards.map((c) => c.id).sort(), halfBrokenIds);
		for (const q of queue.cards) {
			const src = cards.find((c) => c.id === q.id);
			assert.ok(q.preview.length <= 30);
			assert.ok(src.content.startsWith(q.preview.slice(0, 6)));
		}
	});
});

test('⑤ --dry-run → 只出统计，目录里除 cards.json 外无新文件', async () => {
	await withTempDir(async (dir) => {
		await seedInline(dir, tenCards());
		const before = (await readdir(dir)).sort();
		const result = await migrateVectors(dir, { dryRun: true, now: () => 1700000100000 });
		assert.equal(result.ok, true);
		assert.equal(result.dryRun, true);
		assert.equal(result.stats.total, 10);
		assert.equal(result.stats.withVec, 8);
		assert.equal(result.stats.nullVec, 2);
		assert.equal(result.stats.binBytesEstimate, 8 * ROW_BYTES);
		const after = (await readdir(dir)).sort();
		assert.deepEqual(after, before, 'dry-run 不许动目录');
	});
});

test('⑥ 维度不一致（一张 512 维）→ 停下报告，一个字节都不写（连备份都不写）', async () => {
	await withTempDir(async (dir) => {
		const cards = [...tenCards(), makeCard('异维度', Array.from({ length: 512 }, (_, i) => (i % 2) * 0.5))];
		await seedInline(dir, cards);
		const before = (await readdir(dir)).sort();
		const result = await migrateVectors(dir, { now: () => 1700000100000 });
		assert.equal(result.ok, false);
		assert.ok(result.failures.some((f) => f.includes('维度')), `应报维度不一致：${JSON.stringify(result.failures)}`);
		const after = (await readdir(dir)).sort();
		assert.deepEqual(after, before, '失败前置检查不许动目录');
	});
});

// ----------------------------------------------------------------------
// r1/r2：重建脚本（桩 embed）
// ----------------------------------------------------------------------

test('r1 queue 模式：按 rebuild-queue 重建 2 张半残卡，旧行不动、新行可读回、idx 补全 10 条', async () => {
	await withTempDir(async (dir) => {
		const cards = tenCards();
		await seedInline(dir, cards);
		const mig = await migrateVectors(dir, { now: () => 1700000100000 });
		assert.equal(mig.ok, true);

		const r = await rebuildVectors(dir, { embed: fakeEmbed });
		assert.equal(r.ok, true, `rebuild 应成功：${JSON.stringify(r.failures ?? [])}`);
		assert.equal(r.mode, 'queue');
		assert.equal(r.rebuilt.length, 2);
		assert.equal(r.idxCount, 10, 'idx 应补全到全部 10 张');

		const { vectors } = await readSidecar(dir);
		assert.equal(vectors.size, 10);
		for (const c of cards) {
			const expected = Array.isArray(c.embedding) && c.embedding.length > 0 ? c.embedding : vecFor(c.content);
			assert.deepEqual(vectors.get(c.id), expected, `${c.id} 行内容不对`);
		}
	});
});

test('r2 --all 模式：改一张卡的正文后全量重建 → 全部行来自新 embed；bin 缺失时部分重建拒绝、--all 可救', async () => {
	await withTempDir(async (dir) => {
		const cards = tenCards();
		await seedInline(dir, cards);
		assert.equal((await migrateVectors(dir, { now: () => 1700000100000 })).ok, true);

		// 模拟内容演进：改一张卡的正文（sidecar 模式语义下手动改真源文件）
		const data = JSON.parse(await readFile(join(dir, 'cards.json'), 'utf8'));
		data.cards[0].content = '已改写的新正文';
		await writeFile(join(dir, 'cards.json'), JSON.stringify(data, null, 2), 'utf8');

		const r = await rebuildVectors(dir, { all: true, embed: fakeEmbed });
		assert.equal(r.ok, true);
		assert.equal(r.mode, 'all');
		assert.equal(r.rebuilt.length, 10);
		const { vectors } = await readSidecar(dir);
		assert.equal(vectors.size, 10);
		for (const c of data.cards) {
			assert.deepEqual(vectors.get(c.id), vecFor(c.content), `${c.id} 应为全量重建的新值`);
		}

		// bin 缺失 + 非 --all → 必须拒绝并指路 --all
		await rm(join(dir, 'vectors.bin'), { force: true });
		const partial = await rebuildVectors(dir, { ids: [data.cards[1].id], embed: fakeEmbed });
		assert.equal(partial.ok, false);
		assert.ok(partial.failures.some((f) => f.includes('--all')), `应指路 --all：${JSON.stringify(partial.failures)}`);
		const rescued = await rebuildVectors(dir, { all: true, embed: fakeEmbed });
		assert.equal(rescued.ok, true, 'bin 缺失时 --all 全量重建应可行');
	});
});

// ----------------------------------------------------------------------
// 审查补强（round2）：前置拦截锁定 + CLI 壳层 + rebuild 维度/孤儿
// ----------------------------------------------------------------------

test('⑦ migrate 重复 id 前置拦截：停下报告且零写入（连备份都不落）', async () => {
	await withTempDir(async (dir) => {
		const cards = tenCards();
		cards.push({ ...cards[0] }); // 复制一张同 id 卡
		await seedInline(dir, cards);
		const before = (await readdir(dir)).sort();
		const result = await migrateVectors(dir, { now: () => 1700000100000 });
		assert.equal(result.ok, false);
		assert.ok(result.failures.some((f) => f.includes('重复 id')), `应报重复 id：${JSON.stringify(result.failures)}`);
		assert.deepEqual((await readdir(dir)).sort(), before, '前置拦截不许动目录');
	});
});

test('⑧ cards.json 缺失：migrateVectors 返回诊断不抛；CLI main 返回 code 1 且输出含诊断（不 TypeError）', async () => {
	await withTempDir(async (dir) => {
		// 纯函数层：目录里没有 cards.json
		const result = await migrateVectors(dir, { now: () => 1700000100000 });
		assert.equal(result.ok, false);
		assert.equal(result.stats, null);
		assert.ok(result.failures.some((f) => f.includes('读 cards.json 失败')), JSON.stringify(result.failures));

		// CLI 壳层（锁 C2）：stats null 曾在统计行解引用崩溃，现在必须返回 code 1 + 诊断
		const run = await migrateCli([dir]);
		assert.equal(run.code, 1);
		assert.ok(run.output.includes('读 cards.json 失败'), run.output);
	});
});

test('⑨ CLI dry-run 冒烟：正常目录 code 0 输出统计；坏 flag code 2', async () => {
	await withTempDir(async (dir) => {
		await seedInline(dir, tenCards());
		const okRun = await migrateCli([dir, '--dry-run']);
		assert.equal(okRun.code, 0);
		assert.ok(okRun.output.includes('总卡 10'), okRun.output);
		assert.ok(okRun.output.includes('未写任何文件'));

		const badFlag = await migrateCli([dir, '--keep-source']); // 计划中砍掉的参数：必须被拒绝
		assert.equal(badFlag.code, 2);
	});
});

test('r3 rebuild 维度不一致拒绝：embed 换模型（维度不同）→ ok=false 且不落盘', async () => {
	await withTempDir(async (dir) => {
		const cards = tenCards();
		await seedInline(dir, cards);
		assert.equal((await migrateVectors(dir, { now: () => 1700000100000 })).ok, true);

		const wrongDim = async (texts) => texts.map((t) => Array.from({ length: 512 }, (_, i) => vecFor(t)[i % DIM]));
		const idxBefore = await readFile(join(dir, 'vectors.idx.json'), 'utf8');
		const binBefore = await readFile(join(dir, 'vectors.bin'));

		const r = await rebuildVectors(dir, { all: true, embed: wrongDim });
		assert.equal(r.ok, false, '维度不一致必须拒绝');
		assert.ok(r.failures.some((f) => f.includes('维度')), JSON.stringify(r.failures));
		// 未写盘（writeSidecar 在校验通过前不会被调，bin/idx 逐字节不变）
		assert.equal(await readFile(join(dir, 'vectors.idx.json'), 'utf8'), idxBefore);
		assert.ok((await readFile(join(dir, 'vectors.bin'))).equals(binBefore));
	});
});

test('r4 rebuild 清孤儿行：idx 里库里不存在的 id 在任何模式的重建后都被清掉', async () => {
	await withTempDir(async (dir) => {
		const cards = tenCards();
		await seedInline(dir, cards);
		assert.equal((await migrateVectors(dir, { now: () => 1700000100000 })).ok, true);

		// 手工塞进一行孤儿（库里没有的 id）
		const idx = JSON.parse(await readFile(join(dir, 'vectors.idx.json'), 'utf8'));
		idx.rows['ghost-card'] = Object.keys(idx.rows).length;
		await writeFile(join(dir, 'vectors.bin'), Buffer.concat([await readFile(join(dir, 'vectors.bin')), Buffer.alloc(ROW_BYTES)]));
		// 注意：直接改盘会破坏 idx.sha 指纹 → readSidecar 会整库拒绝（预期行为）
		const broken = await readSidecar(dir);
		assert.equal(broken.vectors.size, 0, '手工拼盘必然指纹不符——这正是要防的');

		// 正确姿势：用 writeSidecar 造一个「带孤儿行的合法库」（sha 一致）
		const entries = cards.filter((c) => Array.isArray(c.embedding)).map((c) => ({ id: c.id, vec: c.embedding }));
		entries.push({ id: 'ghost-card', vec: f32Vec(7) });
		await writeSidecar(dir, entries);

		const r = await rebuildVectors(dir, { all: true, embed: fakeEmbed });
		assert.equal(r.ok, true);
		const idxAfter = JSON.parse(await readFile(join(dir, 'vectors.idx.json'), 'utf8'));
		assert.ok(!('ghost-card' in idxAfter.rows), '孤儿行必须被清掉');
		assert.equal(Object.keys(idxAfter.rows).length, 10);
	});
});

test('r5 CLI 空格传参（锁 C1）：--ids/--ollama 的值不再被当位置参数；空 id 列表报用法错误', async () => {
	await withTempDir(async (dir) => {
		const cards = tenCards();
		await seedInline(dir, cards);
		assert.equal((await migrateVectors(dir, { now: () => 1700000100000 })).ok, true);

		// 空格形式：曾因值计入 positional 而 code 2（usage 拒绝）
		const spaced = await rebuildCli([dir, '--ids', 'm001,m002']);
		assert.notEqual(spaced.code, 2, `空格传值不该被 usage 拒绝：${spaced.output}`);
		assert.equal(spaced.code, 0);
		assert.ok(spaced.output.includes('mode=ids'), spaced.output);

		// = 号形式依旧可用
		const eqForm = await rebuildCli([`${dir}`, '--ids=m001']);
		assert.equal(eqForm.code, 0);

		// --ollama 带值（值非 URL 时 embed 会在调用层失败，但解析必须通过——用不存在的目录触发业务错误而非 usage）
		const ollamaForm = await rebuildCli([join(dir, 'no-such'), '--ollama', 'http://127.0.0.1:11434']);
		assert.notEqual(ollamaForm.code, 2, ollamaForm.output);

		// 空 id 列表：显式给了 --ids 但解析不出 id → 用法错误
		const emptyIds = await rebuildCli([dir, '--ids', ' , ,']);
		assert.equal(emptyIds.code, 2);

		// --all 与 --ids 互斥：用法错误
		const both = await rebuildCli([dir, '--all', '--ids', 'm001']);
		assert.equal(both.code, 2);
	});
});
