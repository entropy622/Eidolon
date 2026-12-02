import { runFourGroupBenchmark } from '../src/experiments/runner.ts';
import { runIdentityProbeExperiment } from '../src/experiments/identity-probe.ts';

const cmd = process.argv[2] ?? 'all';

if (cmd === 'benchmark' || cmd === 'all') {
  const report = await runFourGroupBenchmark({ durationHours: 72 });
  console.log('\n=== Eidolon 72-Hour 4-Group Controlled Benchmark ===');
  console.log(`Provider/Model: ${report.provider}/${report.model} | Exogenous events: ${report.eventCount}\n`);
  console.table(
    report.groups.map((g) => ({
      Mode: g.mode,
      Ticks: g.totalTicks,
      Auto: g.autonomousTicks,
      SilenceRate: g.silenceRate,
      Proactive: g.proactiveSpeakCount,
      Suppressed: g.suppressedSpeakCount,
      Tokens: g.totalTokens,
      Novelty: g.reflectionNovelty,
      SemMem: g.semanticMemories,
      Goals: g.activeGoals,
      ChainOK: g.chainValid,
    })),
  );
}

if (cmd === 'identity' || cmd === 'all') {
  const probe = await runIdentityProbeExperiment();
  console.log('\n=== Eidolon Identity Probe: Agent A (Causal) vs Agent B (Injected) + Brain Swap ===');
  console.log('Pre-probe model projection byte-identical (A === B):', probe.preProbeProjectionByteIdentical);
  console.log('Probe replies identical under same θ (A === B):     ', probe.probeRepliesIdenticalUnderSameModel);
  console.log(`Agent A [causal=${probe.agentA.causalTicks}, injected=${probe.agentA.injectedTicks}, valid=${probe.agentA.chainValid}]:`);
  console.log('  ', probe.agentA.probeReply);
  console.log(`Agent B [causal=${probe.agentB.causalTicks}, injected=${probe.agentB.injectedTicks}, valid=${probe.agentB.chainValid}]:`);
  console.log('  ', probe.agentB.probeReply);
  console.log(`Branch C Brain Swap [models=${probe.brainSwapBranch.distinctModels.join(' -> ')}, valid=${probe.brainSwapBranch.chainValid}]:`);
  console.log('  ', probe.brainSwapBranch.probeReply);
}
