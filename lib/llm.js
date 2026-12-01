/**
 * Ollama 客户端 —— OpenAI 兼容端点，Node 原生 fetch。
 *
 * 换 LM Studio / vLLM / 任何 OpenAI 兼容后端：只改 baseUrl。
 * Node 的 fetch 不读系统代理环境变量，本机调用天然绕开 TUN/Clash 劫持。
 *
 * @module dsh-memory/lib/llm
 */

import { clamp01 } from './models.js';
import { createUserMessage } from '@deepseek-ai/dsh-llm/message';

const THINK_RE = /<think>[\s\S]*?<\/think>/g;
const FENCE_RE = /```(?:json)?\s*([\s\S]*?)```/;

/** 剥掉 Qwen3 的思考块（qwen3:4b 默认思考模式）。 */
export function stripThink(text) {
	return String(text ?? '').replace(THINK_RE, '').trim();
}

/**
 * 从容错地抠 JSON —— 4B 模型偶尔包 markdown 围栏或说废话。
 * 顺序：剥 think → 剥围栏 → 整体 parse → 抠第一个 { 到最后一个 }。
 */
export function extractJson(text) {
	let body = stripThink(text);
	const fenced = FENCE_RE.exec(body);
	if (fenced) body = fenced[1].trim();
	try {
		return JSON.parse(body);
	} catch {
		/* fall through */
	}
	const start = body.indexOf('{');
	const end = body.lastIndexOf('}');
	if (start !== -1 && end > start) {
		return JSON.parse(body.slice(start, end + 1));
	}
	throw new Error(`LLM 输出里找不到 JSON：\n${body.slice(0, 400)}`);
}

/**
 * 创建 chat 函数：messages = [{role, content}, ...] → 文本。
 *
 * 配置了 numCtx（ollama 场景）时走原生 /api/chat：每请求显式带 options.num_ctx——
 * 托盘自启的 ollama 吃不到 serve 启动时的 OLLAMA_CONTEXT_LENGTH，且它的 OpenAI
 * 兼容端点会静默忽略 options 参数（实测 ctx 仍 4096），只有原生端点生效。
 * 未配 numCtx（LM Studio / vLLM 等）回落 OpenAI 兼容端点，只改 baseUrl 即可换。
 *
 * @param {object} cfg - { baseUrl, chatModel, apiKey?, numCtx?, chatKeepAlive?, timeoutMs? }
 */
export function makeChatFn(cfg) {
	return async function chat(messages, { jsonMode = false, signal } = {}) {
		if (cfg.numCtx) {
			const root = trimSlash(cfg.baseUrl).replace(/\/v1$/, '');
			const body = {
				model: cfg.chatModel,
				messages,
				stream: false,
				options: { temperature: 0.2, num_ctx: cfg.numCtx }
			};
			if (jsonMode) body.format = 'json'; // 原生端点用 format，语法级强制合法 JSON
			if (cfg.chatKeepAlive) body.keep_alive = cfg.chatKeepAlive; // 用完即卸显存，不受 serve 驻留政策摆布
			const data = await postJson(`${root}/api/chat`, body, cfg, signal);
			// 思考内容在新版 ollama 分离到 message.thinking；旧版可能混进 content，stripThink 双保险
			return stripThink(data?.message?.content ?? '');
		}
		const body = {
			model: cfg.chatModel,
			messages,
			temperature: 0.2,
			stream: false
		};
		if (jsonMode) body.response_format = { type: 'json_object' };
		const data = await postJson(
			`${trimSlash(cfg.baseUrl)}/chat/completions`,
			body,
			cfg,
			signal
		);
		return stripThink(data?.choices?.[0]?.message?.content ?? '');
	};
}

/**
 * 创建 embed 函数：texts: string[] → number[][]（按输入顺序）。
 * 配置 numCtx（ollama 场景）时走原生 /api/embed：keep_alive 自己说了算
 * （bge 才 0.6G，保几分钟热省得每次召回都付加载延迟）。
 * @param {object} cfg - { baseUrl, embedModel, apiKey?, numCtx?, embedKeepAlive?, timeoutMs? }
 */
