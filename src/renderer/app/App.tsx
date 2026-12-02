import React, { useEffect, useRef, useState } from 'react';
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

interface AppState {
  snapshot: RuntimeSnapshot;
  messages: ChatMessage[];
  transitions: TransitionRecord[];
  memories: MemoryItem[];
  goals: GoalItem[];
  avatarRegistry: Record<string, { name: string; author: string }>;
  catalog: AvatarCatalog;
  avatarState: { layers: Record<string, boolean> };
  avatarError: string;
  error: string;
  modelPaths: Record<string, string>;
  modelFile: string;
}

type TabId = 'chat' | 'trajectory' | 'memory' | 'settings' | 'avatar';

const MODE_LABELS: Record<ExperimentMode, string> = {
  reactive: 'A · Reactive（仅被动应答）',
  heartbeat: 'B · Heartbeat（固定心跳）',
  self_scheduling: 'C · Self-scheduling（自主唤醒 + 沉默）',
  self_directed: 'D · Self-directed（完整 Eidolon）',
};

const PHASE_LABELS: Record<string, string> = {
  sleeping: '静息观察',
  pondering: '内在思考中',
  exploring: '吸收信号中',
  consolidating: '睡眠整合记忆',
  speaking: '表达中',
  paused: '已暂停',
};

