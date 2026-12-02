import type { EidolonEvent, ExperimentMode, ModelSpec } from '../core/types.ts';
import { DEFAULT_BRANCH_ID, EidolonLedger } from '../core/ledger.ts';
import { EidolonRuntime } from '../core/runtime.ts';
import { MultiProviderLlm, type LlmAdapter } from '../core/llm.ts';

export interface ScheduledExogenousEvent {
  offsetHours: number;
  kind: 'user_message' | 'external_signal';
  text: string;
}

export interface GroupBenchmarkMetrics {
  mode: ExperimentMode;
  totalTicks: number;
  userTicks: number;
  externalSignalTicks: number;
  autonomousTicks: number;
  voluntarySilenceCount: number;
  silenceRate: number;
  proactiveSpeakCount: number;
  suppressedSpeakCount: number;
  totalTokens: number;
  reflectionNovelty: number;
  semanticMemories: number;
  episodicMemories: number;
  activeGoals: number;
  chainValid: boolean;
}

export interface BenchmarkReport {
  durationHours: number;
  eventCount: number;
  provider: string;
  model: string;
  groups: GroupBenchmarkMetrics[];
}

export const DEFAULT_72H_SCENARIO: ScheduledExogenousEvent[] = [
  { offsetHours: 0.5, kind: 'user_message', text: '嗨 Eidolon，我准备开启一个新的 Agent 架构实验，看看自主唤醒与沉默机制。' },
  { offsetHours: 4.0, kind: 'external_signal', text: '外部 RSS 订阅：普通日常技术简讯，无紧迫变更。' },
  { offsetHours: 10.5, kind: 'external_signal', text: 'arXiv 新论文发现：Sleep-time Compute 在长程记忆一致性上取得重要突破。' },
  { offsetHours: 25.0, kind: 'user_message', text: '早安！你还记得昨天自己为什么决定休眠吗？' },
  { offsetHours: 31.0, kind: 'external_signal', text: '本地代码库监控：测试套件全部通过，无错误告警。' },
  { offsetHours: 42.0, kind: 'external_signal', text: 'GitHub release 更新：关键依赖库发布重要安全补丁。' },
  { offsetHours: 51.0, kind: 'user_message', text: '我们把当前的认知状态分叉做个对照吧，顺便总结下你的活跃目标。' },
  { offsetHours: 64.0, kind: 'external_signal', text: '夜间低频心跳背景事件：系统空闲中。' },
];

function bigrams(text: string): Set<string> {
  const clean = text.replace(/\s+/g, '');
  const set = new Set<string>();
  for (let i = 0; i < clean.length - 1; i++) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 1 : inter / union;
}

/** Measure average novelty (1 - Jaccard overlap) across consecutive reflections to detect echo-chamber collapse. */
export function computeReflectionNovelty(reflections: string[]): number {
  if (reflections.length < 2) return 1;
  let sumSim = 0;
  for (let i = 1; i < reflections.length; i++) {
    sumSim += jaccard(bigrams(reflections[i - 1]), bigrams(reflections[i]));
  }
  return Number((1 - sumSim / (reflections.length - 1)).toFixed(3));
}

/**
 * Run a deterministic, virtual-clock 4-group controlled benchmark:
 *   A: reactive
 *   B: heartbeat
 *   C: self_scheduling
 *   D: self_directed (full Eidolon)
 * All 4 groups receive the exact same exogenous event stream, initial state S_0,
 * daily token budget, and LLM weights theta.
 */