export function makeEmbedFn(cfg) {
	return async function embed(texts, { signal } = {}) {
		if (!Array.isArray(texts) || texts.length === 0) return [];
		if (cfg.numCtx) {
			const root = trimSlash(cfg.baseUrl).replace(/\/v1$/, '');
			const data = await postJson(
				`${root}/api/embed`,
				{ model: cfg.embedModel, input: texts, keep_alive: cfg.embedKeepAlive ?? '5m' },
				cfg,
				signal
			);
			return [...(data.embeddings ?? [])].map((vec) => vec.map(Number));
		}
		const data = await postJson(
			`${trimSlash(cfg.baseUrl)}/embeddings`,
			{ model: cfg.embedModel, input: texts },
			cfg,
			signal
		);
		const items = [...(data.data ?? [])].sort((a, b) => a.index - b.index);
		return items.map((item) => item.embedding.map(Number));
	};
}

/**
 * 解析备选模型列表（v1.2.0）—— dshFallbackModels 的宽松 JSON 解析。
 *
 * 条目两种形态：
 *   {"provider": "deepseek-account", "model": "deepseek-flash"}   静态指定
 *   {"provider": "auto"}                                           动态展开为「当前可用模型」
 *
 * auto 展开发生在轮到它时（llm.listProviders × listModels 的云端目录，未激活
 * 的 provider 天然缺席），跳过主模型与已试组合；主模型一次成功就根本不拉目录。
 * 坏条目跳过不抛（警告收进 warnings 交给调用方记日志）；整体坏 JSON 也返回空
 * 列表——fallback 是锦上添花，解析失败绝不能把主路由弄挂。
 *
 * @param {string} raw 配置原文（空 / undefined / '[]' 都合法，返回空列表）
 * @returns {{ list: Array<{provider: string, model: string|null, auto: boolean}>, warnings: string[] }}
 */
export function parseFallbackModels(raw) {
	const text = String(raw ?? '').trim();
	const warnings = [];
	if (!text || text === '[]') return { list: [], warnings };
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return { list: [], warnings: [`dshFallbackModels 不是合法 JSON，备选忽略（${String(error?.message ?? error).slice(0, 80)}）`] };
	}
	if (!Array.isArray(parsed)) return { list: [], warnings: ['dshFallbackModels 不是 JSON 数组，备选忽略'] };
	const list = [];
	for (const item of parsed) {
		const provider = item && typeof item.provider === 'string' ? item.provider.trim() : '';
		if (!provider) {
			// 不 dump 条目原文：用户手写的条目可能带 apiKey，这段警告会落进 debug.log
			const shape = item && typeof item === 'object'
				? `字段 ${Object.keys(item).join(',') || '（空对象）'}`
				: typeof item;
			warnings.push(`备选条目缺 provider，跳过（${shape}）`);
			continue;
		}
		if (provider === 'auto') {
			// auto 条目上的 model 无意义：不静默丢掉，但也不当坏条目（auto 本身合法）
			if (item.model != null && String(item.model).trim() !== '') {
				warnings.push('备选 auto 条目忽略 model 字段（auto 展开当前可用模型）');
			}
			list.push({ provider: 'auto', model: null, auto: true });
			continue;
		}
		const model = typeof item.model === 'string' ? item.model.trim() : '';
		if (!model) {
			warnings.push(`备选条目缺 model，跳过：${provider}`);
			continue;
		}
		list.push({ provider, model, auto: false });
	}
	return { list, warnings };
}

/**
 * 创建走 DSH 提供商路由的 chat 函数（v0.4 云端大脑；v1.2.0 备选轮换）。
 *
 * 借用「设置 → 模型」里配好的路由（dshProvider + dshModel，如 zai-coding-cn /
 * glm-5.3-flash）：key、计费、重试全归宿主的 LLM 服务管，插件零 key 配置。
 * 消费姿势抄 image-relay（已验证的生产用法）：ctx.llm.stream + text-delta 累积。
 *
 * v1.2.0 轮换：主模型失败且可轮换时按 cfgGet().fallbacks 顺序逐个试，首个成功即停；
 * 全部失败抛「已试 N 个」+ 最后一条错误（rememberDialog 的重试队列只在此时接手）。
 *   - 换：finish reason=error（no adapter / 连不上 / HTTP）；aborted 但非外部取消（超时）
 *   - 不换：外部主动取消（调用方 signal 已 aborted——外部取消换模型是违背意愿）；
 *           llm 服务本身未注入（环境问题，换模型没用）
 *   - 总预算：整条链 2 × timeoutMs（每个候选取 min(timeoutMs, 剩余预算)），
 *           用尽即抛「超出总预算」——remember 路径没有外部 signal 可掐，不能无界重试
 * 每次切换与 auto 展开走 log 钩子（index.js 传 debugLog），失败全程可追溯。
 *
 * jsonMode 在此路由不生效：GenerateOptions 无 response_format 入口，云端
 * flash 级模型对 JSON 指令服从性好，extractJson 本身就有围栏/废话容错。
 *
 * @param {() => object} getLlm - 惰性取 llm 服务（apply 时 ctx.llm 未就绪也安全）
 * @param {() => {provider: string, model: string, timeoutMs?: number, fallbacks?: Array}} cfgGet - 每调用现读（volatile）
 * @param {(line: string) => void} [log] - 轮换过程日志钩子（默认静默）
 */
