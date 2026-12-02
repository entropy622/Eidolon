import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

export type AvatarMeta = {
  name: string;
  author: string;
  model: string;
  library?: string;
  source?: string;
  layers?: string[];
  excluded?: string[];
  parameters?: string[];
  excludedParameters?: string[];
  tracking?: { x?: string; y?: string };
  portrait?: { scale?: number; y?: number };
};
export type AvatarsMap = Record<string, AvatarMeta>;

export function readModelLocations(dataDir: string): Record<string, string> {
  const file = join(dataDir, 'model-paths.json');
  if (!existsSync(file)) return {};
  const values = JSON.parse(readFileSync(file, 'utf8'));
  if (
    !values ||
    typeof values !== 'object' ||
    Array.isArray(values) ||
    Object.values(values).some((v) => typeof v !== 'string')
  ) {
    throw new Error('model-paths.json 必须是角色 ID 到文件路径的对象');
  }
  return values;
}

function readLegacyPekoLocations(): Record<string, string> {
  const legacyHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const file = join(legacyHome, 'peko-pet/model-paths.json');
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function resolveModelFile(root: string, dataDir: string, id: string, avatars: AvatarsMap): string {
  const avatar = avatars[id];
  if (!Object.hasOwn(avatars, id)) throw new Error('未知角色：' + id);

  // 1) User override saved in Eidolon dataDir
  const custom = readModelLocations(dataDir)[id];
  if (custom && existsSync(custom)) return custom;

  // 2) Eidolon/models submodule or local folder
  const rel = avatar.library || avatar.model;
  const ownLibrary = join(root, 'models', rel);
  if (existsSync(ownLibrary)) return ownLibrary;

  // 3) Sibling PekoPet/models library (zero-copy reuse when migrating from PekoPet!)
  const siblingPeko = join(resolve(root, '..'), 'PekoPet', 'models', rel);
  if (existsSync(siblingPeko)) return siblingPeko;

  // 4) Legacy PekoPet user overrides or cache under DSH_HOME
  const legacyCustom = readLegacyPekoLocations()[id];
  if (legacyCustom && existsSync(legacyCustom)) return legacyCustom;

  const legacyHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const legacyCache = join(legacyHome, 'peko-pet/models/LLM_Live2D/public/live2D', avatar.model);
  if (existsSync(legacyCache)) return legacyCache;

  return ownLibrary;
}

export function setModelLocation(dataDir: string, id: string, input: string, avatars: AvatarsMap): Record<string, string> {
  const avatar = avatars[id];
  if (!Object.hasOwn(avatars, id)) throw new Error('角色必须选自固定目录');
  if (typeof input !== 'string') throw new Error('模型路径必须为文本');

  const locations = readModelLocations(dataDir);
  const path = input.trim();
  if (path) {
    if (!isAbsolute(path)) throw new Error('请选择模型文件的完整路径');
    const file = realpathSync(path);
    if (basename(file).toLocaleLowerCase() !== basename(avatar.model).toLocaleLowerCase()) {
      throw new Error('此角色请选择 ' + basename(avatar.model));
    }
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    const refs = settings.FileReferences;
    if (typeof refs?.Moc !== 'string' || !Array.isArray(refs.Textures) || !refs.Textures.length) {
      throw new Error('模型缺少 Moc 或纹理引用');
    }
    const files = [
      refs.Moc,
      ...refs.Textures,
      refs.Physics,
      refs.Pose,
      refs.DisplayInfo,
      ...(refs.Expressions || []).map((row: any) => row.File),
      ...Object.values(refs.Motions || {}).flatMap((rows: any) => rows.map((row: any) => row.File)),
    ].filter((value) => value !== undefined);

    for (const name of files) {
      if (typeof name !== 'string' || !name) throw new Error('模型资源引用须为非空路径');
      const resource = resolve(dirname(file), name);
      if (!existsSync(resource)) throw new Error('缺少模型资源：' + name);
      const actual = realpathSync(resource);
      const rel = relative(dirname(file), actual);
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) {
        throw new Error('模型资源必须位于模型文件所在目录内：' + name);
      }
      if (!statSync(actual).isFile()) throw new Error('模型资源须为文件：' + name);
    }
    locations[id] = file;
  } else {
    delete locations[id];
  }

  const file = join(dataDir, 'model-paths.json');
  const temporary = file + '.' + randomUUID() + '.tmp';
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(temporary, JSON.stringify(locations, null, 2) + '\n');
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return locations;
}
