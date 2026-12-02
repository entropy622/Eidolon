import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const root = resolve(import.meta.dirname, '..');
const forceBuild = process.argv.includes('--build') || !existsSync(join(root, 'build/electron/main.cjs'));

if (forceBuild) {
  const res = spawnSync(process.execPath, [join(root, 'scripts/build.mjs')], { cwd: root, stdio: 'inherit' });
  if (res.status !== 0) process.exit(res.status || 1);
}

const require = createRequire(import.meta.url);
const electronBin = require('electron');
const child = spawn(electronBin, [root, ...process.argv.slice(2).filter((a) => a !== '--build')], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, EIDOLON_ROOT: root },
});

child.on('exit', (code) => process.exit(code ?? 0));
