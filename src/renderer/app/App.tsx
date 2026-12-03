import React, { useEffect, useRef, useState } from 'react';
import { PROVIDER_LIST, PROVIDER_PRESETS } from '../../core/providers.ts';
import type {
  AvatarCatalog,
  BookmarkItem,
  BranchInfo,
  ChatMessage,
  DiaryEntry,
  EidolonSettings,
  ExperimentMode,
  GoalItem,
  MemoryItem,
  PersonaRevision,
  ProviderId,
  RuntimeSnapshot,
  TransitionRecord,
  WishItem,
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
  diaryEntries?: DiaryEntry[];
  wishes?: WishItem[];
  bookmarks?: BookmarkItem[];
  personaRevisions?: PersonaRevision[];
  activePersona?: string;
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

type TabId = 'chat' | 'diary' | 'world' | 'memory' | 'settings' | 'avatar' | 'lab';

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

  // Diary & Wishlist state
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [wishFulfillNotes, setWishFulfillNotes] = useState<Record<string, string>>({});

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
              ['diary', '日记'],
              ['world', '世界'],
              ['memory', '记忆'],
              ['settings', '设置'],
              ['avatar', '形象'],
              ['lab', '实验'],
            ] as Array<[TabId, string]>
          ).map(([id, label]) => (
            <button key={id} type="button" aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>
              {label}
              {id === 'diary' && (appState.wishes?.filter((w) => w.status === 'open').length || 0) > 0 && (
                <span style={{ marginLeft: 4, fontSize: 11, color: '#4f46e5', fontWeight: 700 }}>
                  ·{appState.wishes!.filter((w) => w.status === 'open').length}
                </span>
              )}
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

        {/* ================= TAB 2: DIARY, WISHLIST & BOOKMARKS ================= */}
        {tab === 'diary' && (
          <div className="scroll-pane">
            <div className="container">
              {/* Wishlist Mailbox */}
              <div className="card">
                <div className="row">
                  <div>
                    <h2>她的小愿望信箱 ✨</h2>
                    <p className="meta">
                      当她在探索时觉得缺某个小工具、或有什么让你想一起改进的地方，她会往这里投一张小卡片；帮你实现后点「已实现」，她下次翻看时会看到你的留言。
                    </p>
                  </div>
                  <span className="badge speak">
                    {(appState.wishes || []).filter((w) => w.status === 'open').length} 个许愿中
                  </span>
                </div>

                {!(appState.wishes || []).length ? (
                  <p className="meta" style={{ marginTop: 12 }}>
                    信箱目前空空的～以后她发现什么不自在的地方，会自己投卡片进来。
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12 }}>
                    {(appState.wishes || []).map((w) => (
                      <div
                        key={w.id}
                        className="stat-box"
                        style={{
                          background: w.status === 'fulfilled' ? '#ecfdf5' : w.status === 'archived' ? '#f8fafc' : '#eef2ff',
                        }}
                      >
                        <div className="row">
                          <div>
                            <b>{w.title}</b>{' '}
                            <span className={`badge ${w.status === 'fulfilled' ? 'causal' : w.status === 'open' ? 'speak' : 'silent'}`}>
                              {w.status === 'fulfilled' ? '✨ 已实现' : w.status === 'archived' ? '已收起' : '🌱 许愿中'}
                            </span>
                          </div>
                          <span className="meta">{new Date(w.createdAtMs).toLocaleDateString('zh-CN')}</span>
                        </div>
                        {w.reason && <p className="meta" style={{ marginTop: 6 }}>{w.reason}</p>}
                        {w.fulfilledNote && (
                          <p style={{ margin: '6px 0 0', fontSize: 13, color: '#065f46' }}>
                            你的实现留言：{w.fulfilledNote}
                          </p>
                        )}
                        {w.status === 'open' && (
                          <div className="row" style={{ marginTop: 10 }}>
                            <input
                              style={{ flex: 1, minWidth: 160, background: '#fff', border: 0, borderRadius: 12, padding: '8px 12px', font: '12px inherit' }}
                              placeholder="留一句给她的实现留言（可选）…"
                              value={wishFulfillNotes[w.id] || ''}
                              onChange={(e) => setWishFulfillNotes({ ...wishFulfillNotes, [w.id]: e.target.value })}
                            />
                            <div className="actions">
                              <button
                                type="button"
                                className="btn primary"
                                onClick={() =>
                                  void run(async () => {
                                    await window.eidolon.invoke('wish_update', {
                                      wishId: w.id,
                                      status: 'fulfilled',
                                      fulfilledNote: wishFulfillNotes[w.id] || '已经帮你做好啦！',
                                    });
                                    setWishFulfillNotes({ ...wishFulfillNotes, [w.id]: '' });
                                  }, '已标记愿望实现 ✨')
                                }
                              >
                                帮她实现了 ✨
                              </button>
                              <button
                                type="button"
                                className="btn ghost"
                                onClick={() => void run(() => window.eidolon.invoke('wish_update', { wishId: w.id, status: 'archived' }))}
                              >
                                收起
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Illustrated Diary Book */}
              <div className="card">
                <div className="row">
                  <div>
                    <h2>她的成长日记本 📖</h2>
                    <p className="meta">
                      她逛网页拍下的星空/截图、胡思乱想和心情都会记在这里。你可以在任意一篇下面贴「便利贴留言」，她下次翻日记就能看到！
                    </p>
                  </div>
                  <span className="meta">共 {(appState.diaryEntries || []).length} 篇</span>
                </div>

                {!(appState.diaryEntries || []).length ? (
                  <p className="meta" style={{ marginTop: 12 }}>
                    日记本还是全新的空白页～你可以让她去逛逛网页、拍张截图写第一篇图文日记！
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 14 }}>
                    {(appState.diaryEntries || []).map((d) => (
                      <div key={d.id} className="stat-box" style={{ background: '#fff', border: '1px solid #e2e8f0', padding: 16 }}>
                        <div className="row">
                          <div className="actions">
                            <b style={{ fontSize: 15 }}>{d.title}</b>
                            <span className="badge speak">{d.mood}</span>
                          </div>
                          <div className="actions">
                            <span className="meta">{new Date(d.createdAtMs).toLocaleString('zh-CN')}</span>
                            <button
                              type="button"
                              className="btn ghost"
                              style={{ minHeight: 26, padding: '2px 8px', fontSize: 12 }}
                              onClick={() => void run(() => window.eidolon.invoke('diary_delete', { diaryId: d.id }), '已删除该篇日记')}
                            >
                              删除
                            </button>
                          </div>
                        </div>

                        {d.imagePath && (
                          <div style={{ marginTop: 10 }}>
                            <img
                              src={`/album/${encodeURIComponent(d.imagePath)}`}
                              alt={d.title}
                              style={{
                                width: '100%',
                                maxHeight: 360,
                                objectFit: 'cover',
                                borderRadius: 14,
                                border: '1px solid #e2e8f0',
                              }}
                            />
                          </div>
                        )}

                        <p style={{ margin: '10px 0 0', fontSize: 14, lineHeight: 1.75, whiteSpace: 'pre-wrap' }}>{d.content}</p>

                        {d.sourceUrl && (
                          <p className="meta" style={{ marginTop: 8 }}>
                            相关网页：
                            <button
                              type="button"
                              className="btn ghost"
                              style={{ minHeight: 24, padding: '2px 8px', fontSize: 12, marginLeft: 4 }}
                              onClick={() => void run(() => window.eidolon.invoke('open_world_browser', { url: d.sourceUrl }))}
                            >
                              {d.sourceUrl.slice(0, 64)}
                            </button>
                          </p>
                        )}

                        {/* Sticky notes from User */}
                        {d.userNotes.length > 0 && (
                          <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {d.userNotes.map((n) => (
                              <div
                                key={n.id}
                                style={{
                                  background: '#fef9c3',
                                  borderRadius: 10,
                                  padding: '8px 12px',
                                  fontSize: 13,
                                  color: '#713f12',
                                }}
                              >
                                <b>你的便利贴：</b>
                                {n.text}{' '}
                                <span style={{ fontSize: 11, opacity: 0.7, marginLeft: 6 }}>
                                  {new Date(n.createdAtMs).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}

                        <div className="row" style={{ marginTop: 10 }}>
                          <input
                            style={{ flex: 1, background: '#f1f5f9', border: 0, borderRadius: 12, padding: '8px 12px', font: '12px inherit' }}
                            placeholder="在这篇日记下贴一张便利贴留言给她…"
                            value={noteDrafts[d.id] || ''}
                            onChange={(e) => setNoteDrafts({ ...noteDrafts, [d.id]: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && (noteDrafts[d.id] || '').trim()) {
                                const text = (noteDrafts[d.id] || '').trim();
                                setNoteDrafts({ ...noteDrafts, [d.id]: '' });
                                void run(() => window.eidolon.invoke('diary_add_note', { diaryId: d.id, text }), '便利贴已贴好，她下次翻日记就能看到！');
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="btn ghost"
                            disabled={!(noteDrafts[d.id] || '').trim()}
                            onClick={() => {
                              const text = (noteDrafts[d.id] || '').trim();
                              if (!text) return;
                              setNoteDrafts({ ...noteDrafts, [d.id]: '' });
                              void run(() => window.eidolon.invoke('diary_add_note', { diaryId: d.id, text }), '便利贴已贴好，她下次翻日记就能看到！');
                            }}
                          >
                            贴便利贴
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Her Bookmarks */}
              <div className="card">
                <h2>她的收藏夹书签 🔖（{(appState.bookmarks || []).length}）</h2>
                {!(appState.bookmarks || []).length ? (
                  <p className="meta">她逛到喜欢的网站（比如 NASA 每日星空、B 站专栏）时可以自己收进这里。</p>
                ) : (
                  <div className="actions" style={{ marginTop: 10 }}>
                    {(appState.bookmarks || []).map((b) => (
                      <div key={b.id} className="stat-box" style={{ padding: '8px 12px', display: 'flex', alignItems: 'center', gap: 8 }}>
                        <button
                          type="button"
                          className="btn ghost"
                          style={{ minHeight: 28, padding: '2px 8px' }}
                          onClick={() => void run(() => window.eidolon.invoke('open_world_browser', { url: b.url }))}
                        >
                          {b.title}
                        </button>
                        {b.note && <span className="meta">{b.note}</span>}
                        <button
                          type="button"
                          className="btn ghost"
                          style={{ minHeight: 24, padding: '0 6px', fontSize: 12 }}
                          title="删除书签"
                          onClick={() => void run(() => window.eidolon.invoke('bookmark_delete', { bookmarkId: b.id }))}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB 3: WORLD & QQ ================= */}
        {tab === 'world' && settingsDraft && (
          <div className="scroll-pane">
            <div className="container">
              {/* QQ Bridge: Official QQ Bot (Direct) + OneBot v11 */}
              <div className="card">
                <div className="row">
                  <div>
                    <h2>QQ 连接（默认 OneBot v11 标准协议 · 兼容本地与远程服务器）</h2>
                    <p className="meta">
                      支持任意 OneBot v11 正向 WebSocket 服务端（Lagrange / NapCat / 自建 Docker 服务，填本机或远程服务器 <code>ws://地址:端口</code> 均可）；也支持直连 QQ 官方机器人。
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
                    aria-pressed={settingsDraft.qqMode === 'onebot'}
                    onClick={() => setSettingsDraft({ ...settingsDraft, qqMode: 'onebot' })}
                  >
                    OneBot v11（默认 · 支持本地/服务器）
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    aria-pressed={settingsDraft.qqMode === 'official'}
                    onClick={() => setSettingsDraft({ ...settingsDraft, qqMode: 'official' })}
                  >
                    QQ 官方机器人（直连）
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
                          <div className="stat-label">OneBot v11 标准协议接入（本机或远程服务器）</div>
                          <p className="meta" style={{ marginTop: 4 }}>
                            在你的电脑或 Linux 服务器上启动任意 OneBot v11 服务端并开启正向 WebSocket（默认端口 3001），下方填 <code>ws://127.0.0.1:3001</code> 或 <code>ws://你的服务器IP:3001</code> 点保存即可直连。
                          </p>
                        </div>
                      </div>
                    </div>

                    <div className="grid-2" style={{ marginTop: 12 }}>
                      <label className="field">
                        <span>OneBot v11 WebSocket 地址</span>
                        <input value={settingsDraft.qqWsUrl} onChange={(e) => setSettingsDraft({ ...settingsDraft, qqWsUrl: e.target.value })} placeholder="ws://127.0.0.1:3001" />
                      </label>
                      <label className="field">
                        <span>Access Token（如服务端设了鉴权则填写）</span>
                        <input type="password" value={settingsDraft.qqAccessToken} onChange={(e) => setSettingsDraft({ ...settingsDraft, qqAccessToken: e.target.value })} placeholder="没设鉴权就留空" />
                      </label>
                      <label className="field" style={{ gridColumn: '1 / -1' }}>
                        <span>收发白名单（QQ 群号 / 好友号，逗号分隔；留空 = 不限制；填写后非白名单群聊既不接收也不回复）</span>
                        <input value={settingsDraft.qqAllowedTargets} onChange={(e) => setSettingsDraft({ ...settingsDraft, qqAllowedTargets: e.target.value })} placeholder="例如：123456789, 987654321（留空表示不加限制）" />
                      </label>
                      <label className="field" style={{ gridColumn: '1 / -1' }}>
                        <span>管理员 / 主人 QQ 名单（逗号分隔；群聊中自动认证为 [主人/管理员]，关闭非管理员私聊时仍可私聊她）</span>
                        <input value={settingsDraft.qqAdminIds} onChange={(e) => setSettingsDraft({ ...settingsDraft, qqAdminIds: e.target.value })} placeholder="例如：10001（留空表示不设置管理员）" />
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
                    <button type="button" className="btn" aria-pressed={settingsDraft.qqWakeOnlyOnMention} onClick={() => setSettingsDraft({ ...settingsDraft, qqWakeOnlyOnMention: !settingsDraft.qqWakeOnlyOnMention })}>
                      群聊仅 @我 时唤醒：{settingsDraft.qqWakeOnlyOnMention ? '开启' : '关闭'}
                    </button>
                    <button type="button" className="btn" aria-pressed={settingsDraft.qqAllowPrivate} onClick={() => setSettingsDraft({ ...settingsDraft, qqAllowPrivate: !settingsDraft.qqAllowPrivate })}>
                      允许私聊收发：{settingsDraft.qqAllowPrivate ? '开启' : '已关闭'}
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
                          qqWakeOnlyOnMention: settingsDraft.qqWakeOnlyOnMention,
                          qqAllowedTargets: settingsDraft.qqAllowedTargets,
                          qqAllowPrivate: settingsDraft.qqAllowPrivate,
                          qqAdminIds: settingsDraft.qqAdminIds,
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
                      你在这里登录 B 站 / X / GitHub / 知乎 / 微博后，登录状态会一直保留，她醒来时可以自己去逛网页、看动态。开启「只读模式」后她只能看网页、搜索和截图，无法发帖、评论或点赞。
                    </p>
                  </div>
                  <div className="actions">
                    <button
                      type="button"
                      className="btn"
                      aria-pressed={settings.worldBrowserReadOnly !== false}
                      onClick={() =>
                        void applySettingsPatch(
                          { worldBrowserReadOnly: settings.worldBrowserReadOnly === false },
                          settings.worldBrowserReadOnly === false
                            ? '已开启浏览器只读模式（禁止发帖/评论/点击互动）'
                            : '已关闭浏览器只读模式（允许桌面端点击与输入）',
                        )
                      }
                    >
                      只读模式：{settings.worldBrowserReadOnly !== false ? '已开启（防发帖）' : '已关闭（可交互）'}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      aria-pressed={settings.worldBrowserEnabled}
                      onClick={() => void applySettingsPatch({ worldBrowserEnabled: !settings.worldBrowserEnabled }, '内置浏览器开关已更新')}
                    >
                      {settings.worldBrowserEnabled ? '已开启' : '已关闭'}
                    </button>
                  </div>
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
                    <div className="actions">
                      <button
                        type="button"
                        className="btn primary"
                        onClick={() =>
                          void (async () => {
                            try {
                              const res = (await window.eidolon.invoke('import_sandbox_file')) as {
                                canceled?: boolean;
                                imported?: Array<{ rel: string }>;
                              };
                              if (!res?.canceled && res?.imported?.length) {
                                setNotice(`已导入 ${res.imported.length} 个文件到书架：${res.imported.map((x) => x.rel).join('、')}`);
                              }
                            } catch (e) {
                              setNotice(`导入失败：${e instanceof Error ? e.message : String(e)}`);
                            }
                          })()
                        }
                      >
                        导入文档 / PDF 到书架
                      </button>
                      <button type="button" className="btn" onClick={() => void run(() => window.eidolon.invoke('open_sandbox_folder'))}>
                        打开文件夹
                      </button>
                    </div>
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
                      aria-pressed={settingsDraft.allowSelfModification !== false}
                      onClick={() =>
                        setSettingsDraft({
                          ...settingsDraft,
                          allowSelfModification: settingsDraft.allowSelfModification === false,
                        })
                      }
                    >
                      自主演化人格（Self-Modification）：{settingsDraft.allowSelfModification !== false ? '开启' : '关闭'}
                    </button>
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

                {(appState.personaRevisions?.length ?? 0) > 0 && (
                  <div className="stat-box" style={{ marginTop: 14 }}>
                    <div className="stat-label">人格演化史（共 {appState.personaRevisions!.length} 次记录 · 仅作用于人格层，不影响安全内核）</div>
                    {appState.personaRevisions!.slice(0, 8).map((rev) => (
                      <div key={rev.id} style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid #e2e8f0' }}>
                        <div className="row">
                          <div style={{ fontSize: 12, fontWeight: 600 }}>
                            {rev.author === 'self' ? '🐟 自主演化' : rev.author === 'rollback' ? '↩️ 回滚' : '👤 手动编辑'}
                            {' · '}
                            <span className="meta">
                              {new Date(rev.createdAtMs).toLocaleString('zh-CN')} · tick #{rev.tickSeq}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="btn ghost"
                            style={{ minHeight: 26, padding: '2px 10px', fontSize: 12 }}
                            onClick={() =>
                              void run(
                                () => window.eidolon.invoke('rollback_persona', { revisionId: rev.id }),
                                `已回滚到 ${rev.id} 之前的人格版本`,
                              )
                            }
                          >
                            回滚至此版之前
                          </button>
                        </div>
                        <p className="meta" style={{ margin: '4px 0' }}>
                          <b>动机：</b>
                          {rev.reason}
                        </p>
                        <p style={{ margin: '4px 0 0', fontSize: 12.5, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                          {rev.nextPersona}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="card">
                <h2>数据备份与一键迁移</h2>
                <p className="meta">
                  打包她的全部记忆、聊天记录、哈希轨迹、图文日记本、相册截图、小愿望、书签与沙盒房间为一个单文件 <code>.eidolon.gz</code> 压缩包（默认自动脱敏移除 API Key 和密码，可放心存网盘或拷去新电脑 / Linux 服务器一键恢复）。
                </p>
                <div className="actions" style={{ marginTop: 12 }}>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() =>
                      void run(async () => {
                        const res = await window.eidolon.invoke('backup_export', { choosePath: false, stripSecrets: true });
                        if (res?.filePath) {
                          const s = res.manifest?.stats;
                          setNotice(
                            `✅ 已备份到 ${res.filePath}（含 ${s?.messages ?? 0} 条对话、${s?.diaries ?? 0} 篇日记、${s?.memories ?? 0} 条记忆、${s?.sandboxFiles ?? 0} 个房间文件）`,
                          );
                        }
                      })
                    }
                  >
                    一键快照备份
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() =>
                      void run(async () => {
                        const res = await window.eidolon.invoke('backup_export', { choosePath: true, stripSecrets: true });
                        if (!res?.canceled && res?.filePath) {
                          setNotice(`✅ 迁移备份包已导出至：${res.filePath}`);
                        }
                      })
                    }
                  >
                    导出到指定位置…
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() =>
                      void run(async () => {
                        await window.eidolon.invoke('backup_import');
                      })
                    }
                  >
                    从备份包恢复 / 迁移…
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => void run(() => window.eidolon.invoke('open_data_dir'))}
                  >
                    打开数据目录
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
                  <div className="stat-box">
                    <div className="stat-label">Prompt Cache 命中监控</div>
                    <div className="stat-val" style={{ fontSize: 14 }}>
                      {typeof metabolic.cacheHitRateToday === 'number'
                        ? `${(metabolic.cacheHitRateToday * 100).toFixed(1)}%`
                        : typeof snapshot.lastPrefixMatchRate === 'number' && snapshot.lastPrefixMatchRate > 0
                          ? `前缀 ${(snapshot.lastPrefixMatchRate * 100).toFixed(1)}%`
                          : '待采样'}
                    </div>
                    <div className="meta" style={{ fontSize: 11, marginTop: 4 }}>
                      读 {(metabolic.cacheReadTokensToday ?? 0).toLocaleString()} / 写 {(metabolic.cacheWriteTokensToday ?? 0).toLocaleString()}
                      {typeof snapshot.lastPrefixMatchRate === 'number' && snapshot.lastPrefixMatchRate > 0
                        ? ` · 稳定前缀 ${(snapshot.lastPrefixMatchRate * 100).toFixed(1)}%`
                        : ''}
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
