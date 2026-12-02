import { generateText, type LanguageModel } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { CognitiveDecision, EidolonEvent, ModelSpec } from './types.ts';
import type { CognitivePromptBundle, LlmPromptMessage } from './prompt.ts';
import type { ToolCallRequest } from '../organs/types.ts';
import { PROVIDER_PRESETS } from './providers.ts';

export interface LlmResponse {
  decision: CognitiveDecision;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  prefixMatchRatio?: number;
  rawText: string;
}

export function computeLongestCommonPrefixRatio(prev: string, curr: string): number {
  if (!prev || !curr) return 0;
  const maxLen = Math.min(prev.length, curr.length);
  let i = 0;
  while (i < maxLen && prev.charCodeAt(i) === curr.charCodeAt(i)) {
    i++;
  }
  return Number((i / Math.max(1, curr.length)).toFixed(4));
}

export function extractCacheUsage(result: any): { cacheReadTokens: number; cacheWriteTokens: number } {
  if (!result || typeof result !== 'object') return { cacheReadTokens: 0, cacheWriteTokens: 0 };
  const usage = result.usage ?? {};
  const raw = usage.raw ?? {};
  const meta = result.providerMetadata ?? {};

  const pickNum = (...vals: unknown[]): number => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.round(v);
    }
    return 0;
  };

  const cacheReadTokens = pickNum(
    usage.inputTokenDetails?.cacheReadTokens,
    usage.cachedInputTokens,
    raw.prompt_tokens_details?.cached_tokens,
    raw.prompt_cache_hit_tokens,
    raw.cache_read_input_tokens,
    meta.openai?.cachedPromptTokens,
    meta.anthropic?.cacheReadInputTokens,
    meta.google?.cachedContentTokenCount,
    meta.deepseek?.promptCacheHitTokens,
    meta.deepseek?.prompt_cache_hit_tokens,
  );

  const cacheWriteTokens = pickNum(
    usage.inputTokenDetails?.cacheWriteTokens,
    raw.prompt_tokens_details?.cache_write_tokens,
    raw.cache_creation_input_tokens,
    raw.prompt_cache_miss_tokens,
    meta.anthropic?.cacheCreationInputTokens,
  );

  return { cacheReadTokens, cacheWriteTokens };
}

export interface LlmAdapter {
  invoke(spec: ModelSpec, bundle: CognitivePromptBundle, event: EidolonEvent): Promise<LlmResponse>;
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  reply: string;
  error?: string;
}

export function resolveApiKey(spec: ModelSpec): string {
  if (spec.apiKey?.trim()) return spec.apiKey.trim();
  const preset = PROVIDER_PRESETS[spec.provider] ?? PROVIDER_PRESETS.custom;
  if (preset.envKey && process.env[preset.envKey]?.trim()) {
    return process.env[preset.envKey]!.trim();
  }
  if (spec.provider === 'custom' && process.env.OPENAI_API_KEY?.trim()) {
    return process.env.OPENAI_API_KEY.trim();
  }
  return '';
}

function normalizeBaseUrl(raw: string, fallback: string): string {
  const url = (raw || fallback || '').trim().replace(/\/+$/, '');
  return url.replace(/\/chat\/completions$/i, '').replace(/\/messages$/i, '');
}

function buildLanguageModel(spec: ModelSpec): LanguageModel {
  const preset = PROVIDER_PRESETS[spec.provider] ?? PROVIDER_PRESETS.custom;
  const apiKey = resolveApiKey(spec);
  if (preset.needsKey && !apiKey) {
    throw new Error(
      `还没配置 ${preset.label} 的 API Key！请在「设置 → 模型与 API」填写，或在 .env 中设置 ${preset.envKey}。`,
    );
  }

  const baseURL = normalizeBaseUrl(spec.baseUrl || '', preset.defaultBaseUrl);
  const modelId = (spec.model || preset.defaultModel).trim();

  if (preset.sdk === 'openai') {
    const client = createOpenAI({
      apiKey,
      baseURL: baseURL || undefined,
    });
    return client.chat(modelId);
  }

  if (preset.sdk === 'anthropic') {
    const client = createAnthropic({
      apiKey,
      baseURL: baseURL || undefined,
    });
    return client(modelId);
  }

  if (preset.sdk === 'google') {
    const client = createGoogleGenerativeAI({
      apiKey,
      baseURL: baseURL || undefined,
    });
    return client(modelId);
  }

  if (!baseURL) {
    throw new Error(`请为 ${preset.label} 填写 Base URL（例如 https://api.openai.com/v1）。`);
  }

  const client = createOpenAICompatible({
    name: preset.id,
    baseURL,
    apiKey: apiKey || (preset.id === 'ollama' ? 'ollama' : undefined),
  });
  return client.chatModel(modelId);
}

function approxTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 3.2));
}

function stripReasoningAndFences(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .trim();
}

export function looksLikeJsonPayload(raw: string): boolean {
  const s = stripReasoningAndFences(raw);
  if (!s) return false;
  if (s.startsWith('{') || /^```(?:json)?/i.test(s)) return true;
  return /"(?:reflection|action|toolCalls|memoryWrites|nextWakeupSeconds|goalUpdates)"\s*:/.test(s);
}

/**
 * Best-effort structural repair for JSON cut off mid-generation (e.g. max_tokens truncation).
 * Recovers already-completed fields like action/toolCalls/message/reflection cleanly.
 */
export function repairTruncatedJson(raw: string): string | null {
  const cleaned = stripReasoningAndFences(raw)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  const start = cleaned.indexOf('{');
  if (start === -1) return null;
  const src = cleaned.slice(start);

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  let out = '';

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    out += ch;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      stack.push('}');
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
        if (stack.length === 0) {
          return out;
        }
      }
    }
  }

  // Close unfinished string if truncated inside quotes
  if (inString) {
    if (escaped) out = out.slice(0, -1);
    out += '"';
  }

  // Remove incomplete trailing key/value fragments iteratively
  let trimmed = out.trimEnd();
  for (let pass = 0; pass < 8; pass++) {
    const before = trimmed;
    // Trailing comma
    trimmed = trimmed.replace(/,\s*$/, '');
    // Dangling key + colon without value:  , "foo":  or  { "foo":
    trimmed = trimmed.replace(/([,{])\s*"(?:\\.|[^"\\])*"\s*:\s*$/, '$1');
    // Dangling bare key inside object without colon:  , "foo"  or  { "foo"
    trimmed = trimmed.replace(/([,{])\s*"(?:\\.|[^"\\])*"\s*$/, '$1');
    // Dangling trailing incomplete token after colon (e.g. : tru, : -, : nul)
    trimmed = trimmed.replace(/([,{])\s*"(?:\\.|[^"\\])*"\s*:\s*(?:tru?e?|fals?e?|nul?l?|-?\d*\.?)\s*$/, '$1');
    // Empty dangling object at end of array after comma: , {
    trimmed = trimmed.replace(/,\s*\{\s*$/, '');
    // Trailing comma again
    trimmed = trimmed.replace(/,\s*$/, '');
    if (trimmed === before) break;
  }

  // Recompute remaining unclosed braces/brackets on trimmed result
  const finalStack: string[] = [];
  let sInStr = false;
  let sEsc = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (sInStr) {
      if (sEsc) sEsc = false;
      else if (ch === '\\') sEsc = true;
      else if (ch === '"') sInStr = false;
      continue;
    }
    if (ch === '"') sInStr = true;
    else if (ch === '{') finalStack.push('}');
    else if (ch === '[') finalStack.push(']');
    else if ((ch === '}' || ch === ']') && finalStack[finalStack.length - 1] === ch) {
      finalStack.pop();
    }
  }

  const repaired = trimmed + finalStack.reverse().join('');
  try {
    const parsed = JSON.parse(repaired);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return repaired;
    }
  } catch {
    // fall through
  }
  return null;
}

function extractJsonStringField(raw: string, key: string): string | undefined {
  const re = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
  const m = re.exec(raw);
  if (!m?.[1]) return undefined;
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"');
  }
}

export function parseCognitiveDecision(raw: string, event: EidolonEvent): CognitiveDecision {
  const trimmed = stripReasoningAndFences(raw);
  const candidates: string[] = [trimmed];

  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence?.[1]) candidates.unshift(fence[1].trim());

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  const repaired = repairTruncatedJson(trimmed);
  if (repaired) {
    candidates.push(repaired);
  }

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand) as Record<string, unknown>;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;

      const parsedToolCalls: ToolCallRequest[] = Array.isArray(obj.toolCalls)
        ? obj.toolCalls
            .filter(
              (tc): tc is Record<string, unknown> =>
                !!tc && typeof tc === 'object' && typeof (tc as Record<string, unknown>).tool === 'string',
            )
            .map((tc) => ({
              tool: String(tc.tool).trim(),
              args:
                tc.args && typeof tc.args === 'object' && !Array.isArray(tc.args)
                  ? (tc.args as Record<string, unknown>)
                  : {},
            }))
        : [];

      const actionRaw = String(
        obj.action ??
          (parsedToolCalls.length > 0 ? 'tool_call' : event.kind === 'user_message' ? 'speak' : 'silent'),
      );
      const action =
        actionRaw === 'speak' || actionRaw === 'silent' || actionRaw === 'consolidate' || actionRaw === 'tool_call'
          ? actionRaw
          : event.kind === 'user_message'
            ? 'speak'
            : 'silent';

      const rawMsg = typeof obj.message === 'string' ? obj.message.trim() : undefined;
      const safeMsg = rawMsg && !looksLikeJsonPayload(rawMsg) ? rawMsg : undefined;
      const resolvedAction =
        action === 'tool_call' && parsedToolCalls.length === 0
          ? safeMsg
            ? 'speak'
            : 'silent'
          : action === 'speak' && !safeMsg
            ? 'silent'
            : action;

      return {
        reflection:
          typeof obj.reflection === 'string' && obj.reflection.trim()
            ? obj.reflection.trim()
            : '完成了一次思考。',
        mood: typeof obj.mood === 'string' && obj.mood.trim() ? obj.mood.trim() : undefined,
        energyDelta:
          typeof obj.energyDelta === 'number' && Number.isFinite(obj.energyDelta)
            ? Math.max(-0.3, Math.min(0.3, obj.energyDelta))
            : undefined,
        focus: typeof obj.focus === 'string' && obj.focus.trim() ? obj.focus.trim() : undefined,
        openQuestions: Array.isArray(obj.openQuestions)
          ? obj.openQuestions.filter((q): q is string => typeof q === 'string' && !!q.trim())
          : undefined,
        action: resolvedAction,
        toolCalls: parsedToolCalls.length ? parsedToolCalls : undefined,
        message: safeMsg,
        avatarCue:
          obj.avatarCue && typeof obj.avatarCue === 'object' && !Array.isArray(obj.avatarCue)
            ? (obj.avatarCue as CognitiveDecision['avatarCue'])
            : undefined,
        memoryWrites: Array.isArray(obj.memoryWrites)
          ? obj.memoryWrites.filter(
              (m): m is { tier?: 'episodic' | 'semantic'; text: string; salience?: number } =>
                !!m && typeof m === 'object' && typeof (m as Record<string, unknown>).text === 'string',
            )
          : [],
        goalUpdates: Array.isArray(obj.goalUpdates)
          ? (obj.goalUpdates as CognitiveDecision['goalUpdates'])
          : [],
        nextWakeupSeconds:
          typeof obj.nextWakeupSeconds === 'number' && Number.isFinite(obj.nextWakeupSeconds)
            ? Math.round(obj.nextWakeupSeconds)
            : undefined,
        nextWakeupReason:
          typeof obj.nextWakeupReason === 'string' && obj.nextWakeupReason.trim()
            ? obj.nextWakeupReason.trim()
            : undefined,
      };
    } catch {
      // try next candidate
    }
  }

  // HARD GUARD: Never leak raw/truncated JSON into user chat bubbles!
  if (looksLikeJsonPayload(trimmed)) {
    const extractedMessage = extractJsonStringField(trimmed, 'message')?.trim();
    const extractedReflection = extractJsonStringField(trimmed, 'reflection')?.trim();
    if (extractedMessage && !looksLikeJsonPayload(extractedMessage)) {
      return {
        reflection: extractedReflection || '模型回复发生截断，已安全提取自然语言回复。',
        action: 'speak',
        message: extractedMessage,
        memoryWrites: [],
        goalUpdates: [],
        nextWakeupSeconds: 1800,
        nextWakeupReason: '等待后续聊天',
      };
    }
    return {
      reflection: extractedReflection || '模型输出在传输中截断，已自动静默拦截原始 JSON。',
      action: 'silent',
      message: '',
      memoryWrites: [],
      goalUpdates: [],
      nextWakeupSeconds: 1200,
      nextWakeupReason: '已拦截不完整输出，等待继续交流',
    };
  }

  if (event.kind === 'user_message') {
    return {
      reflection: '直接以自然语言回应了用户消息。',
      action: 'speak',
      message: trimmed || '我在听呢。',
      memoryWrites: [],
      goalUpdates: [],
      nextWakeupSeconds: 1800,
      nextWakeupReason: '等待后续聊天或稍后自己逛逛',
    };
  }
  return {
    reflection: trimmed.slice(0, 300) || '静默完成自检。',
    action: 'silent',
    memoryWrites: [],
    goalUpdates: [],
    nextWakeupSeconds: 2400,
    nextWakeupReason: '暂时没有急事，先安心休息一会',
  };
}

/**
 * Deterministic, state-aware Mock Cognitive Model for offline testing and controlled experiments.
 */
function runMockCognitiveStep(
  spec: ModelSpec,
  bundle: CognitivePromptBundle,
  event: EidolonEvent,
): LlmResponse {
  const parsed = JSON.parse(bundle.user) as {
    cognitiveState: {
      selfModel: { mood: string; focus: string; openQuestions: string[] };
      semanticMemories: Array<{ text: string; salience: number; sourceTick: number }>;
      episodicMemories: Array<{ text: string; salience: number; sourceTick: number }>;
      activeGoals: Array<{ title: string; progressNote: string; priority: number }>;
      recentReflections: Array<{ tickSeq: number; reflection: string; requestedWakeupSec: number | null }>;
      recentDialogue: Array<{ role: string; text: string }>;
    };
    metabolic: {
      tokensRemainingToday: number;
      consecutiveSilentTicks: number;
      proactiveSpeaksToday: number;
    };
    currentCycleToolObservations?: Array<{ step: number; tool: string; organ: string; ok: boolean; output: string }>;
  };

  const state = parsed.cognitiveState;
  const meta = parsed.metabolic;
  const obs = parsed.currentCycleToolObservations ?? [];
  const hasSandboxTools = bundle.system.includes('sandbox_list');
  const hasBrowserTools = bundle.system.includes('browser_open');
  const hasQqTools = bundle.system.includes('qq_read_recent');
  const recentCount = state.recentReflections.length;
  const lastRef = state.recentReflections.at(-1);
  const lowBudget = meta.tokensRemainingToday < 15_000;
  const isModelVariantB = spec.model.includes('alt') || spec.model.includes('claude') || spec.model.includes('gemini');

  let decision: CognitiveDecision;

  if (event.kind === 'user_message' && obs.length === 0) {
    const q = event.text.trim();
    const urlMatch = /(https?:\/\/[^\s]+)/i.exec(q);
    if (urlMatch && hasBrowserTools) {
      decision = {
        reflection: `用户提到了网页 ${urlMatch[1]}，我主动用内置浏览器去看看。`,
        mood: 'curious',
        action: 'tool_call',
        toolCalls: [{ tool: 'browser_open', args: { url: urlMatch[1] } }],
      };
      const rawText = JSON.stringify(decision);
      return { decision, tokensIn: approxTokens(bundle.system + bundle.user), tokensOut: approxTokens(rawText), rawText };
    }
    if (/房间|日记|沙盒|diary|sandbox/i.test(q) && hasSandboxTools) {
      decision = {
        reflection: '用户提到了我的房间和日记，我先翻一下里面的文件。',
        mood: 'curious',
        action: 'tool_call',
        toolCalls: [
          { tool: 'sandbox_list', args: { path: '.' } },
          { tool: 'sandbox_read', args: { path: 'diary.md' } },
        ],
      };
      const rawText = JSON.stringify(decision);
      return { decision, tokensIn: approxTokens(bundle.system + bundle.user), tokensOut: approxTokens(rawText), rawText };
    }
    if (/qq|群里|消息/i.test(q) && hasQqTools) {
      decision = {
        reflection: '用户问起了 QQ 动态，我去看看最近的 QQ 消息。',
        mood: 'curious',
        action: 'tool_call',
        toolCalls: [{ tool: 'qq_read_recent', args: { limit: 15 } }],
      };
      const rawText = JSON.stringify(decision);
      return { decision, tokensIn: approxTokens(bundle.system + bundle.user), tokensOut: approxTokens(rawText), rawText };
    }
  }

  if (obs.length > 0 && event.kind === 'user_message') {
    const summary = obs
      .map((o) => `[${o.tool}] ${o.output.replace(/\s+/g, ' ').slice(0, 140)}`)
      .join('\n');
    decision = {
      reflection: `刚刚主动调用了 ${obs.length} 次工具查到最新信息，现在整理回复给用户。`,
      mood: 'warm',
      energyDelta: 0.02,
      focus: event.text.slice(0, 60),
      action: 'speak',
      message: `我刚刚自己去看了一圈，查到这些内容：\n${summary}`,
      memoryWrites: [{ tier: 'episodic', text: `主动查看了：${obs.map((o) => o.tool).join('、')}`, salience: 0.72 }],
      goalUpdates: [],
      nextWakeupSeconds: 1500,
      nextWakeupReason: '刚查完一圈，过一会儿再看看',
    };
    const rawText = JSON.stringify(decision);
    return { decision, tokensIn: approxTokens(bundle.system + bundle.user), tokensOut: approxTokens(rawText), rawText };
  }

  if (event.kind === 'user_message') {
    const q = event.text.trim();
    const asksWhySleep = /为什么.*休眠|记得昨天|上次.*休眠|why.*sleep/i.test(q);
    const mentionsProject = /项目|架构|实验|代码|eidolon|live2d|agent/i.test(q);
    const rememberedSleepReason = lastRef?.reflection ?? '当时没有紧迫消息，所以安静休息了一会儿';
    const topMem = state.semanticMemories[0]?.text ?? state.episodicMemories[0]?.text;

    let reply: string;
    if (asksWhySleep) {
      reply = isModelVariantB
        ? `从当前延续下来的记录来看，上一次休眠前我写着：「${rememberedSleepReason}」。即便现在运行在 ${spec.model} 上，这份记忆依然是我回应你的起点。`
        : `我记得那次决定休眠的原因：「${rememberedSleepReason}」（计划休眠 ${lastRef?.requestedWakeupSec ?? 1800} 秒）。不过诚实地说，仅凭我的内部视角，我无法验证这段记忆是亲历的还是被注入的。`;
    } else if (mentionsProject) {
      reply = `收到你说的「${q.slice(0, 36)}」啦！${topMem ? `这让我想起之前记下的「${topMem.slice(0, 30)}」。` : ''}（提示：我现在还处于离线演示模式，去顶部「设置」填上 API Key 后就能用真正的大模型和你畅聊啦～）`;
    } else {
      reply = isModelVariantB
        ? `（由 ${spec.model} 接续）收到你的消息：「${q}」。${topMem ? `我记得之前提到过「${topMem.slice(0, 32)}」。` : ''}`
        : `嗨～我现在还在「离线演示模式」哦，所以只能机械回复「${q}」。去顶部「设置」选一个大模型平台并填上 API Key，我就能真正和你聊天、自己逛浏览器和看 QQ 啦！`;
    }

    const goalUpdates: CognitiveDecision['goalUpdates'] = [];
    if (mentionsProject && state.activeGoals.length < 3) {
      goalUpdates.push({
        op: 'add',
        title: `跟进：${q.slice(0, 28)}`,
        rationale: '用户提到的新话题',
        progressNote: '刚刚记下，等待进一步聊聊',
        priority: 4,
      });
    }

    decision = {
      reflection: `收到消息「${q.slice(0, 48)}」，已回应（模型=${spec.model}）。`,
      mood: 'warm',
      energyDelta: 0.04,
      focus: q.slice(0, 60),
      openQuestions: [
        q.endsWith('？') || q.endsWith('?')
          ? q.slice(0, 80)
          : state.selfModel.openQuestions[0] ?? '今天有什么新鲜事可以一起看看？',
      ],
      action: 'speak',
      message: reply,
      memoryWrites:
        q.length >= 6
          ? [{ tier: 'episodic', text: `聊到：${q.slice(0, 140)}`, salience: mentionsProject ? 0.85 : 0.62 }]
          : [],
      goalUpdates,
      nextWakeupSeconds: lowBudget ? 3600 : 1200,
      nextWakeupReason: '刚刚聊过天，20 分钟后再看看',
    };
  } else if (event.kind === 'external_signal') {
    const highSignal = /突破|更新|告警|重要|发现|paper|release|error|QQ/i.test(event.text);
    const canSpeak = highSignal && meta.proactiveSpeaksToday < 3;
    decision = {
      reflection: `收到外部动态「${event.text.slice(0, 60)}」：评估重要度为 ${highSignal ? '高' : '一般'}，${canSpeak ? '主动提醒你' : '先默默记下'}。`,
      mood: highSignal ? 'curious' : 'reflective',
      energyDelta: -0.02,
      focus: event.text.slice(0, 60),
      action: canSpeak ? 'speak' : 'silent',
      message: canSpeak
        ? `刚刚看到一条值得你留意的动态：${event.text}。我已经先记下来了，等你方便时一起看看～`
        : '',
      memoryWrites: [
        {
          tier: highSignal ? 'semantic' : 'episodic',
          text: `外部动态：${event.text.slice(0, 140)}`,
          salience: highSignal ? 0.88 : 0.58,
        },
      ],
      goalUpdates:
        highSignal && state.activeGoals.length < 4
          ? [
              {
                op: 'add',
                title: `留意：${event.text.slice(0, 26)}`,
                rationale: '值得继续关注的外部变化',
                progressNote: '已记下摘要',
                priority: 4,
              },
            ]
          : [],
      nextWakeupSeconds: highSignal ? 900 : 2700,
      nextWakeupReason: highSignal ? '刚收到重要动态，15 分钟后再看看' : '普通背景信息，45 分钟后再看',
    };
  } else if (event.kind === 'consolidation_tick') {
    decision = {
      reflection: `整理了一下记忆（长期记忆 ${state.semanticMemories.length} 条、近期记忆 ${state.episodicMemories.length} 条），删掉冗余、保留重要内容。`,
      mood: 'calm',
      energyDelta: 0.08,
      focus: state.activeGoals[0]?.title ?? state.selfModel.focus,
      action: 'consolidate',
      message: '',
      memoryWrites: [],
      goalUpdates: [],
      nextWakeupSeconds: 3600,
      nextWakeupReason: '记忆整理完毕，安心休息一会',
    };
  } else {
    const backoff = Math.min(7200, 900 * (meta.consecutiveSilentTicks + 1) * (lowBudget ? 2 : 1));
    const hasGoal = state.activeGoals.length > 0;
    const shouldCheckIn =
      event.kind === 'manual_wake' ||
      (hasGoal && meta.consecutiveSilentTicks >= 2 && meta.proactiveSpeaksToday < 3 && !lowBudget);

    const uniqueAngles = [
      '翻看了下最近惦记的事情和聊天记录',
      '确认目前一切安静，决定继续静默不打扰',
      '看看时间还早，拉长下一次醒来的间隔',
      '回顾了一下近期状态，确认没有漏掉什么重要线索',
    ];
    const angle = uniqueAngles[recentCount % uniqueAngles.length];

    decision = {
      reflection: `[#${recentCount + 1}] ${angle}${hasGoal ? `（惦记着：${state.activeGoals[0].title}）` : ''}。`,
      mood: shouldCheckIn ? 'warm' : 'reflective',
      energyDelta: -0.02,
      focus: hasGoal ? state.activeGoals[0].title : state.selfModel.focus,
      action: shouldCheckIn ? 'speak' : 'silent',
      message: shouldCheckIn
        ? hasGoal
          ? `刚刚自己翻了翻，关于「${state.activeGoals[0].title}」想到了一点新线索，你方便时随时找我聊～`
          : '刚刚醒来四处看了看，一切都挺安静的，有事随时喊我呀～'
        : '',
      memoryWrites: [],
      goalUpdates: [],
      nextWakeupSeconds: backoff,
      nextWakeupReason: shouldCheckIn
        ? '刚打了个招呼，过久一点再醒来'
        : `目前没有新动静，休息 ${backoff} 秒后再看看`,
    };
  }

  const rawText = JSON.stringify(decision);
  return {
    decision,
    tokensIn: approxTokens(bundle.system + bundle.user),
    tokensOut: approxTokens(rawText),
    rawText,
  };
}

