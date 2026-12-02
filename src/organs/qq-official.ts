import { EventEmitter } from 'node:events';
import type { ToolDefinition } from './types.ts';

export interface OfficialQqConfig {
  enabled: boolean;
  appId: string;
  appSecret: string;
  sandbox?: boolean;
  allowedTargets?: string;
}

export interface OfficialQqMessage {
  id: string;
  messageType: 'private' | 'group' | 'channel';
  userId: string;
  groupId?: string;
  channelId?: string;
  senderName: string;
  text: string;
  timeMs: number;
  msgId: string;
}

export interface OfficialQqStatus {
  connected: boolean;
  enabled: boolean;
  wsUrl: string;
  selfId: string;
  botName: string;
  bufferedMessages: number;
  lastError: string;
}

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API_BASE_PROD = 'https://api.sgroup.qq.com';
const API_BASE_SANDBOX = 'https://sandbox.api.sgroup.qq.com';

// Intents: GROUP_AND_C2C_EVENT (1 << 25) | PUBLIC_GUILD_MESSAGES (1 << 30) | DIRECT_MESSAGE (1 << 12)
const DEFAULT_INTENTS = (1 << 25) | (1 << 30) | (1 << 12);
const CREDENTIAL_CODES = new Set([10004, 100007, 100016, 11244]);

/**
 * Native zero-dependency Tencent Official QQ Bot client (OpenAPI v2 + WebSocket Gateway).
 * Uses Node 24's built-in fetch and WebSocket — no third-party bridge required.
 */
export class OfficialQqBotClient extends EventEmitter {
  private config: OfficialQqConfig = {
    enabled: false,
    appId: '',
    appSecret: '',
    sandbox: false,
    allowedTargets: '',
  };
  private ws: WebSocket | null = null;
  private connected = false;
  private selfId = '';
  private botName = '';
  private lastError = '';
  private accessToken = '';
  private tokenExpiresAt = 0;
  private sessionId = '';
  private lastSeq: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connecting = false;
  private buffer: OfficialQqMessage[] = [];
  private latestMsgByTarget = new Map<string, { msgId: string; seq: number; timeMs: number }>();

  configure(cfg: OfficialQqConfig): void {
    const changed =
      this.config.enabled !== cfg.enabled ||
      this.config.appId !== cfg.appId ||
      this.config.appSecret !== cfg.appSecret ||
      !!this.config.sandbox !== !!cfg.sandbox;
    this.config = { ...cfg };
    if (!cfg.enabled) {
      this.disconnect();
      return;
    }
    if (changed || (!this.connected && !this.connecting)) {
      this.accessToken = '';
      this.tokenExpiresAt = 0;
      this.sessionId = '';
      this.lastSeq = null;
      this.disconnect();
      void this.connect();
    }
  }

  private apiBase(): string {
    return this.config.sandbox ? API_BASE_SANDBOX : API_BASE_PROD;
  }

  getStatus(): OfficialQqStatus {
    return {
      connected: this.connected,
      enabled: this.config.enabled,
      wsUrl: this.apiBase(),
      selfId: this.selfId || this.config.appId,
      botName: this.botName,
      bufferedMessages: this.buffer.length,
      lastError: this.lastError,
    };
  }

  getRecentMessages(limit = 20): OfficialQqMessage[] {
    return this.buffer.slice(-Math.max(1, Math.min(100, limit)));
  }

