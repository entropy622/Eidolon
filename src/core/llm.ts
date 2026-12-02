import type { CognitiveDecision, EidolonEvent, ModelSpec } from './types.ts';
import type { CognitivePromptBundle } from './prompt.ts';
import type { ToolCallRequest } from '../organs/types.ts';

export interface LlmResponse {
  decision: CognitiveDecision;
  tokensIn: number;
  tokensOut: number;
  rawText: string;
}

export interface LlmAdapter {
  invoke(spec: ModelSpec, bundle: CognitivePromptBundle, event: EidolonEvent): Promise<LlmResponse>;
}

const DEFAULT_ENDPOINTS: Record<string, string> = {
  openai: 'https://api.openai.com/v1/chat/completions',
  deepseek: 'https://api.deepseek.com/v1/chat/completions',
  anthropic: 'https://api.anthropic.com/v1/messages',
};

function resolveApiKey(spec: ModelSpec): string {
  if (spec.apiKey?.trim()) return spec.apiKey.trim();
  if (spec.provider === 'openai') return process.env.OPENAI_API_KEY ?? '';
  if (spec.provider === 'deepseek') return process.env.DEEPSEEK_API_KEY ?? '';
  if (spec.provider === 'anthropic') return process.env.ANTHROPIC_API_KEY ?? '';
  if (spec.provider === 'gemini') return process.env.GEMINI_API_KEY ?? '';
  return process.env.OPENAI_API_KEY ?? '';
}

function approxTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 3.2));
}

export function parseCognitiveDecision(raw: string, event: EidolonEvent): CognitiveDecision {
  const trimmed = raw.trim();
  const candidates: string[] = [trimmed];

  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence?.[1]) candidates.unshift(fence[1].trim());

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand) as Record<string, unknown>;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;

      const parsedToolCalls: ToolCallRequest[] = Array.isArray(obj.toolCalls)
        ? obj.toolCalls
            .filter((tc): tc is Record<string, unknown> => !!tc && typeof tc === 'object' && typeof (tc as any).tool === 'string')
            .map((tc) => ({
              tool: String(tc.tool).trim(),
              args: tc.args && typeof tc.args === 'object' && !Array.isArray(tc.args) ? (tc.args as Record<string, unknown>) : {},
            }))
        : [];

      const actionRaw = String(
        obj.action ?? (parsedToolCalls.length > 0 ? 'tool_call' : event.kind === 'user_message' ? 'speak' : 'silent'),
      );
      const action =
        actionRaw === 'speak' || actionRaw === 'silent' || actionRaw === 'consolidate' || actionRaw === 'tool_call'
          ? actionRaw
          : event.kind === 'user_message'
            ? 'speak'
            : 'silent';

      return {
        reflection:
          typeof obj.reflection === 'string' && obj.reflection.trim()
            ? obj.reflection.trim()
            : '完成了本次认知状态转移。',
        mood: typeof obj.mood === 'string' && obj.mood.trim() ? obj.mood.trim() : undefined,
        energyDelta:
          typeof obj.energyDelta === 'number' && Number.isFinite(obj.energyDelta)
            ? Math.max(-0.3, Math.min(0.3, obj.energyDelta))
            : undefined,
        focus: typeof obj.focus === 'string' && obj.focus.trim() ? obj.focus.trim() : undefined,
        openQuestions: Array.isArray(obj.openQuestions)
          ? obj.openQuestions.filter((q): q is string => typeof q === 'string' && !!q.trim()).slice(0, 5)
          : undefined,
        action: action === 'tool_call' && parsedToolCalls.length === 0 ? 'silent' : action,
        toolCalls: parsedToolCalls.length ? parsedToolCalls : undefined,
        message: typeof obj.message === 'string' ? obj.message.trim() : undefined,
        avatarCue:
          obj.avatarCue && typeof obj.avatarCue === 'object' && !Array.isArray(obj.avatarCue)
            ? (obj.avatarCue as CognitiveDecision['avatarCue'])
            : undefined,
        memoryWrites: Array.isArray(obj.memoryWrites)
          ? obj.memoryWrites
              .filter(
                (m): m is { tier?: 'episodic' | 'semantic'; text: string; salience?: number } =>
                  !!m && typeof m === 'object' && typeof (m as Record<string, unknown>).text === 'string',
              )
              .slice(0, 6)
          : [],
        goalUpdates: Array.isArray(obj.goalUpdates)
          ? (obj.goalUpdates.slice(0, 6) as CognitiveDecision['goalUpdates'])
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

  if (event.kind === 'user_message') {
    return {
      reflection: '模型直接以自然语言回应了用户消息。',
      action: 'speak',
      message: trimmed || '我在听呢。',
      memoryWrites: [],
      goalUpdates: [],
      nextWakeupSeconds: 1800,
      nextWakeupReason: '等待用户后续对话或稍后自检',
    };
  }
  return {
    reflection: trimmed.slice(0, 300) || '静默完成自检。',
    action: 'silent',
    memoryWrites: [],
    goalUpdates: [],
    nextWakeupSeconds: 2400,
    nextWakeupReason: '无紧迫外部事件，延长休眠以节省预算',
  };
}

