/**
 * 配置层：默认值表 + 纯取值归一（`apply()` 拆分批 1）。
 *
 * 为什么单独一个模块：`apply()` 原本把这几张表与取值函数全塞在闭包里，改一个默认值
 * 要同时核对 schema、`liveConfig`、`syncConfig` 三处，且**无法被测试直接覆盖**——
 * 入口 `index.js` 依赖宿主注入（`dsh-api-stable`、schemastery 真实包），公开仓里
 * 连 import 都做不到。把「纯数据 + 纯函数」搬出来之后，默认值与白名单规则可以被
 * smoke 直接断言，剩下的闭包只负责 I/O 与 ctx。
 *
 * 边界：本模块不 import 任何宿主包、不碰 fs、不碰 ctx。加字段时 syncConfig 会自动
 * 遍历这两张表，所以新字段只要出现在这里就生效——但记得同时补 Config schema。
 *
 * @module dsh-memory/lib/config
 */

/** 标量默认值（布尔 / 数字）。syncConfig 遍历此表逐个 readConfigValue。 */
export const SCALAR_DEFAULTS = {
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
	noneAddThreshold: 0.5,
	reinforceMinRelevance: 0.5,
	wRelevance: 0.5,
	wImportance: 0.3,
	wFreshness: 0.2,
	bm25Fusion: true,
	bm25MinRelevance: 0.3,
	scopeIsolation: true,
	wsIsolation: true,
	autoMerge: true,
	autoExpire: true,
	gcSupersededDays: 14,
	gcColdDays: 30,
	backupKeep: 5,
	retryQueue: true,
	pythonAutoStart: false,
	// dream 组（qwen-code 借鉴施工清单）
	freshnessCaveat: true,
	secretScan: true,
	writeBudget: true,
	vocabulary: true,
	dreamManifest: true,
	dreamDryRun: true,
	dirtyGate: true,
	dirtyThreshold: 20,
	noopSkip: false,
	debugLogMaxBytes: 5 * 1024 * 1024
};

/** 字符串默认值（syncConfig 遍历此表逐个 readTrimmedString + `||` 兜底）。 */
export const STRING_DEFAULTS = {
	backend: 'local',
	pythonUrl: 'http://127.0.0.1:8765',
	pythonExe: 'python',
	pythonScript: '',
	chatRoute: 'local',
	openaiBaseUrl: '',
	localRuntimes: '[]',
	modelList: '[]',
	dshProvider: '',
	dshModel: '',
	dshFallbackModels: '[]',
	exportFormat: 'md',
	// B 组（真源与派生分离）：inline=向量嵌在 cards.json（旧格式）；sidecar=独立 vectors.bin。
	// 只控制写侧——load 两种格式都认，见 lib/vector-store.js。
	vectorStore: 'inline'
};

/**
 * 引擎固定参数（不暴露为配置）。
 * v0.4.8：召回三权重移入 Config；v1.1.0：maxImportance 随 reinforce 改造移除。
 * @param {string} dataDir - 已解析的数据目录
 */
export function fixedConfig(dataDir) {
	return { dataDir, pythonTimeoutMs: 180000 };
}

/**
 * 对话模型路由归一：只认白名单，其余一律回落 `local`。
 * （`local` 是唯一不需要额外端点/账号的档位，配错时回落它至少还能跑。）
 * @param {string} raw - 配置原值（可带空白、可为 undefined）
 * @returns {'local' | 'openai' | 'dsh'}
 */
export function pickChatRoute(raw) {
	const route = String(raw ?? '').trim();
	return route === 'dsh' || route === 'openai' ? route : 'local';
}

/**
 * 向量存放白名单归一（B1）：只认 inline / sidecar，其余一律回落 inline。
 * inline 是零数据风险的旧格式——配错时回落它至少还能跑，与 pickChatRoute 同哲学。
 * @param {string | undefined} raw - 配置原值（可带空白、可为 undefined）
 * @returns {'inline' | 'sidecar'}
 */
export function pickVectorStore(raw) {
	const mode = String(raw ?? '').trim();
	return mode === 'sidecar' ? 'sidecar' : 'inline';
}
