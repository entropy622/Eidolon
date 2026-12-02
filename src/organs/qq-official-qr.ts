import { EventEmitter } from 'node:events';
import { createDecipheriv, randomBytes } from 'node:crypto';
import QRCode from 'qrcode';

export type QqQrBindPhase = 'idle' | 'starting' | 'waiting' | 'complete' | 'expired' | 'failed' | 'cancelled';

export interface QqQrBindState {
  phase: QqQrBindPhase;
  qrDataUrl?: string;
  url?: string;
  appId?: string;
  message?: string;
}

const API_BASE = 'https://q.qq.com/lite/';
const SESSION_TIMEOUT_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 12_000;
const POLL_INTERVAL_MS = 2_000;

export function decryptTencentBotSecret(key: Buffer, encryptedBase64: string): string {
  if (
    typeof encryptedBase64 !== 'string' ||
    encryptedBase64.length > 4096 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encryptedBase64)
  ) {
    throw new Error('腾讯返回的机器人凭据格式无效，请重新扫码');
  }
  const bytes = Buffer.from(encryptedBase64, 'base64');
  if (bytes.length <= 28) {
    throw new Error('腾讯返回的机器人凭据长度无效，请重新扫码');
  }
  const iv = bytes.subarray(0, 12);
  const authTag = bytes.subarray(bytes.length - 16);
  const ciphertext = bytes.subarray(12, bytes.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  let plaintext: Buffer | undefined;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const secret = plaintext.toString('utf8');
    if (!/^[\x21-\x7e]{1,256}$/.test(secret)) {
      throw new Error('解密后的 AppSecret 包含非法字符');
    }
    return secret;
  } finally {
    plaintext?.fill(0);
    bytes.fill(0);
  }
}

/**
 * Official Tencent QQ Bot QR-code one-click binding flow (q.qq.com/lite + AES-256-GCM).
 * Generates an ephemeral local 32-byte key, shows Tencent's official QR code, polls until
 * scanned, decrypts AppSecret locally, and hands credentials directly to Eidolon.
 */
export class OfficialQqQrBindManager extends EventEmitter {
  private state: QqQrBindState = { phase: 'idle' };
  private controller: AbortController | null = null;
  private key: Buffer | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;

  getState(): QqQrBindState {
    return { ...this.state };
  }

  private setState(next: QqQrBindState): void {
    this.state = next;
    this.emit('state', this.getState());
  }

  private cleanupSession(): void {
    if (this.deadlineTimer) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
    if (this.key) {
      this.key.fill(0);
      this.key = null;
    }
  }

  cancel(): QqQrBindState {
    const wasActive = this.state.phase === 'starting' || this.state.phase === 'waiting';
    this.cleanupSession();
    if (wasActive) {
      this.setState({ phase: 'cancelled', message: '已取消扫码绑定' });
    } else {
      this.setState({ phase: 'idle' });
    }
    return this.getState();
  }

  async start(onBound: (creds: { appId: string; appSecret: string }) => void | Promise<void>): Promise<QqQrBindState> {
    this.cleanupSession();
    const controller = new AbortController();
    const key = randomBytes(32);
    this.controller = controller;
    this.key = key;

    this.setState({ phase: 'starting', message: '正在向腾讯 QQ 开放平台请求扫码二维码…' });

    this.deadlineTimer = setTimeout(() => {
      if (this.controller === controller) {
        this.cleanupSession();
        this.setState({ phase: 'expired', message: '二维码已超时，请重新点击生成' });
      }
    }, SESSION_TIMEOUT_MS);

    void this.runSession(controller, key, onBound);
    return this.getState();
  }

  private async postApi(
    controller: AbortController,
    action: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    const res = await fetch(`${API_BASE}${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    });
    if (!res.ok) {
      throw new Error(`腾讯扫码服务返回 HTTP ${res.status}，请稍后重试`);
    }
    const json = (await res.json()) as { retcode?: number; data?: Record<string, unknown>; msg?: string };
    if (!json || json.retcode !== 0 || !json.data || typeof json.data !== 'object') {
      throw new Error(json?.msg || '腾讯扫码服务未能完成请求，请稍后重试');
    }
    return json.data;
  }

  private async runSession(
    controller: AbortController,
    key: Buffer,
    onBound: (creds: { appId: string; appSecret: string }) => void | Promise<void>,
  ): Promise<void> {
    try {
      const task = await this.postApi(controller, 'create_bind_task', {
        key: key.toString('base64'),
      });
      if (controller.signal.aborted) return;

      const taskId = String(task.task_id || '');
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(taskId)) {
        throw new Error('腾讯返回的扫码任务 ID 无效，请重试');
      }

      const url = `https://q.qq.com/qqbot/openclaw/connect.html?task_id=${encodeURIComponent(taskId)}&source=eidolon&_wv=2`;
      const qrDataUrl = await QRCode.toDataURL(url, {
        width: 240,
        margin: 2,
        errorCorrectionLevel: 'M',
      });
      if (controller.signal.aborted) return;

      this.setState({
        phase: 'waiting',
        qrDataUrl,
        url,
        message: '请打开手机 QQ 扫描下方二维码，一键创建或绑定你的 QQ 官方机器人',
      });

      while (!controller.signal.aborted) {
        let data: Record<string, unknown>;
        try {
          data = await this.postApi(controller, 'poll_bind_result', { task_id: taskId });
        } catch {
          if (controller.signal.aborted) return;
          await this.sleep(controller, POLL_INTERVAL_MS);
          continue;
        }
        if (controller.signal.aborted) return;

        const status = Number(data.status);
        if (status === 2) {
          const rawAppId = data.bot_appid;
          const appId =
            typeof rawAppId === 'number' && Number.isSafeInteger(rawAppId)
              ? String(rawAppId)
              : String(rawAppId || '');
          if (!/^[1-9][0-9]{0,19}$/.test(appId)) {
            throw new Error('腾讯返回的机器人 AppID 无效，请重新扫码');
          }
          const appSecret = decryptTencentBotSecret(key, String(data.bot_encrypt_secret || ''));
          this.cleanupSession();
          await onBound({ appId, appSecret });
          this.setState({
            phase: 'complete',
            appId,
            message: `扫码绑定成功（AppID: ${appId}），已自动保存并开始连接！`,
          });
          return;
        }
        if (status === 3) {
          this.cleanupSession();
          this.setState({ phase: 'expired', message: '二维码已过期，请重新获取' });
          return;
        }
        await this.sleep(controller, POLL_INTERVAL_MS);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      this.cleanupSession();
      this.setState({
        phase: 'failed',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private sleep(controller: AbortController, ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (controller.signal.aborted) return resolve();
      const t = setTimeout(() => {
        controller.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
