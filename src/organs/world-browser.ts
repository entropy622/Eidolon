import type { ToolDefinition } from './types.ts';

export interface BrowserSnapshot {
  url: string;
  title: string;
  text: string;
  elements: Array<{ ref: string; tag: string; role: string; text: string; href?: string }>;
}

export interface BrowserScreenshotResult {
  url: string;
  title: string;
  imagePath: string;
  imageDataUrl: string;
}

export interface WorldBrowserDriver {
  open(url: string, showWindow?: boolean): Promise<BrowserSnapshot>;
  snapshot(maxChars?: number): Promise<BrowserSnapshot>;
  click(refOrSelector: string): Promise<string>;
  type(refOrSelector: string, text: string, submit?: boolean): Promise<string>;
  scroll(direction: 'down' | 'up' | 'top' | 'bottom', pixels?: number): Promise<string>;
  back(): Promise<BrowserSnapshot>;
  screenshot?(saveAlbumDir?: string): Promise<BrowserScreenshotResult>;
  getState(): { open: boolean; visible: boolean; url: string; title: string };
}

/**
 * In-page semantic DOM snapshot script (inspired by Playwright MCP / Browser-Use):
 * Assigns stable `data-eidolon-ref="e1"` markers to visible interactive elements
 * and extracts clean readable page text rather than noisy raw HTML.
 */
export const SEMANTIC_SNAPSHOT_SCRIPT = `(maxChars = 6000) => {
  const interactiveSel = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [contenteditable="true"]';
  const nodes = Array.from(document.querySelectorAll(interactiveSel));
  const elements = [];
  let idx = 0;
  for (const el of nodes) {
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    idx++;
    const ref = 'e' + idx;
    el.setAttribute('data-eidolon-ref', ref);
    const label = (
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      el.innerText ||
      el.value ||
      ''
    ).replace(/\\s+/g, ' ').trim().slice(0, 80);
    if (!label && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') continue;
    const item = {
      ref,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || el.tagName.toLowerCase(),
      text: label || ('<' + el.tagName.toLowerCase() + '>'),
    };
    if (el.tagName === 'A' && el.href) item.href = String(el.href).slice(0, 140);
    elements.push(item);
    if (elements.length >= 60) break;
  }
  const rawText = (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
  return {
    url: location.href,
    title: document.title || '',
    text: rawText.slice(0, maxChars),
    elements,
  };
}`;

export function formatSnapshotForModel(snap: BrowserSnapshot): string {
  const elLines = snap.elements
    .slice(0, 80)
    .map((e) => `[${e.ref}] <${e.tag}> ${e.text}${e.href ? ` (${e.href})` : ''}`)
    .join('\n');
  return [
    `URL: ${snap.url}`,
    `Title: ${snap.title}`,
    '',
    '--- 页面正文摘要 ---',
    snap.text || '(空白页)',
    '',
    '--- 可交互元素 (可用 browser_click / browser_type 传入 ref) ---',
    elLines || '(无可交互元素)',
  ].join('\n');
}

const SEARCH_ENGINES: Record<string, (q: string) => string> = {
  bing: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
  baidu: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}`,
  bilibili: (q) => `https://search.bilibili.com/all?keyword=${encodeURIComponent(q)}`,
  github: (q) => `https://github.com/search?q=${encodeURIComponent(q)}`,
  arxiv: (q) => `https://arxiv.org/search/?query=${encodeURIComponent(q)}&searchtype=all`,
  zhihu: (q) => `https://www.zhihu.com/search?type=content&q=${encodeURIComponent(q)}`,
};

