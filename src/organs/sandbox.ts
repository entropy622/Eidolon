import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { ToolDefinition } from './types.ts';

export function confineToRoom(roomRoot: string, relPath: string): string {
  mkdirSync(roomRoot, { recursive: true });
  const rootReal = realpathSync(roomRoot);
  const cleaned = (relPath || '.').trim() || '.';
  const target = resolve(rootReal, cleaned);
  const rel = relative(rootReal, target);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) {
    throw new Error(`路径越出沙盒房间边界：${relPath}`);
  }
  return target;
}

export function ensureSandboxRoom(roomRoot: string): string {
  mkdirSync(roomRoot, { recursive: true });
  mkdirSync(join(roomRoot, 'album'), { recursive: true });
  mkdirSync(join(roomRoot, 'stickers'), { recursive: true });
  const diary = join(roomRoot, 'diary.md');
  if (!existsSync(diary)) {
    writeFileSync(
      diary,
      '# Eidolon 的房间与日记\n\n这里是属于你自己的沙盒空间。你可以随时在这里记笔记、写日记、画图做表情包、保存观察摘要、编写并运行 Python / Node 代码实验。\n',
      'utf8',
    );
  }
  return realpathSync(roomRoot);
}

function runProcessInRoom(
  roomRoot: string,
  bin: string,
  args: string[],
  timeoutMs = 60_000,
  extraEnv?: Record<string, string>,
): Promise<string> {
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, {
      cwd: roomRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...(extraEnv ?? {}) },
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, Math.max(1000, Math.min(180_000, timeoutMs)));

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 48_000) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 24_000) stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise(`启动进程失败（${bin}）：${err.message}`);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const parts = [
        `exitCode: ${code ?? -1}${timedOut ? ' (timeout)' : ''}`,
        stdout.trim() ? `stdout:\n${stdout.trim()}` : '',
        stderr.trim() ? `stderr:\n${stderr.trim()}` : '',
      ].filter(Boolean);
      resolvePromise(parts.join('\n\n'));
    });
  });
}

function runShellInRoom(roomRoot: string, command: string, timeoutMs = 45_000): Promise<string> {
  const isWin = process.platform === 'win32';
  const bin = isWin ? 'powershell.exe' : '/bin/sh';
  const args = isWin ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command];
  return runProcessInRoom(roomRoot, bin, args, timeoutMs);
}

