import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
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
  mkdirSync(join(roomRoot, 'books'), { recursive: true });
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

const SAFE_IMPORT_EXTS = new Set([
  '.pdf',
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.json',
  '.xml',
  '.yaml',
  '.yml',
  '.epub',
  '.docx',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
]);

const SENSITIVE_PATH_PATTERN =
  /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.aws|\.gnupg|id_rsa|id_ed25519|eidolon\.sqlite3|cookies|login\s+data|web\s+data|credentials|secrets?\.json|wallet\.dat)(?:$|[\\/])/i;

export function validateSafeLocalImportPath(sourcePath: string): string {
  const cleaned = sourcePath.trim().replace(/^["']|["']$/g, '');
  if (!cleaned || !isAbsolute(cleaned)) {
    throw new Error('请提供本地文件的绝对路径（例如 C:\\Users\\...\\book.pdf）');
  }
  if (!existsSync(cleaned)) {
    throw new Error(`找不到本地文件：${cleaned}`);
  }
  const real = realpathSync(cleaned);
  if (SENSITIVE_PATH_PATTERN.test(real)) {
    throw new Error('安全策略拦截：禁止导入敏感系统/凭据文件');
  }
  const st = statSync(real);
  if (!st.isFile()) {
    throw new Error('目标路径不是普通文件');
  }
  const ext = extname(real).toLowerCase();
  if (!SAFE_IMPORT_EXTS.has(ext)) {
    throw new Error(`不支持导入该文件类型（${ext || '无后缀'}）；仅支持常见文档与图片：${[...SAFE_IMPORT_EXTS].join(' ')}`);
  }
  if (st.size > 150 * 1024 * 1024) {
    throw new Error('文件超过 150MB 上限');
  }
  return real;
}

const PDF_HELPER_PY = `
import json, os, sys

mode = sys.argv[1]
pdf_path = sys.argv[2]

def load_backend():
    try:
        import pymupdf
        return ('pymupdf', pymupdf)
    except Exception:
        pass
    try:
        import fitz
        return ('pymupdf', fitz)
    except Exception:
        pass
    try:
        import pypdf
        return ('pypdf', pypdf)
    except Exception:
        pass
    print(json.dumps({"error": "未安装 Python PDF 解析库，请在终端运行: python -m pip install pymupdf"}, ensure_ascii=False))
    sys.exit(2)

kind, mod = load_backend()

if kind == 'pymupdf':
    doc = mod.open(pdf_path)
    total = len(doc)
    if mode == 'info':
        max_level = int(sys.argv[3]) if len(sys.argv) > 3 else 2
        query = (sys.argv[4] if len(sys.argv) > 4 else '').strip().lower()
        offset = int(sys.argv[5]) if len(sys.argv) > 5 else 0
        limit = int(sys.argv[6]) if len(sys.argv) > 6 else 60
        toc = doc.get_toc() or []
        filtered = []
        for lv, title, pg in toc:
            if query:
                if query in str(title).lower():
                    filtered.append([lv, str(title).strip(), pg])
            elif lv <= max_level:
                filtered.append([lv, str(title).strip(), pg])
        meta = doc.metadata or {}
        print(json.dumps({
            "pages": total,
            "sizeBytes": os.path.getsize(pdf_path),
            "title": meta.get("title") or "",
            "author": meta.get("author") or "",
            "tocTotal": len(toc),
            "tocMatched": len(filtered),
            "toc": filtered[offset:offset+limit],
        }, ensure_ascii=False))
    elif mode == 'read':
        start_p = max(1, int(sys.argv[3]))
        end_p = min(total, max(start_p, int(sys.argv[4])))
        max_chars = int(sys.argv[5]) if len(sys.argv) > 5 else 16000
        parts = []
        used = 0
        last_read = start_p - 1
        for p in range(start_p, end_p + 1):
            txt = (doc[p - 1].get_text("text") or "").strip()
            block = f"--- 第 {p} 页 / 共 {total} 页 ---\\n{txt}"
            if used + len(block) > max_chars and parts:
                break
            parts.append(block)
            used += len(block)
            last_read = p
        print(json.dumps({
            "pages": total,
            "startPage": start_p,
            "endPage": last_read,
            "text": "\\n\\n".join(parts)[:max_chars],
        }, ensure_ascii=False))
    elif mode == 'search':
        query = sys.argv[3].strip()
        start_p = max(1, int(sys.argv[4])) if len(sys.argv) > 4 else 1
        end_p = min(total, int(sys.argv[5])) if len(sys.argv) > 5 and int(sys.argv[5]) > 0 else total
        max_hits = max(1, min(30, int(sys.argv[6]))) if len(sys.argv) > 6 else 12
        q_low = query.lower()
        hits = []
        for p in range(start_p, end_p + 1):
            txt = doc[p - 1].get_text("text") or ""
            idx = txt.lower().find(q_low)
            if idx != -1:
                lo = max(0, idx - 60)
                hi = min(len(txt), idx + len(query) + 100)
                snippet = txt[lo:hi].replace("\\r", " ").replace("\\n", " ").strip()
                hits.append({"page": p, "snippet": snippet})
                if len(hits) >= max_hits:
                    break
        print(json.dumps({"pages": total, "query": query, "hits": hits}, ensure_ascii=False))
    doc.close()
else:
    reader = mod.PdfReader(pdf_path)
    total = len(reader.pages)
    if mode == 'info':
        print(json.dumps({"pages": total, "sizeBytes": os.path.getsize(pdf_path), "title": "", "author": "", "tocTotal": 0, "tocMatched": 0, "toc": []}, ensure_ascii=False))
    elif mode == 'read':
        start_p = max(1, int(sys.argv[3]))
        end_p = min(total, max(start_p, int(sys.argv[4])))
        max_chars = int(sys.argv[5]) if len(sys.argv) > 5 else 16000
        parts = []
        used = 0
        last_read = start_p - 1
        for p in range(start_p, end_p + 1):
            txt = (reader.pages[p - 1].extract_text() or "").strip()
            block = f"--- 第 {p} 页 / 共 {total} 页 ---\\n{txt}"
            if used + len(block) > max_chars and parts:
                break
            parts.append(block)
            used += len(block)
            last_read = p
        print(json.dumps({"pages": total, "startPage": start_p, "endPage": last_read, "text": "\\n\\n".join(parts)[:max_chars]}, ensure_ascii=False))
    elif mode == 'search':
        query = sys.argv[3].strip()
        start_p = max(1, int(sys.argv[4])) if len(sys.argv) > 4 else 1
        end_p = min(total, int(sys.argv[5])) if len(sys.argv) > 5 and int(sys.argv[5]) > 0 else total
        max_hits = max(1, min(30, int(sys.argv[6]))) if len(sys.argv) > 6 else 12
        q_low = query.lower()
        hits = []
        for p in range(start_p, end_p + 1):
            txt = reader.pages[p - 1].extract_text() or ""
            idx = txt.lower().find(q_low)
            if idx != -1:
                lo = max(0, idx - 60)
                hi = min(len(txt), idx + len(query) + 100)
                hits.append({"page": p, "snippet": txt[lo:hi].replace("\\r", " ").replace("\\n", " ").strip()})
                if len(hits) >= max_hits:
                    break
        print(json.dumps({"pages": total, "query": query, "hits": hits}, ensure_ascii=False))
`;

async function runPdfHelper(roomRoot: string, args: string[], timeoutMs = 45_000): Promise<any> {
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  const raw = await new Promise<{ code: number; stdout: string; stderr: string }>((resolvePromise) => {
    const child = spawn(pyBin, ['-X', 'utf8', '-c', PDF_HELPER_PY, ...args], {
      cwd: roomRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout?.on('data', (c) => {
      if (stdout.length < 180_000) stdout += c.toString('utf8');
    });
    child.stderr?.on('data', (c) => {
      if (stderr.length < 16_000) stderr += c.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise({ code: -1, stdout: '', stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? -1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });

  if (raw.stdout) {
    try {
      const parsed = JSON.parse(raw.stdout);
      if (parsed?.error) throw new Error(parsed.error);
      return parsed;
    } catch (e) {
      if (e instanceof Error && !raw.stdout.startsWith('{')) {
        throw new Error(`PDF 解析输出异常：${raw.stdout.slice(0, 300)} ${raw.stderr.slice(0, 200)}`);
      }
      throw e;
    }
  }
  throw new Error(`PDF 解析失败 (exit=${raw.code})：${raw.stderr || '未知错误'}`);
}

export function createSandboxTools(getRoomRoot: () => string): ToolDefinition[] {
  return [
    {
      name: 'sandbox_list',
      organ: 'sandbox',
      description: '列出自己沙盒房间内的文件和文件夹（包含 books/ 书架文档、album/ 相册、stickers/ 表情包目录等）',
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
      description: '从网络 URL 下载 PDF/文档、图片/表情包或公开数据文件到你的沙盒房间（如 books/doc.pdf 或 stickers/meme.gif，上限 100MB）',
      parameters: {
        url: '必填，http:// 或 https:// 链接',
        savePath: '必填，保存相对路径（如 "books/paper.pdf"、"stickers/cat.gif" 或 "album/star.jpg"）',
      },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const url = String(args.url ?? '').trim();
        const savePath = String(args.savePath ?? '').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('url 必须以 http:// 或 https:// 开头');
        if (!savePath) throw new Error('savePath 不能为空');
        const dest = confineToRoom(root, savePath);
        mkdirSync(dirname(dest), { recursive: true });
        const res = await fetch(url, { signal: AbortSignal.timeout(45_000) });
        if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 100 * 1024 * 1024) throw new Error('文件超过 100MB 上限');
        writeFileSync(dest, buf);
        return `已下载保存到 ${savePath}（${(buf.length / 1024).toFixed(1)} KB）。`;
      },
    },
    {
      name: 'sandbox_import_local_file',
      organ: 'sandbox',
      description:
        '安全导入用户发给你的电脑本地文档/PDF/文本/图片路径到你的沙盒书架（默认保存到 books/），随后即可用 sandbox_pdf_info / sandbox_read_pdf / sandbox_read 阅读！（仅支持常见文档和图片，严禁敏感系统文件）',
      parameters: {
        sourcePath: '必填，用户提供的本地文件绝对路径（如 "C:\\Users\\...\\book.pdf"）',
        saveAs: '可选，保存到沙盒的相对路径（默认 "books/<原文件名>"）',
      },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const realSrc = validateSafeLocalImportPath(String(args.sourcePath ?? ''));
        const saveRel = String(args.saveAs ?? '').trim() || `books/${basename(realSrc)}`;
        const dest = confineToRoom(root, saveRel);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(realSrc, dest);
        const sizeKb = (statSync(dest).size / 1024).toFixed(1);
        const isPdf = extname(dest).toLowerCase() === '.pdf';
        return `已将本地文件安全导入到沙盒：${saveRel}（${sizeKb} KB）。${isPdf ? '接下来可用 sandbox_pdf_info 查看目录与总页数，用 sandbox_read_pdf 按页阅读，或用 sandbox_search_pdf 全文检索！' : '接下来可用 sandbox_read 阅读内容。'}`;
      },
    },
    {
      name: 'sandbox_pdf_info',
      organ: 'sandbox',
      description: '查看沙盒内 PDF 文档的总页数、元信息与目录大纲（支持按关键词搜索章节标题与分页浏览长目录）',
      parameters: {
        path: '必填，沙盒内 PDF 相对路径（如 "books/xxx.pdf"）',
        maxLevel: '可选，目录最大层级，默认 2（可设 1~4）',
        query: '可选，按关键词筛选目录章节标题（如 "CODA"、"序章"、"冬马"）',
        offset: '可选，目录起始条目偏移，默认 0',
        limit: '可选，每次返回目录条数，默认 60',
      },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const rel = String(args.path ?? '').trim();
        const target = confineToRoom(root, rel);
        if (!existsSync(target)) throw new Error(`找不到 PDF 文件：${rel}`);
        const maxLevel = typeof args.maxLevel === 'number' ? Math.max(1, Math.min(6, Math.round(args.maxLevel))) : 2;
        const query = String(args.query ?? '').trim();
        const offset = typeof args.offset === 'number' ? Math.max(0, Math.round(args.offset)) : 0;
        const limit = typeof args.limit === 'number' ? Math.max(5, Math.min(120, Math.round(args.limit))) : 60;
        const info = await runPdfHelper(root, ['info', target, String(maxLevel), query, String(offset), String(limit)]);
        const tocLines = (info.toc || []).map(
          ([lv, title, pg]: [number, string, number]) => `${'  '.repeat(Math.max(0, lv - 1))}- [第${pg}页] ${title}`,
        );
        return [
          `【PDF 档案：${rel}】`,
          `总页数：${info.pages} 页 | 大小：${(info.sizeBytes / (1024 * 1024)).toFixed(2)} MB${info.title ? ` | 标题：${info.title}` : ''}`,
          `目录条目：总计 ${info.tocTotal} 条，当前条件命中 ${info.tocMatched} 条（展示第 ${offset + 1}~${offset + tocLines.length} 条）：`,
          tocLines.length ? tocLines.join('\n') : '(无匹配目录项；可直接用 sandbox_read_pdf 从第 1 页翻看，或用 sandbox_search_pdf 搜索全文)',
        ].join('\n');
      },
    },
    {
      name: 'sandbox_read_pdf',
      organ: 'sandbox',
      description: '按页码范围精读沙盒内 PDF 文档的中文/英文正文（大部头书籍建议每次读 3~8 页，细细品读并记笔记！）',
      parameters: {
        path: '必填，沙盒内 PDF 相对路径（如 "books/xxx.pdf"）',
        startPage: '可选，起始页码（从 1 开始，默认 1）',
        endPage: '可选，结束页码（默认 startPage + 4，单次最多 15 页）',
        maxChars: '可选，返回字符上限，默认 14000（最高 40000）',
      },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const rel = String(args.path ?? '').trim();
        const target = confineToRoom(root, rel);
        if (!existsSync(target)) throw new Error(`找不到 PDF 文件：${rel}`);
        const startPage = typeof args.startPage === 'number' ? Math.max(1, Math.round(args.startPage)) : 1;
        const rawEnd = typeof args.endPage === 'number' ? Math.round(args.endPage) : startPage + 4;
        const endPage = Math.max(startPage, Math.min(startPage + 14, rawEnd));
        const maxChars = typeof args.maxChars === 'number' ? Math.max(1000, Math.min(40_000, Math.round(args.maxChars))) : 14_000;
        const data = await runPdfHelper(root, ['read', target, String(startPage), String(endPage), String(maxChars)]);
        return `【正在阅读 ${rel}：第 ${data.startPage}~${data.endPage} 页 / 共 ${data.pages} 页】\n\n${data.text || '(本页区间无可提取文字，可能是扫描图片页)'}`;
      },
    },
    {
      name: 'sandbox_search_pdf',
      organ: 'sandbox',
      description: '在沙盒内 PDF 全文检索关键词（如人名、章名、经典台词），快速定位所在页码与上下文片段！',
      parameters: {
        path: '必填，沙盒内 PDF 相对路径（如 "books/xxx.pdf"）',
        query: '必填，要检索的关键词',
        startPage: '可选，起始搜索页码，默认 1',
        endPage: '可选，结束搜索页码，默认全书末尾',
        maxHits: '可选，最多返回命中页数，默认 12',
      },
      async execute(args) {
        const root = ensureSandboxRoom(getRoomRoot());
        const rel = String(args.path ?? '').trim();
        const query = String(args.query ?? '').trim();
        if (!query) throw new Error('query 不能为空');
        const target = confineToRoom(root, rel);
        if (!existsSync(target)) throw new Error(`找不到 PDF 文件：${rel}`);
        const startPage = typeof args.startPage === 'number' ? Math.max(1, Math.round(args.startPage)) : 1;
        const endPage = typeof args.endPage === 'number' ? Math.max(0, Math.round(args.endPage)) : 0;
        const maxHits = typeof args.maxHits === 'number' ? Math.max(1, Math.min(30, Math.round(args.maxHits))) : 12;
        const data = await runPdfHelper(root, ['search', target, query, String(startPage), String(endPage), String(maxHits)]);
        const hits = data.hits || [];
        if (!hits.length) return `在 ${rel}（共 ${data.pages} 页）中未搜到「${query}」。`;
        return [
          `【PDF 全文检索：${rel} · 关键词「${query}」命中 ${hits.length} 页】`,
          ...hits.map((h: { page: number; snippet: string }) => `- 第 ${h.page} 页：…${h.snippet}…`),
        ].join('\n');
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