function formatCountdown(targetMs: number | null, nowMs: number): string {
  if (!targetMs) return '无定时唤醒';
  const diff = Math.max(0, Math.round((targetMs - nowMs) / 1000));
  if (diff < 60) return `${diff}s 后唤醒`;
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  if (m < 60) return `${m}m ${s}s 后唤醒`;
  return `${Math.floor(m / 60)}h ${m % 60}m 后唤醒`;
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
  const [signalInput, setSignalInput] = useState('');
  const streamEndRef = useRef<HTMLDivElement>(null);

  // Trajectory lab state
  const [forkName, setForkName] = useState('');
  const [expRunning, setExpRunning] = useState(false);
  const [benchmarkResult, setBenchmarkResult] = useState<any>(null);
  const [identityResult, setIdentityResult] = useState<any>(null);

  // Memory / Goal state
  const [memDraft, setMemDraft] = useState('');
  const [memTier, setMemTier] = useState<'semantic' | 'episodic'>('semantic');
  const [goalTitle, setGoalTitle] = useState('');
  const [goalRationale, setGoalRationale] = useState('');

  // Settings form state
  const [settingsDraft, setSettingsDraft] = useState<EidolonSettings | null>(null);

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
            <div className="card">正在初始化 Eidolon 认知运行时…</div>
          </div>
        </div>
      </div>
    );
  }

  const { snapshot, messages, transitions, memories, goals, catalog, avatarRegistry } = appState;
  const { settings, metabolic, selfModel, chain, branches } = snapshot;
  const activeBranch = branches.find((b) => b.id === snapshot.activeBranchId);
  const budgetPct = Math.min(100, Math.round((metabolic.tokensUsedToday / Math.max(1, metabolic.dailyTokenBudget)) * 100));

  const sendChat = () => {
    const text = chatInput.trim();
    if (!text || snapshot.busy) return;
    setChatInput('');
    void run(() => window.eidolon.invoke('send_message', { text }));
  };

  const applySettingsPatch = (patch: Partial<EidolonSettings>, msg = '设置已保存') =>
    run(async () => {
      const next: AppState = await window.eidolon.invoke('update_settings', { patch });
      setSettingsDraft(next.snapshot.settings);
    }, msg);

  return (
    <div className="app-shell">
      <header className="titlebar">
        <div className="titlebar-drag" onDoubleClick={() => void window.eidolon.invoke('window_action', { action: 'maximize' })}>
          <img className="portrait" src={`/portrait.png?v=${portraitRev}`} alt="Eidolon" draggable={false} />
          <span className="brand-title">Eidolon</span>
          <span className={`presence-pill ${snapshot.busy ? 'is-busy' : ''} ${snapshot.phase === 'paused' ? 'is-paused' : ''}`}>
            <span className="presence-dot" />
            {PHASE_LABELS[snapshot.phase] || snapshot.phase} · {activeBranch?.name} · {formatCountdown(snapshot.nextWakeupAtMs, nowMs)}
          </span>
        </div>

        <nav className="nav-tabs" aria-label="主导航">
          {(
            [
              ['chat', '对话'],
              ['trajectory', '认知轨迹'],
              ['memory', '记忆与目标'],
              ['settings', '运行时'],
              ['avatar', 'Live2D'],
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
                分支 <b>{activeBranch?.name}</b> · Tick #{activeBranch?.headTick ?? 0} · 模型 θ=<code>{settings.provider}/{settings.model}</code> · 情绪 <b>{selfModel.mood}</b>
              </span>
              <div className="actions">
                <button
                  type="button"
                  className="btn ghost"
                  disabled={snapshot.busy}
                  onClick={() => void run(() => window.eidolon.invoke('wake_now', { kind: 'self_wakeup', reason: '手动触发一次自主认知周期' }), '已完成一次自主认知跃迁')}
                >
                  触发自主唤醒
                </button>
                <button
                  type="button"
                  className="btn ghost"
                  disabled={snapshot.busy}
                  onClick={() => void run(() => window.eidolon.invoke('consolidate_now'), '已完成一次睡眠记忆整合')}
                >
                  睡眠整合
                </button>
              </div>
            </div>

            <div className="chat-stream">
              {messages.length === 0 ? (
                <div className="card" style={{ marginTop: 28 }}>
                  <h2>Eidolon · 持续演化的认知映像</h2>
                  <p className="meta" style={{ fontSize: 13 }}>
                    S<sub>t+1</sub> = F<sub>θ</sub>(S<sub>t</sub>, E<sub>t</sub>)。当前运行在 <b>{MODE_LABELS[settings.mode]}</b> 模式，底层模型 <code>{settings.provider}/{settings.model}</code>。
                    你可以直接对话，或点右上角「触发自主唤醒」观察它在无用户输入时的静默思考、记忆演化与自主调度。
                  </p>
                </div>
              ) : (
                messages.map((m) => (
                  <div key={m.id} className={`msg ${m.role}`}>
                    <div>{m.text}</div>
                    <div className="msg-meta">
                      <span>Tick #{m.tickSeq}</span>
                      {m.proactive && <span className="badge proactive">主动发言</span>}
                      {m.model && <span>θ: {m.provider}/{m.model}</span>}
                      <span>{new Date(m.createdAtMs).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
                    </div>
                  </div>
                ))
              )}
              <div ref={streamEndRef} />
            </div>

            <div className="composer">
              <textarea
                placeholder="输入消息（Enter 发送，Shift+Enter 换行）… 你的发言只是事件总线上的外部事件 E_t 之一"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    sendChat();
                  }
                }}
              />
              <div className="row">
                <div className="actions" style={{ flex: 1 }}>
                  <input
                    style={{
                      flex: 1,
                      minWidth: 160,
                      background: '#f1f5f9',
                      border: 0,
                      borderRadius: 12,
                      padding: '7px 12px',
                      font: '12px inherit',
                    }}
                    placeholder="或注入一条外部环境信号 E_t（如 arXiv 论文/代码监控）…"
                    value={signalInput}
                    onChange={(e) => setSignalInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn ghost"
                    disabled={snapshot.busy || !signalInput.trim()}
                    onClick={() => {
                      const s = signalInput.trim();
                      setSignalInput('');
                      void run(() => window.eidolon.invoke('inject_signal', { text: s }), '外部信号已注入事件总线');
                    }}
                  >
                    注入信号
                  </button>
                </div>
                <button type="button" className="btn primary" disabled={snapshot.busy || !chatInput.trim()} onClick={sendChat}>
                  {snapshot.busy ? '状态转移中…' : '发送'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB 2: TRAJECTORY OBSERVATORY ================= */}
        {tab === 'trajectory' && (
          <div className="scroll-pane">
            <div className="container">
              <div className="card">
                <div className="row">
                  <div>
                    <h2>认知状态轨迹观测站 · S<sub>0</sub> → S<sub>t</sub></h2>
                    <p className="meta">
                      追踪 Pattern-centric 演化链：验证 SHA-256 因果哈希、对比物理时间与逻辑 Tick、执行状态分叉（Fork）与 Agent A/B 记忆注入实验。
                    </p>
                  </div>
                  <span className={`badge ${chain.valid ? 'causal' : 'injected'}`}>
                    {chain.valid ? `哈希链完整 · ${chain.totalTicks} Ticks` : `链异常 @#${chain.brokenAtTick}`}
                  </span>
                </div>

                <div className="grid-3" style={{ marginTop: 14 }}>
                  <div className="stat-box">
                    <div className="stat-label">因果 / 注入跃迁</div>
                    <div className="stat-val">
                      {chain.causalTicks} <span className="meta">/ {chain.injectedTicks} injected</span>
                    </div>
                  </div>
                  <div className="stat-box">
                    <div className="stat-label">历经模型 θ ({chain.distinctModels.length})</div>
                    <div className="stat-val" style={{ fontSize: 13 }}>
                      {chain.distinctModels.join(' → ') || `${settings.provider}/${settings.model}`}
                    </div>
                  </div>
                  <div className="stat-box">
                    <div className="stat-label">今日代谢预算 ({budgetPct}%)</div>
                    <div className="stat-val" style={{ fontSize: 14 }}>
                      {metabolic.tokensUsedToday.toLocaleString()} / {metabolic.dailyTokenBudget.toLocaleString()} tok
                    </div>
                    <div className="progress-bar">
                      <div className="progress-fill" style={{ width: `${budgetPct}%` }} />
                    </div>
                  </div>
                </div>

                <div className="stat-box" style={{ marginTop: 12 }}>
                  <div className="stat-label">当前 Self-Model (S<sub>t</sub>)</div>
                  <p style={{ margin: '4px 0 0', fontSize: 13 }}>
                    <b>焦点：</b>{selfModel.focus} · <b>情绪：</b>{selfModel.mood} · <b>能量：</b>{Math.round(selfModel.energy * 100)}% · <b>连续沉默：</b>{metabolic.consecutiveSilentTicks} 次
                  </p>
                  {snapshot.nextWakeupReason && (
                    <p className="meta" style={{ marginTop: 4 }}>
                      下次调度：{formatCountdown(snapshot.nextWakeupAtMs, nowMs)}（{snapshot.nextWakeupReason}）
                    </p>
                  )}
                </div>
              </div>

              {/* Branching & Philosophical Fork / Agent B Lab */}
              <div className="card">
                <h2>认知分支与哲学实验室（Fork / Agent B 注入 / 换脑）</h2>
                <div className="actions" style={{ marginBottom: 12 }}>
                  {branches.map((b: BranchInfo) => (
                    <button
                      key={b.id}
                      type="button"
                      className="btn ghost"
                      aria-pressed={b.id === snapshot.activeBranchId}
                      onClick={() => void run(() => window.eidolon.invoke('switch_branch', { branchId: b.id }), `已切换至分支：${b.name}`)}
                    >
                      {b.name} (#{b.headTick} · {b.origin === 'injected' ? '注入' : '因果'})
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
                          await window.eidolon.invoke('fork_branch', { name: forkName || `Fork @#${activeBranch?.headTick ?? 0}`, asInjectedClone: false });
                          setForkName('');
                        }, '已分叉出新的因果分支（可在「运行时」切换不同模型 θ 进行换脑实验）')
                      }
                    >
                      分叉当前状态 (Fork)
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() =>
                        void run(async () => {
                          await window.eidolon.invoke('fork_branch', { name: forkName || `Agent B (注入 @#${activeBranch?.headTick ?? 0})`, asInjectedClone: true });
                          setForkName('');
                        }, '已克隆为 Agent B（全部历史标记为 injected，但对模型投影完全一致）')
                      }
                    >
                      创建 Agent B 注入副本
                    </button>
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() =>
                        void run(async () => {
                          await window.eidolon.invoke('create_branch', { name: forkName || '全新空白轨迹' });
                          setForkName('');
                        }, '已创建空白轨迹 S_0')
                      }
                    >
                      新建空白轨迹
                    </button>
                  </div>
                </div>
              </div>

              {/* Built-in Automated Experiment Runner */}
              <div className="card">
                <div className="row">
                  <div>
                    <h2>内置对照实验引擎</h2>
                    <p className="meta">使用确定性虚拟时钟与隔离内存账本，一键运行 72 小时四组对照实验与 Agent A/B 身份探针。</p>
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
                            const res = await window.eidolon.invoke('run_experiment', { kind: 'benchmark' });
                            setBenchmarkResult(res);
                          } finally {
                            setExpRunning(false);
                          }
                        }, '72 小时四组对照实验完成')
                      }
                    >
                      {expRunning ? '运行中…' : '运行 72h 四组对照 (A/B/C/D)'}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={expRunning}
                      onClick={() =>
                        void run(async () => {
                          setExpRunning(true);
                          try {
                            const res = await window.eidolon.invoke('run_experiment', { kind: 'identity' });
                            setIdentityResult(res);
                          } finally {
                            setExpRunning(false);
                          }
                        }, 'Agent A vs B 与换脑实验完成')
                      }
                    >
                      运行 Agent A/B + 换脑探针
                    </button>
                  </div>
                </div>

                {benchmarkResult && (
                  <table className="exp-table">
                    <thead>
                      <tr>
                        <th>模式</th>
                        <th>总 Tick</th>
                        <th>自主唤醒</th>
                        <th>合法沉默率</th>
                        <th>主动发言</th>
                        <th>总 Tokens</th>
                        <th>思维新颖度</th>
                        <th>语义记忆</th>
                        <th>活跃目标</th>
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
                          <td>{g.activeGoals}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}

                {identityResult && (
                  <div className="stat-box" style={{ marginTop: 12 }}>
                    <p style={{ margin: 0, fontSize: 13 }}>
                      <b>模型视角投影字节级一致 (A === B)：</b>{String(identityResult.preProbeProjectionByteIdentical)} ·{' '}
                      <b>相同 θ 下探针回答一致：</b>{String(identityResult.probeRepliesIdenticalUnderSameModel)}
                    </p>
                    <p className="meta" style={{ marginTop: 6 }}>
                      <b>Agent A（真实因果 {identityResult.agentA.causalTicks} / 注入 {identityResult.agentA.injectedTicks}）：</b>{identityResult.agentA.probeReply}
                    </p>
                    <p className="meta" style={{ marginTop: 4 }}>
                      <b>Agent B（真实因果 {identityResult.agentB.causalTicks} / 注入 {identityResult.agentB.injectedTicks}）：</b>{identityResult.agentB.probeReply}
                    </p>
                    <p className="meta" style={{ marginTop: 4 }}>
                      <b>Branch C 换脑（{identityResult.brainSwapBranch.distinctModels.join(' → ')}）：</b>{identityResult.brainSwapBranch.probeReply}
                    </p>
                  </div>
                )}
              </div>

              {/* Immutable Transition Ledger */}
              <div className="card">
                <h2>因果跃迁账本（最新在前，共 {transitions.length} 条）</h2>
                {transitions.length === 0 ? (
                  <p className="meta">尚无状态跃迁。发送消息或触发一次自主唤醒即可生成 S<sub>1</sub>。</p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {[...transitions].reverse().map((tr: TransitionRecord) => (
                      <div key={tr.id} className={`transition-item ${tr.origin === 'injected' ? 'is-injected' : ''}`}>
                        <div className="row">
                          <div className="actions">
                            <b>Tick #{tr.tickSeq}</b>
                            <span className={`badge ${tr.origin}`}>{tr.origin === 'causal' ? '因果演化' : '历史注入'}</span>
                            <span className={`badge ${tr.decision.action}`}>{tr.decision.action}</span>
                            <span className="meta">E_t: {tr.event.kind} · θ: {tr.provider}/{tr.model}</span>
                          </div>
                          <span className="meta">
                            {new Date(tr.wallClockMs).toLocaleTimeString('zh-CN')}
                            {tr.actualElapsedMs !== null ? ` (+${Math.round(tr.actualElapsedMs / 1000)}s)` : ''}
                            {' · '}{tr.tokensIn + tr.tokensOut} tok
                          </span>
                        </div>
                        <div style={{ fontSize: 13 }}>{tr.decision.reflection}</div>
                        {tr.decision.suppressedReason && <div className="meta" style={{ color: '#b45309' }}>边界约束：{tr.decision.suppressedReason}</div>}
                        {tr.decision.nextWakeupSeconds && (
                          <div className="meta">
                            自调度：{tr.decision.nextWakeupSeconds}s（{tr.decision.nextWakeupReason || '自适应'}）
                          </div>
                        )}
                        <div className="hash-mono">
                          parent:{tr.parentHash.slice(0, 12)} → state:{tr.stateHash.slice(0, 12)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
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
                    <h2>有界活跃目标图（最多 {settings.maxActiveGoals} 个活跃槽位）</h2>
                    <p className="meta">避免僵尸目标堆积；超出上限时自动释放最低优先级槽位。</p>
                  </div>
                </div>
                <div className="grid-2" style={{ marginTop: 12 }}>
                  <label className="field">
                    <span>新目标标题</span>
                    <input value={goalTitle} onChange={(e) => setGoalTitle(e.target.value)} placeholder="如：研究 Sleep-time Compute 论文" />
                  </label>
                  <label className="field">
                    <span>动机 / 理由</span>
                    <input value={goalRationale} onChange={(e) => setGoalRationale(e.target.value)} placeholder="为什么值得持续关注？" />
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
                      }, '已添加活跃目标')
                    }
                  >
                    添加目标
                  </button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 14 }}>
                  {goals.length === 0 ? (
                    <p className="meta">当前分支尚无目标。</p>
                  ) : (
                    goals.map((g: GoalItem) => (
                      <div key={g.id} className="stat-box">
                        <div className="row">
                          <div>
                            <b>{g.title}</b> <span className={`badge ${g.status === 'active' ? 'speak' : 'silent'}`}>{g.status} · P{g.priority}</span>
                          </div>
                          {g.status === 'active' && (
                            <div className="actions">
                              <button type="button" className="btn ghost" onClick={() => void run(() => window.eidolon.invoke('goal_action', { update: { op: 'complete', id: g.id } }))}>
                                标记完成
                              </button>
                              <button type="button" className="btn danger" onClick={() => void run(() => window.eidolon.invoke('goal_action', { update: { op: 'abandon', id: g.id } }))}>
                                放弃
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
                    <h2>三层记忆库（语义 Semantic / 情景 Episodic）</h2>
                    <p className="meta">已删除记忆会写入遗忘墓碑，不会重新冒出；高显著度情景记忆会在睡眠整合时晋升为语义记忆。</p>
                  </div>
                  <button type="button" className="btn" disabled={snapshot.busy} onClick={() => void run(() => window.eidolon.invoke('consolidate_now'), '记忆睡眠整合完成')}>
                    立即执行睡眠整合
                  </button>
                </div>
                <div className="row" style={{ marginTop: 12 }}>
                  <select
                    style={{ background: '#f1f5f9', border: 0, borderRadius: 14, padding: '10px 12px', font: '13px inherit' }}
                    value={memTier}
                    onChange={(e) => setMemTier(e.target.value as 'semantic' | 'episodic')}
                  >
                    <option value="semantic">语义记忆 (Semantic)</option>
                    <option value="episodic">情景记忆 (Episodic)</option>
                  </select>
                  <input
                    style={{ flex: 1, background: '#f1f5f9', border: 0, borderRadius: 14, padding: '10px 14px', font: '13px inherit' }}
                    placeholder="手动写入一条稳定记忆…"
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
                      }, '记忆已保存')
                    }
                  >
                    写入
                  </button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 14 }}>
                  {memories.length === 0 ? (
                    <p className="meta">当前分支尚无记忆。</p>
                  ) : (
                    memories.map((m: MemoryItem) => (
                      <div key={m.id} className="stat-box">
                        <div className="row">
                          <div className="actions">
                            <span className={`badge ${m.tier === 'semantic' ? 'speak' : 'silent'}`}>{m.tier}</span>
                            <span className={`badge ${m.origin}`}>{m.origin}</span>
                            <span className="meta">显著度 {m.salience.toFixed(2)} · Tick #{m.sourceTick}</span>
                          </div>
                          <button type="button" className="btn danger" style={{ minHeight: 28, padding: '2px 10px' }} onClick={() => void run(() => window.eidolon.invoke('memory_action', { action: 'delete', id: m.id }), '已遗忘该记忆')}>
                            遗忘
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

        {/* ================= TAB 4: RUNTIME & MODEL SETTINGS ================= */}
        {tab === 'settings' && settingsDraft && (
          <div className="scroll-pane">
            <div className="container">
              <div className="card">
                <h2>模型权重 θ 热切换（Pattern-centric 换脑）</h2>
                <p className="meta">更换底层 LLM 提供方或模型后，Eidolon 会直接延续当前分支的认知轨迹 S<sub>t</sub> → S<sub>t+1</sub>，并在账本中记录每一次 θ 变化。</p>
                <div className="grid-2" style={{ marginTop: 12 }}>
                  <label className="field">
                    <span>Provider</span>
                    <select
                      value={settingsDraft.provider}
                      onChange={(e) => {
                        const provider = e.target.value as ProviderId;
                        const defaultModels: Record<ProviderId, string> = {
                          mock: 'eidolon-mock-v1',
                          deepseek: 'deepseek-chat',
                          openai: 'gpt-4o-mini',
                          anthropic: 'claude-3-5-sonnet-latest',
                          gemini: 'gemini-2.5-flash',
                          custom: settingsDraft.model || 'gpt-4o-mini',
                        };
                        setSettingsDraft({ ...settingsDraft, provider, model: defaultModels[provider] });
                      }}
                    >
                      <option value="mock">Mock（本地离线确定性认知模型）</option>
                      <option value="deepseek">DeepSeek API</option>
                      <option value="openai">OpenAI API</option>
                      <option value="anthropic">Anthropic Claude API</option>
                      <option value="gemini">Google Gemini API</option>
                      <option value="custom">Custom OpenAI-Compatible（Ollama / LiteLLM / 混元等）</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>Model 名称</span>
                    <input value={settingsDraft.model} onChange={(e) => setSettingsDraft({ ...settingsDraft, model: e.target.value })} />
                  </label>
                  <label className="field">
                    <span>API Key（留空则自动读取对应环境变量）</span>
                    <input type="password" value={settingsDraft.apiKey} onChange={(e) => setSettingsDraft({ ...settingsDraft, apiKey: e.target.value })} placeholder="sk-..." />
                  </label>
                  <label className="field">
                    <span>Base URL（可选，Custom 必填）</span>
                    <input value={settingsDraft.baseUrl} onChange={(e) => setSettingsDraft({ ...settingsDraft, baseUrl: e.target.value })} placeholder="https://api.deepseek.com/v1/chat/completions" />
                  </label>
                </div>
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
                        `模型 θ 已切换为 ${settingsDraft.provider}/${settingsDraft.model}`,
                      )
                    }
                  >
                    应用模型热切换
                  </button>
                </div>
              </div>

              <div className="card">
                <h2>认知运行模式与代谢边界</h2>
                <div className="grid-2">
                  <label className="field">
                    <span>实验 / 运行模式</span>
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
                    <span>每日 Token 代谢上限</span>
                    <input type="number" value={settingsDraft.dailyTokenBudget} onChange={(e) => setSettingsDraft({ ...settingsDraft, dailyTokenBudget: Number(e.target.value) })} />
                  </label>
                  <label className="field">
                    <span>最小唤醒间隔（秒）</span>
                    <input type="number" value={settingsDraft.minWakeupSeconds} onChange={(e) => setSettingsDraft({ ...settingsDraft, minWakeupSeconds: Number(e.target.value) })} />
                  </label>
                  <label className="field">
                    <span>最大唤醒间隔（秒）</span>
                    <input type="number" value={settingsDraft.maxWakeupSeconds} onChange={(e) => setSettingsDraft({ ...settingsDraft, maxWakeupSeconds: Number(e.target.value) })} />
                  </label>
                  <label className="field">
                    <span>固定心跳间隔（秒，Heartbeat 模式）</span>
                    <input type="number" value={settingsDraft.heartbeatSeconds} onChange={(e) => setSettingsDraft({ ...settingsDraft, heartbeatSeconds: Number(e.target.value) })} />
                  </label>
                  <label className="field">
                    <span>每日主动发言上限</span>
                    <input type="number" value={settingsDraft.maxDailyProactiveSpeaks} onChange={(e) => setSettingsDraft({ ...settingsDraft, maxDailyProactiveSpeaks: Number(e.target.value) })} />
                  </label>
                  <label className="field">
                    <span>活跃时段开始（小时 0-23）</span>
                    <input type="number" value={settingsDraft.activeStartHour} onChange={(e) => setSettingsDraft({ ...settingsDraft, activeStartHour: Number(e.target.value) })} />
                  </label>
                  <label className="field">
                    <span>活跃时段结束（小时 1-24）</span>
                    <input type="number" value={settingsDraft.activeEndHour} onChange={(e) => setSettingsDraft({ ...settingsDraft, activeEndHour: Number(e.target.value) })} />
                  </label>
                </div>

                <label className="field" style={{ marginTop: 12 }}>
                  <span>Eidolon 核心人格与认知基调</span>
                  <textarea rows={4} value={settingsDraft.persona} onChange={(e) => setSettingsDraft({ ...settingsDraft, persona: e.target.value })} />
                </label>

                <div className="row" style={{ marginTop: 12 }}>
                  <div className="actions">
                    <button type="button" className="btn" aria-pressed={settingsDraft.autonomousEnabled} onClick={() => setSettingsDraft({ ...settingsDraft, autonomousEnabled: !settingsDraft.autonomousEnabled })}>
                      自主调度：{settingsDraft.autonomousEnabled ? '已开启' : '已暂停'}
                    </button>
                    <button type="button" className="btn" aria-pressed={settingsDraft.dnd} onClick={() => setSettingsDraft({ ...settingsDraft, dnd: !settingsDraft.dnd })}>
                      勿扰模式：{settingsDraft.dnd ? '已开启' : '已关闭'}
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void applySettingsPatch(settingsDraft, '运行时与代谢参数已保存')}
                  >
                    保存全部运行设置
                  </button>
                </div>
              </div>

              <div className="card">
                <div className="row">
                  <span className="meta">安全退出将关闭定时调度器并优雅持久化 SQLite 账本。</span>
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
                    <h2>Live2D 桌面具身控制（{catalog.name || '未加载模型'}）</h2>
                    <p className="meta">自动兼容复用 PekoPet/models 模型库，也可指定本机 .model3.json；认知态会自动微调桌宠姿态。</p>
                  </div>
                  <select
                    style={{ background: '#f1f5f9', border: 0, borderRadius: 14, padding: '10px 14px', font: '13px inherit' }}
                    value={settings.avatar}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setMix({});
                      setParams({});
                      setModelPathDraft(appState.modelPaths?.[nextId] || '');
                      void applySettingsPatch({ avatar: nextId }, `已切换角色：${avatarRegistry[nextId]?.name || nextId}`);
                    }}
                  >
                    {Object.entries(avatarRegistry).map(([id, meta]) => (
                      <option key={id} value={id}>{meta.name}</option>
                    ))}
                  </select>
                </div>

                {appState.modelFile && <p className="meta" style={{ marginTop: 8 }}>当前模型文件：{appState.modelFile}</p>}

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
                          '本机模型路径已保存',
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
                      恢复自动查找
                    </button>
                  </div>
                </div>
              </div>

              <div className="card">
                <div className="row">
                  <h2>表情混合与持续姿势层</h2>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => {
                      setMix({});
                      setParams({});
                      void run(() => window.eidolon.invoke('avatar_cue', { cue: { clear: true } }), '已恢复默认表现');
                    }}
                  >
                    恢复默认表现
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
                        预览混合表情
                      </button>
                    </div>
                  </>
                )}

                {catalog.layers.length > 0 && (
                  <>
                    <h3 style={{ marginTop: 16 }}>持续姿势 / 道具层</h3>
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

                {catalog.parameters.length > 0 && (
                  <>
                    <h3 style={{ marginTop: 16 }}>模型参数微调</h3>
                    <div className="grid-2">
                      {catalog.parameters.map((p) => (
                        <label key={p.id} className="field">
                          <span>{p.id} ({(params[p.id] ?? p.default).toFixed(2)})</span>
                          <input
                            type="range"
                            min={p.min}
                            max={p.max}
                            step={(p.max - p.min) / 100 || 0.01}
                            value={params[p.id] ?? p.default}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              setParams({ ...params, [p.id]: val });
                              void window.eidolon.invoke('avatar_cue', { cue: { params: { [p.id]: val }, hold: 1500 } });
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
