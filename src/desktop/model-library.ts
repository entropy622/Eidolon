import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { resolveModelFile, type AvatarsMap } from './model-locations.ts';

export function readAvatarRegistry(root: string): { parameters: string[]; avatars: AvatarsMap } {
  return JSON.parse(readFileSync(join(root, 'assets/avatars.json'), 'utf8'));
}

export function modelFile(root: string, dataDir: string, id: string): string {
  const { avatars } = readAvatarRegistry(root);
  const file = resolveModelFile(root, dataDir, id, avatars);
  if (!existsSync(file)) {
    throw new Error(`角色资源未安装（${id}）。请在「角色调试」中选择本机 .model3.json 文件，或将模型放在 models/ 目录。`);
  }
  return file;
}

export function confinedFile(directory: string, path: string): string {
  const file = realpathSync(resolve(directory, path));
  const root = realpathSync(directory);
  const rel = relative(root, file);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) {
    throw new Error('资源路径超出目录范围');
  }
  return file;
}

export function modelDescriptor(root: string, dataDir: string, id: string) {
  const metadata = readAvatarRegistry(root);
  const file = modelFile(root, dataDir, id);
  const base = dirname(file);
  const avatar = metadata.avatars[id];
  const expressions: Record<string, string> = {};
  const motions: Record<string, string> = {};

  function walk(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.exp3.json')) {
        const name = entry.name.slice(0, -10);
        if (!(avatar.excluded ?? []).includes(name)) {
          expressions[name] = relative(base, full).replaceAll('\\', '/');
        }
      } else if (entry.name.endsWith('.motion3.json')) {
        motions[entry.name.slice(0, -13)] = relative(base, full).replaceAll('\\', '/');
      }
    }
  }
  walk(base);

  const settings = JSON.parse(readFileSync(file, 'utf8'));
  const refs = settings.FileReferences || {};
  const jsonAssets: Record<string, string> = {};
  for (const name of new Set(
    [refs.Physics, refs.Pose, ...Object.values(expressions), ...Object.values(motions)].filter(
      (n): n is string => typeof n === 'string' && !!n,
    ),
  )) {
    jsonAssets[name] = readFileSync(confinedFile(base, name), 'utf8');
  }

  return {
    id,
    avatar,
    metadata,
    settings,
    expressions,
    motions,
    jsonAssets,
    baseUrl: 'eidolon-app://pet/model/' + encodeURIComponent(id) + '/',
  };
}