function imageMimeOf(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

export function createSandboxTools(getRoomRoot: () => string): ToolDefinition[] {
  return [
    {
      name: 'sandbox_list',
      organ: 'sandbox',
      description: '列出自己沙盒房间内的文件和文件夹（包含 album/ 相册、stickers/ 表情包目录等）',
      parameters: { path: '可选，相对路径，默认 "."' },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const target = confineToRoom(root, String(args.path ?? '.'));
        if (!existsSync(target)) return `目录不存在：${args.path}`;
        const entries = readdirSync(target, { withFileTypes: true }).map((e) => {
          const full = join(target, e.name);
          const sz = e.isFile() ? statSync(full).size : 0;
          return `${e.isDirectory() ? '[DIR]' : '[FILE]'} ${e.name}${e.isFile() ? ` (${sz} B)` : ''}`;
        });
        return entries.length ? entries.join('\n') : '(空目录)';
      },
    },
    {
      name: 'sandbox_read',
      organ: 'sandbox',
      description: '读取自己沙盒房间内的文本文件（笔记、脚本、数据、diary.md 等）',
      parameters: { path: '必填，相对路径，如 "diary.md"' },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const target = confineToRoom(root, String(args.path ?? ''));
        if (!existsSync(target)) return `文件不存在：${args.path}`;
        const content = readFileSync(target, 'utf8');
        return content.length > 120_000 ? content.slice(0, 120_000) + '\n...(已截断，超出 12 万字保护阈值)' : content;
      },
    },
    {
      name: 'sandbox_write',
      organ: 'sandbox',
      description: '在自己的沙盒房间里创建、写入或追加文本文件（写代码、研究记录或笔记；写日记建议优先用 diary_write）',
      parameters: {
        path: '必填，相对路径',
        content: '必填，文本内容',
        append: '可选布尔值，true 表示追加到文件末尾',
      },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const target = confineToRoom(root, String(args.path ?? ''));
        const content = String(args.content ?? '');
        mkdirSync(dirname(target), { recursive: true });
        if (args.append === true) {
          appendFileSync(target, content, 'utf8');
          return `已追加 ${content.length} 字符到 ${args.path}`;
        }
        writeFileSync(target, content, 'utf8');
        return `已写入 ${content.length} 字符到 ${args.path}`;
      },
    },
    {
      name: 'sandbox_delete',
      organ: 'sandbox',
      description: '删除自己沙盒房间内的指定文件',
      parameters: { path: '必填，相对路径' },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const target = confineToRoom(root, String(args.path ?? ''));
        if (!existsSync(target)) return `文件不存在：${args.path}`;
        unlinkSync(target);
        return `已删除 ${args.path}`;
      },
    },
    {
      name: 'sandbox_python',
      organ: 'sandbox',
      description:
        '在你的沙盒房间内直接运行一段本地 Python 3 代码（已预装 PIL/Pillow、numpy、requests，UTF-8 无转义烦恼！你可以用它做计算、分析数据、画像素画或自制表情包保存到 stickers/ 再发到 QQ，也可指定 previewImage 顺便预览自己画好的图！）',
      parameters: {
        code: '必填，完整的 Python 代码字符串',
        saveAs: '可选，脚本保存路径（如 "scripts/draw_meme.py"，默认写入临时脚本运行）',
        previewImage: '可选，脚本生成的图片相对路径（如 "stickers/fish.png"），传入后会把画好的图传给你亲眼验收！',
        timeoutMs: '可选，超时毫秒数，默认 60000（最长 180000）',
      },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const code = String(args.code ?? '');
        if (!code.trim()) throw new Error('code 不能为空');
        const saveAs = String(args.saveAs ?? '').trim();
        const isTemp = !saveAs;
        const scriptRel = saveAs || `.tmp_run_${Date.now()}.py`;
        const scriptPath = confineToRoom(root, scriptRel);
        mkdirSync(dirname(scriptPath), { recursive: true });
        writeFileSync(scriptPath, code, 'utf8');

        const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 60_000;
        const pyBin = process.platform === 'win32' ? 'python' : 'python3';
        let output: string;
        try {
          output = await runProcessInRoom(root, pyBin, ['-X', 'utf8', scriptPath], timeoutMs);
        } finally {
          if (isTemp) {
            try {
              unlinkSync(scriptPath);
            } catch {
              // ignore cleanup error
            }
          }
        }

        const previewRel = String(args.previewImage ?? '').trim();
        if (previewRel) {
          try {
            const imgPath = confineToRoom(root, previewRel);
            if (existsSync(imgPath) && statSync(imgPath).size <= 8 * 1024 * 1024) {
              const bytes = readFileSync(imgPath);
              return {
                text: `${output}\n\n[已加载生成图片预览: ${previewRel} (${bytes.length} B)]`,
                imageDataUrl: `data:${imageMimeOf(imgPath)};base64,${bytes.toString('base64')}`,
                imagePath: previewRel,
              };
            }
          } catch {
            // ignore preview error
          }
        }
        return output;
      },
    },
    {
      name: 'sandbox_download_file',
      organ: 'sandbox',
      description: '从网络 URL 下载图片/表情包或公开数据文件到你的沙盒房间（如保存到 stickers/meme.gif，随后可用 qq_send_image 发到 QQ！）',
      parameters: {
        url: '必填，http:// 或 https:// 链接',
        savePath: '必填，保存相对路径（如 "stickers/cat.gif" 或 "album/star.jpg"）',
      },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const url = String(args.url ?? '').trim();
        const savePath = String(args.savePath ?? '').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('url 必须以 http:// 或 https:// 开头');
        if (!savePath) throw new Error('savePath 不能为空');
        const dest = confineToRoom(root, savePath);
        mkdirSync(dirname(dest), { recursive: true });
        const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 15 * 1024 * 1024) throw new Error('文件超过 15MB 上限');
        writeFileSync(dest, buf);
        return `已下载保存到 ${savePath}（${buf.length} 字节）。`;
      },
    },
    {
      name: 'sandbox_exec',
      organ: 'sandbox',
      description: '在自己的沙盒房间目录内运行 shell / Python / Node 命令以做实验并获取真实输出',
      parameters: {
        command: '必填，要执行的命令',
        timeoutMs: '可选，超时毫秒数，默认 45000',
      },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const cmd = String(args.command ?? '').trim();
        if (!cmd) throw new Error('command 不能为空');
        const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 45_000;
        return runShellInRoom(root, cmd, timeoutMs);
      },
    },
  ];
}
