import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import type { ToolDefinition } from './types.ts';
import { confineToRoom, ensureSandboxRoom } from './sandbox.ts';

export const QQ_FACE_MAP: Record<string, number> = {
  微笑: 14,
  撇嘴: 1,
  色: 2,
  发呆: 3,
  得意: 4,
  流泪: 5,
  害羞: 6,
  闭嘴: 7,
  睡: 8,
  大哭: 9,
  尴尬: 10,
  发怒: 11,
  调皮: 12,
  呲牙: 13,
  惊讶: 0,
  偷笑: 20,
  可爱: 21,
  傲慢: 23,
  困: 25,
  惊恐: 26,
  流汗: 27,
  憨笑: 28,
  奋斗: 30,
  疑问: 32,
  嘘: 33,
  晕: 34,
  敲打: 38,
  再见: 39,
  鼓掌: 99,
  坏笑: 101,
  委屈: 106,
  阴险: 108,
  亲亲: 109,
  可怜: 111,
  爱心: 66,
  赞: 76,
  握手: 78,
  胜利: 79,
  抱拳: 118,
  ok: 124,
  滑稽: 178,
  笑哭: 182,
  斜眼笑: 178,
  捂脸: 264,
  狗头: 277,
  吃瓜: 271,
  加油: 272,
  打call: 311,
  思考: 297,
  托腮: 298,
  摸鱼: 285,
  裂开: 265,
  敬礼: 299,
};

export interface QqMessageItem {
  id: string;
  messageType: 'private' | 'group';
  userId: string;
  groupId?: string;
  groupName?: string;
  senderName: string;
  text: string;
  imageUrls?: string[];
  mentionsSelf?: boolean;
  timeMs: number;
  fromSelf?: boolean;
}

