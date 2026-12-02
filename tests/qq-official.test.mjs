import test from 'node:test';
import assert from 'node:assert/strict';
import { OfficialQqBotClient } from '../src/organs/qq-official.ts';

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
