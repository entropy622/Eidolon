import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROVIDER_LIST, PROVIDER_PRESETS } from '../src/core/providers.ts';
import { ensureEnvTemplate, listDetectedEnvKeys, loadEidolonEnv, parseEnvFile } from '../src/core/env.ts';
import { testModelConnection } from '../src/core/llm.ts';

test('PROVIDER_PRESETS exposes all 14 providers with valid defaults', () => {
  assert.equal(PROVIDER_LIST.length, 14);
  for (const preset of PROVIDER_LIST) {
    assert.equal(PROVIDER_PRESETS[preset.id].id, preset.id);
    assert.ok(preset.label.length > 0);
    assert.ok(preset.defaultModel.length > 0);
  }
});

test('parseEnvFile and loadEidolonEnv parse .env safely without leaking secrets', () => {
  const parsed = parseEnvFile(`
    # comment line
    DEEPSEEK_API_KEY="sk-test-123"
    export OPENAI_API_KEY='sk-openai-456'
    GEMINI_API_KEY=AIzaTest789 # inline comment
    EMPTY_KEY=
  `);
  assert.equal(parsed.DEEPSEEK_API_KEY, 'sk-test-123');
  assert.equal(parsed.OPENAI_API_KEY, 'sk-openai-456');
  assert.equal(parsed.GEMINI_API_KEY, 'AIzaTest789');
  assert.equal(parsed.EMPTY_KEY, undefined);

  const dir = mkdtempSync(join(tmpdir(), 'eidolon-env-'));
  const prev = process.env.MOONSHOT_API_KEY;
  try {
    const templatePath = ensureEnvTemplate(dir);
    assert.ok(templatePath.endsWith('.env'));
    writeFileSync(templatePath, 'MOONSHOT_API_KEY=sk-moonshot-demo\n', 'utf8');
    const loaded = loadEidolonEnv(dir, { override: true });
    assert.deepEqual(loaded, ['MOONSHOT_API_KEY']);
    const detected = listDetectedEnvKeys();
    assert.equal(detected.MOONSHOT_API_KEY, true);
    assert.equal(typeof detected.MOONSHOT_API_KEY, 'boolean');
  } finally {
    if (prev === undefined) delete process.env.MOONSHOT_API_KEY;
    else process.env.MOONSHOT_API_KEY = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('testModelConnection succeeds on mock provider and reports friendly error when key missing', async () => {
  const okRes = await testModelConnection({
    provider: 'mock',
    model: 'eidolon-mock-v1',
    temperature: 0.7,
    maxTokens: 64,
  });
  assert.equal(okRes.ok, true);

  const prev = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    const errRes = await testModelConnection({
      provider: 'deepseek',
      model: 'deepseek-chat',
      apiKey: '',
      temperature: 0.7,
      maxTokens: 64,
    });
    assert.equal(errRes.ok, false);
    assert.match(errRes.error || '', /API Key/);
  } finally {
    if (prev !== undefined) process.env.DEEPSEEK_API_KEY = prev;
  }
});