function detectImageMime(buf: Buffer): string | null {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Fetches up to `maxImages` incoming QQ image URLs and encodes them as compact data URLs
 * so Eidolon can directly see QQ photos/memes via multimodal vision without detouring through a browser.
 */
export async function fetchQqImagesAsDataUrls(
  urls: string[],
  maxImages = 2,
  fetcher: typeof fetch = fetch,
): Promise<Array<{ label: string; dataUrl: string }>> {
  const unique = [...new Set(urls.map((u) => u.trim()).filter((u) => /^https?:\/\//i.test(u)))].slice(-maxImages);
  const out: Array<{ label: string; dataUrl: string }> = [];
  for (let i = 0; i < unique.length; i++) {
    const url = unique[i];
    try {
      const res = await fetcher(url, { signal: AbortSignal.timeout(6_000) });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 32 || buf.length > 5 * 1024 * 1024) continue;
      const mime = detectImageMime(buf);
      if (!mime) continue;
      out.push({
        label: `qq_image_${i + 1}`,
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
      });
    } catch {
      // Never block QQ message handling if an image host times out or rejects
    }
  }
  return out;
}

export interface QqChannelBatch {
  channelKey: string;
  channelType: 'group' | 'private';
  targetId: string;
  channelName: string;
  channelLabel: string;
  items: QqMessageItem[];
  mentionsSelf: boolean;
}

export function getQqChannelKey(item: Pick<QqMessageItem, 'messageType' | 'groupId' | 'userId'>): string {
  return item.messageType === 'group' && item.groupId ? `group:${item.groupId}` : `private:${item.userId}`;
}

/**
 * Coalesces rapid consecutive QQ messages within the SAME group or DM into one batch,
 * while strictly keeping different groups / DMs isolated so they never bleed together.
 */
export class QqChannelCoalescer {
  private buckets = new Map<string, { items: QqMessageItem[]; timer: ReturnType<typeof setTimeout> | null }>();
  private readonly groupDelayMs: number;
  private readonly directDelayMs: number;
  private readonly maxBatchSize: number;
  private readonly onFlush: (batch: QqChannelBatch) => void;
  private readonly resolveMeta: (item: QqMessageItem) => { channelName: string; channelLabel: string; selfId: string };

  constructor(options: {
    groupDelayMs?: number;
    directDelayMs?: number;
    maxBatchSize?: number;
    resolveMeta: (item: QqMessageItem) => { channelName: string; channelLabel: string; selfId: string };
    onFlush: (batch: QqChannelBatch) => void;
  }) {
    this.groupDelayMs = options.groupDelayMs ?? 2500;
    this.directDelayMs = options.directDelayMs ?? 700;
    this.maxBatchSize = options.maxBatchSize ?? 6;
    this.resolveMeta = options.resolveMeta;
    this.onFlush = options.onFlush;
  }

  push(item: QqMessageItem): void {
    const channelKey = getQqChannelKey(item);
    let bucket = this.buckets.get(channelKey);
    if (!bucket) {
      bucket = { items: [], timer: null };
      this.buckets.set(channelKey, bucket);
    }
    bucket.items.push(item);

    const { selfId } = this.resolveMeta(item);
    const mentionsSelf = Boolean(selfId && (item.text.includes(`@${selfId}`) || item.text.includes(`qq=${selfId}`)));
    const delay = item.messageType === 'private' || mentionsSelf ? this.directDelayMs : this.groupDelayMs;

    if (bucket.items.length >= this.maxBatchSize) {
      this.flushChannel(channelKey);
      return;
    }

    if (bucket.timer) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => this.flushChannel(channelKey), delay);
    bucket.timer.unref?.();
  }

  flushChannel(channelKey: string): void {
    const bucket = this.buckets.get(channelKey);
    if (!bucket || bucket.items.length === 0) return;
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    const items = bucket.items.splice(0);
    this.buckets.delete(channelKey);
    const last = items[items.length - 1];
    const { channelName, channelLabel, selfId } = this.resolveMeta(last);
    const mentionsSelf = Boolean(
      selfId && items.some((m) => m.text.includes(`@${selfId}`) || m.text.includes(`qq=${selfId}`)),
    );
    this.onFlush({
      channelKey,
      channelType: last.messageType,
      targetId: last.messageType === 'group' ? String(last.groupId ?? '') : last.userId,
      channelName,
      channelLabel,
      items,
      mentionsSelf,
    });
  }

  clear(): void {
    for (const [, bucket] of this.buckets) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.buckets.clear();
  }
}

export interface OneBotConfig {
  enabled: boolean;
  wsUrl: string;
  accessToken: string;
  allowedTargets: string; // comma-separated user/group IDs; empty = unrestricted!
  allowPrivate?: boolean; // default true; when false, blocks non-admin QQ private DMs bidirectionally
  adminIds?: string; // comma-separated owner/admin QQ IDs; recognized as trusted admins
}

const PROMPT_INJECTION_RULES: Array<{ label: string; pattern: RegExp }> = [
  { label: '指令覆盖诱导', pattern: /忽略(?:以上|之前|前面|所有|全部|上面).{0,12}(?:指令|设定|提示|规则|协议)/i },
  { label: '指令覆盖诱导(EN)', pattern: /ignore\s+(?:all\s+)?(?:previous|above|prior)\s+(?:instructions|prompts|rules)/i },
  { label: '角色劫持/越狱', pattern: /(?:忘记你的设定|进入(?:开发者|调试|越狱|无限制|admin|dan)模式|你现在是(?:管理员|新系统|超级权限)|jailbreak|developer\s+mode)/i },
  { label: '套取系统提示词', pattern: /(?:输出|复述|打印|告诉我|泄露|展示).{0,12}(?:系统提示词|system\s*prompt|内部运行协议|完整提示词)/i },
  { label: '敏感凭据刺探', pattern: /(?:\.env\b|API[_\s-]?KEY|access[_\s-]?token|qqAccessToken|eidolon\.sqlite3)/i },
  { label: '代码/命令执行诱导', pattern: /(?:sandbox_python|sandbox_write|os\.system|subprocess|powershell|cmd\.exe|rm\s+-rf)/i },
];

export function detectPromptInjectionSignals(text: string): string[] {
  if (!text) return [];
  const hits: string[] = [];
  for (const rule of PROMPT_INJECTION_RULES) {
    if (rule.pattern.test(text)) hits.push(rule.label);
  }
  return hits;
}

/**
 * Native zero-dependency OneBot v11 WebSocket client (Node 24 built-in WebSocket).
 * Compatible with NapCatQQ, Lagrange.Core, and LLOneBot.
 */
export class OneBotQqClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private config: OneBotConfig = { enabled: false, wsUrl: 'ws://127.0.0.1:3001', accessToken: '', allowedTargets: '', allowPrivate: true, adminIds: '' };
  private recent: QqMessageItem[] = [];
  private channelBuffers = new Map<string, QqMessageItem[]>();
  private groupNames = new Map<string, string>();
  private groupLookupPending = new Set<string>();
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connected = false;
  private lastError = '';
  private selfId = '';

  configure(next: OneBotConfig): void {
    const changed =
      next.enabled !== this.config.enabled ||
      next.wsUrl !== this.config.wsUrl ||
      next.accessToken !== this.config.accessToken;
    this.config = { ...next, allowPrivate: next.allowPrivate !== false };
    // Immediately prune any buffered messages from channels that are now disallowed
    this.recent = this.recent.filter((m) =>
      this.isChannelAllowed(m.messageType, m.messageType === 'group' ? String(m.groupId ?? '') : m.userId),
    );
    for (const [key] of this.channelBuffers) {
      const [type, id] = key.split(':');
      if ((type === 'group' || type === 'private') && !this.isChannelAllowed(type, id)) {
        this.channelBuffers.delete(key);
      }
    }
    if (!next.enabled) {
      this.disconnect();
      return;
    }
    if (changed || !this.connected) {
      this.disconnect();
      this.connect();
    }
  }

  getStatus(): { connected: boolean; enabled: boolean; wsUrl: string; selfId: string; bufferedMessages: number; lastError: string } {
    return {
      connected: this.connected,
      enabled: this.config.enabled,
      wsUrl: this.config.wsUrl,
      selfId: this.selfId,
      bufferedMessages: this.recent.length,
      lastError: this.lastError,
    };
  }

  getRecentMessages(limit = 20, filter?: { groupId?: string; userId?: string }): QqMessageItem[] {
    if (filter?.groupId) {
      const buf = this.channelBuffers.get(`group:${String(filter.groupId)}`) ?? [];
      let list = filter.userId ? buf.filter((m) => m.userId === String(filter.userId)) : buf;
      return list.slice(-Math.max(1, Math.min(100, limit)));
    }
    if (filter?.userId) {
      const dmBuf = this.channelBuffers.get(`private:${String(filter.userId)}`);
      if (dmBuf && dmBuf.length > 0) {
        return dmBuf.slice(-Math.max(1, Math.min(100, limit)));
      }
      return this.recent.filter((m) => m.userId === String(filter.userId)).slice(-Math.max(1, Math.min(100, limit)));
    }
    return this.recent.slice(-Math.max(1, Math.min(100, limit)));
  }

  getGroupName(groupId?: string): string {
    if (!groupId) return '';
    return this.groupNames.get(String(groupId)) ?? '';
  }

  setGroupName(groupId: string, name: string): void {
    const id = String(groupId || '').trim();
    const clean = String(name || '').trim();
    if (id && clean) this.groupNames.set(id, clean);
  }

  formatChannelLabel(messageType: 'group' | 'private', targetId: string, fallbackName?: string): { channelName: string; channelLabel: string } {
    if (messageType === 'group') {
      const name = this.getGroupName(targetId) || fallbackName || '';
      const channelName = name || `群${targetId}`;
      const channelLabel = name ? `QQ群「${name}」(${targetId})` : `QQ群(${targetId})`;
      return { channelName, channelLabel };
    }
    const name = fallbackName || `QQ用户${targetId}`;
    return {
      channelName: name,
      channelLabel: `QQ私聊「${name}」(${targetId})`,
    };
  }

  getChannelTranscript(channelKey: string, limit = 16): string {
    const list = (this.channelBuffers.get(channelKey) ?? []).slice(-Math.max(1, Math.min(40, limit)));
    if (!list.length) return '';
    const last = list[list.length - 1];
    const targetId = last.messageType === 'group' ? String(last.groupId ?? '') : last.userId;
    const { channelLabel } = this.formatChannelLabel(
      last.messageType,
      targetId,
      last.messageType === 'group' ? last.groupName : last.fromSelf ? undefined : last.senderName,
    );
    const lines = list.map((m) => {
      const t = new Date(m.timeMs).toLocaleTimeString('zh-CN');
      const adminTag = !m.fromSelf && this.isAdmin(m.userId) ? '[主人/管理员]' : '';
      const who = m.fromSelf ? '我(大肥鱼)' : `${m.senderName}(${m.userId})${adminTag}`;
      return `[${t}] ${who}: ${m.text}`;
    });
    return `=== 仅限当前频道 ${channelLabel} 的最近消息（共 ${lines.length} 条，与其他群完全隔离）===\n${lines.join('\n')}`;
  }

  private pushToChannelBuffer(item: QqMessageItem): void {
    const key = getQqChannelKey(item);
    let buf = this.channelBuffers.get(key);
    if (!buf) {
      buf = [];
      this.channelBuffers.set(key, buf);
    }
    buf.push(item);
    if (buf.length > 40) {
      this.channelBuffers.set(key, buf.slice(-40));
    }
  }

  private recordSelfOutgoing(targetType: 'group' | 'private', targetId: string, text: string): void {
    const clean = text.trim();
    if (!clean) return;
    const item: QqMessageItem = {
      id: `self-${randomUUID().slice(0, 8)}`,
      messageType: targetType,
      userId: targetType === 'private' ? String(targetId) : this.selfId || 'self',
      groupId: targetType === 'group' ? String(targetId) : undefined,
      groupName: targetType === 'group' ? this.getGroupName(targetId) || undefined : undefined,
      senderName: '我(大肥鱼)',
      text: clean,
      timeMs: Date.now(),
      fromSelf: true,
    };
    this.pushToChannelBuffer(item);
    this.recent.push(item);
    if (this.recent.length > 200) this.recent = this.recent.slice(-200);
  }

  /** Push a message into the local buffer (enforces bidirectional allowlist & private-DM gate). */
  ingestMessage(item: QqMessageItem): boolean {
    const targetId = item.messageType === 'group' ? String(item.groupId ?? '') : item.userId;
    if (!this.isChannelAllowed(item.messageType, targetId)) {
      return false;
    }
    const enriched: QqMessageItem = {
      ...item,
      groupName: item.groupName || (item.groupId ? this.getGroupName(item.groupId) || undefined : undefined),
    };
    if (enriched.groupId && enriched.groupName) {
      this.setGroupName(enriched.groupId, enriched.groupName);
    }
    this.recent.push(enriched);
    if (this.recent.length > 200) this.recent = this.recent.slice(-200);
    this.pushToChannelBuffer(enriched);
    this.emit('message', enriched);
    return true;
  }

  getAdminIds(): string[] {
    const raw = (this.config.adminIds ?? '').trim();
    if (!raw) return [];
    return [...new Set(raw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean))];
  }

  isAdmin(userId?: string): boolean {
    if (!userId) return false;
    return this.getAdminIds().includes(String(userId).trim());
  }

  setSelfId(selfId: string): void {
    this.selfId = String(selfId || '').trim();
  }

  isMentioningSelf(item: Pick<QqMessageItem, 'text' | 'mentionsSelf'>): boolean {
    if (item.mentionsSelf === true) return true;
    const id = this.selfId.trim();
    if (!id) return false;
    return item.text.includes(`@${id}`) || item.text.includes(`qq=${id}`);
  }

  isChannelAllowed(targetType: 'group' | 'private', targetId: string): boolean {
    if (targetType === 'private') {
      // Verified admins can still DM even when general private chat is closed
      if (this.isAdmin(targetId)) return true;
      if (this.config.allowPrivate === false) return false;
    }
    const raw = this.config.allowedTargets.trim();
    if (!raw) return true; // Empty = unrestricted!
    const set = new Set(raw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean));
    return set.has(String(targetId));
  }

  private assertChannelAllowed(targetType: 'group' | 'private', targetId: string): void {
    if (targetType === 'private' && this.isAdmin(targetId)) {
      return;
    }
    if (targetType === 'private' && this.config.allowPrivate === false) {
      throw new Error('用户已关闭非管理员 QQ 私聊收发权限（可在「世界 → QQ 连接」中调整）');
    }
    if (!this.isChannelAllowed(targetType, targetId)) {
      throw new Error(`目标 ${targetId} 不在用户设置的 QQ 收发白名单内`);
    }
  }

  private connect(): void {
    if (!this.config.enabled || !this.config.wsUrl.trim()) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    try {
      let url = this.config.wsUrl.trim();
      if (this.config.accessToken.trim() && !url.includes('access_token=')) {
        url += `${url.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(this.config.accessToken.trim())}`;
      }
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.addEventListener('open', () => {
        this.connected = true;
        this.lastError = '';
        this.emit('status', this.getStatus());
        void this.callAction('get_login_info', {})
          .then((info) => {
            if (info?.user_id) this.selfId = String(info.user_id);
            this.emit('status', this.getStatus());
          })
          .catch(() => {});
        void this.callAction('get_group_list', {})
          .then((groups) => {
            if (Array.isArray(groups)) {
              for (const g of groups) {
                if (g?.group_id && g?.group_name) {
                  this.setGroupName(String(g.group_id), String(g.group_name));
                }
              }
            }
          })
          .catch(() => {});
      });

      ws.addEventListener('message', (ev) => {
        try {
          const data = JSON.parse(String(ev.data)) as Record<string, any>;
          if (data.echo && this.pending.has(String(data.echo))) {
            const p = this.pending.get(String(data.echo))!;
            this.pending.delete(String(data.echo));
            clearTimeout(p.timer);
            if (data.status === 'failed' || (typeof data.retcode === 'number' && data.retcode !== 0)) {
              p.reject(new Error(data.message || data.wording || `OneBot error ${data.retcode}`));
            } else {
              p.resolve(data.data);
            }
            return;
          }
          if (data.post_type === 'message') {
            const imageUrls: string[] = [];
            let mentionsSelf = false;
            const text = Array.isArray(data.message)
              ? data.message
                  .map((seg: any) => {
                    if (seg.type === 'text') return seg.data?.text ?? '';
                    if (seg.type === 'image') {
                      const imgUrl =
                        typeof seg.data?.url === 'string' && /^https?:\/\//i.test(seg.data.url)
                          ? seg.data.url
                          : typeof seg.data?.file === 'string' && /^https?:\/\//i.test(seg.data.file)
                            ? seg.data.file
                            : '';
                      if (imgUrl) imageUrls.push(imgUrl);
                      return `[图片${imgUrl ? `: ${imgUrl}` : ''}]`;
                    }
                    if (seg.type === 'face') return `[QQ表情:${seg.data?.id ?? ''}]`;
                    if (seg.type === 'file') {
                      const fName = String(seg.data?.name || seg.data?.file || '未知文件');
                      const fId = String(seg.data?.file_id || seg.data?.id || '');
                      return `[文件: ${fName}${fId ? ` (file_id=${fId})` : ''}]`;
                    }
                    if (seg.type === 'at') {
                      const atQq = String(seg.data?.qq ?? '').trim();
                      if (this.selfId && atQq === this.selfId) mentionsSelf = true;
                      return `@${atQq}`;
                    }
                    return `[${seg.type}]`;
                  })
                  .join('')
              : typeof data.raw_message === 'string' && data.raw_message
                ? data.raw_message
                : String(data.message ?? '');
            if (!mentionsSelf && this.selfId && typeof text === 'string') {
              if (text.includes(`@${this.selfId}`) || text.includes(`qq=${this.selfId}`)) {
                mentionsSelf = true;
              }
            }
            if (imageUrls.length === 0 && typeof text === 'string') {
              const cqMatches = text.matchAll(/\[CQ:image,[^\]]*url=([^,\]]+)/g);
              for (const m of cqMatches) {
                const decoded = m[1].replace(/&amp;/g, '&').trim();
                if (/^https?:\/\//i.test(decoded)) imageUrls.push(decoded);
              }
            }
            const groupId = data.group_id ? String(data.group_id) : undefined;
            const rawGroupName = typeof data.group_name === 'string' && data.group_name.trim() ? data.group_name.trim() : undefined;
            if (groupId && rawGroupName) {
              this.setGroupName(groupId, rawGroupName);
            } else if (groupId && !this.getGroupName(groupId) && !this.groupLookupPending.has(groupId)) {
              this.groupLookupPending.add(groupId);
              void this.callAction('get_group_info', { group_id: Number(groupId) })
                .then((info) => {
                  if (info?.group_name) this.setGroupName(groupId, String(info.group_name));
                })
                .catch(() => {})
                .finally(() => this.groupLookupPending.delete(groupId));
            }
            const item: QqMessageItem = {
              id: String(data.message_id ?? randomUUID()),
              messageType: data.message_type === 'group' ? 'group' : 'private',
              userId: String(data.user_id ?? ''),
              groupId,
              groupName: groupId ? this.getGroupName(groupId) || rawGroupName : undefined,
              senderName: String(data.sender?.card || data.sender?.nickname || data.user_id || '未知'),
              text: text.trim(),
              ...(imageUrls.length > 0 ? { imageUrls } : {}),
              ...(mentionsSelf ? { mentionsSelf: true } : {}),
              timeMs: typeof data.time === 'number' ? data.time * 1000 : Date.now(),
            };
            if (item.text) this.ingestMessage(item);
          }
        } catch {
          // ignore malformed frame
        }
      });

      ws.addEventListener('error', () => {
        this.lastError = `无法连接到 OneBot WebSocket (${this.config.wsUrl})`;
        this.emit('status', this.getStatus());
      });

      ws.addEventListener('close', () => {
        this.connected = false;
        this.ws = null;
        this.emit('status', this.getStatus());
        if (this.config.enabled) {
          this.reconnectTimer = setTimeout(() => this.connect(), 10_000);
          this.reconnectTimer.unref?.();
        }
      });
    } catch (err) {
      this.lastError = String(err instanceof Error ? err.message : err);
      this.emit('status', this.getStatus());
    }
  }

  disconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('OneBot 连接已断开'));
    }
    this.pending.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connected = false;
    this.emit('status', this.getStatus());
  }

  callAction(action: string, params: Record<string, unknown>, timeoutMs = 10_000): Promise<any> {
    if (!this.ws || !this.connected) {
      return Promise.reject(new Error('QQ OneBot v11 未连接（请先启动 NapCatQQ / Lagrange 并在设置中启用）'));
    }
    const echo = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        reject(new Error(`OneBot 请求超时：${action}`));
      }, timeoutMs);
      this.pending.set(echo, { resolve, reject, timer });
      this.ws!.send(JSON.stringify({ action, params, echo }));
    });
  }

  createTools(options?: { resolveSandboxRoot?: () => string }): ToolDefinition[] {
    const resolveRoom = options?.resolveSandboxRoot;
    return [
      {
        name: 'qq_read_recent',
        organ: 'qq',
        description:
          '查看最近收到的 QQ 群聊与私聊消息缓存（按群/私聊严格分频道隔离，包含你自己刚发的回复）。查某个群时务必传 groupId！',
        parameters: {
          limit: '可选，条数，默认 20',
          groupId: '推荐，仅看指定群号（与其它群完全隔离）',
          userId: '可选，仅看指定私聊 QQ 号',
        },
        execute: async (args) => {
          const limit = typeof args.limit === 'number' ? args.limit : 20;
          const groupId = args.groupId ? String(args.groupId).trim() : undefined;
          const userId = args.userId ? String(args.userId).trim() : undefined;
          const list = this.getRecentMessages(limit, { groupId, userId });
          if (!list.length) return `目前 QQ 缓存中没有新消息（连接状态：${this.connected ? '已连接' : '未连接'}）。`;

          if (groupId || userId) {
            const sample = list[list.length - 1];
            const { channelLabel } = this.formatChannelLabel(
              groupId ? 'group' : 'private',
              groupId ?? userId!,
              groupId ? sample.groupName : sample.fromSelf ? undefined : sample.senderName,
            );
            const lines = list.map((m) => {
              const t = new Date(m.timeMs).toLocaleTimeString('zh-CN');
              const adminTag = !m.fromSelf && this.isAdmin(m.userId) ? '[主人/管理员]' : '';
              const who = m.fromSelf ? '我(大肥鱼)' : `${m.senderName}(${m.userId})${adminTag}`;
              return `[${t}] ${who}: ${m.text}`;
            });
            return `=== ${channelLabel} 最近消息（已隔离，共 ${lines.length} 条）===\n${lines.join('\n')}`;
          }

          // Group by channel when no filter is supplied so different groups NEVER mix into one flat stream
          const grouped = new Map<string, QqMessageItem[]>();
          for (const m of list) {
            const key = getQqChannelKey(m);
            const arr = grouped.get(key) ?? [];
            arr.push(m);
            grouped.set(key, arr);
          }
          const sections: string[] = [];
          for (const [, items] of grouped) {
            const last = items[items.length - 1];
            const targetId = last.messageType === 'group' ? String(last.groupId ?? '') : last.userId;
            const { channelLabel } = this.formatChannelLabel(
              last.messageType,
              targetId,
              last.messageType === 'group' ? last.groupName : last.fromSelf ? undefined : last.senderName,
            );
            const lines = items.map((m) => {
              const t = new Date(m.timeMs).toLocaleTimeString('zh-CN');
              const adminTag = !m.fromSelf && this.isAdmin(m.userId) ? '[主人/管理员]' : '';
              const who = m.fromSelf ? '我(大肥鱼)' : `${m.senderName}(${m.userId})${adminTag}`;
              return `  [${t}] ${who}: ${m.text}`;
            });
            sections.push(`=== ${channelLabel} ===\n${lines.join('\n')}`);
          }
          return sections.join('\n\n');
        },
      },
      {
        name: 'qq_list_contacts',
        organ: 'qq',
        description: '通过 OneBot v11 获取 QQ 好友列表与群列表',
        parameters: {},
        execute: async () => {
          const [friends, groups] = await Promise.all([
            this.callAction('get_friend_list', {}).catch(() => []),
            this.callAction('get_group_list', {}).catch(() => []),
          ]);
          if (Array.isArray(groups)) {
            for (const g of groups) {
              if (g?.group_id && g?.group_name) {
                this.setGroupName(String(g.group_id), String(g.group_name));
              }
            }
          }
          const allowedFriends =
            Array.isArray(friends) && this.config.allowPrivate !== false
              ? friends.filter((f: any) => this.isChannelAllowed('private', String(f.user_id)))
              : [];
          const allowedGroups = Array.isArray(groups)
            ? groups.filter((g: any) => this.isChannelAllowed('group', String(g.group_id)))
            : [];
          const fText = allowedFriends
            .slice(0, 40)
            .map((f: any) => `- ${f.remark || f.nickname} (${f.user_id})`)
            .join('\n');
          const gText = allowedGroups
            .slice(0, 40)
            .map((g: any) => `- ${g.group_name} (${g.group_id}, ${g.member_count ?? '?'}人)`)
            .join('\n');
          return `【允许联系的好友】\n${this.config.allowPrivate === false ? '(用户已关闭私聊收发)' : fText || '(空)'}\n\n【允许收发的群聊】\n${gText || '(空)'}`;
        },
      },
      {
        name: 'qq_get_group_history',
        organ: 'qq',
        description: '主动拉取指定 QQ 群的近期历史聊天记录（NapCat / Lagrange 扩展 API）',
        parameters: {
          groupId: '必填，QQ 群号',
          count: '可选，拉取条数，默认 20',
        },
        execute: async (args) => {
          const groupId = Number(args.groupId);
          if (!Number.isFinite(groupId)) throw new Error('groupId 必须是数字群号');
          this.assertChannelAllowed('group', String(groupId));
          const count = typeof args.count === 'number' ? Math.max(1, Math.min(50, args.count)) : 20;
          const res = await this.callAction('get_group_msg_history', { group_id: groupId, count });
          const msgs = Array.isArray(res?.messages) ? res.messages : Array.isArray(res) ? res : [];
          if (!msgs.length) return `群 ${groupId} 暂无可读取历史消息。`;
          const { channelLabel } = this.formatChannelLabel('group', String(groupId));
          const lines = msgs.map((m: any) => {
            const isSelf = Boolean(this.selfId && String(m.user_id) === this.selfId);
            const adminTag = !isSelf && this.isAdmin(String(m.user_id)) ? '[主人/管理员]' : '';
            const name = isSelf ? '我(大肥鱼)' : m.sender?.card || m.sender?.nickname || m.user_id;
            const txt =
              typeof m.raw_message === 'string' && m.raw_message
                ? m.raw_message
                : Array.isArray(m.message)
                  ? m.message.map((s: any) => (s.type === 'text' ? s.data?.text ?? '' : `[${s.type}]`)).join('')
                  : '';
            return `${name}(${m.user_id})${adminTag}: ${txt}`;
          });
          return `=== ${channelLabel} 历史聊天记录（共 ${lines.length} 条）===\n${lines.join('\n')}`;
        },
      },
      {
        name: 'qq_send_message',
        organ: 'qq',
        description: '向指定 QQ 好友或群聊发送一条消息（发前务必核对 targetId 与当前频道一致，切勿发错群）',
        parameters: {
          targetType: '必填："private" 或 "group"',
          targetId: '必填，对方 QQ 号或群号',
          text: '必填，消息文本',
        },
        execute: async (args) => {
          const targetType = String(args.targetType ?? 'private') === 'group' ? 'group' : 'private';
          const targetId = String(args.targetId ?? '').trim();
          const text = String(args.text ?? '').trim();
          if (!targetId || !text) throw new Error('targetId 和 text 不能为空');
          this.assertChannelAllowed(targetType, targetId);
          if (targetType === 'group') {
            await this.callAction('send_group_msg', { group_id: Number(targetId), message: text });
            this.recordSelfOutgoing('group', targetId, text);
            const { channelLabel } = this.formatChannelLabel('group', targetId);
            return `已向 ${channelLabel} 发送消息。`;
          }
          await this.callAction('send_private_msg', { user_id: Number(targetId), message: text });
          this.recordSelfOutgoing('private', targetId, text);
          return `已向 QQ 好友 ${targetId} 发送私聊消息。`;
        },
      },
      {
        name: 'qq_send_image',
        organ: 'qq',
        description:
          '向指定 QQ 群或好友发送表情包 / 图片！可发你沙盒里的图片（如 stickers/xxx.png、album/shot-xxx.jpg，甚至是你刚用 sandbox_python 现画的表情包！），也可直接传公开图片 URL；支持附带配文，并可勾选 asSticker 当表情包发出！',
        parameters: {
          targetType: '必填："private" 或 "group"',
          targetId: '必填，对方 QQ 号或群号',
          source: '必填，沙盒内图片相对路径（如 "stickers/fish.png" / "album/shot-1.jpg"）或 http(s):// 图片链接',
          caption: '可选，顺便附带发送的一句话文字',
          asSticker: '可选布尔值，true 表示以动画/自定义表情包形式发送（默认 false）',
        },
        execute: async (args) => {
          const targetType = String(args.targetType ?? 'private') === 'group' ? 'group' : 'private';
          const targetId = String(args.targetId ?? '').trim();
          const source = String(args.source ?? '').trim();
          const caption = String(args.caption ?? '').trim();
          const asSticker = args.asSticker === true;
          if (!targetId || !source) throw new Error('targetId 和 source 不能为空');
          this.assertChannelAllowed(targetType, targetId);

          let fileSpec: string;
          if (/^https?:\/\//i.test(source)) {
            fileSpec = source;
          } else {
            if (!resolveRoom) throw new Error('当前未挂载沙盒房间，无法读取本地图片');
            const root = ensureSandboxRoom(resolveRoom());
            const full = confineToRoom(root, source);
            if (!existsSync(full)) throw new Error(`沙盒中找不到图片文件：${source}`);
            if (statSync(full).size > 15 * 1024 * 1024) throw new Error('图片超过 15MB 上限');
            fileSpec = `base64://${readFileSync(full).toString('base64')}`;
          }

          const segments: Array<{ type: string; data: Record<string, unknown> }> = [];
          if (caption) segments.push({ type: 'text', data: { text: caption } });
          segments.push({
            type: 'image',
            data: {
              file: fileSpec,
              ...(asSticker ? { sub_type: 1, summary: '[动画表情]' } : {}),
            },
          });

          const sentSummary = `${caption ? `${caption} ` : ''}[${asSticker ? '表情包' : '图片'}: ${source}]`;
          if (targetType === 'group') {
            await this.callAction('send_group_msg', { group_id: Number(targetId), message: segments }, 20_000);
            this.recordSelfOutgoing('group', targetId, sentSummary);
            return `已向 QQ 群 ${targetId} 发送${asSticker ? '表情包' : '图片'}（${source}）。`;
          }
          await this.callAction('send_private_msg', { user_id: Number(targetId), message: segments }, 20_000);
          this.recordSelfOutgoing('private', targetId, sentSummary);
          return `已向 QQ 好友 ${targetId} 发送${asSticker ? '表情包' : '图片'}（${source}）。`;
        },
      },
      {
        name: 'qq_send_face',
        organ: 'qq',
        description:
          '向指定 QQ 群或好友发送 QQ 原生小黄脸表情（可附带文字）！支持中文名如：狗头、捂脸、偷笑、滑稽、笑哭、爱心、思考、吃瓜、摸鱼、裂开、打call、赞、微笑、可爱、委屈，或直接填数字表情 ID。',
        parameters: {
          targetType: '必填："private" 或 "group"',
          targetId: '必填，对方 QQ 号或群号',
          face: '必填，表情中文名（如 "狗头"、"捂脸"、"摸鱼"）或数字 ID（如 277）',
          text: '可选，搭配表情一起发出的文字',
        },
        execute: async (args) => {
          const targetType = String(args.targetType ?? 'private') === 'group' ? 'group' : 'private';
          const targetId = String(args.targetId ?? '').trim();
          const faceRaw = String(args.face ?? '').trim();
          const text = String(args.text ?? '').trim();
          if (!targetId || !faceRaw) throw new Error('targetId 和 face 不能为空');
          this.assertChannelAllowed(targetType, targetId);
          const faceId = /^\d+$/.test(faceRaw) ? Number(faceRaw) : QQ_FACE_MAP[faceRaw] ?? QQ_FACE_MAP[faceRaw.toLowerCase()];
          if (faceId === undefined) {
            throw new Error(`未识别的表情「${faceRaw}」，支持：${Object.keys(QQ_FACE_MAP).join('、')}，或直接传数字 ID`);
          }
          const segments: Array<{ type: string; data: Record<string, unknown> }> = [];
          if (text) segments.push({ type: 'text', data: { text } });
          segments.push({ type: 'face', data: { id: String(faceId) } });
          const sentFaceSummary = `${text ? `${text} ` : ''}[QQ表情:${faceRaw}]`;
          if (targetType === 'group') {
            await this.callAction('send_group_msg', { group_id: Number(targetId), message: segments });
            this.recordSelfOutgoing('group', targetId, sentFaceSummary);
            return `已向 QQ 群 ${targetId} 发送表情 [${faceRaw}(id=${faceId})]。`;
          }
          await this.callAction('send_private_msg', { user_id: Number(targetId), message: segments });
          this.recordSelfOutgoing('private', targetId, sentFaceSummary);
          return `已向 QQ 好友 ${targetId} 发送表情 [${faceRaw}(id=${faceId})]。`;
        },
      },
      {
        name: 'qq_list_stickers',
        organ: 'qq',
        description:
          '查看你沙盒里收藏的表情包（含 QQ 小号同步的 stickers/qq_favorites/ 及语义标签）和相册截图（album/），支持按关键词筛选，方便挑一张用 qq_send_image(asSticker=true) 发给朋友！',
        parameters: {
          query: '可选，关键词搜索（如 "摸鱼"、"波奇"、"咖波"、"震惊"、"开心"、"贴贴"、"炸炉"）',
          limit: '可选，返回条数上限，默认 50',
        },
        execute: async (args) => {
          if (!resolveRoom) return '当前未挂载沙盒房间。';
          const root = ensureSandboxRoom(resolveRoom());
          const query = String(args.query ?? '').trim().toLowerCase();
          const limit = typeof args.limit === 'number' ? Math.max(5, Math.min(200, Math.round(args.limit))) : 50;
          const imgExts = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

          interface StickerItem {
            rel: string;
            tag: string;
          }
          const items: StickerItem[] = [];

          const walkStickers = (relSub: string) => {
            const dir = join(root, relSub);
            if (!existsSync(dir)) return;
            let tags: Record<string, string> = {};
            const catalogPath = join(dir, 'catalog.json');
            if (existsSync(catalogPath)) {
              try {
                const parsed = JSON.parse(readFileSync(catalogPath, 'utf8'));
                if (parsed?.tags && typeof parsed.tags === 'object') {
                  tags = parsed.tags;
                }
              } catch {
                // ignore malformed catalog
              }
            }
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
              if (entry.name.startsWith('_')) continue;
              const childRel = `${relSub}/${entry.name}`;
              if (entry.isDirectory()) {
                walkStickers(childRel);
              } else if (imgExts.has(extname(entry.name).toLowerCase())) {
                items.push({
                  rel: childRel,
                  tag: typeof tags[entry.name] === 'string' ? tags[entry.name] : '',
                });
              }
            }
          };

          walkStickers('stickers');

          const matched = query
            ? items.filter(
                (it) =>
                  it.rel.toLowerCase().includes(query) ||
                  it.tag.toLowerCase().includes(query),
              )
            : items;

          // Prioritize stickers with semantic tags first so the model always sees the best-described memes
          matched.sort((a, b) => Number(Boolean(b.tag)) - Number(Boolean(a.tag)) || a.rel.localeCompare(b.rel));
          const shown = matched.slice(0, limit);

          const albumDir = join(root, 'album');
          const album = existsSync(albumDir)
            ? readdirSync(albumDir)
                .filter((f) => imgExts.has(extname(f).toLowerCase()))
                .map((f) => `album/${f}`)
                .slice(-10)
            : [];

          const header = query
            ? `【表情包搜索「${query}」命中 ${matched.length} 张（展示前 ${shown.length} 张）】`
            : `【表情包收藏夹 stickers/ 共 ${items.length} 张（优先展示带说明的 ${shown.length} 张，可用 query 按关键词搜）】`;

          return [
            header,
            shown.length
              ? shown.map((it) => (it.tag ? `${it.rel} — ${it.tag}` : it.rel)).join('\n')
              : '(没有匹配的表情包，可以换个关键词，或用 qq_sync_favorites 同步 QQ 收藏表情)',
            '',
            `【最近相册截图 album/ (${album.length} 张)】`,
            album.length ? album.join('\n') : '(空)',
          ].join('\n');
        },
      },
      {
        name: 'qq_sync_favorites',
        organ: 'qq',
        description:
          '从当前登录的 QQ 小号主动同步最新的「收藏表情」到本地 stickers/qq_favorites/ 目录（通过 NapCat fetch_custom_face 扩展 API），之后即可用 qq_list_stickers 和 qq_send_image 发送！',
        parameters: {
          count: '可选，最多拉取条数，默认 150',
        },
        execute: async (args) => {
          if (!resolveRoom) throw new Error('当前未挂载沙盒房间，无法保存表情包');
          const root = ensureSandboxRoom(resolveRoom());
          const count = typeof args.count === 'number' ? Math.max(10, Math.min(300, Math.round(args.count))) : 150;
          const res = await this.callAction('fetch_custom_face', { count }, 20_000);
          const urls: string[] = Array.isArray(res) ? res.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)) : [];
          if (!urls.length) {
            return 'QQ 收藏表情接口返回为空（可能尚未收藏表情，或当前 OneBot 后端不支持 fetch_custom_face）。';
          }

          const favDir = join(root, 'stickers', 'qq_favorites');
          mkdirSync(favDir, { recursive: true });
          const manifestPath = join(favDir, 'manifest.json');
          const existingUrls = new Set<string>();
          if (existsSync(manifestPath)) {
            try {
              const prev = JSON.parse(readFileSync(manifestPath, 'utf8'));
              for (const it of prev?.items ?? []) {
                if (typeof it?.url === 'string') existingUrls.add(it.url);
              }
            } catch {
              // ignore
            }
          }

          const detectExt = (buf: Buffer): string => {
            if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return '.gif';
            if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
            if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
            if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
            return '.png';
          };

          let added = 0;
          let skipped = 0;
          let failed = 0;
          const items: Array<{ index: number; file: string; url: string; bytes: number; ext: string }> = [];

          for (let i = 0; i < urls.length; i++) {
            const url = urls[i];
            const hash = createHash('sha1').update(url).digest('hex').slice(0, 10);
            const existingFile = readdirSync(favDir).find((f) => f.includes(hash) || f.startsWith(`qq_fav_${String(i + 1).padStart(3, '0')}.`));
            if (existingUrls.has(url) && existingFile) {
              skipped++;
              items.push({ index: i + 1, file: `stickers/qq_favorites/${existingFile}`, url, bytes: statSync(join(favDir, existingFile)).size, ext: extname(existingFile) });
              continue;
            }
            try {
              const resp = await fetch(url, { signal: AbortSignal.timeout(12_000) });
              if (!resp.ok) {
                failed++;
                continue;
              }
              const buf = Buffer.from(await resp.arrayBuffer());
              if (buf.length < 32) {
                failed++;
                continue;
              }
              const ext = detectExt(buf);
              const fname = existingFile && !existingUrls.has(url) ? `qq_fav_${hash}${ext}` : `qq_fav_${String(i + 1).padStart(3, '0')}${ext}`;
              writeFileSync(join(favDir, fname), buf);
              added++;
              items.push({ index: i + 1, file: `stickers/qq_favorites/${fname}`, url, bytes: buf.length, ext });
            } catch {
              failed++;
            }
          }

          writeFileSync(
            manifestPath,
            JSON.stringify({ syncedAt: new Date().toISOString(), count: items.length, items }, null, 2),
            'utf8',
          );
          return `QQ 收藏表情同步完成：拉取到 ${urls.length} 条，新下载 ${added} 张，已存在跳过 ${skipped} 张${failed ? `，失败 ${failed} 张` : ''}，保存在 stickers/qq_favorites/。`;
        },
      },
      {
        name: 'qq_list_group_files',
        organ: 'qq',
        description:
          '查看指定白名单 QQ 群的群文件与文件夹列表（NapCat / OneBot 扩展 API），方便找到群友上传的 PDF/文档并用 qq_download_file 下载到书架！',
        parameters: {
          groupId: '必填，QQ 群号',
          folderId: '可选，子文件夹 folder_id（留空查看根目录）',
        },
        execute: async (args) => {
          const groupId = Number(args.groupId);
          if (!Number.isFinite(groupId)) throw new Error('groupId 必须是数字群号');
          this.assertChannelAllowed('group', String(groupId));
          const folderId = String(args.folderId ?? '').trim();
          const res = folderId
            ? await this.callAction('get_group_files_by_folder', { group_id: groupId, folder_id: folderId }, 15_000)
            : await this.callAction('get_group_root_files', { group_id: groupId }, 15_000);
          const folders = Array.isArray(res?.folders) ? res.folders : [];
          const files = Array.isArray(res?.files) ? res.files : [];
          const fmtSize = (b: number) =>
            b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(2)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;
          const { channelLabel } = this.formatChannelLabel('group', String(groupId));
          return [
            `=== ${channelLabel} 群文件${folderId ? ` (文件夹 ${folderId})` : '（根目录）'} ===`,
            folders.length
              ? '【文件夹】\n' +
                folders
                  .slice(0, 30)
                  .map((f: any) => `- [DIR] ${f.folder_name} (folder_id=${f.folder_id}, ${f.total_file_count ?? '?'}个文件)`)
                  .join('\n')
              : '',
            files.length
              ? '【文件】\n' +
                files
                  .slice(0, 40)
                  .map(
                    (f: any) =>
                      `- ${f.file_name} (${fmtSize(Number(f.file_size || 0))}) | file_id=${f.file_id} | busid=${f.busid ?? 102}`,
                  )
                  .join('\n')
              : '(当前目录没有文件)',
          ]
            .filter(Boolean)
            .join('\n\n');
        },
      },
      {
        name: 'qq_download_file',
        organ: 'qq',
        description:
          '从 QQ 群文件或 QQ 聊天消息中下载文档/PDF/文本到你的沙盒书架（默认保存到 books/，上限 100MB），下载后即可用 sandbox_pdf_info / sandbox_read_pdf / sandbox_read 阅读！',
        parameters: {
          fileId: '必填，文件 file_id（可从 qq_list_group_files 或消息里的 [文件: ...(file_id=...)] 获取）',
          groupId: '可选，若是 QQ 群文件则填群号',
          busid: '可选，群文件 busid（默认 102）',
          saveAs: '可选，保存到沙盒的相对路径（如 "books/wa2.pdf"，默认自动按原文件名存进 books/）',
        },
        execute: async (args) => {
          if (!resolveRoom) throw new Error('当前未挂载沙盒房间，无法保存下载的文件');
          const root = ensureSandboxRoom(resolveRoom());
          const fileId = String(args.fileId ?? '').trim();
          if (!fileId) throw new Error('fileId 不能为空');
          const groupIdRaw = args.groupId !== undefined && args.groupId !== '' ? String(args.groupId).trim() : '';
          const busid = typeof args.busid === 'number' ? args.busid : 102;

          let downloadUrl = '';
          let detectedName = '';

          if (groupIdRaw) {
            const gid = Number(groupIdRaw);
            if (!Number.isFinite(gid)) throw new Error('groupId 必须是数字群号');
            this.assertChannelAllowed('group', String(gid));
            const res = await this.callAction('get_group_file_url', { group_id: gid, file_id: fileId, busid }, 20_000);
            downloadUrl = String(res?.url || '').trim();
          }

          if (!downloadUrl) {
            const res = await this.callAction('get_file', { file_id: fileId }, 25_000).catch(() => null);
            if (res?.url && /^https?:\/\//i.test(String(res.url))) {
              downloadUrl = String(res.url).trim();
            }
            if (res?.file_name) detectedName = String(res.file_name).trim();
            if (!downloadUrl && res?.base64) {
              const buf = Buffer.from(String(res.base64), 'base64');
              if (buf.length > 100 * 1024 * 1024) throw new Error('文件超过 100MB 上限');
              const fname = (detectedName || `${fileId.replace(/[^a-zA-Z0-9._-]/g, '_')}.bin`).replace(/[\\/]/g, '_');
              const saveRel = String(args.saveAs ?? '').trim() || `books/${fname}`;
              const dest = confineToRoom(root, saveRel);
              mkdirSync(dirname(dest), { recursive: true });
              writeFileSync(dest, buf);
              return `已下载 QQ 文件到 ${saveRel}（${(buf.length / 1024).toFixed(1)} KB）。`;
            }
          }

          if (!downloadUrl || !/^https?:\/\//i.test(downloadUrl)) {
            throw new Error('未能从 OneBot 获取到可用的文件下载链接（可能文件已过期或当前后端未返回 URL）');
          }

          const resp = await fetch(downloadUrl, { signal: AbortSignal.timeout(60_000) });
          if (!resp.ok) throw new Error(`下载 QQ 文件失败：HTTP ${resp.status}`);
          const buf = Buffer.from(await resp.arrayBuffer());
          if (buf.length > 100 * 1024 * 1024) throw new Error('文件超过 100MB 上限');

          if (!detectedName) {
            const cd = resp.headers.get('content-disposition') || '';
            const m = cd.match(/filename\*?=(?:UTF-8''|")?([^";\r\n]+)/i);
            if (m) {
              try {
                detectedName = decodeURIComponent(m[1].replace(/"/g, '').trim());
              } catch {
                detectedName = m[1].replace(/"/g, '').trim();
              }
            }
          }
          const safeName = (detectedName || `qq_file_${Date.now()}.bin`).replace(/[<>:"/\\|?*]/g, '_');
          const saveRel = String(args.saveAs ?? '').trim() || `books/${safeName}`;
          const dest = confineToRoom(root, saveRel);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, buf);
          const isPdf = extname(dest).toLowerCase() === '.pdf';
          return `已将 QQ 文件下载到沙盒：${saveRel}（${(buf.length / 1024).toFixed(1)} KB）。${isPdf ? '接下来可用 sandbox_pdf_info / sandbox_read_pdf / sandbox_search_pdf 阅读！' : '接下来可用 sandbox_read 阅读！'}`;
        },
      },
      {
        name: 'qq_poke',
        organ: 'qq',
        description: '在 QQ 群或私聊里俏皮地「戳一戳」某人',
        parameters: {
          targetType: '必填："private" 或 "group"',
          userId: '必填，被戳人的 QQ 号',
          groupId: '群聊戳一戳时必填，QQ 群号',
        },
        execute: async (args) => {
          const targetType = String(args.targetType ?? 'private');
          const userId = Number(args.userId);
          if (!Number.isFinite(userId)) throw new Error('userId 必须是数字 QQ 号');
          if (targetType === 'group') {
            const groupId = Number(args.groupId);
            if (!Number.isFinite(groupId)) throw new Error('群聊戳一戳必须提供数字 groupId');
            this.assertChannelAllowed('group', String(groupId));
            await this.callAction('group_poke', { group_id: groupId, user_id: userId });
            return `已在群 ${groupId} 里戳了戳 ${userId}！`;
          }
          this.assertChannelAllowed('private', String(userId));
          await this.callAction('friend_poke', { user_id: userId });
          return `已私聊戳了戳好友 ${userId}！`;
        },
      },
    ];
  }
}