export function createWorldBrowserTools(
  driver: WorldBrowserDriver,
  options?: { resolveAlbumDir?: () => string; isReadOnly?: () => boolean },
): ToolDefinition[] {
  const assertWritable = (toolName: string) => {
    if (options?.isReadOnly?.()) {
      throw new Error(
        `内置浏览器当前处于「只读模式」，禁止调用 ${toolName} 进行点击互动、评论或发帖（只能打开、搜索、阅读、翻页与截图；可在「世界 → 内置浏览器」中调整）`,
      );
    }
  };
  const tools: ToolDefinition[] = [
    {
      name: 'browser_open',
      organ: 'browser',
      description: '在持久化内置世界浏览器中打开网页（自动保留用户已登录的社交媒体/网站 Cookie），并返回页面语义快照',
      parameters: { url: '必填，完整 URL（如 https://www.bilibili.com 或 https://apod.nasa.gov/apod/astropix.html）' },
      async execute(args) {
        const url = String(args.url ?? '').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('url 必须以 http:// 或 https:// 开头');
        const snap = await driver.open(url, false);
        return formatSnapshotForModel(snap);
      },
    },
    {
      name: 'browser_search',
      organ: 'browser',
      description: '一步直达搜索：直接用指定搜索引擎搜索关键词并返回结果页快照，无需手动找搜索框！',
      parameters: {
        query: '必填，想搜索的关键词',
        engine: '可选："bing"（默认）| "bilibili" | "github" | "arxiv" | "zhihu" | "baidu"',
      },
      async execute(args) {
        const query = String(args.query ?? '').trim();
        if (!query) throw new Error('query 不能为空');
        const engineKey = String(args.engine ?? 'bing').trim().toLowerCase();
        const builder = SEARCH_ENGINES[engineKey] ?? SEARCH_ENGINES.bing;
        const snap = await driver.open(builder(query), false);
        return formatSnapshotForModel(snap);
      },
    },
    {
      name: 'browser_snapshot',
      organ: 'browser',
      description: '读取内置世界浏览器当前页面的正文内容与可点击元素 ref 列表',
      parameters: { maxChars: '可选，最大正文字符数，默认 16000' },
      async execute(args) {
        const maxChars = typeof args.maxChars === 'number' ? Math.max(500, Math.min(120_000, args.maxChars)) : 16_000;
        const snap = await driver.snapshot(maxChars);
        return formatSnapshotForModel(snap);
      },
    },
    {
      name: 'browser_click',
      organ: 'browser',
      description: '点击内置世界浏览器中的指定元素（传入 snapshot 返回的 ref 如 "e12"，或 CSS 选择器）',
      parameters: { ref: '必填，元素 ref（如 "e12"）或 CSS 选择器' },
      async execute(args) {
        assertWritable('browser_click');
        const ref = String(args.ref ?? '').trim();
        if (!ref) throw new Error('ref 不能为空');
        const res = await driver.click(ref);
        const snap = await driver.snapshot(12_000);
        return `${res}\n\n${formatSnapshotForModel(snap)}`;
      },
    },
    {
      name: 'browser_type',
      organ: 'browser',
      description: '在内置世界浏览器输入框中键入文字（如搜索框、发帖框），可选是否回车提交',
      parameters: {
        ref: '必填，输入框 ref 或 CSS 选择器',
        text: '必填，要输入的文字',
        submit: '可选布尔值，true 表示输入后按 Enter 提交',
      },
      async execute(args) {
        assertWritable('browser_type');
        const ref = String(args.ref ?? '').trim();
        const text = String(args.text ?? '');
        if (!ref) throw new Error('ref 不能为空');
        return driver.type(ref, text, args.submit === true);
      },
    },
    {
      name: 'browser_scroll',
      organ: 'browser',
      description: '滚动内置世界浏览器页面以浏览更多信息流内容，并返回新的页面快照',
      parameters: {
        direction: '必填："down" | "up" | "top" | "bottom"',
        pixels: '可选，滚动像素数，默认 800',
      },
      async execute(args) {
        const dir = String(args.direction ?? 'down');
        const validDir = dir === 'up' || dir === 'top' || dir === 'bottom' ? dir : 'down';
        const px = typeof args.pixels === 'number' ? args.pixels : 800;
        const res = await driver.scroll(validDir, px);
        const snap = await driver.snapshot(12_000);
        return `${res}\n\n${formatSnapshotForModel(snap)}`;
      },
    },
    {
      name: 'browser_back',
      organ: 'browser',
      description: '在内置世界浏览器中返回上一页',
      parameters: {},
      async execute() {
        const snap = await driver.back();
        return formatSnapshotForModel(snap);
      },
    },
  ];

  if (driver.screenshot) {
    tools.push({
      name: 'browser_screenshot',
      organ: 'browser',
      description: '拍下内置世界浏览器当前画面的高清截图（如星空照片、视频封面、插画），保存到你的相册并直接传给你看；返回的 imagePath 可以贴进 diary_write 当日记配图！',
      parameters: {},
      async execute() {
        const shot = await driver.screenshot!(options?.resolveAlbumDir?.());
        return {
          text: `已拍下页面截图！\n标题: ${shot.title}\n网址: ${shot.url}\n相册路径 (可用于 diary_write 的 image_path): ${shot.imagePath}`,
          imageDataUrl: shot.imageDataUrl,
          imagePath: shot.imagePath,
        };
      },
    });
  }

  return tools;
}