  private allowedTargetSet(): Set<string> | null {
    const raw = (this.config.allowedTargets || '').trim();
    if (!raw) return null;
    const items = raw
      .split(/[\s,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return items.length ? new Set(items) : null;
  }

  private async ensureAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiresAt) {
      return this.accessToken;
    }
    const appId = this.config.appId.trim();
    const clientSecret = this.config.appSecret.trim();
    if (!appId || !clientSecret) {
      throw new Error('请填写 QQ 官方机器人的 AppID 和 AppSecret');
    }
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId, clientSecret }),
      signal: AbortSignal.timeout(12_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number | string;
      code?: number;
      message?: string;
    };
    if (!res.ok || !data.access_token) {
      const code = data.code ?? res.status;
      if (typeof data.code === 'number' && CREDENTIAL_CODES.has(data.code)) {
        throw new Error(`AUTH_FATAL: AppID 或 AppSecret 不正确（错误码 ${code}）`);
      }
      throw new Error(`获取 QQ Bot Token 失败 (${code}): ${data.message || res.statusText}`);
    }
    const expiresSec = Math.max(120, Number(data.expires_in) || 7200);
    this.accessToken = data.access_token;
    this.tokenExpiresAt = Date.now() + (expiresSec - 90) * 1000;
    return this.accessToken;
  }

  private async apiRequest<T = any>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const token = await this.ensureAccessToken();
    const res = await fetch(`${this.apiBase()}${path}`, {
      method,
      headers: {
        authorization: `QQBot ${token}`,
        'content-type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { message: text.slice(0, 200) };
    }
    if (!res.ok) {
      const code = json?.code ?? res.status;
      if (code === 40023002) {
        throw new Error(
          'IP 白名单拦截 [40023002]：请点击下方「检测本机国内 IP」，并把 IP 添加到 QQ 开放平台 (q.qq.com) → 开发设置 → IP 白名单',
        );
      }
      if (code === 40023001) {
        throw new Error('接口调用太频繁 [40023001]，稍后自动重试…');
      }
      throw new Error(`QQ 官方接口报错 [${code}]: ${json?.message || res.statusText}`);
    }
    return json as T;
  }

  async connect(): Promise<void> {
    if (!this.config.enabled || this.connecting) return;
    if (!this.config.appId.trim() || !this.config.appSecret.trim()) {
      this.lastError = '请先填写 QQ 官方机器人的 AppID 和 AppSecret';
      this.emit('status', this.getStatus());
      return;
    }

    this.connecting = true;
    this.lastError = '';
    this.emit('status', this.getStatus());

    try {
      const gw = await this.apiRequest<{ url?: string }>('GET', '/gateway');
      if (!gw.url) throw new Error('未获取到 QQ Bot WebSocket 网关地址');
      if (!this.config.enabled) {
        this.connecting = false;
        return;
      }

      const token = await this.ensureAccessToken();
      const ws = new WebSocket(gw.url);
      this.ws = ws;

      ws.addEventListener('message', (ev) => {
        try {
          const payload = JSON.parse(String(ev.data)) as {
            op: number;
            s?: number;
            t?: string;
            d?: any;
          };
          this.handleGatewayPayload(ws, token, payload);
        } catch {
          // ignore malformed payload
        }
      });

      ws.addEventListener('error', () => {
        this.lastError = 'QQ 官方 WebSocket 网关连接中断，将自动重连';
        this.emit('status', this.getStatus());
      });

      ws.addEventListener('close', (ev) => {
        if (this.ws === ws) this.ws = null;
        this.stopHeartbeat();
        this.connected = false;
        this.connecting = false;
        if (ev.code === 4004 || ev.code === 4014) {
          this.lastError =
            ev.code === 4014
              ? '权限 Intent 被拒 (4014)：请在 QQ 开放平台确认机器人已开启群聊/私聊或频道事件权限'
              : '鉴权失败 (4004)：请检查 AppID 与 AppSecret 是否匹配';
          this.emit('status', this.getStatus());
          return;
        }
        this.emit('status', this.getStatus());
        if (this.config.enabled) this.scheduleReconnect(12_000);
      });
    } catch (err) {
      this.connecting = false;
      this.connected = false;
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg.replace(/^AUTH_FATAL:\s*/, '');
      this.emit('status', this.getStatus());
      if (this.config.enabled && !msg.startsWith('AUTH_FATAL:')) {
        const delay = msg.includes('40023001') || msg.includes('40023002') ? 25_000 : 12_000;
        this.scheduleReconnect(delay);
      }
    }
  }

  private handleGatewayPayload(
    ws: WebSocket,
    token: string,
    payload: { op: number; s?: number; t?: string; d?: any },
  ): void {
    if (typeof payload.s === 'number') {
      this.lastSeq = payload.s;
    }

    // OP 10: Hello -> send Identify or Resume and start heartbeat
    if (payload.op === 10) {
      const interval = Math.max(10_000, Number(payload.d?.heartbeat_interval) || 41_250);
      if (this.sessionId && this.lastSeq !== null) {
        ws.send(
          JSON.stringify({
            op: 6,
            d: { token: `QQBot ${token}`, session_id: this.sessionId, seq: this.lastSeq },
          }),
        );
      } else {
        ws.send(
          JSON.stringify({
            op: 2,
            d: {
              token: `QQBot ${token}`,
              intents: DEFAULT_INTENTS,
              shard: [0, 1],
            },
          }),
        );
      }
      this.startHeartbeat(ws, interval);
      return;
    }

    // OP 7: Reconnect
    if (payload.op === 7) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      return;
    }

    // OP 9: Invalid session
    if (payload.op === 9) {
      this.sessionId = '';
      this.lastSeq = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
      return;
    }

    // OP 0: Dispatch
    if (payload.op === 0 && payload.t) {
      this.handleDispatch(payload.t, payload.d);
    }
  }

  private handleDispatch(eventType: string, d: any): void {
    if (eventType === 'READY') {
      this.connected = true;
      this.connecting = false;
      this.lastError = '';
      this.sessionId = String(d?.session_id || '');
      this.selfId = String(d?.user?.id || this.config.appId);
      this.botName = String(d?.user?.username || 'QQ Bot');
      this.emit('status', this.getStatus());
      return;
    }

    if (eventType === 'RESUMED') {
      this.connected = true;
      this.connecting = false;
      this.lastError = '';
      this.emit('status', this.getStatus());
      return;
    }

    let item: OfficialQqMessage | null = null;
    const rawContent = String(d?.content || '').replace(/<@!?\d+>/g, '').trim();
    const msgId = String(d?.id || '');
    const timeMs = d?.timestamp ? Date.parse(String(d.timestamp)) || Date.now() : Date.now();

    if (eventType === 'GROUP_AT_MESSAGE_CREATE' || eventType === 'GROUP_MESSAGE_CREATE') {
      const groupId = String(d?.group_openid || '');
      const userId = String(d?.author?.member_openid || d?.author?.id || '');
      if (!groupId || !rawContent) return;
      this.latestMsgByTarget.set(`group:${groupId}`, { msgId, seq: 1, timeMs: Date.now() });
      item = {
        id: msgId || `${Date.now()}`,
        messageType: 'group',
        groupId,
        userId,
        senderName: `群友(${userId.slice(0, 8)})`,
        text: rawContent,
        timeMs,
        msgId,
      };
    } else if (eventType === 'C2C_MESSAGE_CREATE') {
      const userId = String(d?.author?.user_openid || d?.author?.id || '');
      if (!userId || !rawContent) return;
      this.latestMsgByTarget.set(`private:${userId}`, { msgId, seq: 1, timeMs: Date.now() });
      item = {
        id: msgId || `${Date.now()}`,
        messageType: 'private',
        userId,
        senderName: `好友(${userId.slice(0, 8)})`,
        text: rawContent,
        timeMs,
        msgId,
      };
    } else if (eventType === 'AT_MESSAGE_CREATE') {
      const channelId = String(d?.channel_id || '');
      const userId = String(d?.author?.id || '');
      if (!channelId || !rawContent) return;
      this.latestMsgByTarget.set(`channel:${channelId}`, { msgId, seq: 1, timeMs: Date.now() });
      item = {
        id: msgId || `${Date.now()}`,
        messageType: 'channel',
        channelId,
        groupId: channelId,
        userId,
        senderName: String(d?.author?.username || userId),
        text: rawContent,
        timeMs,
        msgId,
      };
    } else if (eventType === 'DIRECT_MESSAGE_CREATE') {
      const guildId = String(d?.guild_id || '');
      const userId = String(d?.author?.id || '');
      if (!guildId || !rawContent) return;
      this.latestMsgByTarget.set(`dm:${guildId}`, { msgId, seq: 1, timeMs: Date.now() });
      item = {
        id: msgId || `${Date.now()}`,
        messageType: 'private',
        userId: `dm:${guildId}`,
        senderName: String(d?.author?.username || userId),
        text: rawContent,
        timeMs,
        msgId,
      };
    }

    if (item) {
      this.buffer.push(item);
      if (this.buffer.length > 200) this.buffer.splice(0, this.buffer.length - 200);
      this.emit('message', item);
    }
  }

  private startHeartbeat(ws: WebSocket, intervalMs: number): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ op: 1, d: this.lastSeq }));
      }
    }, intervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.reconnectTimer || !this.config.enabled) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.config.enabled && !this.connected && !this.connecting) {
        void this.connect();
      }
    }, delayMs);
  }

  disconnect(): void {
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connected = false;
    this.connecting = false;
    this.emit('status', this.getStatus());
  }

  async sendGroupMessage(groupOpenId: string, message: string, msgId?: string): Promise<any> {
    const allowed = this.allowedTargetSet();
    if (allowed && !allowed.has(groupOpenId)) {
      throw new Error(`群 ${groupOpenId} 不在发言白名单内`);
    }
    const cached = this.latestMsgByTarget.get(`group:${groupOpenId}`);
    const useMsgId = msgId?.trim() || cached?.msgId;
    const msgSeq = cached ? cached.seq++ : 1;

    // Support guild channel reply if this id came from AT_MESSAGE_CREATE
    const chanCached = this.latestMsgByTarget.get(`channel:${groupOpenId}`);
    if (!cached && chanCached) {
      return this.apiRequest('POST', `/channels/${encodeURIComponent(groupOpenId)}/messages`, {
        content: message,
        msg_id: msgId?.trim() || chanCached.msgId,
      });
    }

    const body: Record<string, unknown> = {
      content: message,
      msg_type: 0,
      msg_seq: msgSeq,
    };
    if (useMsgId) body.msg_id = useMsgId;
    return this.apiRequest('POST', `/v2/groups/${encodeURIComponent(groupOpenId)}/messages`, body);
  }

  async sendPrivateMessage(userOpenId: string, message: string, msgId?: string): Promise<any> {
    const allowed = this.allowedTargetSet();
    if (allowed && !allowed.has(userOpenId)) {
      throw new Error(`用户 ${userOpenId} 不在发言白名单内`);
    }
    if (userOpenId.startsWith('dm:')) {
      const guildId = userOpenId.slice(3);
      const cached = this.latestMsgByTarget.get(userOpenId);
      return this.apiRequest('POST', `/dms/${encodeURIComponent(guildId)}/messages`, {
        content: message,
        msg_id: msgId?.trim() || cached?.msgId,
      });
    }
    const cached = this.latestMsgByTarget.get(`private:${userOpenId}`);
    const useMsgId = msgId?.trim() || cached?.msgId;
    const msgSeq = cached ? cached.seq++ : 1;
    const body: Record<string, unknown> = {
      content: message,
      msg_type: 0,
      msg_seq: msgSeq,
    };
    if (useMsgId) body.msg_id = useMsgId;
    return this.apiRequest('POST', `/v2/users/${encodeURIComponent(userOpenId)}/messages`, body);
  }

  createTools(): ToolDefinition[] {
    return [
      {
        name: 'qq_get_status',
        organ: 'qq',
        description: '查看 QQ 官方机器人的连接状态和最近缓存消息数。',
        parameters: {},
        execute: async () => JSON.stringify(this.getStatus(), null, 2),
      },
      {
        name: 'qq_read_recent',
        organ: 'qq',
        description: '读取 QQ 官方机器人最近收到的群 @ 消息和私聊消息（附带回复所需的 groupId / userId）。',
        parameters: {
          limit: '可选，返回最近条数，默认 20',
        },
        execute: async (args) => {
          const limit = Math.max(1, Math.min(80, Number(args.limit) || 20));
          const list = this.buffer.slice(-limit);
          if (!list.length) {
            return `QQ 官方机器人当前暂无新消息（连接状态=${this.connected ? `已连接:${this.botName}` : '未连接'}）。`;
          }
          return list
            .map((m) => {
              const t = new Date(m.timeMs).toLocaleTimeString('zh-CN');
              const target =
                m.messageType === 'group'
                  ? `群(group_id=${m.groupId})`
                  : m.messageType === 'channel'
                    ? `频道(group_id=${m.channelId})`
                    : `私聊(user_id=${m.userId})`;
              return `[${t}] ${target} ${m.senderName}: ${m.text}`;
            })
            .join('\n');
        },
      },
      {
        name: 'qq_send_group',
        organ: 'qq',
        description: '通过 QQ 官方机器人向指定群（group_openid）或频道回复消息。',
        parameters: {
          group_id: '消息里的 group_openid 或 channel_id',
          message: '要发送的回复文本',
        },
        execute: async (args) => {
          const groupId = String(args.group_id || '').trim();
          const message = String(args.message || '').trim();
          if (!groupId || !message) throw new Error('请提供 group_id 和 message');
          await this.sendGroupMessage(groupId, message);
          return `已通过 QQ 官方机器人向群 ${groupId} 发送回复。`;
        },
      },
      {
        name: 'qq_send_private',
        organ: 'qq',
        description: '通过 QQ 官方机器人向指定私聊用户（user_openid）回复消息。',
        parameters: {
          user_id: '消息里的 user_openid',
          message: '要发送的回复文本',
        },
        execute: async (args) => {
          const userId = String(args.user_id || '').trim();
          const message = String(args.message || '').trim();
          if (!userId || !message) throw new Error('请提供 user_id 和 message');
          await this.sendPrivateMessage(userId, message);
          return `已通过 QQ 官方机器人向用户 ${userId} 发送回复。`;
        },
      },
    ];
  }
}
