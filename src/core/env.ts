import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROVIDER_LIST } from './providers.ts';

export function parseEnvFile(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(' #');
      if (hash !== -1) value = value.slice(0, hash).trim();
    }
    if (value) result[key] = value;
  }
  return result;
}

export function envFilePathOf(dataDir: string): string {
  return join(dataDir, '.env');
}

export function loadEidolonEnv(dataDir: string, options?: { override?: boolean }): string[] {
  const filePath = envFilePathOf(dataDir);
  if (!existsSync(filePath)) return [];
  const parsed = parseEnvFile(readFileSync(filePath, 'utf8'));
  const loaded: string[] = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (options?.override || !process.env[k]) {
      process.env[k] = v;
      loaded.push(k);
    }
  }
  return loaded;
}

export function ensureEnvTemplate(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true });
  const filePath = envFilePathOf(dataDir);
  if (!existsSync(filePath)) {
    const lines = [
      '# Eidolon API Keys (.env)',
      '# 把你要用的平台前面那行的 # 去掉，填上你的 API Key 后保存即可。',
      '# 填完后在 Eidolon「设置」里选对应平台，API Key 输入框留空也能自动读取！',
      '# 注意：本文件只保存在你的本机用户目录，不会被提交到 Git 仓库。',
      '',
    ];
    const seen = new Set<string>();
    for (const p of PROVIDER_LIST) {
      if (!p.envKey || seen.has(p.envKey)) continue;
      seen.add(p.envKey);
      lines.push(`# ${p.label} (${p.keyHint})`);
      lines.push(`# ${p.envKey}=`);
      lines.push('');
    }
    writeFileSync(filePath, lines.join('\n'), 'utf8');
  }
  return filePath;
}

/**
 * Returns ONLY boolean presence flags for known provider env keys (never exposes secret values).
 */
export function listDetectedEnvKeys(): Record<string, boolean> {
  const detected: Record<string, boolean> = {};
  for (const p of PROVIDER_LIST) {
    if (!p.envKey) continue;
    detected[p.envKey] = Boolean(process.env[p.envKey]?.trim());
  }
  return detected;
}
