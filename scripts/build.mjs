import { build } from 'esbuild';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
for (const folder of ['electron', 'app', 'pet']) {
  mkdirSync(join(root, 'build', folder), { recursive: true });
}

await Promise.all([
  build({
    absWorkingDir: root,
    entryPoints: ['src/electron/main.ts'],
    outfile: 'build/electron/main.cjs',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    target: 'node24',
    sourcemap: true,
  }),
  build({
    absWorkingDir: root,
    entryPoints: ['src/renderer/app/main.tsx'],
    outfile: 'build/app/app.js',
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'chrome146',
    sourcemap: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  }),
  build({
    absWorkingDir: root,
    entryPoints: ['src/renderer/pet/pet.ts'],
    outfile: 'build/pet/pet.js',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'chrome146',
    sourcemap: true,
    legalComments: 'linked',
  }),
]);

copyFileSync(join(root, 'src/electron/preload.cjs'), join(root, 'build/electron/preload.cjs'));
copyFileSync(join(root, 'src/renderer/app/index.html'), join(root, 'build/app/index.html'));
copyFileSync(join(root, 'src/renderer/app/styles.css'), join(root, 'build/app/styles.css'));
copyFileSync(join(root, 'src/renderer/pet/index.html'), join(root, 'build/pet/index.html'));
writeFileSync(join(root, 'build/.stamp'), new Date().toISOString());

console.log('Built Eidolon Electron host, React Soft UI observatory, and Cubism Web Live2D renderer');
