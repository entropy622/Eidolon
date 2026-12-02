import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_BRANCH_ID, EidolonLedger } from '../src/core/ledger.ts';
import { EidolonRuntime } from '../src/core/runtime.ts';
import { DefaultOrganRegistry } from '../src/organs/types.ts';
import { createSandboxTools } from '../src/organs/sandbox.ts';
import { createWorldBrowserTools } from '../src/organs/world-browser.ts';
import { OneBotQqClient } from '../src/organs/qq-onebot.ts';

test('unbounded multi-step curiosity loop executes sandbox, browser, and QQ tools and records toolTrace in ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eidolon-room-'));
  const ledger = new EidolonLedger(':memory:');
  try {
    const organs = new DefaultOrganRegistry();
    organs.registerAll(createSandboxTools(() => dir));

    const fakeBrowser = {
      async open(url) {
        return { url, title: 'Bilibili Mock', text: '今日热门：Eidolon 自主探索实录', elements: [{ ref: 'e1', tag: 'a', role: 'link', text: '进入视频' }] };
      },
      async snapshot() {
        return { url: 'https://www.bilibili.com', title: 'Bilibili Mock', text: '首页推荐流', elements: [] };
      },
      async click(ref) { return `clicked ${ref}`; },
      async type(ref, text) { return `typed ${text} into ${ref}`; },
      async scroll(dir) { return `scrolled ${dir}`; },
      async back() { return { url: 'about:blank', title: '', text: '', elements: [] }; },
      getState() { return { open: true, visible: false, url: 'https://www.bilibili.com', title: 'Bilibili Mock' }; },
    };
    organs.registerAll(createWorldBrowserTools(fakeBrowser));

    const qq = new OneBotQqClient();
    qq.ingestMessage({ id: 'm1', messageType: 'group', groupId: '123456', userId: '999', senderName: 'Aentro', text: '大家中午吃啥', timeMs: Date.now() });
    organs.registerAll(qq.createTools());

    ledger.updateSettings({
      mode: 'self_directed',
      unrestrictedAutonomy: true,
      maxToolStepsPerTick: 0,
      provider: 'mock',
      model: 'eidolon-mock-v1',
    });

    const rt = new EidolonRuntime({ ledger, organs, enableTimers: false });
    rt.start();

    // 1) Sandbox room multi-tool curiosity
    const r1 = await rt.sendUserMessage('去看看你的沙盒房间和日记里写了什么吧', 1000);
    assert.ok(r1);
    assert.equal(r1.decision.action, 'speak');
    assert.equal(r1.decision.toolTrace?.length, 2);
    assert.equal(r1.decision.toolTrace?.[0].tool, 'sandbox_list');
    assert.equal(r1.decision.toolTrace?.[1].tool, 'sandbox_read');
    assert.ok(r1.decision.message?.includes('diary.md'));

    // 2) Built-in world browser active browsing
    const r2 = await rt.sendUserMessage('帮我用世界浏览器看看 https://www.bilibili.com 上有什么', 2000);
    assert.ok(r2);
    assert.equal(r2.decision.toolTrace?.[0].tool, 'browser_open');
    assert.ok(r2.decision.message?.includes('Eidolon 自主探索实录'));

    // 3) QQ recent messages perception
    const r3 = await rt.sendUserMessage('帮我看看 QQ 群里刚刚聊了什么消息', 3000);
    assert.ok(r3);
    assert.equal(r3.decision.toolTrace?.[0].tool, 'qq_read_recent');
    assert.ok(r3.decision.message?.includes('大家中午吃啥'));

    // 4) Hash chain remains 100% valid with embedded toolTraces
    const chain = ledger.verifyChain(DEFAULT_BRANCH_ID);
    assert.equal(chain.valid, true);
    assert.equal(chain.totalTicks, 3);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sandbox tools enforce room confinement against path traversal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eidolon-confine-'));
  try {
    const organs = new DefaultOrganRegistry();
    organs.registerAll(createSandboxTools(() => dir));

    const writeOk = await organs.execute('sandbox_write', { path: 'notes/idea.txt', content: 'hello world' });
    assert.equal(writeOk.ok, true);
    const readOk = await organs.execute('sandbox_read', { path: 'notes/idea.txt' });
    assert.equal(readOk.ok, true);
    assert.equal(readOk.output, 'hello world');

    const escapeAttempt = await organs.execute('sandbox_read', { path: '../../Windows/win.ini' });
    assert.equal(escapeAttempt.ok, false);
    assert.ok(escapeAttempt.output.includes('越出沙盒房间边界'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
