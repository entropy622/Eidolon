import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EidolonLedger } from '../src/core/ledger.ts';
import { exportEidolonBackup, restoreEidolonBackup } from '../src/core/backup.ts';

test('exportEidolonBackup and restoreEidolonBackup preserve diaries, memories, and sandbox while stripping secrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eidolon-backup-'));
  try {
    const dbA = join(dir, 'a.sqlite3');
    const sandboxA = join(dir, 'sandbox-a');
    mkdirSync(join(sandboxA, 'album'), { recursive: true });
    writeFileSync(join(sandboxA, 'diary.md'), '# My Diary\nHello world', 'utf8');
    writeFileSync(join(sandboxA, 'album', 'shot-1.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const ledgerA = new EidolonLedger(dbA);
    ledgerA.updateSettings({ apiKey: 'sk-super-secret-value', qqAccessToken: 'qq-secret-123' });
    ledgerA.addDiaryEntry({ branchId: 'main', tickSeq: 1, title: '星空', content: '阿贝尔35', imagePath: 'shot-1.jpg' });
    ledgerA.addWish({ branchId: 'main', tickSeq: 1, title: '想要音乐盒' });
    ledgerA.close();

    const packPath = join(dir, 'backup.eidolon.gz');
    const manifest = exportEidolonBackup({
      sourceDbPath: dbA,
      sandboxRoot: sandboxA,
      outputFilePath: packPath,
      stripSecrets: true,
    });
    assert.equal(manifest.secretsStripped, true);
    assert.equal(manifest.stats.diaries, 1);
    assert.equal(manifest.stats.wishes, 1);
    assert.equal(manifest.stats.sandboxFiles, 2);

    // Restore into a new machine directory with its own existing API key
    const dbB = join(dir, 'b.sqlite3');
    const sandboxB = join(dir, 'sandbox-b');
    const existingB = new EidolonLedger(dbB);
    existingB.updateSettings({ apiKey: 'sk-machine-b-key' });
    existingB.close();

    const restored = restoreEidolonBackup({
      backupFilePath: packPath,
      targetDbPath: dbB,
      sandboxRoot: sandboxB,
      preserveCurrentSecrets: true,
    });
    assert.ok(existsSync(restored.safetyCopyPath));

    const ledgerB = new EidolonLedger(dbB);
    assert.equal(ledgerB.getSettings().apiKey, 'sk-machine-b-key');
    assert.equal(ledgerB.getSettings().qqAccessToken, '');
    assert.equal(ledgerB.listDiaryEntries('main').length, 1);
    assert.equal(ledgerB.listDiaryEntries('main')[0].title, '星空');
    assert.equal(ledgerB.listWishes('main').length, 1);
    ledgerB.close();

    assert.equal(readFileSync(join(sandboxB, 'diary.md'), 'utf8'), '# My Diary\nHello world');
    assert.ok(existsSync(join(sandboxB, 'album', 'shot-1.jpg')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