export function makeDshChatFn(getLlm, cfgGet, log = () => {}) {
	return async function chat(messages, { signal } = {}) {
		const llm = getLlm();
		if (!llm || typeof llm.stream !== 'function') {
			throw new Error('dsh 路由不可用：llm 服务未注入');
		}
		const { provider, model, timeoutMs, fallbacks = [] } = cfgGet();
		const timeout = timeoutMs ?? 120000;
		// 整条备选链的总预算：每个候选各吃一个 timeout 会让"主模型坏 + 多备选坏"卡上 N×timeout，
		// 而 remember 路径没有外部 signal 可掐。预算 = 2 × timeout（够试完主模型 + 一个备选）。
		const budgetMs = timeout * 2;
		const startedAt = Date.now();
		const remainingMs = () => budgetMs - (Date.now() - startedAt);
		const attempted = new Set(); // 已排进队列的 "provider/model"（含失败的——同一组合不试第二次）
		const queue = [];
		if (provider && model) {
			queue.push({ provider, model });
			attempted.add(`${provider}/${model}`);
		} else {
			// 主路由没配：不再直接抛，跳过主模型走备选（忘换模型的兜底）。
			// 这里必须留痕——否则用户清空 dshModel 后会长期静默走备选，账单模型都变了却无感。
			log('dsh 路由主模型未配置（dshProvider / dshModel 缺一），跳过主模型直接走备选');
		}
		for (const f of fallbacks) {
			if (f.auto) { queue.push({ auto: true }); continue; }
			const key = `${f.provider}/${f.model}`;
			if (attempted.has(key)) continue; // 与主模型或前序备选重复：跳过
			queue.push(f);
			attempted.add(key);
		}

		const runOnce = async (p, m) => {
			// 单次调用的超时取 min(timeout, 剩余预算)——总预算用尽就不该再等满一个 timeout
			const attemptTimeout = Math.max(1, Math.min(timeout, remainingMs()));
			// 管线提示词都是 user 消息；assistant 分支留个保底转换（现有调用不会走到）
			const wire = messages.map((msg) => {
				const text = String(msg.content ?? '');
				if (msg.role === 'user') {
					return createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
				}
				return { role: msg.role, content: [{ type: "text", text }], source: { kind: "assistant" } };
			});
			const request = {
				provider: p,
				model: m,
				messages: wire,
				signal: signal
					? AbortSignal.any([signal, AbortSignal.timeout(attemptTimeout)])
					: AbortSignal.timeout(attemptTimeout)
			};
			let text = '';
			for await (const chunk of llm.stream(request)) {
				if (chunk.type === 'text-delta') text += chunk.text;
				else if (chunk.type === 'finish') {
					const reason = chunk.reason;
					if (reason.kind === 'error' || reason.kind === 'aborted') {
						throw new Error(`dsh 路由调用失败（${reason.kind}）：${reason.failure?.message ?? "未知错误"}`);
					}
				}
			}
			return stripThink(text);
		};

		/**
		 * auto 展开：目录现拉，逐 provider 容错（同 collectCloudProviders 姿态）——
		 * 某个 provider 未登录/坏掉只跳过它自己，不能拖累后面 provider 的展开。
		 */
		const expandAuto = async () => {
			let providers = [];
			try {
				providers = typeof llm.listProviders === 'function' ? (llm.listProviders() ?? []) : [];
			} catch (error) {
				log(`备选 auto 展开失败（listProviders：${String(error?.message ?? error).slice(0, 80)}），仅剩静态备选`);
				return [];
			}
			const perProvider = await Promise.all(
				(Array.isArray(providers) ? providers : []).map(async (p) => {
					if (!p?.id) return [];
					try {
						const models = typeof llm.listModels === 'function' ? await llm.listModels(p.id) : [];
						return (Array.isArray(models) ? models : [])
							.filter((m) => m?.id)
							.map((m) => ({ provider: p.id, model: m.id }));
					} catch (error) {
						log(`备选 auto 展开：provider ${p.id} 拉模型失败（${String(error?.message ?? error).slice(0, 80)}），跳过该 provider`);
						return [];
					}
				})
			);
			const expanded = [];
			for (const entries of perProvider) {
				for (const entry of entries) {
					const key = `${entry.provider}/${entry.model}`;
					if (attempted.has(key)) continue; // 已试/已排队：不重复
					attempted.add(key);
					expanded.push(entry);
				}
			}
			return expanded;
		};

		const failures = [];
		while (queue.length > 0) {
			const cand = queue.shift();
			// 剩余预算不够再试一次的最小值（timeout/10）：与其拿 1–2 ms 发起注定超时的调用，
			// 不如直接报预算用尽——后者信息量更大，也不会把「假失败」写进 failures 污染诊断。
			const floorMs = Math.max(1, Math.floor(timeout / 10));
			if (remainingMs() < floorMs) {
				throw new Error(
					`dsh 路由备选链超出总预算 ${budgetMs}ms（已试 ${failures.length} 个${queue.length > 0 ? `，${queue.length + 1} 个候选未尝试` : ''}）：${failures.at(-1)?.message ?? '无可尝试候选'}`
				);
			}
			if (cand.auto) {
				const expanded = await expandAuto();
				log(`备选 auto 展开为 ${expanded.length} 个可用模型（目录现拉）`);
				queue.unshift(...expanded);
				continue;
			}
			try {
				const text = await runOnce(cand.provider, cand.model);
				if (failures.length > 0) {
					log(`dsh 路由备选生效：${cand.provider}/${cand.model}（此前失败 ${failures.length} 次）`);
				}
				return text;
			} catch (error) {
				if (signal?.aborted) throw error; // 外部主动取消：不轮换，原样抛
				failures.push(error);
				log(`dsh 路由 ${cand.provider}/${cand.model} 失败（${String(error?.message ?? error).slice(0, 120)}）→ ${queue.length > 0 ? "试下一个" : "已无候选"}`);
			}
		}
		if (failures.length === 0) {
			// 一次都没试过：要么主模型缺配置且无备选（配置指引），要么备选只有 auto 但目录空
			if (fallbacks.length === 0) {
				throw new Error('chatRoute=dsh 需要同时配置 dshProvider（路由名）和 dshModel（模型 id），或配置 dshFallbackModels 备选列表');
			}
			throw new Error('dsh 路由无可尝试的候选：备选 auto 未展开出任何可用模型（宿主「设置 → 模型」里没有已激活的云端目录）');
		}
		const last = failures[failures.length - 1];
		throw new Error(`dsh 路由全部候选失败（已试 ${failures.length} 个）：${last?.message ?? "未知错误"}`);
	};
}

