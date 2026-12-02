import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_BRANCH_ID, DEFAULT_SELF_MODEL, EidolonLedger } from '../src/core/ledger.ts';

test('causal ledger maintains verifiable SHA-256 hash chain across transitions and model swaps', () => {
  const ledger = new EidolonLedger(':memory:');
  try {
    const t1 = ledger.appendTransition({
      branchId: DEFAULT_BRANCH_ID,
      wallClockMs: 1_700_000_000_000,
      declaredWakeupMs: null,
      actualElapsedMs: null,
      origin: 'causal',
      provider: 'deepseek',
      model: 'deepseek-chat',
      event: { id: 'e1', kind: 'user_message', text: 'hello', wallClockMs: 1_700_000_000_000 },
      decision: { reflection: 'first tick', action: 'speak', message: 'hi', nextWakeupSeconds: 1800 },
      selfModelSnapshot: { ...DEFAULT_SELF_MODEL, mood: 'warm' },
      tokensIn: 100,
      tokensOut: 50,
    });
    const t2 = ledger.appendTransition({
      branchId: DEFAULT_BRANCH_ID,
      wallClockMs: 1_700_000_001_000,
      declaredWakeupMs: 1_800_000,
      actualElapsedMs: 1_000,
      origin: 'causal',
      provider: 'anthropic',
      model: 'claude-sonnet',
      event: { id: 'e2', kind: 'self_wakeup', text: 'wake', wallClockMs: 1_700_000_001_000 },
      decision: { reflection: 'second tick under new theta', action: 'silent', nextWakeupSeconds: 3600 },
      selfModelSnapshot: { ...DEFAULT_SELF_MODEL, mood: 'reflective' },
      tokensIn: 120,
      tokensOut: 40,
    });

    assert.equal(t2.parentHash, t1.stateHash);
    const verify = ledger.verifyChain(DEFAULT_BRANCH_ID);
    assert.equal(verify.valid, true);
    assert.equal(verify.totalTicks, 2);
    assert.equal(verify.causalTicks, 2);
    assert.equal(verify.injectedTicks, 0);
    assert.deepEqual(verify.distinctModels, ['deepseek/deepseek-chat', 'anthropic/claude-sonnet']);
  } finally {
    ledger.close();
  }
});

test('Agent B injected clone yields byte-identical model state projection while preserving provenance', () => {
  const ledger = new EidolonLedger(':memory:');
  try {
    ledger.appendTransition({
      branchId: DEFAULT_BRANCH_ID,
      wallClockMs: 1000,
      declaredWakeupMs: null,
      actualElapsedMs: null,
      origin: 'causal',
      provider: 'mock',
      model: 'eidolon-mock-v1',
      event: { id: 'e1', kind: 'user_message', text: 'remember why you slept', wallClockMs: 1000 },
      decision: { reflection: 'decided to sleep to save budget', action: 'speak', message: 'ok', nextWakeupSeconds: 3600 },
      selfModelSnapshot: { ...DEFAULT_SELF_MODEL, focus: 'budget conservation' },
      tokensIn: 80,
      tokensOut: 30,
    });
    ledger.addMemory(DEFAULT_BRANCH_ID, { tier: 'semantic', text: '用户重视诚实内省', salience: 0.9 }, 1, 'causal', false, 1000);
    ledger.applyGoalUpdates(DEFAULT_BRANCH_ID, [{ op: 'add', title: '验证记忆连续性', rationale: '哲学实验', priority: 5 }], 1, 5, 1000);
    ledger.addChatMessage({ branchId: DEFAULT_BRANCH_ID, tickSeq: 1, role: 'user', text: 'remember why you slept', proactive: false, createdAtMs: 1000 });

    const cloneB = ledger.forkBranch(DEFAULT_BRANCH_ID, 'Agent B', { asInjectedClone: true, nowMs: 2000 });

    const projA = JSON.stringify(ledger.buildModelStateProjection(DEFAULT_BRANCH_ID));
    const projB = JSON.stringify(ledger.buildModelStateProjection(cloneB.id));
    assert.equal(projA, projB);

    const chainA = ledger.verifyChain(DEFAULT_BRANCH_ID);
    const chainB = ledger.verifyChain(cloneB.id);
    assert.equal(chainA.valid, true);
    assert.equal(chainB.valid, true);
    assert.equal(chainA.causalTicks, 1);
    assert.equal(chainA.injectedTicks, 0);
    assert.equal(chainB.causalTicks, 0);
    assert.equal(chainB.injectedTicks, 1);
  } finally {
    ledger.close();
  }
});

test('3-tier memory respects forgotten tombstones, sleep consolidation, and bounded active goal slots', () => {
  const ledger = new EidolonLedger(':memory:');
  try {
    const m1 = ledger.addMemory(DEFAULT_BRANCH_ID, { tier: 'episodic', text: '高显著度领悟', salience: 0.85 }, 1);
    assert.ok(m1);
    const res = ledger.consolidateMemories(DEFAULT_BRANCH_ID, 2);
    assert.equal(res.promoted, 1);
    assert.equal(ledger.listMemories(DEFAULT_BRANCH_ID, 'semantic').length, 1);

    const sem = ledger.listMemories(DEFAULT_BRANCH_ID, 'semantic')[0];
    ledger.deleteMemory(DEFAULT_BRANCH_ID, sem.id);
    const zombie = ledger.addMemory(DEFAULT_BRANCH_ID, { tier: 'semantic', text: '高显著度领悟', salience: 0.9 }, 3, 'causal', false);
    assert.equal(zombie, null);

    // Bounded goal slots (max 2): adding 3rd evicts lowest-priority oldest goal
    ledger.applyGoalUpdates(
      DEFAULT_BRANCH_ID,
      [
        { op: 'add', title: '低优先级目标', rationale: 'r1', priority: 1 },
        { op: 'add', title: '高优先级目标', rationale: 'r2', priority: 5 },
        { op: 'add', title: '新目标', rationale: 'r3', priority: 4 },
      ],
      1,
      2,
    );
    const active = ledger.listGoals(DEFAULT_BRANCH_ID, true);
    assert.equal(active.length, 2);
    assert.ok(!active.some((g) => g.title === '低优先级目标'));
  } finally {
    ledger.close();
  }
});