function normalizeModelName(modelId: string): string {
  const trimmed = (modelId || '').trim().toLowerCase();
  const parts = trimmed.split('/');
  return parts[parts.length - 1] || trimmed;
}

/**
 * Models known to disallow custom `temperature` values (e.g. OpenAI GPT-5 / o-series, DeepSeek reasoner).
 * For these models we proactively omit `temperature` so the provider uses its required default.
 */
export function supportsCustomTemperature(modelId: string): boolean {
  const base = normalizeModelName(modelId);
  if (!base) return true;
  if (/^gpt-5(?:$|[-_.:])/i.test(base)) return false;
  if (/^o[134](?:$|[-_.:])/i.test(base)) return false;
  if (/deepseek[-_]?r1|deepseek[-_]?reasoner/i.test(base)) return false;
  if (/codex[-_]?mini|gpt-5.*codex/i.test(base)) return false;
  return true;
}

function collectErrorText(err: unknown): string {
  if (!err) return '';
  const parts: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (!value || depth > 3) return;
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      if (typeof obj.message === 'string') parts.push(obj.message);
      if (typeof obj.responseBody === 'string') parts.push(obj.responseBody);
      if (obj.data && typeof obj.data === 'object') {
        try {
          parts.push(JSON.stringify(obj.data));
        } catch {
          // ignore
        }
      }
      if (obj.cause) visit(obj.cause, depth + 1);
    }
  };
  visit(err, 0);
  return parts.join('\n');
}

