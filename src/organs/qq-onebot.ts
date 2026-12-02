import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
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
  senderName: string;
  text: string;
  timeMs: number;
}

export interface OneBotConfig {
  enabled: boolean;
  wsUrl: string;
  accessToken: string;
  allowedTargets: string; // comma-separated user/group IDs; empty = unrestricted!
}

/**
 * Native zero-dependency OneBot v11 WebSocket client (Node 24 built-in WebSocket).
 * Compatible with NapCatQQ, Lagrange.Core, and LLOneBot.
 */
export class OneBotQqClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private config: OneBotConfig = { enabled: false, wsUrl: 'ws://127.0.0.1:3001', accessToken: '', allowedTargets: '' };
  private recent: QqMessageItem[] = [];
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
    this.config = { ...next };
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
    let list = this.recent;
    if (filter?.groupId) list = list.filter((m) => m.groupId === String(filter.groupId));
    if (filter?.userId) list = list.filter((m) => m.userId === String(filter.userId));
    return list.slice(-Math.max(1, Math.min(100, limit)));
  }

  /** Push a message into the local buffer (useful for tests or external webhook bridges). */
  ingestMessage(item: QqMessageItem): void {
    this.recent.push(item);
    if (this.recent.length > 200) this.recent = this.recent.slice(-200);
    this.emit('message', item);
  }

  private isTargetAllowed(targetId: string): boolean {
    const raw = this.config.allowedTargets.trim();
    if (!raw) return true; // Empty = unrestricted!
    const set = new Set(raw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean));
    return set.has(String(targetId));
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
            const text = Array.isArray(data.message)
              ? data.message
                  .map((seg: any) => {
                    if (seg.type === 'text') return seg.data?.text ?? '';
                    if (seg.type === 'image') return `[图片${seg.data?.url ? `: ${seg.data.url}` : ''}]`;
                    if (seg.type === 'face') return `[QQ表情:${seg.data?.id ?? ''}]`;
                    if (seg.type === 'at') return `@${seg.data?.qq ?? ''}`;
                    return `[${seg.type}]`;
                  })
                  .join('')
              : typeof data.raw_message === 'string' && data.raw_message
                ? data.raw_message
                : String(data.message ?? '');
            const item: QqMessageItem = {
              id: String(data.message_id ?? randomUUID()),
              messageType: data.message_type === 'group' ? 'group' : 'private',
              userId: String(data.user_id ?? ''),
              groupId: data.group_id ? String(data.group_id) : undefined,
              senderName: String(data.sender?.card || data.sender?.nickname || data.user_id || '未知'),
              text: text.trim(),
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
        description: '查看最近收到的 QQ 群聊与私聊消息缓存',
        parameters: {
          limit: '可选，条数，默认 20',
          groupId: '可选，仅看指定群号',
          userId: '可选，仅看指定 QQ 号',
        },
        execute: async (args) => {
          const list = this.getRecentMessages(
            typeof args.limit === 'number' ? args.limit : 20,
            {
              groupId: args.groupId ? String(args.groupId) : undefined,
              userId: args.userId ? String(args.userId) : undefined,
            },
          );
          if (!list.length) return `目前 QQ 缓存中没有新消息（连接状态：${this.connected ? '已连接' : '未连接'}）。`;
          return list
            .map(
              (m) =>
                `[${new Date(m.timeMs).toLocaleTimeString('zh-CN')}] ${
                  m.messageType === 'group' ? `群(${m.groupId})` : '私聊'
                } ${m.senderName}(${m.userId}): ${m.text}`,
            )
            .join('\n');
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
          const fText = Array.isArray(friends)
            ? friends.slice(0, 40).map((f: any) => `- ${f.remark || f.nickname} (${f.user_id})`).join('\n')
            : '';
          const gText = Array.isArray(groups)
            ? groups.slice(0, 40).map((g: any) => `- ${g.group_name} (${g.group_id}, ${g.member_count ?? '?'}人)`).join('\n')
            : '';
          return `【好友】\n${fText || '(空)'}\n\n【群聊】\n${gText || '(空)'}`;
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
          const count = typeof args.count === 'number' ? Math.max(1, Math.min(50, args.count)) : 20;
          const res = await this.callAction('get_group_msg_history', { group_id: groupId, count });
          const msgs = Array.isArray(res?.messages) ? res.messages : Array.isArray(res) ? res : [];
          if (!msgs.length) return `群 ${groupId} 暂无可读取历史消息。`;
          return msgs
            .map((m: any) => {
              const name = m.sender?.card || m.sender?.nickname || m.user_id;
              const txt =
                typeof m.raw_message === 'string' && m.raw_message
                  ? m.raw_message
                  : Array.isArray(m.message)
                    ? m.message.map((s: any) => (s.type === 'text' ? s.data?.text ?? '' : `[${s.type}]`)).join('')
                    : '';
              return `${name}(${m.user_id}): ${txt}`;
            })
            .join('\n');
        },
      },
      {
        name: 'qq_send_message',
        organ: 'qq',
        description: '向指定 QQ 好友或群聊发送一条消息',
        parameters: {
          targetType: '必填："private" 或 "group"',
          targetId: '必填，对方 QQ 号或群号',
          text: '必填，消息文本',
        },
        execute: async (args) => {
          const targetType = String(args.targetType ?? 'private');
          const targetId = String(args.targetId ?? '').trim();
          const text = String(args.text ?? '').trim();
          if (!targetId || !text) throw new Error('targetId 和 text 不能为空');
          if (!this.isTargetAllowed(targetId)) {
            throw new Error(`目标 ${targetId} 不在用户设置的 QQ 白名单内`);
          }
          if (targetType === 'group') {
            await this.callAction('send_group_msg', { group_id: Number(targetId), message: text });
            return `已向 QQ 群 ${targetId} 发送消息。`;
          }
          await this.callAction('send_private_msg', { user_id: Number(targetId), message: text });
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
          const targetType = String(args.targetType ?? 'private');
          const targetId = String(args.targetId ?? '').trim();
          const source = String(args.source ?? '').trim();
          const caption = String(args.caption ?? '').trim();
          const asSticker = args.asSticker === true;
          if (!targetId || !source) throw new Error('targetId 和 source 不能为空');
          if (!this.isTargetAllowed(targetId)) {
            throw new Error(`目标 ${targetId} 不在用户设置的 QQ 白名单内`);
          }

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

          if (targetType === 'group') {
            await this.callAction('send_group_msg', { group_id: Number(targetId), message: segments }, 20_000);
            return `已向 QQ 群 ${targetId} 发送${asSticker ? '表情包' : '图片'}（${source}）。`;
          }
          await this.callAction('send_private_msg', { user_id: Number(targetId), message: segments }, 20_000);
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
          const targetType = String(args.targetType ?? 'private');
          const targetId = String(args.targetId ?? '').trim();
          const faceRaw = String(args.face ?? '').trim();
          const text = String(args.text ?? '').trim();
          if (!targetId || !faceRaw) throw new Error('targetId 和 face 不能为空');
          if (!this.isTargetAllowed(targetId)) {
            throw new Error(`目标 ${targetId} 不在用户设置的 QQ 白名单内`);
          }
          const faceId = /^\d+$/.test(faceRaw) ? Number(faceRaw) : QQ_FACE_MAP[faceRaw] ?? QQ_FACE_MAP[faceRaw.toLowerCase()];
          if (faceId === undefined) {
            throw new Error(`未识别的表情「${faceRaw}」，支持：${Object.keys(QQ_FACE_MAP).join('、')}，或直接传数字 ID`);
          }
          const segments: Array<{ type: string; data: Record<string, unknown> }> = [];
          if (text) segments.push({ type: 'text', data: { text } });
          segments.push({ type: 'face', data: { id: String(faceId) } });
          if (targetType === 'group') {
            await this.callAction('send_group_msg', { group_id: Number(targetId), message: segments });
            return `已向 QQ 群 ${targetId} 发送表情 [${faceRaw}(id=${faceId})]。`;
          }
          await this.callAction('send_private_msg', { user_id: Number(targetId), message: segments });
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
            if (!this.isTargetAllowed(String(groupId))) throw new Error(`群 ${groupId} 不在白名单内`);
            await this.callAction('group_poke', { group_id: groupId, user_id: userId });
            return `已在群 ${groupId} 里戳了戳 ${userId}！`;
          }
          if (!this.isTargetAllowed(String(userId))) throw new Error(`好友 ${userId} 不在白名单内`);
          await this.callAction('friend_poke', { user_id: userId });
          return `已私聊戳了戳好友 ${userId}！`;
        },
      },
    ];
  }
}
