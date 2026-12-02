/**
 * B1（真源与派生分离）—— store.js 双格式 + lib/vector-store.js 纯函数。
 *
 * 测试表 ①–⑦ 来自 `workspace\dsh-memory-施工计划-三档B组.md` CL-B1 节；
 * ⑧–⑫ 是实现层防御的自加覆盖（白名单归一 / 混合维度拒绝 / bin-idx 一致性门 /
 * version 校验 / 崩溃窗口等行数错位的指纹识破）。
 *
 * 跑法（仓库根目录，逐文件，不要 node --test——沙箱里 spawn 会 EPERM）：
 *   node --import ./test/apply-stub/register.mjs test/truth-derived.test.mjs
 */

import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pickVectorStore, STRING_DEFAULTS } from '../lib/config.js';
import { createCard } from '../lib/models.js';
import { MemoryStore } from '../lib/store.js';
import { mergeEmbeddings, readSidecar, stripEmbeddings, writeSidecar } from '../lib/vector-store.js';

const DIM = 8;
const ROW_BYTES = DIM * 4;

// float32 可精确表示的调色板（0/±0.25/±0.5/±0.75/±1）——encode/decode 无损，「逐位相等」才可能成立
const PALETTE = [0.5, -0.25, 1, -1, 0.75, -0.5, 0.25, 0];

function f32Vec(seed) {
	return Array.from({ length: DIM }, (_, i) => PALETTE[(seed + i) % PALETTE.length]);
}

let cardSeq = 0;
function makeCard(text, vec) {
	cardSeq += 1;
	return createCard({ id: `t${String(cardSeq).padStart(3, '0')}`, content: text, embedding: vec ?? null });
}

/** mode 不传 = 纯旧构造（inline 旧路径）；传 'inline'/'sidecar' = 写开关；extra 透传 options（onWarn 等）。 */
function makeStore(dir, mode, extra = {}) {
	const opts = { ...extra };
	if (mode) opts.vectorStore = () => mode;
	return new MemoryStore(join(dir, 'cards.json'), opts);
}

