import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROVIDER_LIST, PROVIDER_PRESETS } from '../src/core/providers.ts';
import { ensureEnvTemplate, listDetectedEnvKeys, loadEidolonEnv, parseEnvFile } from '../src/core/env.ts';
import {
  generateTextCompatible,
  isMaxTokensUnsupportedError,
  isTemperatureUnsupportedError,
  supportsCustomTemperature,
  testModelConnection,
} from '../src/core/llm.ts';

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

test('supportsCustomTemperature and error matchers handle GPT-5 / o-series / reasoning models', () => {
  for (const fixedTempModel of [
    'gpt-5',
    'gpt-5-mini',
    'gpt-5-nano',
    'gpt-5.1',
    'openai/gpt-5',
    'o1',
    'o3-mini',
    'o4-mini',
    'openai/o4-mini',
    'deepseek-reasoner',
    'deepseek-ai/DeepSeek-R1',
  ]) {
    assert.equal(supportsCustomTemperature(fixedTempModel), false, `expected false for ${fixedTempModel}`);
  }

  for (const standardModel of [
    'gpt-4.1',
    'gpt-4.1-mini',
    'gpt-4o',
    'deepseek-chat',
    'deepseek-v4.1-flash-external',
    'claude-sonnet-4-5',
    'gemini-2.5-flash',
  ]) {
    assert.equal(supportsCustomTemperature(standardModel), true, `expected true for ${standardModel}`);
  }

  assert.equal(
    isTemperatureUnsupportedError(
      new Error(
        "Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.",
      ),
    ),
    true,
  );
  assert.equal(
    isMaxTokensUnsupportedError(
      new Error(
        "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
      ),
    ),
    true,
  );
});

test('generateTextCompatible proactively omits temperature for gpt-5 and auto-retries on custom gateway errors', async () => {
  const gpt5Calls = [];
  await generateTextCompatible(
    {
      model: {},
      spec: { provider: 'openai', model: 'gpt-5', temperature: 0.7, maxTokens: 0 },
      system: 'sys',
      prompt: 'hi',
    },
    async (opts) => {
      gpt5Calls.push(opts);
      return { text: 'ok', usage: {} };
    },
  );
  assert.equal(gpt5Calls.length, 1);
  assert.equal('temperature' in gpt5Calls[0], false);

  // Unknown custom alias that rejects temperature & max_tokens, with an attached image preserved across retries
  const customCalls = [];
  const res = await generateTextCompatible(
    {
      model: {},
      spec: { provider: 'custom', model: 'corp-next-reasoning', temperature: 0.7, maxTokens: 512 },
      system: 'sys',
      prompt: 'describe',
      images: [{ label: 'shot', dataUrl: 'data:image/png;base64,AAAA' }],
      maxOutputTokens: 512,
    },
    async (opts) => {
      customCalls.push({ ...opts });
      if ('temperature' in opts) {
        throw new Error(
          "Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.",
        );
      }
      if ('maxOutputTokens' in opts) {
        throw new Error(
          "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
        );
      }
      return { text: 'recovered', usage: {} };
    },
  );
  assert.equal(res.text, 'recovered');
  assert.equal(customCalls.length, 3);
  assert.equal(customCalls[0].temperature, 0.7);
  assert.equal('temperature' in customCalls[1], false);
  assert.equal(customCalls[1].maxOutputTokens, 512);
  assert.equal('temperature' in customCalls[2], false);
  assert.equal('maxOutputTokens' in customCalls[2], false);
  assert.ok(Array.isArray(customCalls[2].messages), 'images should be preserved when retrying param errors');
});
