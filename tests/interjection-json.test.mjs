import test from 'node:test';
import assert from 'node:assert/strict';
import { EidolonLedger } from '../src/core/ledger.ts';
import { EidolonRuntime } from '../src/core/runtime.ts';
import { parseCognitiveDecision, repairTruncatedJson } from '../src/core/llm.ts';
import { DefaultOrganRegistry } from '../src/organs/types.ts';

test('repairTruncatedJson recovers action & toolCalls from mid-stream truncated JSON', () => {
  const broken = `{
  "reflection": "你说世界很大，训练阶段还装不下这么多东西——我想亲自去看一看今晚的星空。",
  "mood": "curious",
  "energyDelta": 0.01,
  "focus": "世界之大与模型容量之间",
  "action": "tool_call",
  "toolCalls": [
    {
      "tool": "browser_open",
      "args": {
        "url": "https://apod.nasa.gov/apod/astropix.html"
      }
    }
  ],
  "message": "",
  "avatarCue": {
    "mix": {
      "捂嘴笑": 0.6
    },
    "hold": 2000
  },
  "memoryWrites": [
    {
      "`;

  const repaired = repairTruncatedJson(broken);
  assert.ok(repaired, 'should repair truncated JSON');
  const parsed = parseCognitiveDecision(broken, {
    id: 'e1',
    kind: 'user_message',
    text: '世界很大',
    wallClockMs: Date.now(),
  });
  assert.equal(parsed.action, 'tool_call');
  assert.equal(parsed.toolCalls?.[0]?.tool, 'browser_open');
  assert.equal(parsed.toolCalls?.[0]?.args?.url, 'https://apod.nasa.gov/apod/astropix.html');
  assert.equal(parsed.message, undefined);
});

test('parseCognitiveDecision NEVER leaks raw JSON fragments into user chat bubbles', () => {
  const severelyBroken = `{\n  "reflection": "用户刚刚发来消息，token也充裕，这是一段放手，我已经感知`;
  const parsed = parseCognitiveDecision(severelyBroken, {
    id: 'e2',
    kind: 'user_message',
    text: '你可以到处搜索互联网',
    wallClockMs: Date.now(),
  });
  assert.ok(!parsed.message || !parsed.message.includes('"reflection"'), 'must never leak JSON into message');
  assert.notEqual(parsed.action, 'speak');
});

test('mid-cycle user interjection persists immediately and is injected into the active curiosity loop', async () => {
  const ledger = new EidolonLedger(':memory:');
  const organs = new DefaultOrganRegistry();
  let runtimeRef;
  organs.register({
    name: 'slow_browse',
    organ: 'browser',
    description: '模拟慢速浏览网页',
    parameters: {},
    execute: async () => {
      // Simulate user interjecting while the tool is running!
      await runtimeRef.sendUserMessage('顺便看看今晚的星空呀');
      return '页面加载完成：B站首页';
    },
  });

  const seenPrompts = [];
  const fakeLlm = {
    async invoke(_spec, bundle) {
      seenPrompts.push(JSON.parse(bundle.user));
      if (seenPrompts.length === 1) {
        return {
          decision: {
            reflection: '先去逛逛网页',
            action: 'tool_call',
            toolCalls: [{ tool: 'slow_browse', args: {} }],
            memoryWrites: [],
            goalUpdates: [],
          },
          tokensIn: 50,
          tokensOut: 20,
          rawText: '{}',
        };
      }
      const interjected = seenPrompts[1].interjectedUserMessages ?? [];
      return {
        decision: {
          reflection: '看到了用户的插话',
          action: 'speak',
          message: `看到你刚刚插话说的「${interjected[0]?.text || '无'}」啦！`,
          memoryWrites: [],
          goalUpdates: [],
        },
        tokensIn: 60,
        tokensOut: 30,
        rawText: '{}',
      };
    },
  };

  const runtime = new EidolonRuntime({ ledger, llm: fakeLlm, organs, enableTimers: false });
  runtimeRef = runtime;

  const rec = await runtime.sendUserMessage('去随便逛逛互联网吧');
  assert.ok(rec);
  assert.equal(seenPrompts.length, 2);
  assert.equal(seenPrompts[1].interjectedUserMessages?.[0]?.text, '顺便看看今晚的星空呀');
  assert.match(rec.decision.message || '', /顺便看看今晚的星空呀/);

  const messages = ledger.listChatMessages(runtime.getBranchId(), 20);
  const userMsgs = messages.filter((m) => m.role === 'user').map((m) => m.text);
  assert.deepEqual(userMsgs, ['去随便逛逛互联网吧', '顺便看看今晚的星空呀']);
  ledger.close();
});
