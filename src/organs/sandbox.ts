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
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { ToolDefinition } from './types.ts';

function confineToRoom(roomRoot: string, relPath: string): string {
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
  const diary = join(roomRoot, 'diary.md');
  if (!existsSync(diary)) {
    writeFileSync(
      diary,
      '# Eidolon 的房间与日记\n\n这里是属于你自己的沙盒空间。你可以随时在这里记笔记、写日记、保存观察摘要、编写并运行代码实验。\n',
      'utf8',
    );
  }
  return realpathSync(roomRoot);
}

function runShellInRoom(roomRoot: string, command: string, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolvePromise) => {
    const isWin = process.platform === 'win32';
    const bin = isWin ? 'powershell.exe' : '/bin/sh';
    const args = isWin ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command];

    const child = spawn(bin, args, {
      cwd: roomRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, Math.max(1000, Math.min(120_000, timeoutMs)));

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 24_000) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 12_000) stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise(`启动命令失败：${err.message}`);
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

export function createSandboxTools(getRoomRoot: () => string): ToolDefinition[] {
  return [
    {
      name: 'sandbox_list',
      organ: 'sandbox',
      description: '列出自己沙盒房间内的文件和文件夹（可传入相对路径）',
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
      description: '读取自己沙盒房间内的文本文件（日记、笔记、脚本、数据等）',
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
      description: '在自己的沙盒房间里创建、写入或追加文本文件（写日记、研究记录或脚本）',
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
      name: 'sandbox_exec',
      organ: 'sandbox',
      description: '在自己的沙盒房间目录内运行 shell / Python / Node 命令以做实验并获取真实输出',
      parameters: {
        command: '必填，要执行的命令',
        timeoutMs: '可选，超时毫秒数，默认 30000',
      },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const cmd = String(args.command ?? '').trim();
        if (!cmd) throw new Error('command 不能为空');
        const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 30_000;
        return runShellInRoom(root, cmd, timeoutMs);
      },
    },
  ];
}