export function isTemperatureUnsupportedError(err: unknown): boolean {
  const text = collectErrorText(err);
  if (!text) return false;
  return (
    /temperature[\s\S]{0,120}(?:not support|unsupported|only\s+the\s+default|must\s+be|invalid|cannot\s+be)/i.test(
      text,
    ) ||
    /(?:unsupported\s+(?:value|parameter)|invalid\s+(?:value|parameter))[\s\S]{0,80}temperature/i.test(
      text,
    )
  );
}

export function isMaxTokensUnsupportedError(err: unknown): boolean {
  const text = collectErrorText(err);
  if (!text) return false;
  return (
    /max_tokens[\s\S]{0,120}(?:not support|unsupported|max_completion_tokens|invalid)/i.test(text) ||
    /(?:unsupported\s+(?:value|parameter)|invalid\s+(?:value|parameter))[\s\S]{0,80}max_tokens/i.test(
      text,
    )
  );
}

function isSystemRoleUnsupportedError(err: unknown): boolean {
  const text = collectErrorText(err);
  if (!text) return false;
  return (
    /role[\s'"]*system[\s\S]{0,80}(?:not support|unsupported|invalid|not allowed)/i.test(text) ||
    /system[\s\S]{0,40}message[\s\S]{0,60}(?:not support|unsupported)/i.test(text)
  );
}

export interface CompatibleGenerateInput {
  model: LanguageModel;
  spec: ModelSpec;
  system?: string;
  prompt: string;
  messages?: LlmPromptMessage[];
  cachePrefix?: string;
  cacheSuffix?: string;
  cacheKey?: string;
  images?: Array<{ label: string; dataUrl: string }>;
  maxOutputTokens?: number;
  abortSignal?: AbortSignal;
}

export async function generateTextCompatible(
  input: CompatibleGenerateInput,
  runner: (opts: any) => Promise<Awaited<ReturnType<typeof generateText>>> = generateText as any,
): Promise<Awaited<ReturnType<typeof generateText>>> {
  const preset = PROVIDER_PRESETS[input.spec.provider] ?? PROVIDER_PRESETS.custom;
  let includeTemperature =
    supportsCustomTemperature(input.spec.model) &&
    typeof input.spec.temperature === 'number' &&
    Number.isFinite(input.spec.temperature);
  let includeMaxTokens = Boolean(input.maxOutputTokens && input.maxOutputTokens > 0);
  let includeSystem = Boolean(input.system);
  const hasMessageImages = Boolean(input.messages?.some((m) => m.images && m.images.length > 0));
  let includeImages = Boolean((input.images && input.images.length > 0) || hasMessageImages);
  let includeProviderCache =
    preset.sdk === 'anthropic' ||
    ((preset.sdk === 'openai' || preset.sdk === 'openai-compatible') && Boolean(input.cacheKey));

  for (let attempt = 0; attempt < 6; attempt++) {
    const opts: Record<string, unknown> = {
      model: input.model,
    };
    if (includeSystem && input.system) {
      opts.system = input.system;
    }
    if (includeTemperature) {
      opts.temperature = input.spec.temperature;
    }
    if (includeMaxTokens && input.maxOutputTokens) {
      opts.maxOutputTokens = input.maxOutputTokens;
    }
    if (input.abortSignal) {
      opts.abortSignal = input.abortSignal;
    }

    if (includeProviderCache && preset.sdk === 'openai' && input.cacheKey) {
      opts.providerOptions = { openai: { promptCacheKey: input.cacheKey } };
    } else if (includeProviderCache && preset.sdk === 'openai-compatible' && input.cacheKey) {
      opts.providerOptions = {
        [preset.id]: {
          user: input.cacheKey,
          prompt_cache_key: input.cacheKey,
        },
      };
    }

    if (input.messages && input.messages.length > 0) {
      const anthropicCacheIdx =
        includeProviderCache && preset.sdk === 'anthropic' && input.messages.length >= 2
          ? input.messages.length - 2
          : -1;
      opts.messages = input.messages.map((m, idx) => {
        const text =
          idx === 0 && !includeSystem && input.system ? `[系统指令]\n${input.system}\n\n${m.content}` : m.content;
        const msgCacheOpt =
          idx === anthropicCacheIdx ? { providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } } : {};
        if (m.role === 'user' && includeImages && m.images && m.images.length > 0) {
          return {
            role: 'user',
            content: [
              { type: 'text', text, ...msgCacheOpt },
              ...m.images.map((img) => ({ type: 'image' as const, image: img.dataUrl })),
            ],
          };
        }
        return {
          role: m.role,
          content: text,
          ...msgCacheOpt,
        };
      });
    } else {
      const effectivePrompt =
        !includeSystem && input.system ? `[系统指令]\n${input.system}\n\n${input.prompt}` : input.prompt;
      if (includeProviderCache && preset.sdk === 'anthropic' && input.cachePrefix && input.cacheSuffix) {
        const userParts: Array<Record<string, unknown>> = [
          {
            type: 'text',
            text: input.cachePrefix,
            providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
          },
          { type: 'text', text: input.cacheSuffix },
        ];
        if (includeImages && input.images && input.images.length > 0) {
          for (const img of input.images) {
            userParts.push({ type: 'image', image: img.dataUrl });
          }
        }
        opts.messages = [{ role: 'user', content: userParts }];
      } else if (includeImages && input.images && input.images.length > 0) {
        opts.messages = [
          {
            role: 'user',
            content: [
              { type: 'text', text: effectivePrompt },
              ...input.images.map((img) => ({ type: 'image' as const, image: img.dataUrl })),
            ],
          },
        ];
      } else {
        opts.prompt = effectivePrompt;
      }
    }

    try {
      return await runner(opts);
    } catch (err) {
      if (includeTemperature && isTemperatureUnsupportedError(err)) {
        includeTemperature = false;
        continue;
      }
      if (includeMaxTokens && isMaxTokensUnsupportedError(err)) {
        includeMaxTokens = false;
        continue;
      }
      if (includeSystem && isSystemRoleUnsupportedError(err)) {
        includeSystem = false;
        continue;
      }
      if (includeProviderCache) {
        includeProviderCache = false;
        continue;
      }
      if (includeImages) {
        // Fallback gracefully if the active model/gateway is text-only and rejects image parts
        includeImages = false;
        continue;
      }
      throw err;
    }
  }

  throw new Error('Model invocation failed after compatibility retries.');
}