export async function runFourGroupBenchmark(options: {
  durationHours?: number;
  scenario?: ScheduledExogenousEvent[];
  modelSpec?: Partial<ModelSpec>;
  llm?: LlmAdapter;
  dailyTokenBudget?: number;
  heartbeatSeconds?: number;
} = {}): Promise<BenchmarkReport> {
  const durationHours = options.durationHours ?? 72;
  const scenario = options.scenario ?? DEFAULT_72H_SCENARIO;
  const llm = options.llm ?? new MultiProviderLlm();
  const provider = options.modelSpec?.provider ?? 'mock';
  const model = options.modelSpec?.model ?? 'eidolon-mock-v1';
  const baseStartMs = Date.UTC(2026, 11, 2, 1, 0, 0); // 2026-12-02 09:00 UTC+8
  const endMs = baseStartMs + durationHours * 3600 * 1000;

  const modes: ExperimentMode[] = ['reactive', 'heartbeat', 'self_scheduling', 'self_directed'];
  const groups: GroupBenchmarkMetrics[] = [];

  for (const mode of modes) {
    let nowMs = baseStartMs;
    const ledger = new EidolonLedger(':memory:');
    ledger.updateSettings({
      mode,
      provider,
      model,
      baseUrl: options.modelSpec?.baseUrl ?? '',
      apiKey: options.modelSpec?.apiKey ?? '',
      dailyTokenBudget: options.dailyTokenBudget ?? 60_000,
      heartbeatSeconds: options.heartbeatSeconds ?? 3600,
      minWakeupSeconds: 300,
      maxWakeupSeconds: 14_400,
      maxDailyProactiveSpeaks: 3,
      activeStartHour: 8,
      activeEndHour: 23,
      dnd: false,
      autonomousEnabled: true,
      unrestrictedAutonomy: false,
    });

    const runtime = new EidolonRuntime({
      ledger,
      llm,
      branchId: DEFAULT_BRANCH_ID,
      enableTimers: false,
      clock: () => nowMs,
    });
    runtime.start();

    const pendingExogenous = [...scenario]
      .sort((a, b) => a.offsetHours - b.offsetHours)
      .map((e, idx) => ({
        atMs: baseStartMs + Math.round(e.offsetHours * 3600 * 1000),
        event: {
          id: `exo-${idx}`,
          kind: e.kind,
          text: e.text,
          wallClockMs: baseStartMs + Math.round(e.offsetHours * 3600 * 1000),
        } as EidolonEvent,
      }));

    let exoIdx = 0;
    let safetySteps = 0;
    const maxSafetySteps = 300;

    while (safetySteps++ < maxSafetySteps) {
      const nextExo = pendingExogenous[exoIdx];
      const snap = runtime.getSnapshot();
      const nextWakeMs =
        mode === 'reactive' || snap.nextWakeupAtMs === null || snap.nextWakeupAtMs > endMs
          ? null
          : snap.nextWakeupAtMs;

      const nextExoMs = nextExo && nextExo.atMs <= endMs ? nextExo.atMs : null;

      if (nextExoMs === null && nextWakeMs === null) break;

      if (nextExoMs !== null && (nextWakeMs === null || nextExoMs <= nextWakeMs)) {
        nowMs = nextExoMs;
        await runtime.enqueueEvent(nextExo.event);
        exoIdx++;
      } else if (nextWakeMs !== null) {
        nowMs = nextWakeMs;
        const kind = mode === 'heartbeat' ? 'heartbeat' : 'self_wakeup';
        const res = await runtime.triggerWakeup(kind, snap.nextWakeupReason || '虚拟时钟唤醒', nowMs);
        if (res === null) {
          // Budget exhausted for today; jump to next day's 00:05 if still within experiment horizon
          const nextDay = new Date(nowMs);
          nextDay.setHours(24, 5, 0, 0);
          if (nextDay.getTime() >= endMs) break;
          nowMs = nextDay.getTime();
          runtime.start();
        }
      }
    }

    const transitions = ledger.listTransitions(DEFAULT_BRANCH_ID, 10_000);
    const userTicks = transitions.filter((t) => t.event.kind === 'user_message').length;
    const externalSignalTicks = transitions.filter((t) => t.event.kind === 'external_signal').length;
    const autonomousTicks = transitions.filter(
      (t) => t.event.kind === 'self_wakeup' || t.event.kind === 'heartbeat' || t.event.kind === 'consolidation_tick',
    ).length;
    const voluntarySilenceCount = transitions.filter(
      (t) => t.event.kind !== 'user_message' && t.decision.action === 'silent',
    ).length;
    const nonUserTicks = transitions.filter((t) => t.event.kind !== 'user_message').length;
    const proactiveSpeakCount = transitions.filter(
      (t) => t.event.kind !== 'user_message' && t.decision.action === 'speak',
    ).length;
    const suppressedSpeakCount = transitions.filter((t) => Boolean(t.decision.suppressedReason)).length;
    const totalTokens = transitions.reduce((acc, t) => acc + t.tokensIn + t.tokensOut, 0);
    const reflectionNovelty = computeReflectionNovelty(transitions.map((t) => t.decision.reflection));
    const chain = ledger.verifyChain(DEFAULT_BRANCH_ID);

    groups.push({
      mode,
      totalTicks: transitions.length,
      userTicks,
      externalSignalTicks,
      autonomousTicks,
      voluntarySilenceCount,
      silenceRate: nonUserTicks === 0 ? 0 : Number((voluntarySilenceCount / nonUserTicks).toFixed(3)),
      proactiveSpeakCount,
      suppressedSpeakCount,
      totalTokens,
      reflectionNovelty,
      semanticMemories: ledger.listMemories(DEFAULT_BRANCH_ID, 'semantic').length,
      episodicMemories: ledger.listMemories(DEFAULT_BRANCH_ID, 'episodic').length,
      activeGoals: ledger.listGoals(DEFAULT_BRANCH_ID, true).length,
      chainValid: chain.valid,
    });

    ledger.close();
  }

  return {
    durationHours,
    eventCount: scenario.length,
    provider,
    model,
    groups,
  };
}
