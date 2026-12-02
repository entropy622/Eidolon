import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { ToolDefinition } from './types.ts';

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
            const text =
              typeof data.raw_message === 'string' && data.raw_message
                ? data.raw_message
                : Array.isArray(data.message)
                  ? data.message.map((seg: any) => (seg.type === 'text' ? seg.data?.text ?? '' : `[${seg.type}]`)).join('')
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

  createTools(): ToolDefinition[] {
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
    ];
  }
}
