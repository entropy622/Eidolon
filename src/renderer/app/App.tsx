import React, { useEffect, useRef, useState } from 'react';
import { PROVIDER_LIST, PROVIDER_PRESETS } from '../../core/providers.ts';
import type {
  AvatarCatalog,
  BranchInfo,
  ChatMessage,
  EidolonSettings,
  ExperimentMode,
  GoalItem,
  MemoryItem,
  ProviderId,
  RuntimeSnapshot,
  TransitionRecord,
} from '../../core/types.ts';

declare const window: {
  eidolon: {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<any>;
    listen: (name: string, cb: (e: { payload: any }) => void) => Promise<() => void>;
  };
};

interface WorldState {
  sandboxRoot: string;
  browser: { open: boolean; visible: boolean; url: string; title: string };
  qq: { connected: boolean; enabled: boolean; wsUrl: string; selfId: string; bufferedMessages: number; lastError: string };
  qqRecent: Array<{ id: string; messageType: string; userId: string; groupId?: string; senderName: string; text: string; timeMs: number }>;
  qqQr?: { phase: string; qrDataUrl?: string; url?: string; appId?: string; message?: string };
  qqBridgeInstalled?: boolean;
  qqBridgeExe?: string;
  tools: Array<{ name: string; organ: string; description: string }>;
}

interface AppState {
  snapshot: RuntimeSnapshot & { liveToolStatus?: string };
  messages: ChatMessage[];
  transitions: TransitionRecord[];
  memories: MemoryItem[];
  goals: GoalItem[];
  world: WorldState;
  envKeys?: Record<string, boolean>;
  envFilePath?: string;
  avatarRegistry: Record<string, { name: string; author: string }>;
  catalog: AvatarCatalog;
  avatarState: { layers: Record<string, boolean> };
  avatarError: string;
  error: string;
  modelPaths: Record<string, string>;
  modelFile: string;
}

type TabId = 'chat' | 'world' | 'memory' | 'settings' | 'avatar' | 'lab';

const MODE_LABELS: Record<ExperimentMode, string> = {
  reactive: '仅被动回复',
  heartbeat: '固定定时唤醒',
  self_scheduling: '自主决定何时醒来',
  self_directed: '完整自主模式（推荐）',
};

const PHASE_LABELS: Record<string, string> = {
  sleeping: '安静待机',
  pondering: '思考中',
  exploring: '正在逛逛',
  consolidating: '整理记忆中',
  speaking: '回复中',
  paused: '已暂停',
};

function formatCountdown(targetMs: number | null, nowMs: number): string {
  if (!targetMs) return '';
  const diff = Math.max(0, Math.round((targetMs - nowMs) / 1000));
  if (diff < 60) return `${diff}秒后醒来看看`;
  const m = Math.floor(diff / 60);
  if (m < 60) return `${m}分钟后醒来看看`;
  return `${Math.floor(m / 60)}小时后醒来看看`;
}

