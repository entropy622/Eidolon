import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

export interface BackupManifest {
  format: 'eidolon-backup-v1';
  exportedAt: string;
  secretsStripped: boolean;
  stats: {
    transitions: number;
    messages: number;
    memories: number;
    diaries: number;
    wishes: number;
    bookmarks: number;
    sandboxFiles: number;
  };
  sqliteSha256: string;
}

interface BackupPayload {
  manifest: BackupManifest;
  sqliteBase64: string;
  sandboxFiles: Array<{ relPath: string; base64: string }>;
}

const MAX_SANDBOX_FILE_BYTES = 15 * 1024 * 1024;
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv']);

function collectSandboxFiles(rootDir: string, curDir = rootDir, out: Array<{ relPath: string; base64: string }> = []) {
  if (!existsSync(curDir)) return out;
  for (const entry of readdirSync(curDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(curDir, entry.name);
    if (entry.isDirectory()) {
      collectSandboxFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      const st = statSync(full);
      if (st.size > MAX_SANDBOX_FILE_BYTES) continue;
      const relPath = relative(rootDir, full).replace(/\\/g, '/');
      out.push({ relPath, base64: readFileSync(full).toString('base64') });
    }
  }
  return out;
}

function safeTableCount(db: DatabaseSync, table: string): number {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  } catch {
    return 0;
  }
}

/**
 * Exports a consistent, portable, gzip-compressed backup archive containing:
 * - Clean SQLite snapshot (via VACUUM INTO, optionally stripping API keys & QQ secrets)
 * - Complete sandbox room (diary.md, album screenshots, notes, scripts)
 */
