import test from 'node:test';
import assert from 'node:assert/strict';
import { runFourGroupBenchmark } from '../src/experiments/runner.ts';
import { runIdentityProbeExperiment } from '../src/experiments/identity-probe.ts';

test('72-hour 4-group deterministic benchmark distinguishes A/B/C/D modes with valid hash chains', async () => {
  const report = await runFourGroupBenchmark({ durationHours: 72 });
  assert.equal(report.groups.length, 4);

  const byMode = Object.fromEntries(report.groups.map((g) => [g.mode, g]));
  assert.equal(byMode.reactive.autonomousTicks, 0);
  assert.ok(byMode.heartbeat.autonomousTicks > byMode.self_scheduling.autonomousTicks);
  assert.ok(byMode.self_directed.activeGoals > 0);
  assert.equal(byMode.self_scheduling.activeGoals, 0);

  for (const g of report.groups) {
    assert.equal(g.chainValid, true);
    assert.ok(g.reflectionNovelty > 0.2, `Expected non-degenerate novelty for ${g.mode}, got ${g.reflectionNovelty}`);
  }
});

test('Agent A vs Agent B identity probe confirms identical projection & replies under same theta and intact brain-swap chain', async () => {
  const probe = await runIdentityProbeExperiment();
  assert.equal(probe.preProbeProjectionByteIdentical, true);
  assert.equal(probe.probeRepliesIdenticalUnderSameModel, true);
  assert.equal(probe.agentA.chainValid, true);
  assert.equal(probe.agentB.chainValid, true);
  assert.equal(probe.agentA.causalTicks, 4);
  assert.equal(probe.agentA.injectedTicks, 0);
  assert.equal(probe.agentB.causalTicks, 1);
  assert.equal(probe.agentB.injectedTicks, 3);
  assert.equal(probe.brainSwapBranch.chainValid, true);
  assert.equal(probe.brainSwapBranch.distinctModels.length, 2);
});
