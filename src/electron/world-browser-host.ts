import { BrowserWindow, session } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SEMANTIC_SNAPSHOT_SCRIPT,
  type BrowserScreenshotResult,
  type BrowserSnapshot,
  type WorldBrowserDriver,
} from '../organs/world-browser.ts';

const PARTITION = 'persist:eidolon-world';

/**
 * Built-in persistent Chromium World Browser hosted inside Electron.
 * Cookies, localStorage, and social-media logins persist across restarts in
 * `userData/Partitions/eidolon-world`. Closing the window hides it without
 * losing active tabs or sessions.
 */
export class ElectronWorldBrowser implements WorldBrowserDriver {
  private win: BrowserWindow | null = null;
  private testMode: boolean;
  private onStateChange?: () => void;

  constructor(options: { testMode?: boolean; onStateChange?: () => void } = {}) {
    this.testMode = options.testMode === true;
    this.onStateChange = options.onStateChange;
  }

  private ensureWindow(show: boolean): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) {
      if (show && !this.testMode) {
        this.win.show();
        this.win.focus();
      }
      return this.win;
    }

    const ses = session.fromPartition(PARTITION);
    const cleanUa = ses.getUserAgent().replace(/\sElectron\/[^\s]+/g, '');
    ses.setUserAgent(cleanUa);

    const win = new BrowserWindow({
      width: 1180,
      height: 820,
      show: show && !this.testMode,
      title: 'Eidolon · 世界浏览器（持久化登录态）',
      backgroundColor: '#ffffff',
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    win.webContents.setUserAgent(cleanUa);
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        void win.loadURL(url);
      }
      return { action: 'deny' };
    });

    win.on('close', (e) => {
      if (this.win === win) {
        e.preventDefault();
        win.hide();
        this.onStateChange?.();
      }
    });
    win.webContents.on('did-finish-load', () => this.onStateChange?.());
    win.webContents.on('page-title-updated', () => this.onStateChange?.());

    this.win = win;
    this.onStateChange?.();
    return win;
  }

  async showWindow(url?: string): Promise<void> {
    const win = this.ensureWindow(true);
    if (url && /^https?:\/\//i.test(url)) {
      await win.loadURL(url).catch(() => {});
    } else if (!win.webContents.getURL() || win.webContents.getURL() === 'about:blank') {
      await win.loadURL('https://www.bilibili.com').catch(() => {});
    }
    this.onStateChange?.();
  }

  hideWindow(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.hide();
      this.onStateChange?.();
    }
  }

  async open(url: string, showWindow = false): Promise<BrowserSnapshot> {
    const win = this.ensureWindow(showWindow);
    await win.loadURL(url);
    await new Promise((r) => setTimeout(r, 600));
    this.onStateChange?.();
    return this.snapshot(12_000);
  }

  async snapshot(maxChars = 12_000): Promise<BrowserSnapshot> {
    const win = this.ensureWindow(false);
    const url = win.webContents.getURL();
    if (!url || url === 'about:blank') {
      return { url: 'about:blank', title: '空白页', text: '尚未打开任何网页。', elements: [] };
    }
    const res = await win.webContents.executeJavaScript(`(${SEMANTIC_SNAPSHOT_SCRIPT})(${Number(maxChars) || 12_000})`);
    return res as BrowserSnapshot;
  }

  async screenshot(saveAlbumDir?: string): Promise<BrowserScreenshotResult> {
    const win = this.ensureWindow(false);
    const url = win.webContents.getURL();
    const title = win.webContents.getTitle() || '网页截图';
    if (!url || url === 'about:blank') {
      throw new Error('当前浏览器还没打开任何网页，请先用 browser_open 或 browser_search 打开页面再截图。');
    }
    const img = await win.webContents.capturePage();
    const size = img.getSize();
    const resized = size.width > 1080 ? img.resize({ width: 1080, quality: 'good' }) : img;
    const jpeg = resized.toJPEG(84);
    const filename = `shot-${Date.now()}.jpg`;
    let imagePath = '';
    if (saveAlbumDir) {
      mkdirSync(saveAlbumDir, { recursive: true });
      writeFileSync(join(saveAlbumDir, filename), jpeg);
      imagePath = filename;
    }
    return {
      url,
      title,
      imagePath,
      imageDataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
    };
  }

  async click(refOrSelector: string): Promise<string> {
    const win = this.ensureWindow(false);
    const escaped = JSON.stringify(refOrSelector);
    const res = await win.webContents.executeJavaScript(`(() => {
      const q = ${escaped};
      const el = document.querySelector('[data-eidolon-ref="' + q.replace(/"/g, '') + '"]') || document.querySelector(q);
      if (!el) return '未找到元素: ' + q;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.click();
      return '已点击: ' + (el.innerText || el.getAttribute('aria-label') || el.tagName).toString().trim().slice(0, 60);
    })()`);
    await new Promise((r) => setTimeout(r, 700));
    this.onStateChange?.();
    return String(res);
  }

  async type(refOrSelector: string, text: string, submit = false): Promise<string> {
    const win = this.ensureWindow(false);
    const escapedRef = JSON.stringify(refOrSelector);
    const escapedText = JSON.stringify(text);
    const res = await win.webContents.executeJavaScript(`(() => {
      const q = ${escapedRef};
      const val = ${escapedText};
      const el = document.querySelector('[data-eidolon-ref="' + q.replace(/"/g, '') + '"]') || document.querySelector(q);
      if (!el) return '未找到输入元素: ' + q;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.focus();
      if ('value' in el) {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
        if (setter) setter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (el.isContentEditable) {
        el.textContent = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (${submit ? 'true' : 'false'}) {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        if (el.form) el.form.requestSubmit?.();
      }
      return '已输入文字到 ' + q;
    })()`);
    if (submit) await new Promise((r) => setTimeout(r, 800));
    this.onStateChange?.();
    return String(res);
  }

  async scroll(direction: 'down' | 'up' | 'top' | 'bottom', pixels = 800): Promise<string> {
    const win = this.ensureWindow(false);
    await win.webContents.executeJavaScript(`(() => {
      const dir = ${JSON.stringify(direction)};
      const px = ${Number(pixels) || 800};
      if (dir === 'top') window.scrollTo(0, 0);
      else if (dir === 'bottom') window.scrollTo(0, document.body.scrollHeight);
      else if (dir === 'up') window.scrollBy(0, -px);
      else window.scrollBy(0, px);
    })()`);
    await new Promise((r) => setTimeout(r, 400));
    return `已向 ${direction} 滚动页面`;
  }

  async back(): Promise<BrowserSnapshot> {
    const win = this.ensureWindow(false);
    if (win.webContents.navigationHistory.canGoBack()) {
      win.webContents.navigationHistory.goBack();
      await new Promise((r) => setTimeout(r, 700));
    }
    this.onStateChange?.();
    return this.snapshot(6000);
  }

  getState() {
    if (!this.win || this.win.isDestroyed()) {
      return { open: false, visible: false, url: '', title: '' };
    }
    return {
      open: true,
      visible: this.win.isVisible(),
      url: this.win.webContents.getURL(),
      title: this.win.webContents.getTitle(),
    };
  }

  destroy(): void {
    const w = this.win;
    this.win = null;
    if (w && !w.isDestroyed()) w.destroy();
  }
}
