import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EidolonLedger } from '../src/core/ledger.ts';
import { DefaultOrganRegistry } from '../src/organs/types.ts';
import { createMemoryTools, extractSearchTerms } from '../src/organs/memory.ts';
import { createSandboxTools } from '../src/organs/sandbox.ts';
import { OneBotQqClient } from '../src/organs/qq-onebot.ts';

test('memory_search retrieves across Chinese memories, dialogue, diaries, and timeline', async () => {
  const ledger = new EidolonLedger(':memory:');
  const now = Date.now();
  ledger.addMemory('main', { tier: 'semantic', text: '阿贝尔35 是离地球很近的一团蓝色行星状星云', salience: 0.9 }, 5, 'causal', true, now);
  ledger.addChatMessage({ branchId: 'main', tickSeq: 6, role: 'user', text: '肥鱼，这是我高中同学群', proactive: false, createdAtMs: now });
  const diary = ledger.addDiaryEntry({ branchId: 'main', tickSeq: 7, title: '阿贝尔35星空笔记', content: '今天站在高中同学群门口想了半天。', mood: 'warm', nowMs: now });
  ledger.addDiaryUserNote('main', diary.id, '下次可以发个狗头表情包！', now);
  ledger.appendTransition({
    branchId: 'main',
    wallClockMs: now,
    declaredWakeupMs: null,
    actualElapsedMs: null,
    origin: 'causal',
    provider: 'mock',
    model: 'eidolon-mock-v1',
    event: { id: 'e1', kind: 'user_message', text: '聊聊论文 2304.15004', wallClockMs: now },
    decision: { reflection: '查到了 Schaeffer 关于涌现能力与度量的论文 2304.15004', action: 'speak', message: '查到了', memoryWrites: [], goalUpdates: [] },
    selfModelSnapshot: ledger.getSelfModel('main'),
    tokensIn: 10,
    tokensOut: 10,
  });

  assert.ok(extractSearchTerms('高中同学群').includes('同学群'));

  const registry = new DefaultOrganRegistry();
  registry.registerAll(createMemoryTools({ ledger, getBranchId: () => 'main' }));

  const res1 = await registry.execute('memory_search', { query: '阿贝尔35' });
  assert.equal(res1.ok, true);
  assert.match(res1.output, /行星状星云/);
  assert.match(res1.output, /成长日记/);

  const res2 = await registry.execute('memory_search', { query: '狗头表情包', scope: 'diary' });
  assert.match(res2.output, /狗头表情包/);

  const res3 = await registry.execute('memory_search', { query: '2304.15004', scope: 'reflections' });
  assert.match(res3.output, /Schaeffer/);

  const tl = await registry.execute('memory_timeline', { around_tick: 1, window: 2 });
  assert.match(tl.output, /Tick #1/);

  const saveRes = await registry.execute('memory_save', { text: '用户最喜欢的颜色是长春花蓝', tier: 'semantic' });
  assert.equal(saveRes.ok, true);
  const idMatch = /id=([a-zA-Z0-9-]+)/.exec(saveRes.output);
  assert.ok(idMatch?.[1]);
  const forgetRes = await registry.execute('memory_forget', { id: idMatch[1] });
  assert.match(forgetRes.output, /已遗忘/);

  ledger.close();
});

test('sandbox_python executes real local Python + PIL and returns generated image preview', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eidolon-py-'));
  try {
    const registry = new DefaultOrganRegistry();
    registry.registerAll(createSandboxTools(() => dir));

    const res = await registry.execute('sandbox_python', {
      code: [
        'from PIL import Image, ImageDraw',
        'img = Image.new("RGB", (128, 128), (224, 240, 255))',
        'draw = ImageDraw.Draw(img)',
        'draw.ellipse((24, 24, 104, 104), fill=(99, 102, 241))',
        'img.save("stickers/py_circle.png")',
        'print("DRAW_OK_大肥鱼")',
      ].join('\n'),
      previewImage: 'stickers/py_circle.png',
    });
    assert.equal(res.ok, true);
    assert.match(res.output, /DRAW_OK_大肥鱼/);
    assert.ok(existsSync(join(dir, 'stickers', 'py_circle.png')));
    assert.match(res.imageDataUrl || '', /^data:image\/png;base64,/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OneBot QQ meme/image, QQ face, stickers list, and poke tools build valid OneBot v11 actions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eidolon-qq-meme-'));
  try {
    mkdirSync(join(dir, 'stickers', 'qq_favorites'), { recursive: true });
    mkdirSync(join(dir, 'stickers', 'qq_favorites', '_sheets'), { recursive: true });
    writeFileSync(join(dir, 'stickers', 'fish.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(dir, 'stickers', 'qq_favorites', 'qq_fav_003.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(join(dir, 'stickers', 'qq_favorites', '_sheets', 'preview.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(
      join(dir, 'stickers', 'qq_favorites', 'catalog.json'),
      JSON.stringify({ tags: { 'qq_fav_003.jpg': '摸鱼划水：论划水 你是比不过我的' } }),
      'utf8',
    );

    const calls = [];
    const client = new OneBotQqClient();
    client.callAction = async (action, params) => {
      calls.push({ action, params });
      return { message_id: 1 };
    };

    const registry = new DefaultOrganRegistry();
    registry.registerAll(client.createTools({ resolveSandboxRoot: () => dir }));

    const listRes = await registry.execute('qq_list_stickers', {});
    assert.match(listRes.output, /stickers\/fish\.png/);
    assert.match(listRes.output, /stickers\/qq_favorites\/qq_fav_003\.jpg — 摸鱼划水/);
    assert.doesNotMatch(listRes.output, /_sheets/);

    const searchRes = await registry.execute('qq_list_stickers', { query: '划水' });
    assert.match(searchRes.output, /qq_fav_003\.jpg/);
    assert.doesNotMatch(searchRes.output, /stickers\/fish\.png/);

    const imgRes = await registry.execute('qq_send_image', {
      targetType: 'group',
      targetId: '123456',
      source: 'stickers/fish.png',
      caption: '摸鱼中',
      asSticker: true,
    });
    assert.equal(imgRes.ok, true);
    assert.equal(calls[0].action, 'send_group_msg');
    assert.equal(calls[0].params.message[0].type, 'text');
    assert.equal(calls[0].params.message[1].type, 'image');
    assert.match(calls[0].params.message[1].data.file, /^base64:\/\//);
    assert.equal(calls[0].params.message[1].data.sub_type, 1);

    const faceRes = await registry.execute('qq_send_face', {
      targetType: 'private',
      targetId: '888888',
      face: '狗头',
      text: '嘿嘿',
    });
    assert.equal(faceRes.ok, true);
    assert.equal(calls[1].action, 'send_private_msg');
    assert.deepEqual(calls[1].params.message[1], { type: 'face', data: { id: '277' } });

    const pokeRes = await registry.execute('qq_poke', {
      targetType: 'group',
      groupId: '123456',
      userId: '888888',
    });
    assert.equal(pokeRes.ok, true);
    assert.equal(calls[2].action, 'group_poke');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