export function exportEidolonBackup(params: {
  sourceDbPath: string;
  sandboxRoot: string;
  outputFilePath: string;
  stripSecrets?: boolean;
}): BackupManifest {
  const { sourceDbPath, sandboxRoot, outputFilePath, stripSecrets = true } = params;
  if (!existsSync(sourceDbPath)) {
    throw new Error(`找不到数据库文件：${sourceDbPath}`);
  }

  mkdirSync(dirname(outputFilePath), { recursive: true });
  const tempDbPath = `${outputFilePath}.tmp-${Date.now()}.sqlite3`;

  try {
    // Use SQLite VACUUM INTO for a 100% consistent live snapshot without locking out WAL readers
    const srcDb = new DatabaseSync(sourceDbPath);
    try {
      const escaped = tempDbPath.replace(/'/g, "''");
      srcDb.exec(`VACUUM INTO '${escaped}'`);
    } finally {
      srcDb.close();
    }

    const snapDb = new DatabaseSync(tempDbPath);
    let stats: BackupManifest['stats'];
    try {
      if (stripSecrets) {
        const row = snapDb.prepare('SELECT value FROM settings WHERE id = 1').get() as { value?: string } | undefined;
        if (row?.value) {
          const parsed = JSON.parse(row.value) as Record<string, unknown>;
          parsed.apiKey = '';
          parsed.qqAccessToken = '';
          parsed.qqBotAppSecret = '';
          snapDb.prepare('UPDATE settings SET value = ? WHERE id = 1').run(JSON.stringify(parsed));
        }
      }
      stats = {
        transitions: safeTableCount(snapDb, 'transitions'),
        messages: safeTableCount(snapDb, 'chat_messages'),
        memories: safeTableCount(snapDb, 'memories'),
        diaries: safeTableCount(snapDb, 'diary_entries'),
        wishes: safeTableCount(snapDb, 'wishlist_items'),
        bookmarks: safeTableCount(snapDb, 'bookmarks'),
        sandboxFiles: 0,
      };
    } finally {
      snapDb.close();
    }

    const sqliteBytes = readFileSync(tempDbPath);
    const sandboxFiles = collectSandboxFiles(sandboxRoot);
    stats.sandboxFiles = sandboxFiles.length;

    const manifest: BackupManifest = {
      format: 'eidolon-backup-v1',
      exportedAt: new Date().toISOString(),
      secretsStripped: stripSecrets,
      stats,
      sqliteSha256: createHash('sha256').update(sqliteBytes).digest('hex'),
    };

    const payload: BackupPayload = {
      manifest,
      sqliteBase64: sqliteBytes.toString('base64'),
      sandboxFiles,
    };

    const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
    writeFileSync(outputFilePath, gz);
    return manifest;
  } finally {
    rmSync(tempDbPath, { force: true });
    rmSync(`${tempDbPath}-wal`, { force: true });
    rmSync(`${tempDbPath}-shm`, { force: true });
  }
}

/**
 * Verifies integrity and restores a `.eidolon.gz` backup pack cleanly into target paths,
 * preserving existing API keys / QQ secrets when the backup had secrets stripped.
 */
export function restoreEidolonBackup(params: {
  backupFilePath: string;
  targetDbPath: string;
  sandboxRoot: string;
  preserveCurrentSecrets?: boolean;
}): { manifest: BackupManifest; safetyCopyPath: string } {
  const { backupFilePath, targetDbPath, sandboxRoot, preserveCurrentSecrets = true } = params;
  if (!existsSync(backupFilePath)) {
    throw new Error(`找不到备份文件：${backupFilePath}`);
  }

  const rawJson = gunzipSync(readFileSync(backupFilePath)).toString('utf8');
  const payload = JSON.parse(rawJson) as BackupPayload;
  if (!payload?.manifest || payload.manifest.format !== 'eidolon-backup-v1' || !payload.sqliteBase64) {
    throw new Error('无效的 Eidolon 备份包格式');
  }

  const sqliteBytes = Buffer.from(payload.sqliteBase64, 'base64');
  const actualHash = createHash('sha256').update(sqliteBytes).digest('hex');
  if (actualHash !== payload.manifest.sqliteSha256) {
    throw new Error('备份包校验失败（SHA-256 不匹配，文件可能已损坏）');
  }

  // Optionally capture current secrets before replacing DB
  let preservedSecrets: { apiKey?: string; qqAccessToken?: string; qqBotAppSecret?: string } | null = null;
  let safetyCopyPath = '';
  if (existsSync(targetDbPath)) {
    if (preserveCurrentSecrets && payload.manifest.secretsStripped) {
      try {
        const cur = new DatabaseSync(targetDbPath, { readOnly: true });
        try {
          const row = cur.prepare('SELECT value FROM settings WHERE id = 1').get() as { value?: string } | undefined;
          if (row?.value) {
            const s = JSON.parse(row.value) as Record<string, unknown>;
            preservedSecrets = {
              apiKey: typeof s.apiKey === 'string' ? s.apiKey : undefined,
              qqAccessToken: typeof s.qqAccessToken === 'string' ? s.qqAccessToken : undefined,
              qqBotAppSecret: typeof s.qqBotAppSecret === 'string' ? s.qqBotAppSecret : undefined,
            };
          }
        } finally {
          cur.close();
        }
      } catch {
        // ignore if current db unreadable
      }
    }
    safetyCopyPath = `${targetDbPath}.before-restore-${Date.now()}.bak`;
    copyFileSync(targetDbPath, safetyCopyPath);
    rmSync(`${targetDbPath}-wal`, { force: true });
    rmSync(`${targetDbPath}-shm`, { force: true });
  }

  mkdirSync(dirname(targetDbPath), { recursive: true });
  writeFileSync(targetDbPath, sqliteBytes);

  if (preservedSecrets) {
    const restored = new DatabaseSync(targetDbPath);
    try {
      const row = restored.prepare('SELECT value FROM settings WHERE id = 1').get() as { value?: string } | undefined;
      if (row?.value) {
        const s = JSON.parse(row.value) as Record<string, unknown>;
        if (!s.apiKey && preservedSecrets.apiKey) s.apiKey = preservedSecrets.apiKey;
        if (!s.qqAccessToken && preservedSecrets.qqAccessToken) s.qqAccessToken = preservedSecrets.qqAccessToken;
        if (!s.qqBotAppSecret && preservedSecrets.qqBotAppSecret) s.qqBotAppSecret = preservedSecrets.qqBotAppSecret;
        restored.prepare('UPDATE settings SET value = ? WHERE id = 1').run(JSON.stringify(s));
      }
    } finally {
      restored.close();
    }
  }

  const resolvedSandbox = resolve(sandboxRoot);
  mkdirSync(resolvedSandbox, { recursive: true });
  for (const f of payload.sandboxFiles ?? []) {
    const cleanRel = String(f.relPath || '').replace(/^[/\\]+/, '');
    if (!cleanRel || cleanRel.includes('..')) continue;
    const dest = resolve(resolvedSandbox, cleanRel);
    if (!dest.startsWith(resolvedSandbox)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, Buffer.from(f.base64, 'base64'));
  }

  return { manifest: payload.manifest, safetyCopyPath };
}