export async function testModelConnection(spec: ModelSpec): Promise<ConnectionTestResult> {
  const started = Date.now();
  if (spec.provider === 'mock') {
    return {
      ok: true,
      latencyMs: Date.now() - started,
      reply: '离线演示模式可用（不需要联网或 API Key）',
    };
  }
  try {
    const model = buildLanguageModel(spec);
    const result = await generateTextCompatible({
      model,
      spec,
      prompt: '请只回复四个字：连接成功',
      maxOutputTokens: supportsCustomTemperature(spec.model) ? 32 : undefined,
      abortSignal: AbortSignal.timeout(35_000),
    });
    return {
      ok: true,
      latencyMs: Date.now() - started,
      reply: (result.text || 'OK').trim().slice(0, 120),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      reply: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export class MultiProviderLlm implements LlmAdapter {
  private lastPromptByModel = new Map<string, string>();

  async invoke(
    spec: ModelSpec,
    bundle: CognitivePromptBundle,
    event: EidolonEvent,
  ): Promise<LlmResponse> {
    if (spec.provider === 'mock') {
      return runMockCognitiveStep(spec, bundle, event);
    }

    const model = buildLanguageModel(spec);
    const effectiveSystem = bundle.llmSystem || bundle.system;
    const serializedMessages =
      bundle.llmMessages && bundle.llmMessages.length > 0
        ? bundle.llmMessages.map((m) => `${m.role}:${m.content}`).join('\n<<<MSG>>>\n')
        : bundle.user;
    const fullPrompt = `${effectiveSystem}\n<<<USER>>>\n${serializedMessages}`;
    const modelKey = `${spec.provider}/${spec.model}`;
    const prevPrompt = this.lastPromptByModel.get(modelKey) ?? '';
    const prefixMatchRatio = prevPrompt ? computeLongestCommonPrefixRatio(prevPrompt, fullPrompt) : 0;
    this.lastPromptByModel.set(modelKey, fullPrompt);

    const result = await generateTextCompatible({
      model,
      spec,
      system: effectiveSystem,
      prompt: bundle.user,
      messages: bundle.llmMessages?.length ? bundle.llmMessages : undefined,
      cachePrefix: bundle.cachePrefix,
      cacheSuffix: bundle.cacheSuffix,
      cacheKey: bundle.cacheKey,
      images: bundle.images,
      maxOutputTokens: spec.maxTokens && spec.maxTokens > 0 ? spec.maxTokens : undefined,
    });

    const rawText = result.text ?? '';
    let decision = parseCognitiveDecision(rawText, event);
    let tokensIn = result.usage?.inputTokens ?? approxTokens(bundle.system + bundle.user);
    let tokensOut = result.usage?.outputTokens ?? approxTokens(rawText);
    const cacheUsage = extractCacheUsage(result);
    let cacheReadTokens = cacheUsage.cacheReadTokens;
    let cacheWriteTokens = cacheUsage.cacheWriteTokens;

    // If a user message got truncated into unusable broken JSON without a message or tool call, do one concise recovery retry
    if (
      event.kind === 'user_message' &&
      !decision.message &&
      (!decision.toolCalls || decision.toolCalls.length === 0) &&
      looksLikeJsonPayload(rawText)
    ) {
      const retry = await generateTextCompatible({
        model,
        spec,
        system:
          '请根据上一轮对话，直接输出一个完整合法的 JSON 对象：{"reflection":"一句话想法","action":"speak","message":"给用户的自然中文回复"}。确保 JSON 闭合完整。',
        prompt: `用户刚刚说：${event.text}\n你刚才未写完的草稿片段：${rawText.slice(0, 1200)}`,
      });
      const retryText = retry.text ?? '';
      const retried = parseCognitiveDecision(retryText, event);
      tokensIn += retry.usage?.inputTokens ?? approxTokens(rawText.slice(0, 1200));
      tokensOut += retry.usage?.outputTokens ?? approxTokens(retryText);
      const retryCache = extractCacheUsage(retry);
      cacheReadTokens += retryCache.cacheReadTokens;
      cacheWriteTokens += retryCache.cacheWriteTokens;
      if (retried.message || retried.toolCalls?.length) {
        decision = retried;
      }
    }

    return {
      decision,
      tokensIn,
      tokensOut,
      cacheReadTokens,
      cacheWriteTokens,
      prefixMatchRatio,
      rawText,
    };
  }
}