/** 健康探测：/api/tags 是否可达。 */
export async function probeOllama(baseUrl, timeoutMs = 3000) {
	const root = trimSlash(baseUrl).replace(/\/v1$/, '');
	try {
		const response = await fetch(`${root}/api/tags`, {
			signal: AbortSignal.timeout(timeoutMs)
		});
		if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
		const data = await response.json();
		const models = (data?.models ?? []).map((m) => m.name);
		return { ok: true, models };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function trimSlash(url) {
	return String(url ?? '').replace(/\/+$/, '');
}

async function postJson(url, payload, cfg, outerSignal) {
	const timeout = cfg.timeoutMs ?? 120000;
	const signal = outerSignal
		? AbortSignal.any([outerSignal, AbortSignal.timeout(timeout)])
		: AbortSignal.timeout(timeout);
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${cfg.apiKey ?? 'ollama'}`
		},
		body: JSON.stringify(payload),
		signal
	});
	if (!response.ok) {
		const detail = await response.text().catch(() => '');
		throw new Error(`LLM HTTP ${response.status} ${url}: ${detail.slice(0, 300)}`);
	}
	return response.json();
}

/** 归一化重要性（LLM 可能吐字符串或越界值）。 */
export function safeImportance(value, fallback = 0.5) {
	const n = Number(value);
	return Number.isFinite(n) ? clamp01(n) : fallback;
}