export function App() {
  const [tab, setTab] = useState<TabId>('chat');
  const [appState, setAppState] = useState<AppState | null>(null);
  const [notice, setNotice] = useState('');
  const [localError, setLocalError] = useState('');
  const [nowMs, setNowMs] = useState(Date.now());
  const [portraitRev, setPortraitRev] = useState(0);

  // Chat state
  const [chatInput, setChatInput] = useState('');
  const streamEndRef = useRef<HTMLDivElement>(null);

  // World Browser & QQ IP helper
  const [browserUrlInput, setBrowserUrlInput] = useState('https://www.bilibili.com');
  const [detectedIp, setDetectedIp] = useState('');
  const [detectingIp, setDetectingIp] = useState(false);

  // Lab state
  const [signalInput, setSignalInput] = useState('');
  const [forkName, setForkName] = useState('');
  const [expRunning, setExpRunning] = useState(false);
  const [benchmarkResult, setBenchmarkResult] = useState<any>(null);
  const [identityResult, setIdentityResult] = useState<any>(null);

  // Memory / Goal state
  const [memDraft, setMemDraft] = useState('');
  const [memTier, setMemTier] = useState<'semantic' | 'episodic'>('semantic');
  const [goalTitle, setGoalTitle] = useState('');
  const [goalRationale, setGoalRationale] = useState('');

  // Settings & Connection test state
  const [settingsDraft, setSettingsDraft] = useState<EidolonSettings | null>(null);
  const [testingConn, setTestingConn] = useState(false);
  const [connResult, setConnResult] = useState<{ ok: boolean; latencyMs: number; reply: string; error?: string } | null>(null);

  // Avatar debug state
  const [mix, setMix] = useState<Record<string, number>>({});
  const [params, setParams] = useState<Record<string, number>>({});
  const [modelPathDraft, setModelPathDraft] = useState('');

  useEffect(() => {
    let live = true;
    const offs: Array<() => void> = [];
    window.eidolon
      .invoke('get_state')
      .then((s: AppState) => {
        if (!live) return;
        setAppState(s);
        setSettingsDraft(s.snapshot.settings);
        setModelPathDraft(s.modelPaths?.[s.snapshot.settings.avatar] || '');
      })
      .catch((e) => setLocalError(String(e)));

    void window.eidolon.listen('eidolon-state', ({ payload }) => {
      if (live) setAppState(payload);
    }).then((off) => {
      if (live) offs.push(off);
      else off();
    });
    void window.eidolon.listen('eidolon-portrait', () => {
      if (live) setPortraitRev(Date.now());
    }).then((off) => {
      if (live) offs.push(off);
      else off();
    });

    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    return () => {
      live = false;
      clearInterval(tick);
      for (const off of offs) off();
    };
  }, []);

  useEffect(() => {
    if (tab === 'chat') {
      streamEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [appState?.messages.length, tab]);

  useEffect(() => {
    if (appState?.snapshot.settings && !settingsDraft) {
      setSettingsDraft(appState.snapshot.settings);
    }
  }, [appState?.snapshot.settings]);

  useEffect(() => {
    if (appState?.world.qqQr?.phase === 'complete' && appState.snapshot.settings) {
      setSettingsDraft(appState.snapshot.settings);
    }
  }, [appState?.world.qqQr?.phase, appState?.world.qqQr?.appId]);

  const run = async (fn: () => Promise<unknown>, okMsg = '') => {
    setLocalError('');
    setNotice('');
    try {
      await fn();
      if (okMsg) setNotice(okMsg);
    } catch (e) {
      setLocalError(String(e instanceof Error ? e.message : e));
    }
  };

  if (!appState) {
    return (
      <div className="app-shell">
        <div className="scroll-pane">
          <div className="container">
            <div className="card">正在唤醒 Eidolon…</div>
          </div>
        </div>
      </div>
    );
  }

  const { snapshot, messages, transitions, memories, goals, world, catalog, avatarRegistry } = appState;
  const { settings, metabolic, selfModel, chain, branches } = snapshot;
  const activeBranch = branches.find((b) => b.id === snapshot.activeBranchId);
  const activePreset = PROVIDER_PRESETS[settings.provider] ?? PROVIDER_PRESETS.custom;
  const draftPreset = settingsDraft ? (PROVIDER_PRESETS[settingsDraft.provider] ?? PROVIDER_PRESETS.custom) : activePreset;
  const draftEnvDetected = Boolean(draftPreset.envKey && appState.envKeys?.[draftPreset.envKey]);
  const isMockMode = settings.provider === 'mock';
  const budgetPct = Math.min(100, Math.round((metabolic.tokensUsedToday / Math.max(1, metabolic.dailyTokenBudget)) * 100));

  const sendChat = () => {
    const text = chatInput.trim();
    if (!text) return;
    setChatInput('');
    void run(() => window.eidolon.invoke('send_message', { text }));
  };

  const applySettingsPatch = (patch: Partial<EidolonSettings>, msg = '设置已保存') =>
    run(async () => {
      const next: AppState = await window.eidolon.invoke('update_settings', { patch });
      setSettingsDraft(next.snapshot.settings);
    }, msg);

  const testConnection = async () => {
    if (!settingsDraft) return;
    setTestingConn(true);
    setConnResult(null);
    setLocalError('');
    try {
      const res = await window.eidolon.invoke('test_llm_connection', {
        provider: settingsDraft.provider,
        model: settingsDraft.model,
        baseUrl: settingsDraft.baseUrl,
        apiKey: settingsDraft.apiKey,
      });
      setConnResult(res);
    } catch (e) {
      setConnResult({ ok: false, latencyMs: 0, reply: '', error: String(e instanceof Error ? e.message : e) });
    } finally {
      setTestingConn(false);
    }
  };

  const statusText = snapshot.liveToolStatus
    ? snapshot.liveToolStatus
    : isMockMode
      ? '离线演示模式（未接大模型）'
      : [PHASE_LABELS[snapshot.phase] || snapshot.phase, formatCountdown(snapshot.nextWakeupAtMs, nowMs)].filter(Boolean).join(' · ');

  return (
    <div className="app-shell">
      <header className="titlebar">
        <div className="titlebar-drag" onDoubleClick={() => void window.eidolon.invoke('window_action', { action: 'maximize' })}>
          <img className="portrait" src={`/portrait.png?v=${portraitRev}`} alt="Eidolon" draggable={false} />
          <span className="brand-title">Eidolon</span>
          <span className={`presence-pill ${snapshot.busy ? 'is-busy' : ''} ${snapshot.phase === 'paused' ? 'is-paused' : ''}`}>
            <span className="presence-dot" />
            {statusText}
          </span>
        </div>

        <nav className="nav-tabs" aria-label="主导航">
          {(
            [
              ['chat', '聊天'],
              ['world', '世界与QQ'],
              ['memory', '记忆'],
              ['settings', '设置'],
              ['avatar', '形象'],
              ['lab', '实验'],
            ] as Array<[TabId, string]>
          ).map(([id, label]) => (
            <button key={id} type="button" aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </nav>

        <div className="win-controls">
          <button type="button" title="最小化" onClick={() => void window.eidolon.invoke('window_action', { action: 'minimize' })}>
            —
          </button>
          <button type="button" title="最大化" onClick={() => void window.eidolon.invoke('window_action', { action: 'maximize' })}>
            □
          </button>
          <button type="button" className="close" title="隐藏到托盘" onClick={() => void window.eidolon.invoke('window_action', { action: 'close' })}>
            ×
          </button>
        </div>
      </header>

      {(localError || appState.error || appState.avatarError) && (
        <div className="banner error" role="alert">
          <span>{localError || appState.error || appState.avatarError}</span>
          <button
            type="button"
            className="btn danger"
            style={{ minHeight: 28, padding: '2px 10px' }}
            onClick={() => {
              setLocalError('');
              void window.eidolon.invoke('clear_error');
            }}
          >
            关闭
          </button>
        </div>
      )}
      {notice && (
        <div className="banner notice" role="status">
          <span>{notice}</span>
          <button type="button" className="btn ghost" style={{ minHeight: 28, padding: '2px 10px' }} onClick={() => setNotice('')}>
            好
          </button>
        </div>
      )}

      <main className="main-area">
        {/* ================= TAB 1: CHAT ================= */}
        {tab === 'chat' && (
          <div className="chat-layout">
            <div className="row" style={{ marginBottom: 8 }}>
              <span className="meta">
                {isMockMode ? (
                  <>当前未接大模型 API（离线演示中）</>
                ) : (
                  <>当前模型：{activePreset.label.split('（')[0]} · <code>{settings.model}</code>{world.qq.connected ? ' · QQ 已连接' : ''}</>
                )}
              </span>
              <div className="actions">
                {snapshot.busy ? (
                  <button type="button" className="btn danger" onClick={() => void window.eidolon.invoke('abort_cycle')}>
                    先停一下
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() => void run(() => window.eidolon.invoke('open_world_browser'))}
                    >
                      打开浏览器
                    </button>
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() => void run(() => window.eidolon.invoke('wake_now', { kind: 'self_wakeup', reason: '手动叫她醒来看看' }))}
                    >
                      让她自己逛逛
                    </button>
                  </>
                )}
              </div>
            </div>

            {isMockMode && (
              <div className="card" style={{ marginBottom: 10, padding: '14px 18px', background: '#eef2ff' }}>
                <div className="row">
                  <div>
                    <b style={{ fontSize: 14, color: '#3730a3' }}>还没接大模型 API Key 哦～</b>
                    <p className="meta" style={{ marginTop: 3 }}>
                      现在是本地离线演示回复（所以说话很机械）。去设置里选 DeepSeek / OpenAI / Claude / Gemini / 硅基流动 / 通义千问等填一下 Key，她就能正常和你聊天了！
                    </p>
                  </div>
                  <button type="button" className="btn primary" onClick={() => setTab('settings')}>
                    去配置 API Key
                  </button>
                </div>
              </div>
            )}

            <div className="chat-stream">
              {messages.length === 0 ? (
                <div className="card" style={{ marginTop: 24 }}>
                  <h2>你好呀，我是 Eidolon</h2>
                  <p className="meta" style={{ fontSize: 13 }}>
                    我在这里有自己的小房间（可以写日记和笔记）、一个能保持登录态的内置浏览器，还能连上 QQ 和你聊天。
                    {isMockMode ? '先点上方「去配置 API Key」给我接上大脑，我们就可以开始聊天啦～' : '随便说点什么吧，或者让我去浏览器里看看今天有什么新鲜事～'}
                  </p>
                </div>
              ) : (
                messages.map((m) => (
                  <div key={m.id} className={`msg ${m.role}`}>
                    <div>{m.text}</div>
                    <div className="msg-meta">
                      {m.proactive && <span className="badge proactive">主动发来</span>}
                      <span>{new Date(m.createdAtMs).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
                    </div>
                  </div>
                ))
              )}
              <div ref={streamEndRef} />
            </div>

            <div className="composer">
              <textarea
                placeholder={
                  snapshot.busy
                    ? '她正在逛/思考中，你也可以随时插话发消息（Enter 发送，Shift+Enter 换行）…'
                    : '和她聊点什么…（Enter 发送，Shift+Enter 换行）'
                }
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    sendChat();
                  }
                }}
              />
              <div className="row" style={{ justifyContent: snapshot.busy ? 'space-between' : 'flex-end' }}>
                {snapshot.busy && (
                  <span className="meta">{snapshot.liveToolStatus || '正在思考中…（发送后会立刻看到你的新消息）'}</span>
                )}
                <button type="button" className="btn primary" disabled={!chatInput.trim()} onClick={sendChat}>
                  {snapshot.busy ? '插话发送' : '发送'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB 2: WORLD & QQ ================= */}
        {tab === 'world' && settingsDraft && (
          <div className="scroll-pane">
            <div className="container">
              {/* QQ Bridge: Official QQ Bot (Direct) + OneBot v11 */}
              <div className="card">
                <div className="row">
                  <div>
                    <h2>QQ 连接（支持官方 QQ 机器人直连 / OneBot v11）</h2>
                    <p className="meta">
                      推荐用「QQ 官方机器人」直接填 AppID 和 AppSecret 直连腾讯官方接口，不需要开任何第三方软件；也可以切到 OneBot v11 接个人 QQ。
                    </p>
                  </div>
                  <span className={`badge ${world.qq.connected ? 'causal' : 'silent'}`}>
                    {world.qq.connected ? `已连接 (${world.qq.selfId || 'QQ'})` : world.qq.enabled ? '连接中…' : '未启用'}
                  </span>
                </div>

                <div className="actions" style={{ marginTop: 12 }}>
                  <button
                    type="button"
                    className="btn ghost"
                    aria-pressed={settingsDraft.qqMode === 'official'}
                    onClick={() => setSettingsDraft({ ...settingsDraft, qqMode: 'official' })}
                  >
                    QQ 官方机器人（直连 · 推荐）
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    aria-pressed={settingsDraft.qqMode === 'onebot'}
                    onClick={() => setSettingsDraft({ ...settingsDraft, qqMode: 'onebot' })}
                  >
                    OneBot v11（个人 QQ / LuckyLillia / NapCat）
                  </button>
                </div>

                {world.qq.lastError && <p className="meta" style={{ color: '#b94b78', marginTop: 10 }}>{world.qq.lastError}</p>}

                {settingsDraft.qqMode === 'official' ? (
                  <>
                    <div className="stat-box" style={{ marginTop: 12 }}>
                      <div className="row">
                        <div>
                          <div className="stat-label">手机 QQ 扫码一键绑定（或下方手动填 AppID/Secret）</div>
                          <p className="meta" style={{ marginTop: 4 }}>
                            点右侧「手机 QQ 扫码绑定」会直接生成腾讯官方绑定二维码，扫完自动拿到 AppID & AppSecret 并直连！
                            如果提示 IP 白名单拦截，再把本机国内 IP 填进 <code>q.qq.com</code> 即可。
                          </p>
                          {detectedIp && (
                            <p style={{ margin: '6px 0 0', fontSize: 13, color: '#065f46' }}>
                              ✅ 当前国内出口 IP：<code>{detectedIp}</code>（请填进 q.qq.com → 开发设置 → IP 白名单）
                            </p>
                          )}
                        </div>
                        <div className="actions">
                          {world.qqQr?.phase === 'starting' || world.qqQr?.phase === 'waiting' ? (
                            <button
                              type="button"
                              className="btn danger"
                              onClick={() => void run(() => window.eidolon.invoke('cancel_qq_qr_bind'))}
                            >
                              取消扫码
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn primary"
                              onClick={() => void run(() => window.eidolon.invoke('start_qq_qr_bind'))}
                            >
                              手机 QQ 扫码绑定
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn ghost"
                            disabled={detectingIp}
                            onClick={() =>
                              void run(async () => {
                                setDetectingIp(true);
                                try {
                                  const res = await window.eidolon.invoke('detect_public_ip');
                                  setDetectedIp(res?.ip || '检测失败');
                                } finally {
                                  setDetectingIp(false);
                                }
                              })
                            }
                          >
                            {detectingIp ? '检测中…' : '检测本机国内 IP'}
                          </button>
                        </div>
                      </div>

                      {world.qqQr && world.qqQr.phase !== 'idle' && (
                        <div
                          style={{
                            marginTop: 12,
                            padding: 14,
                            borderRadius: 14,
                            background: '#fff',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 16,
                            flexWrap: 'wrap',
                          }}
                        >
                          {world.qqQr.qrDataUrl && (
                            <img
                              src={world.qqQr.qrDataUrl}
                              alt="QQ 官方机器人扫码绑定二维码"
                              style={{ width: 180, height: 180, borderRadius: 10, border: '1px solid #e2e8f0' }}
                            />
                          )}
                          <div style={{ flex: 1, minWidth: 200 }}>
                            <div
                              style={{
                                fontSize: 14,
                                fontWeight: 600,
                                color:
                                  world.qqQr.phase === 'complete'
                                    ? '#065f46'
                                    : world.qqQr.phase === 'failed' || world.qqQr.phase === 'expired'
                                      ? '#b91c1c'
                                      : '#3730a3',
                              }}
                            >
                              {world.qqQr.phase === 'starting' && '正在生成腾讯官方二维码…'}
                              {world.qqQr.phase === 'waiting' && '等待手机 QQ 扫码确认…'}
                              {world.qqQr.phase === 'complete' && `✅ 绑定成功（AppID: ${world.qqQr.appId}）`}
                              {world.qqQr.phase === 'expired' && '二维码已过期'}
                              {world.qqQr.phase === 'failed' && '扫码绑定失败'}
                              {world.qqQr.phase === 'cancelled' && '已取消扫码'}
                            </div>
                            {world.qqQr.message && (
                              <p className="meta" style={{ marginTop: 6 }}>
                                {world.qqQr.message}
                              </p>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="grid-2" style={{ marginTop: 12 }}>
                      <label className="field">
                        <span>机器人 AppID</span>
                        <input
                          value={settingsDraft.qqBotAppId}
                          onChange={(e) => setSettingsDraft({ ...settingsDraft, qqBotAppId: e.target.value })}
                          placeholder="例如 102659972"
                        />
                      </label>
                      <label className="field">
                        <span>机器人 AppSecret</span>
                        <input
                          type="password"
                          value={settingsDraft.qqBotAppSecret}
                          onChange={(e) => setSettingsDraft({ ...settingsDraft, qqBotAppSecret: e.target.value })}
                          placeholder="在 q.qq.com 开发设置里获取"
                        />
                      </label>
                      <label className="field" style={{ gridColumn: '1 / -1' }}>
                        <span>可选发言白名单（group_openid / user_openid，逗号分隔；留空 = 不限制）</span>
                        <input value={settingsDraft.qqAllowedTargets} onChange={(e) => setSettingsDraft({ ...settingsDraft, qqAllowedTargets: e.target.value })} placeholder="留空表示不加限制" />
                      </label>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="stat-box" style={{ marginTop: 12 }}>
                      <div className="row">
                        <div>
                          <div className="stat-label">OneBot v11 个人 QQ 接入（端口 3001）</div>
                          <p className="meta" style={{ marginTop: 4 }}>
                            1. 启动 LuckyLillia → 2. 在「NTQQ 协议」扫码登录个人 QQ → 3. 确认「OneBot 11」正向 WebSocket 端口为 3001 → 4. 点下方保存连接。
                          </p>
                        </div>
                        {world.qqBridgeInstalled && (
                          <button
                            type="button"
                            className="btn"
                            onClick={() => void run(() => window.eidolon.invoke('launch_qq_bridge'), '已启动 LuckyLillia')}
                          >
                            启动 LuckyLillia
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="grid-2" style={{ marginTop: 12 }}>
                      <label className="field">
                        <span>本地 WebSocket 地址（默认 3001）</span>
                        <input value={settingsDraft.qqWsUrl} onChange={(e) => setSettingsDraft({ ...settingsDraft, qqWsUrl: e.target.value })} placeholder="ws://127.0.0.1:3001" />
                      </label>
                      <label className="field">
                        <span>Access Token（默认留空）</span>
                        <input type="password" value={settingsDraft.qqAccessToken} onChange={(e) => setSettingsDraft({ ...settingsDraft, qqAccessToken: e.target.value })} placeholder="如果桥接器没设密码就留空" />
                      </label>
                      <label className="field" style={{ gridColumn: '1 / -1' }}>
                        <span>可选发言白名单（QQ 号 / 群号，逗号分隔；留空 = 不限制）</span>
                        <input value={settingsDraft.qqAllowedTargets} onChange={(e) => setSettingsDraft({ ...settingsDraft, qqAllowedTargets: e.target.value })} placeholder="留空表示不加限制" />
                      </label>
                    </div>
                  </>
                )}

                <div className="row" style={{ marginTop: 12 }}>
                  <div className="actions">
                    <button
                      type="button"
                      className="btn"
                      aria-pressed={settings.qqEnabled}
                      onClick={() => void applySettingsPatch({ qqEnabled: !settings.qqEnabled }, settings.qqEnabled ? '已关闭 QQ 连接' : '已开启 QQ 连接')}
                    >
                      QQ 连接：{settings.qqEnabled ? '开启' : '关闭'}
                    </button>
                    <button type="button" className="btn" aria-pressed={settingsDraft.qqAutoWakeOnMessage} onClick={() => setSettingsDraft({ ...settingsDraft, qqAutoWakeOnMessage: !settingsDraft.qqAutoWakeOnMessage })}>
                      收到 QQ 消息自动醒来：{settingsDraft.qqAutoWakeOnMessage ? '开启' : '关闭'}
                    </button>
                    {settingsDraft.qqMode === 'official' && (
                      <button type="button" className="btn ghost" aria-pressed={settingsDraft.qqBotSandbox} onClick={() => setSettingsDraft({ ...settingsDraft, qqBotSandbox: !settingsDraft.qqBotSandbox })}>
                        沙箱环境：{settingsDraft.qqBotSandbox ? '是' : '否（正式）'}
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() =>
                      void applySettingsPatch(
                        {
                          qqEnabled: true,
                          qqMode: settingsDraft.qqMode,
                          qqBotAppId: settingsDraft.qqBotAppId,
                          qqBotAppSecret: settingsDraft.qqBotAppSecret,
                          qqBotSandbox: settingsDraft.qqBotSandbox,
                          qqWsUrl: settingsDraft.qqWsUrl,
                          qqAccessToken: settingsDraft.qqAccessToken,
                          qqAutoWakeOnMessage: settingsDraft.qqAutoWakeOnMessage,
                          qqAllowedTargets: settingsDraft.qqAllowedTargets,
                        },
                        settingsDraft.qqMode === 'official' ? 'QQ 官方机器人配置已保存，正在直连…' : 'OneBot v11 配置已保存，正在连接…',
                      )
                    }
                  >
                    保存并连接 QQ
                  </button>
                </div>

                {world.qqRecent.length > 0 && (
                  <div className="stat-box" style={{ marginTop: 12 }}>
                    <div className="stat-label">最近收到的 QQ 消息（共 {world.qq.bufferedMessages} 条）</div>
                    {world.qqRecent.slice(-5).map((m) => (
                      <p key={m.id} className="meta" style={{ marginTop: 4 }}>
                        [{m.messageType === 'group' ? `群 ${m.groupId}` : '私聊'}] <b>{m.senderName}</b>: {m.text}
                      </p>
                    ))}
                  </div>
                )}
              </div>

              {/* Persistent Built-in World Browser */}
              <div className="card">
                <div className="row">
                  <div>
                    <h2>内置浏览器（自动保存登录状态）</h2>
                    <p className="meta">
                      你在这里登录 B 站 / X / GitHub / 知乎 / 微博后，登录状态会一直保留，她醒来时可以自己去逛网页、看动态。
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn"
                    aria-pressed={settings.worldBrowserEnabled}
                    onClick={() => void applySettingsPatch({ worldBrowserEnabled: !settings.worldBrowserEnabled }, '内置浏览器开关已更新')}
                  >
                    {settings.worldBrowserEnabled ? '已开启' : '已关闭'}
                  </button>
                </div>

                <div className="stat-box" style={{ marginTop: 12 }}>
                  <div className="stat-label">当前网页</div>
                  <p style={{ margin: '4px 0 0', fontSize: 13 }}>
                    {world.browser.open ? `${world.browser.title || '加载中'} · ${world.browser.url}` : '还没打开窗口（点下面按钮打开并登录常用网站）'}
                  </p>
                </div>

                <div className="row" style={{ marginTop: 12 }}>
                  <input
                    style={{ flex: 1, minWidth: 200, background: '#f1f5f9', border: 0, borderRadius: 14, padding: '10px 14px', font: '13px inherit' }}
                    value={browserUrlInput}
                    onChange={(e) => setBrowserUrlInput(e.target.value)}
                    placeholder="https://..."
                  />
                  <div className="actions">
                    <button type="button" className="btn primary" onClick={() => void run(() => window.eidolon.invoke('open_world_browser', { url: browserUrlInput }))}>
                      打开网页
                    </button>
                    {world.browser.visible && (
                      <button type="button" className="btn ghost" onClick={() => void run(() => window.eidolon.invoke('hide_world_browser'))}>
                        隐藏到后台
                      </button>
                    )}
                  </div>
                </div>

                <div className="actions" style={{ marginTop: 10 }}>
                  {[
                    ['B 站', 'https://www.bilibili.com'],
                    ['X (Twitter)', 'https://x.com'],
                    ['GitHub', 'https://github.com'],
                    ['知乎', 'https://www.zhihu.com'],
                    ['微博', 'https://weibo.com'],
                    ['arXiv', 'https://arxiv.org/list/cs.AI/recent'],
                  ].map(([label, url]) => (
                    <button
                      key={url}
                      type="button"
                      className="btn ghost"
                      onClick={() => {
                        setBrowserUrlInput(url);
                        void run(() => window.eidolon.invoke('open_world_browser', { url }));
                      }}
                    >
                      去登录 {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Her Sandbox Room */}
              <div className="card">
                <div className="row">
                  <div>
                    <h2>她的小房间（本地沙盒文件夹）</h2>
                    <p className="meta">
                      她可以在这个独立文件夹里写日记（<code>diary.md</code>）、存笔记、写小脚本运行，不会碰到你电脑上的其他文件。
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn"
                    aria-pressed={settings.sandboxEnabled}
                    onClick={() => void applySettingsPatch({ sandboxEnabled: !settings.sandboxEnabled }, '小房间开关已更新')}
                  >
                    {settings.sandboxEnabled ? '已开启' : '已关闭'}
                  </button>
                </div>
                <div className="stat-box" style={{ marginTop: 12 }}>
                  <div className="row">
                    <div>
                      <div className="stat-label">文件夹位置</div>
                      <div style={{ fontSize: 13, marginTop: 2 }}><code>{world.sandboxRoot}</code></div>
                    </div>
                    <button type="button" className="btn" onClick={() => void run(() => window.eidolon.invoke('open_sandbox_folder'))}>
                      打开文件夹
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB 3: MEMORY & GOALS ================= */}
        {tab === 'memory' && (
          <div className="scroll-pane">
            <div className="container">
              <div className="card">
                <div className="row">
                  <div>
                    <h2>她最近惦记的事情</h2>
                    <p className="meta">她会自己记下感兴趣的事情，你也可以直接添一条想让她留意的事。</p>
                  </div>
                </div>
                <div className="grid-2" style={{ marginTop: 12 }}>
                  <label className="field">
                    <span>想关注什么</span>
                    <input value={goalTitle} onChange={(e) => setGoalTitle(e.target.value)} placeholder="如：每天逛逛 B 站和 arXiv 写条小日记" />
                  </label>
                  <label className="field">
                    <span>备注（可选）</span>
                    <input value={goalRationale} onChange={(e) => setGoalRationale(e.target.value)} placeholder="为什么想关注这件事？" />
                  </label>
                </div>
                <div className="actions" style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={!goalTitle.trim()}
                    onClick={() =>
                      void run(async () => {
                        await window.eidolon.invoke('goal_action', {
                          update: { op: 'add', title: goalTitle, rationale: goalRationale, priority: 4 },
                        });
                        setGoalTitle('');
                        setGoalRationale('');
                      }, '已添加')
                    }
                  >
                    添一条
                  </button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 14 }}>
                  {goals.length === 0 ? (
                    <p className="meta">还没有记下任何目标。</p>
                  ) : (
                    goals.map((g: GoalItem) => (
                      <div key={g.id} className="stat-box">
                        <div className="row">
                          <div>
                            <b>{g.title}</b> <span className={`badge ${g.status === 'active' ? 'speak' : 'silent'}`}>{g.status === 'active' ? '进行中' : g.status}</span>
                          </div>
                          {g.status === 'active' && (
                            <div className="actions">
                              <button type="button" className="btn ghost" onClick={() => void run(() => window.eidolon.invoke('goal_action', { update: { op: 'complete', id: g.id } }))}>
                                完成
                              </button>
                              <button type="button" className="btn danger" onClick={() => void run(() => window.eidolon.invoke('goal_action', { update: { op: 'abandon', id: g.id } }))}>
                                取消
                              </button>
                            </div>
                          )}
                        </div>
                        {g.rationale && <p className="meta" style={{ marginTop: 4 }}>{g.rationale}</p>}
                        {g.progressNote && <p className="meta">进展：{g.progressNote}</p>}
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="card">
                <div className="row">
                  <div>
                    <h2>她的记忆本</h2>
                    <p className="meta">聊过的重要事情会自动记下来，你也可以随时帮她新增或删掉某条记忆。</p>
                  </div>
                  <button type="button" className="btn" disabled={snapshot.busy} onClick={() => void run(() => window.eidolon.invoke('consolidate_now'), '记忆整理完成')}>
                    整理一下记忆
                  </button>
                </div>
                <div className="row" style={{ marginTop: 12 }}>
                  <select
                    style={{ background: '#f1f5f9', border: 0, borderRadius: 14, padding: '10px 12px', font: '13px inherit' }}
                    value={memTier}
                    onChange={(e) => setMemTier(e.target.value as 'semantic' | 'episodic')}
                  >
                    <option value="semantic">长期记忆</option>
                    <option value="episodic">近期印象</option>
                  </select>
                  <input
                    style={{ flex: 1, background: '#f1f5f9', border: 0, borderRadius: 14, padding: '10px 14px', font: '13px inherit' }}
                    placeholder="想让她记住的一句话…"
                    value={memDraft}
                    onChange={(e) => setMemDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn primary"
                    disabled={!memDraft.trim()}
                    onClick={() =>
                      void run(async () => {
                        await window.eidolon.invoke('memory_action', { action: 'add', tier: memTier, text: memDraft });
                        setMemDraft('');
                      }, '已记下')
                    }
                  >
                    记住
                  </button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 14 }}>
                  {memories.length === 0 ? (
                    <p className="meta">记忆本还是空的。</p>
                  ) : (
                    memories.map((m: MemoryItem) => (
                      <div key={m.id} className="stat-box">
                        <div className="row">
                          <div className="actions">
                            <span className={`badge ${m.tier === 'semantic' ? 'speak' : 'silent'}`}>{m.tier === 'semantic' ? '长期记忆' : '近期印象'}</span>
                            <span className="meta">{new Date(m.createdAtMs).toLocaleDateString('zh-CN')}</span>
                          </div>
                          <button type="button" className="btn danger" style={{ minHeight: 28, padding: '2px 10px' }} onClick={() => void run(() => window.eidolon.invoke('memory_action', { action: 'delete', id: m.id }), '已删除该记忆')}>
                            忘掉
                          </button>
                        </div>
                        <p style={{ margin: '6px 0 0', fontSize: 14 }}>{m.text}</p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB 4: SETTINGS (API KEY FIRST!) ================= */}
        {tab === 'settings' && settingsDraft && (
          <div className="scroll-pane">
            <div className="container">
              <div className="card">
                <div className="row">
                  <div>
                    <h2>大模型与 API Key（支持 14 家主流平台 · Vercel AI SDK）</h2>
                    <p className="meta">
                      选好平台并填上 API Key（或者点击下方打开 <code>.env</code> 文件统一填写），点「测试连接」通过后再点「保存并启用」即可！随时换模型也不会丢失记忆。
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() =>
                      void run(async () => {
                        await window.eidolon.invoke('open_env_file');
                      }, `已打开密钥文件：${appState.envFilePath || '~/.eidolon/.env'}`)
                    }
                  >
                    打开 .env 文件
                  </button>
                </div>

                <div className="grid-2" style={{ marginTop: 12 }}>
                  <label className="field">
                    <span>大模型平台</span>
                    <select
                      value={settingsDraft.provider}
                      onChange={(e) => {
                        const provider = e.target.value as ProviderId;
                        const preset = PROVIDER_PRESETS[provider] ?? PROVIDER_PRESETS.custom;
                        setConnResult(null);
                        setSettingsDraft({
                          ...settingsDraft,
                          provider,
                          model: preset.defaultModel || settingsDraft.model,
                          baseUrl: preset.defaultBaseUrl,
                        });
                      }}
                    >
                      {PROVIDER_LIST.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>模型名称</span>
                    <input value={settingsDraft.model} onChange={(e) => setSettingsDraft({ ...settingsDraft, model: e.target.value })} placeholder={draftPreset.defaultModel} />
                  </label>

                  {draftPreset.models.length > 0 && (
                    <div className="actions" style={{ gridColumn: '1 / -1' }}>
                      <span className="meta">常用模型快选：</span>
                      {draftPreset.models.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className="btn ghost"
                          style={{ minHeight: 28, padding: '2px 10px', fontSize: 12 }}
                          aria-pressed={settingsDraft.model === m}
                          onClick={() => setSettingsDraft({ ...settingsDraft, model: m })}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                  )}

                  <label className="field">
                    <span>
                      API Key{' '}
                      {draftEnvDetected && (
                        <b style={{ color: '#047857', fontWeight: 600 }}>（✅ 已在 .env / 环境变量检测到 {draftPreset.envKey}）</b>
                      )}
                    </span>
                    <input
                      type="password"
                      value={settingsDraft.apiKey}
                      onChange={(e) => setSettingsDraft({ ...settingsDraft, apiKey: e.target.value })}
                      placeholder={draftEnvDetected ? '已自动读取环境变量，留空即可' : draftPreset.keyHint}
                    />
                  </label>
                  <label className="field">
                    <span>API 地址 (Base URL，一般保持默认即可)</span>
                    <input
                      value={settingsDraft.baseUrl}
                      onChange={(e) => setSettingsDraft({ ...settingsDraft, baseUrl: e.target.value })}
                      placeholder={draftPreset.defaultBaseUrl || 'https://api.openai.com/v1'}
                    />
                  </label>
                </div>

                {connResult && (
                  <div className="stat-box" style={{ marginTop: 12, background: connResult.ok ? '#ecfdf5' : '#fef2f2' }}>
                    <p style={{ margin: 0, fontSize: 13, color: connResult.ok ? '#065f46' : '#991b1b' }}>
                      {connResult.ok
                        ? `✅ 连接成功（${connResult.latencyMs}ms）：${connResult.reply}`
                        : `❌ 连接失败：${connResult.error}`}
                    </p>
                  </div>
                )}

                <div className="actions" style={{ marginTop: 12 }}>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() =>
                      void applySettingsPatch(
                        {
                          provider: settingsDraft.provider,
                          model: settingsDraft.model,
                          apiKey: settingsDraft.apiKey,
                          baseUrl: settingsDraft.baseUrl,
                        },
                        `已切换为 ${draftPreset.label.split('（')[0]} (${settingsDraft.model})`,
                      )
                    }
                  >
                    保存并启用模型
                  </button>
                  <button type="button" className="btn" disabled={testingConn} onClick={() => void testConnection()}>
                    {testingConn ? '测试中…' : '测试连接'}
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => void run(() => window.eidolon.invoke('reload_env_file'), '已重新读取 .env 密钥文件')}
                  >
                    重新读取 .env
                  </button>
                </div>
              </div>

              <div className="card">
                <h2>她的性格与自主节奏</h2>
                <label className="field">
                  <span>性格设定</span>
                  <textarea rows={4} value={settingsDraft.persona} onChange={(e) => setSettingsDraft({ ...settingsDraft, persona: e.target.value })} />
                </label>

                <div className="row" style={{ marginTop: 14 }}>
                  <div className="actions">
                    <button
                      type="button"
                      className="btn"
                      aria-pressed={settingsDraft.unrestrictedAutonomy}
                      onClick={() => setSettingsDraft({ ...settingsDraft, unrestrictedAutonomy: !settingsDraft.unrestrictedAutonomy })}
                    >
                      自由成长模式：{settingsDraft.unrestrictedAutonomy ? '开启（不加限制）' : '关闭（受控边界）'}
                    </button>
                    <button type="button" className="btn" aria-pressed={settingsDraft.autonomousEnabled} onClick={() => setSettingsDraft({ ...settingsDraft, autonomousEnabled: !settingsDraft.autonomousEnabled })}>
                      平时自己醒来逛逛：{settingsDraft.autonomousEnabled ? '开启' : '暂停'}
                    </button>
                    <button type="button" className="btn" aria-pressed={settingsDraft.dnd} onClick={() => setSettingsDraft({ ...settingsDraft, dnd: !settingsDraft.dnd })}>
                      系统通知勿扰：{settingsDraft.dnd ? '开启' : '关闭'}
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void applySettingsPatch(settingsDraft, '设置已全部保存')}
                  >
                    保存全部设置
                  </button>
                </div>
              </div>

              <div className="card">
                <div className="row">
                  <span className="meta">退出程序将自动保存所有聊天记录与记忆。</span>
                  <button type="button" className="btn danger" onClick={() => void window.eidolon.invoke('window_action', { action: 'exit' })}>
                    退出 Eidolon
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB 5: LIVE2D EMBODIMENT ================= */}
        {tab === 'avatar' && (
          <div className="scroll-pane">
            <div className="container">
              <div className="card">
                <div className="row">
                  <div>
                    <h2>桌面 Live2D 形象（{catalog.name || '未加载模型'}）</h2>
                    <p className="meta">自动读取本地模型库，也可以手动选择你的 <code>.model3.json</code> 文件。</p>
                  </div>
                  <select
                    style={{ background: '#f1f5f9', border: 0, borderRadius: 14, padding: '10px 14px', font: '13px inherit' }}
                    value={settings.avatar}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setMix({});
                      setParams({});
                      setModelPathDraft(appState.modelPaths?.[nextId] || '');
                      void applySettingsPatch({ avatar: nextId }, `已切换形象：${avatarRegistry[nextId]?.name || nextId}`);
                    }}
                  >
                    {Object.entries(avatarRegistry).map(([id, meta]) => (
                      <option key={id} value={id}>{meta.name}</option>
                    ))}
                  </select>
                </div>

                {appState.modelFile && <p className="meta" style={{ marginTop: 8 }}>当前模型：{appState.modelFile}</p>}

                <div className="row" style={{ marginTop: 12 }}>
                  <input
                    style={{ flex: 1, background: '#f1f5f9', border: 0, borderRadius: 14, padding: '10px 14px', font: '13px inherit' }}
                    value={modelPathDraft}
                    onChange={(e) => setModelPathDraft(e.target.value)}
                    placeholder="选择本机 .model3.json 文件路径（留空则自动查找）"
                  />
                  <div className="actions">
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() =>
                        void run(async () => {
                          const p = await window.eidolon.invoke('avatar_pick', { id: settings.avatar });
                          if (p) setModelPathDraft(p);
                        })
                      }
                    >
                      浏览文件
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!modelPathDraft.trim()}
                      onClick={() =>
                        void run(
                          () => window.eidolon.invoke('avatar_location', { id: settings.avatar, path: modelPathDraft }),
                          '模型路径已保存',
                        )
                      }
                    >
                      应用路径
                    </button>
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() =>
                        void run(async () => {
                          await window.eidolon.invoke('avatar_location', { id: settings.avatar, path: '' });
                          setModelPathDraft('');
                        }, '已恢复自动查找')
                      }
                    >
                      自动查找
                    </button>
                  </div>
                </div>
              </div>

              <div className="card">
                <div className="row">
                  <h2>表情与动作</h2>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => {
                      setMix({});
                      setParams({});
                      void run(() => window.eidolon.invoke('avatar_cue', { cue: { clear: true } }), '已恢复默认表情');
                    }}
                  >
                    恢复默认
                  </button>
                </div>

                {catalog.expressions.length > 0 && (
                  <>
                    <div className="grid-2" style={{ marginTop: 12 }}>
                      {catalog.expressions.map((name) => (
                        <label key={name} className="field">
                          <span>{name} ({(mix[name] || 0).toFixed(2)})</span>
                          <input
                            type="range"
                            min={0}
                            max={1}
                            step={0.05}
                            value={mix[name] || 0}
                            onChange={(e) => setMix({ ...mix, [name]: Number(e.target.value) })}
                          />
                        </label>
                      ))}
                    </div>
                    <div className="actions" style={{ marginTop: 12 }}>
                      <button type="button" className="btn primary" onClick={() => void run(() => window.eidolon.invoke('avatar_cue', { cue: { mix, hold: 3000 } }))}>
                        预览表情
                      </button>
                    </div>
                  </>
                )}

                {catalog.layers.length > 0 && (
                  <>
                    <h3 style={{ marginTop: 16 }}>姿势 / 道具</h3>
                    <div className="actions">
                      {catalog.layers.map((name) => {
                        const active = appState.avatarState?.layers?.[name] === true;
                        return (
                          <button
                            key={name}
                            type="button"
                            className="btn ghost"
                            aria-pressed={active}
                            onClick={() => void run(() => window.eidolon.invoke('avatar_cue', { cue: { layers: { [name]: !active } } }))}
                          >
                            {name}
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}

                {catalog.motions.length > 0 && (
                  <>
                    <h3 style={{ marginTop: 16 }}>动作</h3>
                    <div className="actions">
                      {catalog.motions.map((name) => (
                        <button
                          key={name}
                          type="button"
                          className="btn ghost"
                          onClick={() => void run(() => window.eidolon.invoke('avatar_cue', { cue: { motion: name } }))}
                        >
                          {name}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB 6: PHILOSOPHY & BENCHMARK LAB ================= */}
        {tab === 'lab' && settingsDraft && (
          <div className="scroll-pane">
            <div className="container">
              <div className="card">
                <div className="row">
                  <div>
                    <h2>进阶实验与轨迹账本</h2>
                    <p className="meta">
                      这里是研究用观测面板：可以查看哈希链完整性、手动模拟外部事件、做分支克隆（Agent A/B 对比）以及运行 72 小时四组对照实验。平时聊天不需要看这里～
                    </p>
                  </div>
                  <span className={`badge ${chain.valid ? 'causal' : 'injected'}`}>
                    {chain.valid ? `哈希链完整 · ${chain.totalTicks} 步` : `链异常 @#${chain.brokenAtTick}`}
                  </span>
                </div>

                <div className="grid-3" style={{ marginTop: 14 }}>
                  <div className="stat-box">
                    <div className="stat-label">亲历 / 注入记录</div>
                    <div className="stat-val">
                      {chain.causalTicks} <span className="meta">/ {chain.injectedTicks} 注入</span>
                    </div>
                  </div>
                  <div className="stat-box">
                    <div className="stat-label">使用过的模型 ({chain.distinctModels.length})</div>
                    <div className="stat-val" style={{ fontSize: 13 }}>
                      {chain.distinctModels.join(' → ') || `${settings.provider}/${settings.model}`}
                    </div>
                  </div>
                  <div className="stat-box">
                    <div className="stat-label">今日 Token 消耗（参考 {budgetPct}%）</div>
                    <div className="stat-val" style={{ fontSize: 14 }}>
                      {metabolic.tokensUsedToday.toLocaleString()} tok
                    </div>
                    <div className="progress-bar">
                      <div className="progress-fill" style={{ width: `${budgetPct}%` }} />
                    </div>
                  </div>
                </div>

                <div className="row" style={{ marginTop: 12 }}>
                  <input
                    style={{ flex: 1, minWidth: 180, background: '#f1f5f9', border: 0, borderRadius: 14, padding: '10px 14px', font: '13px inherit' }}
                    placeholder="手动模拟一条外部事件投递给她…"
                    value={signalInput}
                    onChange={(e) => setSignalInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn"
                    disabled={snapshot.busy || !signalInput.trim()}
                    onClick={() => {
                      const s = signalInput.trim();
                      setSignalInput('');
                      void run(() => window.eidolon.invoke('inject_signal', { text: s }), '外部事件已投递');
                    }}
                  >
                    模拟外部事件
                  </button>
                </div>
              </div>

              <div className="card">
                <h2>平行分支与 Agent A/B 记忆注入实验</h2>
                <div className="actions" style={{ marginBottom: 12 }}>
                  {branches.map((b: BranchInfo) => (
                    <button
                      key={b.id}
                      type="button"
                      className="btn ghost"
                      aria-pressed={b.id === snapshot.activeBranchId}
                      onClick={() => void run(() => window.eidolon.invoke('switch_branch', { branchId: b.id }), `已切换至分支：${b.name}`)}
                    >
                      {b.name} (#{b.headTick} · {b.origin === 'injected' ? '注入' : '亲历'})
                    </button>
                  ))}
                </div>
                <div className="row">
                  <input
                    style={{ flex: 1, minWidth: 180, background: '#f1f5f9', border: 0, borderRadius: 14, padding: '10px 14px', font: '13px inherit' }}
                    placeholder="新分支名称（留空自动命名）"
                    value={forkName}
                    onChange={(e) => setForkName(e.target.value)}
                  />
                  <div className="actions">
                    <button
                      type="button"
                      className="btn"
                      onClick={() =>
                        void run(async () => {
                          await window.eidolon.invoke('fork_branch', { name: forkName || `分支 @#${activeBranch?.headTick ?? 0}`, asInjectedClone: false });
                          setForkName('');
                        }, '已创建平行分支')
                      }
                    >
                      分叉平行分支
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() =>
                        void run(async () => {
                          await window.eidolon.invoke('fork_branch', { name: forkName || `Agent B (注入 @#${activeBranch?.headTick ?? 0})`, asInjectedClone: true });
                          setForkName('');
                        }, '已克隆为 Agent B（全部历史标记为注入）')
                      }
                    >
                      创建 Agent B 注入副本
                    </button>
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() =>
                        void run(async () => {
                          await window.eidolon.invoke('create_branch', { name: forkName || '全新空白记忆' });
                          setForkName('');
                        }, '已新建空白分支')
                      }
                    >
                      新建空白分支
                    </button>
                  </div>
                </div>
              </div>

              <div className="card">
                <div className="row">
                  <div>
                    <h2>一键对照实验</h2>
                    <p className="meta">使用确定性虚拟时钟，运行 72 小时四组对照实验与 Agent A/B 换脑探针。</p>
                  </div>
                  <div className="actions">
                    <button
                      type="button"
                      className="btn primary"
                      disabled={expRunning}
                      onClick={() =>
                        void run(async () => {
                          setExpRunning(true);
                          try {
                            setBenchmarkResult(await window.eidolon.invoke('run_experiment', { kind: 'benchmark' }));
                          } finally {
                            setExpRunning(false);
                          }
                        }, '72 小时对照实验完成')
                      }
                    >
                      {expRunning ? '运行中…' : '运行 72h 四组对照'}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={expRunning}
                      onClick={() =>
                        void run(async () => {
                          setExpRunning(true);
                          try {
                            setIdentityResult(await window.eidolon.invoke('run_experiment', { kind: 'identity' }));
                          } finally {
                            setExpRunning(false);
                          }
                        }, 'Agent A/B + 换脑实验完成')
                      }
                    >
                      运行 Agent A/B 探针
                    </button>
                  </div>
                </div>

                {benchmarkResult && (
                  <table className="exp-table">
                    <thead>
                      <tr>
                        <th>模式</th>
                        <th>总步数</th>
                        <th>自主唤醒</th>
                        <th>沉默率</th>
                        <th>主动发言</th>
                        <th>总 Tokens</th>
                        <th>新颖度</th>
                        <th>长期记忆</th>
                      </tr>
                    </thead>
                    <tbody>
                      {benchmarkResult.groups.map((g: any) => (
                        <tr key={g.mode}>
                          <td><b>{g.mode}</b></td>
                          <td>{g.totalTicks}</td>
                          <td>{g.autonomousTicks}</td>
                          <td>{Math.round(g.silenceRate * 100)}%</td>
                          <td>{g.proactiveSpeakCount}</td>
                          <td>{g.totalTokens}</td>
                          <td>{g.reflectionNovelty}</td>
                          <td>{g.semanticMemories}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}

                {identityResult && (
                  <div className="stat-box" style={{ marginTop: 12 }}>
                    <p style={{ margin: 0, fontSize: 13 }}>
                      <b>模型视角上下文一致 (A === B)：</b>{String(identityResult.preProbeProjectionByteIdentical)} ·{' '}
                      <b>相同模型下回答一致：</b>{String(identityResult.probeRepliesIdenticalUnderSameModel)}
                    </p>
                    <p className="meta" style={{ marginTop: 6 }}>
                      <b>Agent A：</b>{identityResult.agentA.probeReply}
                    </p>
                    <p className="meta" style={{ marginTop: 4 }}>
                      <b>Agent B：</b>{identityResult.agentB.probeReply}
                    </p>
                    <p className="meta" style={{ marginTop: 4 }}>
                      <b>换脑分支：</b>{identityResult.brainSwapBranch.probeReply}
                    </p>
                  </div>
                )}
              </div>

              <div className="card">
                <h2>高级运行参数</h2>
                <div className="grid-2">
                  <label className="field">
                    <span>运行模式</span>
                    <select
                      value={settingsDraft.mode}
                      onChange={(e) => setSettingsDraft({ ...settingsDraft, mode: e.target.value as ExperimentMode })}
                    >
                      {(Object.entries(MODE_LABELS) as Array<[ExperimentMode, string]>).map(([k, v]) => (
                        <option key={k} value={k}>{v}</option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>单轮最大工具步数（0 = 不设上限）</span>
                    <input type="number" min={0} value={settingsDraft.maxToolStepsPerTick} onChange={(e) => setSettingsDraft({ ...settingsDraft, maxToolStepsPerTick: Number(e.target.value) })} />
                  </label>
                  <label className="field">
                    <span>参考每日 Token 预算</span>
                    <input type="number" value={settingsDraft.dailyTokenBudget} onChange={(e) => setSettingsDraft({ ...settingsDraft, dailyTokenBudget: Number(e.target.value) })} />
                  </label>
                  <label className="field">
                    <span>固定唤醒间隔（秒）</span>
                    <input type="number" value={settingsDraft.heartbeatSeconds} onChange={(e) => setSettingsDraft({ ...settingsDraft, heartbeatSeconds: Number(e.target.value) })} />
                  </label>
                </div>
                <div className="actions" style={{ marginTop: 12 }}>
                  <button type="button" className="btn primary" onClick={() => void applySettingsPatch(settingsDraft, '高级参数已保存')}>
                    保存高级参数
                  </button>
                </div>
              </div>

              <div className="card">
                <h2>内部思考与工具记录（共 {transitions.length} 条）</h2>
                {transitions.length === 0 ? (
                  <p className="meta">还没有记录。</p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {[...transitions].reverse().map((tr: TransitionRecord) => (
                      <div key={tr.id} className={`transition-item ${tr.origin === 'injected' ? 'is-injected' : ''}`}>
                        <div className="row">
                          <div className="actions">
                            <b>#{tr.tickSeq}</b>
                            <span className={`badge ${tr.origin}`}>{tr.origin === 'causal' ? '亲历' : '注入'}</span>
                            <span className={`badge ${tr.decision.action}`}>{tr.decision.action}</span>
                            <span className="meta">{tr.provider}/{tr.model}</span>
                          </div>
                          <span className="meta">
                            {new Date(tr.wallClockMs).toLocaleTimeString('zh-CN')} · {tr.tokensIn + tr.tokensOut} tok
                          </span>
                        </div>
                        <div style={{ fontSize: 13 }}>{tr.decision.reflection}</div>
                        {tr.decision.toolTrace && tr.decision.toolTrace.length > 0 && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                            {tr.decision.toolTrace.map((tc) => (
                              <div key={tc.step} className="meta" style={{ background: '#fff', padding: '6px 10px', borderRadius: 10 }}>
                                <span className={`badge ${tc.ok ? 'causal' : 'injected'}`} style={{ marginRight: 6 }}>
                                  #{tc.step} {tc.organ}:{tc.tool} ({tc.durationMs}ms)
                                </span>
                                <span>{tc.resultPreview.replace(/\s+/g, ' ').slice(0, 140)}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="hash-mono">
                          {tr.parentHash.slice(0, 12)} → {tr.stateHash.slice(0, 12)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