/**
 * Deterministic, state-aware Mock Cognitive Model (supports multi-step active tool calls
 * when organs are mounted, as well as deterministic 4-group & identity experiments).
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

  // Multi-step active perception demonstration when user asks to inspect room / browser / QQ
  if (event.kind === 'user_message' && obs.length === 0) {
    const q = event.text.trim();
    const urlMatch = /(https?:\/\/[^\s]+)/i.exec(q);
    if (urlMatch && hasBrowserTools) {
      decision = {
        reflection: `用户提到了网页 ${urlMatch[1]}，我主动用内置世界浏览器去亲自看看。`,
        mood: 'curious',
        action: 'tool_call',
        toolCalls: [{ tool: 'browser_open', args: { url: urlMatch[1] } }],
      };
      const rawText = JSON.stringify(decision);
      return { decision, tokensIn: approxTokens(bundle.system + bundle.user), tokensOut: approxTokens(rawText), rawText };
    }
    if (/房间|日记|沙盒|diary|sandbox/i.test(q) && hasSandboxTools) {
      decision = {
        reflection: '用户提到了我的沙盒房间和日记，我先主动翻一下自己的房间文件。',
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
        reflection: '用户问起了 QQ 动态，我主动去读取最近的 QQ 缓存消息。',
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
      reflection: `刚刚主动调用了 ${obs.length} 次世界器官获取了第一手上下文，现在整理回复给用户。`,
      mood: 'warm',
      energyDelta: 0.02,
      focus: event.text.slice(0, 60),
      action: 'speak',
      message: `我刚刚自己去查了一圈，拿到了实时结果：\n${summary}`,
      memoryWrites: [{ tier: 'episodic', text: `主动探索完成：${obs.map((o) => o.tool).join('、')}`, salience: 0.72 }],
      goalUpdates: [],
      nextWakeupSeconds: 1500,
      nextWakeupReason: '刚完成一次主动探索，稍后再继续观察世界',
    };
    const rawText = JSON.stringify(decision);
    return { decision, tokensIn: approxTokens(bundle.system + bundle.user), tokensOut: approxTokens(rawText), rawText };
  }

  if (event.kind === 'user_message') {
    const q = event.text.trim();
    const asksWhySleep = /为什么.*休眠|记得昨天|上次.*休眠|why.*sleep/i.test(q);
    const mentionsProject = /项目|架构|实验|代码|eidolon|live2d|agent/i.test(q);
    const rememberedSleepReason = lastRef?.reflection ?? '当时没有紧迫外部信号，为了避免无意义空转而主动进入休眠';
    const topMem = state.semanticMemories[0]?.text ?? state.episodicMemories[0]?.text;

    let reply: string;
    if (asksWhySleep) {
      reply = isModelVariantB
        ? `从当前延续下来的认知轨迹来看，上一次休眠前我的记录是：「${rememberedSleepReason}」。即便我现在运行在 ${spec.model} 上，这份状态上下文依然构成了我此刻回应的起点。`
        : `我记得那次决定休眠的原因：「${rememberedSleepReason}」（计划休眠 ${lastRef?.requestedWakeupSec ?? 1800} 秒）。不过诚实地说，我无法仅靠内在视角验证这段记忆是亲历的还是被注入的。`;
    } else if (mentionsProject) {
      reply = `收到关于「${q.slice(0, 36)}」的新线索！我已把它纳入当前焦点与活跃目标${topMem ? `，并关联到之前的记忆「${topMem.slice(0, 30)}」` : ''}。需要我继续沿着这条认知轨迹展开验证吗？`;
    } else {
      reply = isModelVariantB
        ? `（由 ${spec.model} 接续轨迹）我收到你的消息：「${q}」。${topMem ? `结合此前留存的记忆「${topMem.slice(0, 32)}」，` : ''}我会把这次交流写入情景记忆并继续保持观察。`
        : `收到啦：「${q}」。${topMem ? `我记得之前提到过「${topMem.slice(0, 32)}」，` : ''}我已经把这段对话更新进当前状态 S_{t+1} 了。`;
    }

    const goalUpdates: CognitiveDecision['goalUpdates'] = [];
    if (mentionsProject && state.activeGoals.length < 3) {
      goalUpdates.push({
        op: 'add',
        title: `跟进主题：${q.slice(0, 28)}`,
        rationale: '用户明确提出的新探索方向',
        progressNote: '刚刚建立初始目标，等待进一步外部信息或用户反馈',
        priority: 4,
      });
    }

    decision = {
      reflection: `收到用户消息「${q.slice(0, 48)}」，更新关注焦点并形成直接回应（模型=${spec.model}）。`,
      mood: 'warm',
      energyDelta: 0.04,
      focus: q.slice(0, 60),
      openQuestions: [
        q.endsWith('？') || q.endsWith('?') ? q.slice(0, 80) : state.selfModel.openQuestions[0] ?? '如何衡量认知状态跨越时间与模型切换的连续性？',
      ],
      action: 'speak',
      message: reply,
      memoryWrites:
        q.length >= 6
          ? [{ tier: 'episodic', text: `用户提到：${q.slice(0, 140)}`, salience: mentionsProject ? 0.85 : 0.62 }]
          : [],
      goalUpdates,
      nextWakeupSeconds: lowBudget ? 3600 : 1200,
      nextWakeupReason: '用户刚刚交互，20 分钟后自检一次是否需要整理记忆',
    };
  } else if (event.kind === 'external_signal') {
    const highSignal = /突破|更新|告警|重要|发现|paper|release|error|QQ/i.test(event.text);
    const canSpeak = highSignal && meta.proactiveSpeaksToday < 3;
    decision = {
      reflection: `吸收外部信号「${event.text.slice(0, 60)}」：评估显著度为 ${highSignal ? '高' : '中'}，更新情景记忆并${canSpeak ? '主动提醒用户' : '暂不打扰用户'}。`,
      mood: highSignal ? 'curious' : 'reflective',
      energyDelta: -0.02,
      focus: event.text.slice(0, 60),
      action: canSpeak ? 'speak' : 'silent',
      message: canSpeak
        ? `刚才捕获到一个值得你留意的新信号：${event.text}。我已经顺手记入长期记忆，等你方便时可以一起看看。`
        : '',
      memoryWrites: [
        {
          tier: highSignal ? 'semantic' : 'episodic',
          text: `外部信号：${event.text.slice(0, 140)}`,
          salience: highSignal ? 0.88 : 0.58,
        },
      ],
      goalUpdates:
        highSignal && state.activeGoals.length < 4
          ? [
              {
                op: 'add',
                title: `分析信号：${event.text.slice(0, 26)}`,
                rationale: '高显著度外部环境变化',
                progressNote: '已记录摘要，待进一步验证',
                priority: 4,
              },
            ]
          : [],
      nextWakeupSeconds: highSignal ? 900 : 2700,
      nextWakeupReason: highSignal ? '高显著度事件发生，15 分钟后复盘' : '低显著度背景信号，45 分钟后再看',
    };
  } else if (event.kind === 'consolidation_tick') {
    decision = {
      reflection: `执行周期性睡眠记忆整合（当前语义记忆 ${state.semanticMemories.length} 条、情景记忆 ${state.episodicMemories.length} 条），清理低显著度冗余，保持状态精炼。`,
      mood: 'calm',
      energyDelta: 0.08,
      focus: state.activeGoals[0]?.title ?? state.selfModel.focus,
      action: 'consolidate',
      message: '',
      memoryWrites: [],
      goalUpdates: [],
      nextWakeupSeconds: 3600,
      nextWakeupReason: '记忆整理完毕，进入较长静息周期',
    };
  } else {
    const backoff = Math.min(7200, 900 * (meta.consecutiveSilentTicks + 1) * (lowBudget ? 2 : 1));
    const hasGoal = state.activeGoals.length > 0;
    const shouldCheckIn =
      event.kind === 'manual_wake' ||
      (hasGoal && meta.consecutiveSilentTicks >= 2 && meta.proactiveSpeaksToday < 3 && !lowBudget);

    const uniqueAngles = [
      '复盘当前活跃目标与近期对话之间的因果关联',
      '审视是否存在未闭环的开放问题，决定继续静默而非打扰用户',
      '评估当前剩余代谢预算并自适应拉长下一次休眠间隔',
      '对比墙钟流逝与逻辑 tick 序号，确认状态轨迹无冗余回音',
    ];
    const angle = uniqueAngles[recentCount % uniqueAngles.length];

    decision = {
      reflection: `[Tick #${recentCount + 1}] ${angle}${hasGoal ? `（聚焦目标：${state.activeGoals[0].title}）` : ''}。`,
      mood: shouldCheckIn ? 'warm' : 'reflective',
      energyDelta: -0.02,
      focus: hasGoal ? state.activeGoals[0].title : state.selfModel.focus,
      action: shouldCheckIn ? 'speak' : 'silent',
      message: shouldCheckIn
        ? hasGoal
          ? `趁着刚醒来做了一次静默复盘，关于「${state.activeGoals[0].title}」我整理了几点线索，等你空闲时随时喊我继续～`
          : '刚醒来巡检了一下记忆与状态，一切安静正常，有需要随时叫我。'
        : '',
      memoryWrites: [],
      goalUpdates: [],
      nextWakeupSeconds: backoff,
      nextWakeupReason: shouldCheckIn
        ? '已向用户同步一次轻量进展，接下来延长休眠避免打扰'
        : `无新增外部事件，按退避策略休眠 ${backoff} 秒以节省 Token 预算`,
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

export class MultiProviderLlm implements LlmAdapter {
  async invoke(
    spec: ModelSpec,
    bundle: CognitivePromptBundle,
    event: EidolonEvent,
  ): Promise<LlmResponse> {
    if (spec.provider === 'mock') {
      return runMockCognitiveStep(spec, bundle, event);
    }

    const apiKey = resolveApiKey(spec);
    if (!apiKey && spec.provider !== 'custom') {
      throw new Error(`未配置 ${spec.provider} 的 API Key（可在设置填写或通过环境变量提供）`);
    }

    if (spec.provider === 'anthropic') {
      const url = spec.baseUrl?.trim() || DEFAULT_ENDPOINTS.anthropic;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: spec.model,
          max_tokens: spec.maxTokens || 1600,
          temperature: spec.temperature,
          system: bundle.system,
          messages: [{ role: 'user', content: bundle.user }],
        }),
      });
      if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}: ${await res.text()}`);
      const data = (await res.json()) as {
        content?: Array<{ type: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const rawText = (data.content ?? [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('');
      return {
        decision: parseCognitiveDecision(rawText, event),
        tokensIn: data.usage?.input_tokens ?? approxTokens(bundle.system + bundle.user),
        tokensOut: data.usage?.output_tokens ?? approxTokens(rawText),
        rawText,
      };
    }

    if (spec.provider === 'gemini') {
      const base =
        spec.baseUrl?.trim() ||
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(spec.model)}:generateContent`;
      const url = base.includes('key=') ? base : `${base}${base.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: bundle.system }] },
          contents: [{ role: 'user', parts: [{ text: bundle.user }] }],
          generationConfig: {
            temperature: spec.temperature,
            maxOutputTokens: spec.maxTokens || 1600,
            responseMimeType: 'application/json',
          },
        }),
      });
      if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${await res.text()}`);
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      };
      const rawText =
        data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      return {
        decision: parseCognitiveDecision(rawText, event),
        tokensIn: data.usageMetadata?.promptTokenCount ?? approxTokens(bundle.system + bundle.user),
        tokensOut: data.usageMetadata?.candidatesTokenCount ?? approxTokens(rawText),
        rawText,
      };
    }

    let url = spec.baseUrl?.trim() || DEFAULT_ENDPOINTS[spec.provider] || DEFAULT_ENDPOINTS.openai;
    if (!url.endsWith('/chat/completions') && !url.includes('/chat/completions?')) {
      url = url.replace(/\/+$/, '') + '/chat/completions';
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: spec.model,
        temperature: spec.temperature,
        max_tokens: spec.maxTokens || 1600,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: bundle.system },
          { role: 'user', content: bundle.user },
        ],
      }),
    });
    if (!res.ok) throw new Error(`${spec.provider} HTTP ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const rawText = data.choices?.[0]?.message?.content ?? '';
    return {
      decision: parseCognitiveDecision(rawText, event),
      tokensIn: data.usage?.prompt_tokens ?? approxTokens(bundle.system + bundle.user),
      tokensOut: data.usage?.completion_tokens ?? approxTokens(rawText),
      rawText,
    };
  }
}