/** 每个用例一个临时目录，跑完即清。 */
async function withTempDir(run) {
	const dir = await mkdtemp(join(tmpdir(), 'dshmtruth-'));
	try {
		return await run(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

// ----------------------------------------------------------------------
// ①–⑦：计划测试表
// ----------------------------------------------------------------------

test('① inline 往返：卡片字段与 embedding 逐位相等（默认构造，行为与旧版一致）', async () => {
	await withTempDir(async (dir) => {
		const a = makeStore(dir);
		const cards = [makeCard('甲', f32Vec(0)), makeCard('乙', f32Vec(1)), makeCard('丙')];
		for (const c of cards) a.put(c);
		await a.save();

		const b = makeStore(dir);
		await b.load();
		assert.equal(b.cards.size, 3);
		for (const c of cards) {
			const got = b.cards.get(c.id);
			assert.equal(got.content, c.content);
			assert.deepEqual(got.embedding, c.embedding);
			assert.equal(got.tier, c.tier);
			assert.equal(got.status, c.status);
		}
	});
});

test('② sidecar save：cards.json 无 embedding 键；bin 大小 = 卡数×行宽；idx 条目 = 卡数', async () => {
	await withTempDir(async (dir) => {
		const store = makeStore(dir, 'sidecar');
		const cards = [makeCard('甲', f32Vec(0)), makeCard('乙', f32Vec(2)), makeCard('丙', f32Vec(4))];
		for (const c of cards) store.put(c);
		await store.save();

		const data = JSON.parse(await readFile(join(dir, 'cards.json'), 'utf8'));
		assert.equal(data.cards.length, 3);
		for (const c of data.cards) {
			assert.ok(!('embedding' in c), `cards.json 里不该再有 embedding 键（卡 ${c.id}）`);
		}
		const binStat = await stat(join(dir, 'vectors.bin'));
		assert.equal(binStat.size, 3 * ROW_BYTES);
		const idx = JSON.parse(await readFile(join(dir, 'vectors.idx.json'), 'utf8'));
		assert.equal(idx.dim, DIM);
		assert.deepEqual(Object.keys(idx.rows).sort(), cards.map((c) => c.id).sort());
		for (const lineNo of Object.values(idx.rows)) {
			assert.ok(Number.isInteger(lineNo) && lineNo >= 0 && lineNo < 3, `行号越界：${lineNo}`);
		}
	});
});

test('③ sidecar 往返：f32 精确值逐位相等；double 值余弦 ≥ 0.9999', async () => {
	await withTempDir(async (dir) => {
		const store = makeStore(dir, 'sidecar');
		const exact = [makeCard('精确甲', f32Vec(0)), makeCard('精确乙', f32Vec(3))];
		// double 值在 f32 编码后必有舍入，验收口径与迁移脚本一致：余弦 ≥ 0.9999
		const doubleCard = makeCard('近似丙', Array.from({ length: DIM }, (_, i) => 0.123456789 + i * 0.017));
		for (const c of [...exact, doubleCard]) store.put(c);
		await store.save();

		const back = makeStore(dir, 'sidecar');
		await back.load();
		for (const c of exact) {
			assert.deepEqual(back.cards.get(c.id).embedding, c.embedding, `${c.id} 逐位不等`);
		}
		const got = back.cards.get(doubleCard.id).embedding;
		const { cosine } = await import('../lib/models.js');
		assert.ok(cosine(doubleCard.embedding, got) >= 0.9999, `double 向量余弦掉到 ${cosine(doubleCard.embedding, got)}`);
	});
});

test('④ 旧格式 cards.json（带 embedding）在 sidecar 开关下 load → 向量直接来自 inline', async () => {
	await withTempDir(async (dir) => {
		// 先用旧构造落一份 inline 格式
		const legacy = makeStore(dir);
		const cards = [makeCard('旧甲', f32Vec(1)), makeCard('旧乙', f32Vec(5))];
		for (const c of cards) legacy.put(c);
		await legacy.save();

		// 换 sidecar 开关读：未迁移的旧格式必须照常可用（开关只控制写）
		const migrated = makeStore(dir, 'sidecar');
		await migrated.load();
		assert.equal(migrated.cards.size, 2);
		for (const c of cards) {
			assert.deepEqual(migrated.cards.get(c.id).embedding, c.embedding);
		}
	});
});

test('⑤ sidecar 下删 vectors.bin → load 不抛、全部 embedding === null，且损坏有可见警告', async () => {
	await withTempDir(async (dir) => {
		const store = makeStore(dir, 'sidecar');
		const cards = [makeCard('甲', f32Vec(0)), makeCard('乙', f32Vec(1))];
		for (const c of cards) store.put(c);
		await store.save();

		await rm(join(dir, 'vectors.bin'), { force: true });
		const warns = [];
		const back = makeStore(dir, 'sidecar', { onWarn: (m) => warns.push(m) });
		await back.load(); // 不抛
		assert.equal(back.cards.size, 2);
		for (const c of cards) {
			assert.equal(back.cards.get(c.id).embedding, null, `${c.id} 应为 null`);
		}
		assert.ok(warns.some((m) => m.includes('vectors.bin')), `损坏必须留可见警告：${JSON.stringify(warns)}`);
	});
});

/** 从 cards.json 文本行里抽出指定卡的对象块行集合（indent=2，卡块缩进 4 空格）。 */
function cardBlockLines(lines, cardId) {
	const start = lines.findIndex((l) => l.includes(`"id": "${cardId}"`));
	assert.ok(start >= 0, `找不到卡 ${cardId}`);
	let lo = start;
	while (lo > 0 && !lines[lo].includes('{')) lo -= 1;
	let hi = start;
	while (hi < lines.length - 1 && !lines[hi].includes('}')) hi += 1;
	return new Set(lines.slice(lo, hi + 1));
}

test('⑥ sidecar 改一张卡的文本再 save → 行级 diff 只有该卡的行（「可被 diff 阅读」验收）', async () => {
	await withTempDir(async (dir) => {
		const store = makeStore(dir, 'sidecar');
		const cards = [makeCard('甲不动', f32Vec(0)), makeCard('乙要改', f32Vec(1)), makeCard('丙不动', f32Vec(2))];
		for (const c of cards) store.put(c);
		await store.save();
		const before = (await readFile(join(dir, 'cards.json'), 'utf8')).split('\n');

		store.get(cards[1].id).content = '乙改后的正文——只有我该出现在 diff 里';
		await store.save();
		const after = (await readFile(join(dir, 'cards.json'), 'utf8')).split('\n');

		const rmSet = before.filter((l) => l && !after.includes(l));
		const addSet = after.filter((l) => l && !before.includes(l));
		// savedAt 是顶层时间戳，每次 save 必变——已知噪音，排除后断言
		const changed = [...rmSet, ...addSet].filter((l) => !l.includes('"savedAt"'));
		// 目标卡的行集合取前后两版本并集：改动既删旧行也添新行
		const targetBlock = new Set([
			...cardBlockLines(before, cards[1].id),
			...cardBlockLines(after, cards[1].id)
		]);
		for (const line of changed) {
			assert.ok(targetBlock.has(line), `diff 里出现了目标卡之外的行：${JSON.stringify(line)}`);
		}
		assert.ok(addSet.length > 0, '改动行集不应为空（改没改上？）');
	});
});

test('⑦ stripEmbeddings：embedding:null / 空数组不产生 entry、不报错；原对象不被污染', () => {
	const withVec = makeCard('甲', f32Vec(0));
	const halfBroken = makeCard('半残', null);
	const emptyVec = makeCard('空向量', []);
	const { cards: stripped, entries } = stripEmbeddings([withVec, halfBroken, emptyVec]);

	assert.equal(entries.length, 1, '只有带向量的卡产生 entry');
	assert.equal(entries[0].id, withVec.id);
	assert.ok(entries[0].vec instanceof Float32Array);
	assert.deepEqual(Array.from(entries[0].vec), withVec.embedding);
	assert.equal(stripped.length, 3);
	for (const c of stripped) assert.ok(!('embedding' in c), '输出卡不应带 embedding 键');
	// 原对象必须原样：内存里的向量还要留着供本次进程检索与下次 save
	assert.ok('embedding' in withVec);
	assert.deepEqual(withVec.embedding, f32Vec(0));
	assert.equal(halfBroken.embedding, null);
});

// ----------------------------------------------------------------------
// ⑧–⑩：实现层防御（自加覆盖）
// ----------------------------------------------------------------------

test('⑧ pickVectorStore 只认白名单，非法值一律回落 inline；STRING_DEFAULTS 默认 inline', () => {
	assert.equal(STRING_DEFAULTS.vectorStore, 'inline');
	const cases = [
		['sidecar', 'sidecar'],
		[' sidecar ', 'sidecar'],
		['inline', 'inline'],
		['', 'inline'],
		[undefined, 'inline'],
		[null, 'inline'],
		['SIDECAR', 'inline'], // 大小写不宽容：与 pickChatRoute 同口径，配错就是配错
		['bin', 'inline']
	];
	for (const [input, expected] of cases) {
		assert.equal(pickVectorStore(input), expected, `pickVectorStore(${JSON.stringify(input)})`);
	}
});

test('⑨ writeSidecar 混合维度拒绝（防错位写入，抛错不落盘）', async () => {
	await withTempDir(async (dir) => {
		await assert.rejects(
			() =>
				writeSidecar(dir, [
					{ id: 'a', vec: new Float32Array(4) },
					{ id: 'b', vec: new Float32Array(8) }
				]),
			/维度/
		);
		// 抛错后目录里不应留下半截产物
		const idx = await stat(join(dir, 'vectors.idx.json')).then(() => true, () => false);
		const bin = await stat(join(dir, 'vectors.bin')).then(() => true, () => false);
		assert.equal(idx, false);
		assert.equal(bin, false);
	});
});

test('⑩ bin 与 idx 不一致（尺寸不符 / 行号越界）→ 整库视为损坏：空 Map + 警告，绝不读错位向量', async () => {
	await withTempDir(async (dir) => {
		const store = makeStore(dir, 'sidecar');
		const cards = [makeCard('甲', f32Vec(0)), makeCard('乙', f32Vec(1))];
		for (const c of cards) store.put(c);
		await store.save();

		// 破坏一致性：bin 多出 4 字节（行数 3 ≠ idx 最大行号+1 = 2）
		await appendFile(join(dir, 'vectors.bin'), Buffer.alloc(4));
		let broken = await readSidecar(dir);
		assert.equal(broken.vectors.size, 0, '尺寸不符必须整库拒绝');
		assert.ok(broken.warnings.length > 0, '要有警告可诊断');

		// 行号越界：idx 指到不存在的行
		const idx = JSON.parse(await readFile(join(dir, 'vectors.idx.json'), 'utf8'));
		idx.rows[cards[0].id] = 999;
		await writeFile(join(dir, 'vectors.idx.json'), JSON.stringify(idx));
		broken = await readSidecar(dir);
		assert.equal(broken.vectors.size, 0, '越界行号必须整库拒绝');
		assert.ok(broken.warnings.length > 0);

		// 版本不受支持：读侧必须校验 version（防未来格式升级时旧读法误读新文件）
		idx.version = 2;
		await writeFile(join(dir, 'vectors.idx.json'), JSON.stringify(idx));
		broken = await readSidecar(dir);
		assert.equal(broken.vectors.size, 0, 'version 不支持必须整库拒绝');
		assert.ok(broken.warnings.some((w) => w.includes('version')), JSON.stringify(broken.warnings));
	});
});

test('⑫ 崩溃窗口等行数错位：新 bin 配旧 idx（行数/尺寸都恰好合规）→ 指纹必须识破，绝不喂错位向量', async () => {
	await withTempDir(async (dir) => {
		const store = makeStore(dir, 'sidecar');
		const a = makeCard('甲', f32Vec(0));
		const b = makeCard('乙', f32Vec(1));
		const c = makeCard('丙', f32Vec(2));
		for (const card of [a, b, c]) store.put(card);
		await store.save(); // bin/idx：行0=甲 行1=乙 行2=丙
		const staleIdx = await readFile(join(dir, 'vectors.idx.json'), 'utf8');

		// 等行数替换：删乙、增丁 → 内存序 [甲,丙,丁]，新 bin 行 0=甲 1=丙 2=丁
		store.remove(b.id);
		const d = makeCard('丁', f32Vec(3));
		store.put(d);
		await store.save();

		// 模拟 bin→idx 两次 rename 之间崩溃：bin 已是新，idx 还是旧版（乙:1 丙:2）
		await writeFile(join(dir, 'vectors.idx.json'), staleIdx);

		// 行数 3=3、尺寸合规——旧校验全过；指纹必须拦下，否则乙会拿到丙的向量
		const { vectors, warnings } = await readSidecar(dir);
		assert.equal(vectors.size, 0, '指纹不符必须整库拒绝');
		assert.ok(
			warnings.some((w) => w.includes('指纹')),
			`要有指纹不符的警告：${JSON.stringify(warnings)}`
		);
	});
});

test('⑪ mergeEmbeddings：命中即合入，未命中保持 null；idx 里的孤儿 id 忽略', () => {
	const cards = [makeCard('甲', null), makeCard('乙', null)];
	const vectors = new Map([
		[cards[0].id, f32Vec(0)],
		['ghost-id', f32Vec(1)] // 库里不存在的 id（删卡后的残留行）
	]);
	const merged = mergeEmbeddings(cards, vectors);
	assert.equal(merged, cards, '原数组原位合并（load 场景无需新建）');
	assert.deepEqual(cards[0].embedding, f32Vec(0));
	assert.equal(cards[1].embedding, null, '未命中的卡保持 null');
});
