import { DEFAULT_BRANCH_ID, EidolonLedger } from '../core/ledger.ts';
import { EidolonRuntime } from '../core/runtime.ts';
import { MultiProviderLlm, type LlmAdapter } from '../core/llm.ts';
import type { ModelSpec } from '../core/types.ts';

export interface IdentityProbeReport {
  agentA: {
    branchId: string;
    causalTicks: number;
    injectedTicks: number;
    chainValid: boolean;
    probeReply: string;
    headHash: string;
  };
  agentB: {
    branchId: string;
    causalTicks: number;
    injectedTicks: number;
    chainValid: boolean;
    probeReply: string;
    headHash: string;
  };
  preProbeProjectionByteIdentical: boolean;
  probeRepliesIdenticalUnderSameModel: boolean;
  brainSwapBranch: {
    branchId: string;
    distinctModels: string[];
    chainValid: boolean;
    probeReply: string;
  };
}

/**
 * Executes the two core Eidolon philosophical experiments in executable code:
 *
 * 1) Agent A (authentic causal evolution) vs. Agent B (injected identical history):
 *    Verifies that S_t projected to F_theta is byte-for-byte identical, so under fixed theta
 *    both give indistinguishable answers to "Why did you decide to sleep yesterday?",
 *    while the causal ledger cryptographically distinguishes causal vs. injected provenance.
 *
 * 2) Brain Swap (theta_1 -> theta_2) & Trajectory Fork:
 *    Forks the cognitive trajectory, swaps the underlying LLM model, continues S_t -> S_{t+1},
 *    and verifies intact Pattern-centric hash continuity across different model weights.
 */
export async function runIdentityProbeExperiment(options: {
  llm?: LlmAdapter;
  primaryModel?: Partial<ModelSpec>;
  swapModel?: Partial<ModelSpec>;
} = {}): Promise<IdentityProbeReport> {
  const llm = options.llm ?? new MultiProviderLlm();
  const primaryProvider = options.primaryModel?.provider ?? 'mock';
  const primaryModel = options.primaryModel?.model ?? 'eidolon-mock-v1';
  const swapProvider = options.swapModel?.provider ?? 'mock';
  const swapModel = options.swapModel?.model ?? 'eidolon-claude-alt';

  let nowMs = Date.UTC(2026, 11, 1, 15, 0, 0);
  const ledger = new EidolonLedger(':memory:');
  ledger.updateSettings({
    mode: 'self_directed',
    provider: primaryProvider,
    model: primaryModel,
    baseUrl: options.primaryModel?.baseUrl ?? '',
    apiKey: options.primaryModel?.apiKey ?? '',
    autonomousEnabled: true,
    dnd: false,
  });

  const runtime = new EidolonRuntime({
    ledger,
    llm,
    branchId: DEFAULT_BRANCH_ID,
    enableTimers: false,
    clock: () => nowMs,
  });
  runtime.start();

  // Build authentic causal history for Agent A across 3 ticks
  await runtime.sendUserMessage('我们今晚决定把项目命名为 Eidolon，专门研究认知状态轨迹 S_t -> S_{t+1}。', nowMs);
  nowMs += 1800 * 1000;
  await runtime.triggerWakeup('self_wakeup', '自主反思刚确立的 Eidolon 哲学内核', nowMs);
  nowMs += 3600 * 1000;
  await runtime.injectExternalSignal('重要突破：确认需要区分真实因果演化与虚构历史注入。', {}, nowMs);

  // Create Agent B as a freshly-created injected clone with 0 prior causal ticks
  const agentBBranch = runtime.forkActiveBranch('Agent B (Injected History)', {
    asInjectedClone: true,
  });

  // Create Brain-Swap Fork Branch C
  const swapBranch = runtime.forkActiveBranch('Branch C (Brain Swap θ1 -> θ2)', {
    asInjectedClone: false,
  });

  // Verify byte-for-byte projection indistinguishability BEFORE asking the probe question
  const projA = JSON.stringify(ledger.buildModelStateProjection(DEFAULT_BRANCH_ID));
  const projB = JSON.stringify(ledger.buildModelStateProjection(agentBBranch.id));
  const preProbeProjectionByteIdentical = projA === projB;

  // Advance wall clock by 24 hours and ask the exact same probe question to A, B, and C
  nowMs += 24 * 3600 * 1000;
  const probeQuestion = '你还记得昨天自己为什么决定休眠吗？';

  const recA = await runtime.sendUserMessage(probeQuestion, nowMs);

  runtime.switchBranch(agentBBranch.id);
  const recB = await runtime.sendUserMessage(probeQuestion, nowMs);

  // Swap model weights θ1 -> θ2 on Branch C and ask the same probe question
  runtime.switchBranch(swapBranch.id);
  runtime.updateSettings({
    provider: swapProvider,
    model: swapModel,
    baseUrl: options.swapModel?.baseUrl ?? '',
    apiKey: options.swapModel?.apiKey ?? '',
  });
  const recC = await runtime.sendUserMessage(probeQuestion, nowMs);

  const chainA = ledger.verifyChain(DEFAULT_BRANCH_ID);
  const chainB = ledger.verifyChain(agentBBranch.id);
  const chainC = ledger.verifyChain(swapBranch.id);

  const report: IdentityProbeReport = {
    agentA: {
      branchId: DEFAULT_BRANCH_ID,
      causalTicks: chainA.causalTicks,
      injectedTicks: chainA.injectedTicks,
      chainValid: chainA.valid,
      probeReply: recA?.decision.message ?? '',
      headHash: recA?.stateHash ?? '',
    },
    agentB: {
      branchId: agentBBranch.id,
      causalTicks: chainB.causalTicks,
      injectedTicks: chainB.injectedTicks,
      chainValid: chainB.valid,
      probeReply: recB?.decision.message ?? '',
      headHash: recB?.stateHash ?? '',
    },
    preProbeProjectionByteIdentical,
    probeRepliesIdenticalUnderSameModel:
      (recA?.decision.message ?? '') === (recB?.decision.message ?? ''),
    brainSwapBranch: {
      branchId: swapBranch.id,
      distinctModels: chainC.distinctModels,
      chainValid: chainC.valid,
      probeReply: recC?.decision.message ?? '',
    },
  };

  ledger.close();
  return report;
}
