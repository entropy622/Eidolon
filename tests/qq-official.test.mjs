import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { OfficialQqBotClient } from '../src/organs/qq-official.ts';
import { decryptTencentBotSecret } from '../src/organs/qq-official-qr.ts';

test('OfficialQqBotClient exposes all 4 QQ tools and validates missing credentials safely', async () => {
  const client = new OfficialQqBotClient();
  const tools = client.createTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['qq_get_status', 'qq_read_recent', 'qq_send_group', 'qq_send_private'],
  );

  client.configure({ enabled: true, appId: '', appSecret: '' });
  const status = client.getStatus();
  assert.equal(status.connected, false);
  assert.match(status.lastError, /AppID/);

  const readTool = tools.find((t) => t.name === 'qq_read_recent');
  const output = await readTool.execute({ limit: 5 });
  assert.match(output, /暂无新消息/);
  client.disconnect();
});

test('decryptTencentBotSecret decrypts AES-256-GCM payload accurately', () => {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const secret = 'DemoBotSecret_1234567890';
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([iv, enc, tag]).toString('base64');

  assert.equal(decryptTencentBotSecret(key, payload), secret);
});
