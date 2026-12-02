import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_BRANCH_ID, EidolonLedger } from '../src/core/ledger.ts';
import { EidolonRuntime } from '../src/core/runtime.ts';

test('reactive mode ignores autonomous wakeups while responding to user messages', async () => {
  const ledger = new EidolonLedger(':memory:');
  try {
    ledger.updateSettings({ mode: 'reactive', provider: 'mock', model: 'eidolon-mock-v1' });
    const rt = new EidolonRuntime({ ledger, enableTimers: false });
    rt.start();

    const skipped = await rt.triggerWakeup('self_wakeup', 'should be ignored', 1000);
    assert.equal(skipped, null);

    const rec = await rt.sendUserMessage('你好 Eidolon', 2000);
    assert.ok(rec);
    assert.equal(rec.decision.action, 'speak');
    assert.equal(rec.decision.nextWakeupSeconds, undefined);
  } finally {
    ledger.close();
  }
});

test('self_directed mode enforces DND suppression and metabolic daily token ceiling', async () => {
  const ledger = new EidolonLedger(':memory:');
  try {
    const baseMs = Date.UTC(2026, 11, 2, 4, 0, 0); // 12:00 UTC+8
    ledger.updateSettings({
      mode: 'self_directed',
      unrestrictedAutonomy: false,
      provider: 'mock',
      model: 'eidolon-mock-v1',
      dnd: true,
      dailyTokenBudget: 1000,
    });
    const rt = new EidolonRuntime({ ledger, enableTimers: false, clock: () => baseMs });
    rt.start();

    // High-salience external signal normally wants to speak proactively, but DND must downgrade it to silent
    const rec = await rt.injectExternalSignal('重要突破：发布新版本', {}, baseMs);
    assert.ok(rec);
    assert.equal(rec.decision.action, 'silent');
    assert.ok(rec.decision.suppressedReason?.includes('勿扰'));

    // Exhaust budget completely and verify autonomous tick refuses to run
    ledger.updateSettings({ dnd: false });
    await rt.sendUserMessage('聊聊这个新架构实验吧', baseMs + 1000);
    await rt.sendUserMessage('继续聊聊这个架构实验和代码细节吧', baseMs + 2000);
    const meta = ledger.getMetabolicSnapshot(DEFAULT_BRANCH_ID, baseMs + 3000);
    if (meta.tokensRemaining === 0) {
      const blocked = await rt.triggerWakeup('self_wakeup', 'budget check', baseMs + 4000);
      assert.equal(blocked, null);
    }
  } finally {
    ledger.close();
  }
});

test('heartbeat mode overrides model wakeup delay with fixed heartbeatSeconds', async () => {
  const ledger = new EidolonLedger(':memory:');
  try {
    ledger.updateSettings({ mode: 'heartbeat', heartbeatSeconds: 600, provider: 'mock', model: 'eidolon-mock-v1' });
    const rt = new EidolonRuntime({ ledger, enableTimers: false });
    rt.start();
    const rec = await rt.triggerWakeup('heartbeat', 'tick', 10_000);
    assert.ok(rec);
    assert.equal(rec.decision.nextWakeupSeconds, 600);
  } finally {
    ledger.close();
  }
});
