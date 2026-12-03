import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type {
  AvatarCatalog,
  BranchInfo,
  ChatMessage,
  CognitiveDecision,
  CognitivePhase,
  Cue,
  EidolonEvent,
  EidolonSettings,
  ModelSpec,
  RuntimeSnapshot,
  SelfModel,
  TransitionRecord,
} from './types.ts';
import { DEFAULT_BRANCH_ID, EidolonLedger } from './ledger.ts';
import { buildCognitivePrompt, type LlmPromptMessage } from './prompt.ts';
import { MultiProviderLlm, type LlmAdapter } from './llm.ts';
import { cognitivePhaseToCue, extractCuesFromText, validateCue } from './cues.ts';
import type { OrganRegistry, ToolCallRecord } from '../organs/types.ts';

export interface EidolonRuntimeOptions {
  ledger: EidolonLedger;
  llm?: LlmAdapter;
  organs?: OrganRegistry;
  branchId?: string;
  enableTimers?: boolean;
  clock?: () => number;
  getWorldDashboard?: () => Record<string, unknown>;
}

/**
 * Eidolon Cognitive Runtime (v0.2):
 * Event-driven, interruptible, self-scheduling state machine implementing
 *   S_{t+1} = F_theta(S_t, E_t)
 * with unbounded active curiosity tool loops (sandbox, world browser, QQ OneBot),
 * voluntary silence, child-first unrestricted autonomy by default (and formal bounded
 * mode for controlled 4-group experiments), periodic sleep consolidation, and Live2D cues.
 */
const EXTERNAL_BLOCKED_TOOLS = new Set([
  'sandbox_python',
  'sandbox_write',
  'sandbox_delete',
  'sandbox_exec',
  'sandbox_download_file',
  'sandbox_import_local_file',
  'persona_evolve',
  'memory_forget',
  'browser_click',
  'browser_type',
]);

export class EidolonRuntime extends EventEmitter {
  readonly ledger: EidolonLedger;
  private llm: LlmAdapter;
  private organs?: OrganRegistry;
  private activeBranchId: string;
  private enableTimers: boolean;
  private clock: () => number;
  private getWorldDashboard?: () => Record<string, unknown>;

  private phase: CognitivePhase = 'sleeping';
  private busy = false;
  private abortRequested = false;
  private liveToolStatus = '';
  private pendingInterjections: Array<{ text: string; wallClockMs: number }> = [];
  private queue: Array<{
    event: EidolonEvent;
    resolve: (record: TransitionRecord | null) => void;
    reject: (error: Error) => void;
  }> = [];
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private nextWakeupAtMs: number | null = null;
  private nextWakeupReason = '';
  private lastPrefixMatchRate: number | null = null;
  private lastTurnCacheHitRate: number | null = null;
  /** Append-only KV-cache session state (Claude Code / Codex harness pattern): freezes llmSystem & appends turns. */
  private cacheSession: {
    branchId: string;
    modelKey: string;
    frozenLlmSystem: string;
    history: LlmPromptMessage[];
    turnsInSession: number;
    imageCountInSession: number;
  } | null = null;
  private avatarCatalog: AvatarCatalog | null = null;
  private stopped = false;

  constructor(options: EidolonRuntimeOptions) {
    super();
    this.ledger = options.ledger;
    this.llm = options.llm ?? new MultiProviderLlm();
    this.organs = options.organs;
    this.activeBranchId = options.branchId ?? DEFAULT_BRANCH_ID;
    this.enableTimers = options.enableTimers ?? true;
    this.clock = options.clock ?? (() => Date.now());
    this.getWorldDashboard = options.getWorldDashboard;
  }

  setOrgans(organs: OrganRegistry | undefined): void {
    this.organs = organs;
  }

  setWorldDashboardProvider(fn: (() => Record<string, unknown>) | undefined): void {
    this.getWorldDashboard = fn;
  }

  invalidateCacheSession(): void {
    this.cacheSession = null;
  }

  start(): void {
    this.stopped = false;
    this.scheduleNextFromPolicy();
    this.emitSnapshot();
  }

  stop(): void {
    this.stopped = true;
    this.abortRequested = true;
    this.clearTimer();
    this.phase = 'paused';
    this.emitSnapshot();
  }

  /** Gently stop an ongoing multi-step exploration cycle without shutting down Eidolon. */
  abortCurrentCycle(): void {
    if (this.busy) {
      this.abortRequested = true;
      this.liveToolStatus = '正在温柔中止当前探索…';
      this.emitSnapshot();
    }
  }

  getBranchId(): string {
    return this.activeBranchId;
  }

  setAvatarCatalog(catalog: AvatarCatalog | null): void {
    this.avatarCatalog = catalog;
  }

  getModelSpec(settings = this.ledger.getSettings()): ModelSpec {
    return {
      provider: settings.provider,
      model: settings.model,
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      temperature: settings.temperature,
      maxTokens: settings.maxTokens,
    };
  }

  getSnapshot(): RuntimeSnapshot & { liveToolStatus: string } {
    const now = this.clock();
    const settings = this.ledger.getSettings();
    return {
      activeBranchId: this.activeBranchId,
      phase: this.phase,
      busy: this.busy,
      liveToolStatus: this.liveToolStatus,
      nextWakeupAtMs: this.nextWakeupAtMs,
      nextWakeupReason: this.nextWakeupReason,
      lastPrefixMatchRate: this.lastPrefixMatchRate,
      lastTurnCacheHitRate: this.lastTurnCacheHitRate,
      selfModel: this.ledger.getSelfModel(this.activeBranchId),
      metabolic: this.ledger.getMetabolicSnapshot(this.activeBranchId, now),
      chain: this.ledger.verifyChain(this.activeBranchId),
      branches: this.ledger.listBranches(),
      settings,
    };
  }

  private emitSnapshot(): void {
    this.emit('state_changed', this.getSnapshot());
  }

  private emitPhaseCue(phase: CognitivePhase): void {
    const cue = cognitivePhaseToCue(phase, this.avatarCatalog);
    if (cue) this.emit('avatar_cue', { cue, source: 'status' });
  }

  switchBranch(branchId: string): RuntimeSnapshot {
    const branches = this.ledger.listBranches();
    if (!branches.some((b) => b.id === branchId)) {
      throw new Error(`分支不存在：${branchId}`);
    }
    this.activeBranchId = branchId;
    this.cacheSession = null;
    this.scheduleNextFromPolicy();
    const snap = this.getSnapshot();
    this.emitSnapshot();
    return snap;
  }

  forkActiveBranch(
    name: string,
    options: { upToTick?: number; asInjectedClone?: boolean } = {},
  ): BranchInfo {
    const created = this.ledger.forkBranch(this.activeBranchId, name, {
      ...options,
      nowMs: this.clock(),
    });
    this.emitSnapshot();
    return created;
  }

  updateSettings(patch: Partial<EidolonSettings>): EidolonSettings {
    const prevPersona = this.ledger.getActivePersona(this.activeBranchId);
    const updated = this.ledger.updateSettings(patch);
    if (
      typeof patch.persona === 'string' &&
      patch.persona.trim().length >= 30 &&
      patch.persona.trim().length <= 800 &&
      patch.persona.trim() !== prevPersona
    ) {
      const headTick = this.ledger.listTransitions(this.activeBranchId, 1).at(-1)?.tickSeq ?? 0;
      try {
        this.ledger.recordPersonaRevision({
          branchId: this.activeBranchId,
          tickSeq: headTick,
          author: 'user',
          nextPersona: patch.persona.trim(),
          reason: '用户在设置中手动更新了人格描述',
          nowMs: this.clock(),
          minCooldownMs: 0,
        });
      } catch {
        // ignore if user persona violates revision guard; settings update still applies
      }
    }
    if (
      patch.persona !== undefined ||
      patch.mode !== undefined ||
      patch.provider !== undefined ||
      patch.model !== undefined ||
      patch.qqEnabled !== undefined ||
      patch.sandboxEnabled !== undefined ||
      patch.worldBrowserEnabled !== undefined
    ) {
      this.cacheSession = null;
    }
    this.scheduleNextFromPolicy();
    this.emitSnapshot();
    return updated;
  }

  sendUserMessage(text: string, wallClockMs = this.clock()): Promise<TransitionRecord | null> {
    const trimmed = text.trim();
    if (!trimmed) return Promise.resolve(null);

    // Mid-cycle interjection: immediately show the user's bubble and feed it into the live loop!
    if (this.busy) {
      const branchId = this.activeBranchId;
      const headTick = this.ledger.listTransitions(branchId, 1).at(-1)?.tickSeq ?? 0;
      const userMsg = this.ledger.addChatMessage({
        branchId,
        tickSeq: headTick + 1,
        role: 'user',
        text: trimmed,
        proactive: false,
        createdAtMs: wallClockMs,
      });
      this.emit('chat_message', userMsg);
      this.pendingInterjections.push({ text: trimmed, wallClockMs });
      this.liveToolStatus = '收到你的插话，本步完成后立刻回应…';
      this.emitSnapshot();
      return Promise.resolve(null);
    }

    return this.enqueueEvent({
      id: randomUUID(),
      kind: 'user_message',
      text: trimmed,
      wallClockMs,
    });
  }

  injectExternalSignal(
    text: string,
    metadata?: Record<string, unknown>,
    wallClockMs = this.clock(),
  ): Promise<TransitionRecord | null> {
    return this.enqueueEvent({
      id: randomUUID(),
      kind: 'external_signal',
      text: text.trim(),
      metadata,
      wallClockMs,
    });
  }

  triggerWakeup(
    kind: 'manual_wake' | 'self_wakeup' | 'heartbeat' | 'consolidation_tick' = 'manual_wake',
    reason = '手动触发认知唤醒',
    wallClockMs = this.clock(),
  ): Promise<TransitionRecord | null> {
    return this.enqueueEvent({
      id: randomUUID(),
      kind,
      text: reason,
      wallClockMs,
    });
  }

  enqueueEvent(event: EidolonEvent): Promise<TransitionRecord | null> {
    if (event.kind === 'user_message' || event.kind === 'external_signal' || event.kind === 'manual_wake') {
      this.clearTimer();
    }
    // Coalesce queued external_signal events from the SAME QQ channel so fast group chat never piles up stale ticks
    const channelKey =
      event.kind === 'external_signal' && typeof event.metadata?.channelKey === 'string'
        ? event.metadata.channelKey
        : '';
    if (channelKey) {
      const existing = this.queue.find(
        (q) => q.event.kind === 'external_signal' && q.event.metadata?.channelKey === channelKey,
      );
      if (existing) {
        const prevMeta = (existing.event.metadata ?? {}) as Record<string, unknown>;
        const nextMeta = (event.metadata ?? {}) as Record<string, unknown>;
        const prevMsgs = Array.isArray(prevMeta.newMessages) ? prevMeta.newMessages : [];
        const nextMsgs = Array.isArray(nextMeta.newMessages) ? nextMeta.newMessages : [];
        const prevImgs = Array.isArray(prevMeta.incomingImages) ? prevMeta.incomingImages : [];
        const nextImgs = Array.isArray(nextMeta.incomingImages) ? nextMeta.incomingImages : [];
        const mergedImages = [...prevImgs, ...nextImgs].slice(-2);
        const mergedText = `${existing.event.text}\n${event.text}`.slice(-4000);
        existing.event = {
          ...existing.event,
          text: mergedText,
          wallClockMs: Math.max(existing.event.wallClockMs, event.wallClockMs),
          metadata: {
            ...prevMeta,
            ...nextMeta,
            mentionsSelf: Boolean(prevMeta.mentionsSelf || nextMeta.mentionsSelf),
            newMessages: [...prevMsgs, ...nextMsgs].slice(-16),
            ...(mergedImages.length > 0 ? { incomingImages: mergedImages } : {}),
          },
        };
        return new Promise((resolve, reject) => {
          const origResolve = existing.resolve;
          const origReject = existing.reject;
          existing.resolve = (rec) => {
            origResolve(rec);
            resolve(rec);
          };
          existing.reject = (err) => {
            origReject(err);
            reject(err);
          };
        });
      }
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ event, resolve, reject });
      void this.drainQueue();
    });
  }

  private async drainQueue(): Promise<void> {
    if (this.busy || this.stopped) return;
    const item = this.queue.shift();
    if (!item) return;

    this.busy = true;
    this.abortRequested = false;
    this.liveToolStatus = '';
    try {
      const record = await this.executeTransition(item.event);
      item.resolve(record);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.emit('error', error);
      item.reject(error);
    } finally {
      this.busy = false;
      this.abortRequested = false;
      this.liveToolStatus = '';
      this.phase = this.stopped ? 'paused' : 'sleeping';
      this.emitPhaseCue(this.phase);
      this.emitSnapshot();
      if (!this.stopped && this.pendingInterjections.length > 0) {
        const trailing = this.pendingInterjections.splice(0);
        const combined = trailing.map((m) => m.text).join('\n');
        const lastMs = trailing.at(-1)?.wallClockMs ?? this.clock();
        void this.enqueueEvent({
          id: randomUUID(),
          kind: 'user_message',
          text: combined,
          metadata: { alreadyPersistedChat: true },
          wallClockMs: lastMs,
        });
      } else if (!this.stopped && this.queue.length > 0) {
        void this.drainQueue();
      }
    }
  }

  private isProactiveSpeakAllowed(settings: EidolonSettings, wallClockMs: number, speaksToday: number): string | null {
    if (settings.unrestrictedAutonomy) return null;
    if (settings.dnd) return '当前处于勿扰模式，主动发言降级为静默';
    if (speaksToday >= settings.maxDailyProactiveSpeaks) {
      return `已达每日主动发言上限 (${settings.maxDailyProactiveSpeaks})，降级为静默`;
    }
    const hour = new Date(wallClockMs).getHours();
    if (hour < settings.activeStartHour || hour >= settings.activeEndHour) {
      return `当前不在活跃时段 (${settings.activeStartHour}:00-${settings.activeEndHour}:00)，降级为静默`;
    }
    return null;
  }

  private async executeTransition(event: EidolonEvent): Promise<TransitionRecord | null> {
    const branchId = this.activeBranchId;
    const settings = this.ledger.getSettings();
    const spec = this.getModelSpec(settings);
    const metabolic = this.ledger.getMetabolicSnapshot(branchId, event.wallClockMs);

    if (
      settings.mode === 'reactive' &&
      (event.kind === 'self_wakeup' || event.kind === 'heartbeat' || event.kind === 'consolidation_tick')
    ) {
      return null;
    }

    // Only enforce hard metabolic cutoff when unrestrictedAutonomy is false (controlled experiments)
    if (
      !settings.unrestrictedAutonomy &&
      event.kind !== 'user_message' &&
      event.kind !== 'manual_wake' &&
      metabolic.tokensRemaining <= 0
    ) {
      this.nextWakeupAtMs = null;
      this.nextWakeupReason = '今日 Token 代谢预算已耗尽，等待次日重置或用户唤醒';
      this.emitSnapshot();
      return null;
    }

    this.phase =
      event.kind === 'consolidation_tick'
        ? 'consolidating'
        : event.kind === 'external_signal'
          ? 'exploring'
          : 'pondering';
    this.emitPhaseCue(this.phase);
    this.emitSnapshot();

    const currentHead = this.ledger.listTransitions(branchId, 1).at(-1);
    const nextTickSeq = (currentHead?.tickSeq ?? 0) + 1;
    if (event.kind === 'user_message' && !event.metadata?.alreadyPersistedChat) {
      const userMsg = this.ledger.addChatMessage({
        branchId,
        tickSeq: nextTickSeq,
        role: 'user',
        text: event.text,
        proactive: false,
        createdAtMs: event.wallClockMs,
      });
      this.emit('chat_message', userMsg);
    }

    const isExternalSignal = event.kind === 'external_signal';
    const evMeta = (event.metadata ?? {}) as Record<string, unknown>;
    const isVerifiedAdminPrivate =
      isExternalSignal && evMeta.channelType === 'private' && evMeta.fromAdminOnly === true;
    const enforceExternalToolBlock = isExternalSignal && !isVerifiedAdminPrivate;
    // Keep full tool list in system prompt for 100% KV-cache stability across event kinds;
    // security is still strictly enforced via runtime hard-blocking below + dynamic tail notice.
    const availableTools = this.organs?.listTools() ?? [];
    const restrictedSet = new Set<string>(enforceExternalToolBlock ? EXTERNAL_BLOCKED_TOOLS : []);
    if (settings.worldBrowserReadOnly !== false) {
      restrictedSet.add('browser_click');
      restrictedSet.add('browser_type');
    }
    if (settings.allowSelfModification === false) {
      restrictedSet.add('persona_evolve');
    }
    const restrictedTools = [...restrictedSet];
    const cycleWorldDashboard = this.getWorldDashboard?.();
    const workingObservations: Array<{ record: ToolCallRecord; fullOutput: string; imageDataUrl?: string }> = [];
    const interjectedUserMessages: Array<{ text: string; wallClockMs: number }> = [];
    const toolTrace: ToolCallRecord[] = [];
    let totalTokensIn = 0;
    let totalTokensOut = 0;
    let totalCacheReadTokens = 0;
    let totalCacheWriteTokens = 0;
    let step = 0;
    let lastSignature = '';
    let identicalRepeatCount = 0;
    let decision!: CognitiveDecision;

    const flushInterjections = () => {
      if (this.pendingInterjections.length === 0) return;
      const incoming = this.pendingInterjections.splice(0);
      for (const m of incoming) {
        interjectedUserMessages.push(m);
        workingObservations.push({
          record: {
            step: ++step,
            tool: 'user_interjection',
            organ: 'unknown',
            args: {},
            resultPreview: `用户插话：${m.text.slice(0, 260)}`,
            ok: true,
            durationMs: 0,
          },
          fullOutput: `【用户刚刚在你探索途中发来新消息】：${m.text}`,
        });
      }
    };

    const modelKey = `${spec.provider}/${spec.model}`;
    // Rollover cache session cleanly only on branch/model switch, after 32 turns (~97%+ amortized hit rate), or >3 inline images
    if (
      this.cacheSession &&
      (this.cacheSession.branchId !== branchId ||
        this.cacheSession.modelKey !== modelKey ||
        this.cacheSession.turnsInSession >= 32 ||
        this.cacheSession.imageCountInSession > 3)
    ) {
      this.cacheSession = null;
    }

    let lastBundle: ReturnType<typeof buildCognitivePrompt> | null = null;
    let lastRawText = '';

    // Unbounded curiosity loop when maxToolStepsPerTick === 0; respects user abort, live interjections & identical-loop breaker
    while (true) {
      flushInterjections();
      const bundle = buildCognitivePrompt({
        ledger: this.ledger,
        branchId,
        event,
        settings,
        metabolic,
        avatarCatalog: this.avatarCatalog,
        tools: availableTools,
        workingObservations,
        interjectedUserMessages,
        worldDashboard: cycleWorldDashboard,
        restrictedTools,
        sessionHistory: this.cacheSession?.history,
        frozenLlmSystem: this.cacheSession?.frozenLlmSystem,
      });
      lastBundle = bundle;

      const response = await this.llm.invoke(spec, bundle, event);
      lastRawText = response.rawText;
      totalTokensIn += response.tokensIn;
      totalTokensOut += response.tokensOut;
      totalCacheReadTokens += response.cacheReadTokens ?? 0;
      totalCacheWriteTokens += response.cacheWriteTokens ?? 0;
      if (typeof response.prefixMatchRatio === 'number') {
        this.lastPrefixMatchRate = response.prefixMatchRatio;
      }
      if (response.tokensIn > 0 && (response.cacheReadTokens !== undefined || response.cacheWriteTokens !== undefined)) {
        const read = response.cacheReadTokens ?? 0;
        if (read > 0 || (response.cacheWriteTokens ?? 0) > 0) {
          this.lastTurnCacheHitRate = Number((read / Math.max(response.tokensIn, read)).toFixed(4));
        }
      }
      decision = { ...response.decision };

      // If user interjected while the model was generating a silent/final response, give the model one more turn to see it!
      if (decision.action !== 'tool_call' && this.pendingInterjections.length > 0 && !this.abortRequested) {
        flushInterjections();
        continue;
      }

      if (decision.action !== 'tool_call' || !decision.toolCalls?.length || !this.organs) {
        if (decision.action === 'tool_call') {
          decision.action = event.kind === 'user_message' || interjectedUserMessages.length > 0 ? 'speak' : 'silent';
        }
        break;
      }

      if (this.abortRequested) {
        decision.action = 'silent';
        decision.reflection = `${decision.reflection}（用户主动暂停了本轮探索）`;
        break;
      }

      const limit = settings.unrestrictedAutonomy ? settings.maxToolStepsPerTick : settings.maxToolStepsPerTick || 8;
      if (limit > 0 && step >= limit) {
        decision.action = event.kind === 'user_message' || interjectedUserMessages.length > 0 ? 'speak' : 'silent';
        decision.suppressedReason = `已达到配置的本轮探索步数上限 (${limit})`;
        break;
      }

      const callSignature = JSON.stringify(decision.toolCalls);
      if (callSignature === lastSignature) {
        identicalRepeatCount++;
        if (identicalRepeatCount >= 2) {
          workingObservations.push({
            record: {
              step: ++step,
              tool: 'loop_guard',
              organ: 'unknown',
              args: {},
              resultPreview: '你刚刚连续多次发起了完全相同的工具调用，请结合已有结果继续换个方向或结束本轮。',
              ok: false,
              durationMs: 0,
            },
            fullOutput: '你刚刚连续多次发起了完全相同的工具调用，请结合已有结果继续换个方向或结束本轮。',
          });
          if (identicalRepeatCount >= 3) {
            decision.action = event.kind === 'user_message' || interjectedUserMessages.length > 0 ? 'speak' : 'silent';
            break;
          }
          continue;
        }
      } else {
        lastSignature = callSignature;
        identicalRepeatCount = 0;
      }

      this.phase = 'exploring';
      this.emitPhaseCue(this.phase);

      for (const req of decision.toolCalls) {
        if (this.abortRequested) break;
        step++;
        this.liveToolStatus = `探索第 ${step} 步：${req.tool}`;
        this.emit('tool_activity', { step, tool: req.tool, status: 'running', args: req.args ?? {} });
        this.emitSnapshot();

        const exec =
          enforceExternalToolBlock && EXTERNAL_BLOCKED_TOOLS.has(req.tool)
            ? {
                ok: false,
                organ: 'sandbox' as const,
                output: `安全策略拦截：外部消息触发期间禁止调用高危本地工具 ${req.tool}（防提示词注入）。`,
                durationMs: 0,
              }
            : await this.organs.execute(req.tool, req.args ?? {});
        const rec: ToolCallRecord = {
          step,
          tool: req.tool,
          organ: exec.organ,
          args: req.args ?? {},
          resultPreview: exec.output.slice(0, 320),
          ok: exec.ok,
          durationMs: exec.durationMs,
          imagePath: exec.imagePath,
        };
        toolTrace.push(rec);
        workingObservations.push({ record: rec, fullOutput: exec.output, imageDataUrl: exec.imageDataUrl });
        this.emit('tool_activity', { step, tool: req.tool, status: 'done', record: rec });
        // If user interjected mid-batch, stop remaining queued tools in this batch so she can immediately read the user's message!
        if (this.pendingInterjections.length > 0) {
          flushInterjections();
          break;
        }
      }

      if (this.abortRequested) {
        decision.action = 'silent';
        decision.reflection = `${decision.reflection}（本轮探索已按用户要求暂停）`;
        break;
      }
    }

    if (toolTrace.length > 0) {
      decision.toolTrace = toolTrace;
    }

    // Commit this turn immutably to the append-only KV-cache session history so the NEXT turn reuses 95–99% server KV cache!
    if (lastBundle && !this.abortRequested) {
      const assistantFinal = lastRawText.trim() || JSON.stringify({
        reflection: decision.reflection,
        action: decision.action,
        ...(decision.message ? { message: decision.message } : {}),
      });
      const updatedHistory: LlmPromptMessage[] = [
        ...lastBundle.llmMessages,
        { role: 'assistant', content: assistantFinal },
      ];
      const imgCount = updatedHistory.reduce((acc, m) => acc + (m.images?.length ?? 0), 0);
      this.cacheSession = {
        branchId,
        modelKey,
        frozenLlmSystem: lastBundle.llmSystem,
        history: updatedHistory,
        turnsInSession: (this.cacheSession?.turnsInSession ?? 0) + 1,
        imageCountInSession: imgCount,
      };
    }

    // Apply mode & safety gates on proactive speech (skipped in unrestrictedAutonomy or when user interjected)
    const hasUserTurn = event.kind === 'user_message' || event.kind === 'manual_wake' || interjectedUserMessages.length > 0;
    if (decision.action === 'speak' && !hasUserTurn) {
      const blockReason = this.isProactiveSpeakAllowed(settings, event.wallClockMs, metabolic.proactiveSpeaksToday);
      if (blockReason) {
        decision.action = 'silent';
        decision.suppressedReason = blockReason;
        decision.message = '';
      }
    }

    // Extract inline [[eidolon:...]] / [[peko:...]] cues from spoken message
    const collectedCues: Cue[] = [];
    if (decision.avatarCue) collectedCues.push(decision.avatarCue);
    let cleanSpokenText = (decision.message ?? '').trim();
    if (decision.action === 'speak' && cleanSpokenText) {
      const extracted = extractCuesFromText(cleanSpokenText);
      cleanSpokenText = extracted.displayText;
      collectedCues.push(...extracted.cues);
      decision.message = cleanSpokenText;
    }

    const prevSelf = this.ledger.getSelfModel(branchId);
    const nextEnergy = Math.max(
      0.05,
      Math.min(1, Number((prevSelf.energy + (decision.energyDelta ?? -0.02)).toFixed(3))),
    );
    const nextSelf: SelfModel = {
      mood: decision.mood ?? prevSelf.mood,
      energy: nextEnergy,
      focus: decision.focus ?? prevSelf.focus,
      phase: decision.action === 'speak' ? 'speaking' : decision.action === 'consolidate' ? 'consolidating' : 'sleeping',
      openQuestions:
        decision.openQuestions && decision.openQuestions.length
          ? decision.openQuestions
          : prevSelf.openQuestions,
    };

    let effectiveWakeupSec: number | null = null;
    if (settings.mode === 'heartbeat') {
      effectiveWakeupSec = settings.heartbeatSeconds;
      decision.nextWakeupSeconds = effectiveWakeupSec;
      decision.nextWakeupReason = `固定心跳周期 (${effectiveWakeupSec}s)`;
    } else if (settings.mode === 'self_scheduling' || settings.mode === 'self_directed') {
      const requested = decision.nextWakeupSeconds ?? settings.heartbeatSeconds;
      if (settings.unrestrictedAutonomy) {
        effectiveWakeupSec = Math.max(5, Math.round(requested));
      } else {
        const budgetRatio = metabolic.tokensRemaining / Math.max(1, settings.dailyTokenBudget);
        const scale = budgetRatio < 0.2 ? 2 : 1;
        effectiveWakeupSec = Math.max(
          settings.minWakeupSeconds,
          Math.min(settings.maxWakeupSeconds, Math.round(requested * scale)),
        );
      }
      decision.nextWakeupSeconds = effectiveWakeupSec;
    } else {
      decision.nextWakeupSeconds = undefined;
    }

    if (decision.memoryWrites?.length) {
      for (const mw of decision.memoryWrites) {
        this.ledger.addMemory(branchId, mw, nextTickSeq, 'causal', false, event.wallClockMs);
      }
    }
    if (settings.mode === 'self_directed' && decision.goalUpdates?.length) {
      const maxGoals = settings.unrestrictedAutonomy ? 0 : settings.maxActiveGoals;
      this.ledger.applyGoalUpdates(
        branchId,
        decision.goalUpdates,
        nextTickSeq,
        maxGoals,
        event.wallClockMs,
      );
    }
    if (
      decision.action === 'consolidate' ||
      event.kind === 'consolidation_tick' ||
      (settings.mode === 'self_directed' &&
        settings.consolidationIntervalTicks > 0 &&
        nextTickSeq % settings.consolidationIntervalTicks === 0)
    ) {
      this.ledger.consolidateMemories(branchId, nextTickSeq, event.wallClockMs);
    }

    const actualElapsedMs =
      currentHead === undefined ? null : Math.max(0, event.wallClockMs - currentHead.wallClockMs);
    const declaredWakeupMs =
      currentHead?.decision.nextWakeupSeconds !== undefined
        ? currentHead.decision.nextWakeupSeconds * 1000
        : null;

    // Strip heavy base64 data URLs before persisting event metadata into SQLite transitions
    let persistedEvent = event;
    if (event.metadata && Array.isArray((event.metadata as Record<string, unknown>).incomingImages)) {
      const { incomingImages, ...restMeta } = event.metadata as Record<string, unknown>;
      persistedEvent = {
        ...event,
        metadata: {
          ...restMeta,
          incomingImageCount: (incomingImages as unknown[]).length,
        },
      };
    }

    const record = this.ledger.appendTransition({
      branchId,
      wallClockMs: event.wallClockMs,
      declaredWakeupMs,
      actualElapsedMs,
      origin: 'causal',
      provider: spec.provider,
      model: spec.model,
      event: persistedEvent,
      decision,
      selfModelSnapshot: nextSelf,
      tokensIn: totalTokensIn,
      tokensOut: totalTokensOut,
      cacheReadTokens: totalCacheReadTokens,
      cacheWriteTokens: totalCacheWriteTokens,
    });

    this.emit('transition', record);

    if (decision.action === 'speak' && cleanSpokenText) {
      this.phase = 'speaking';
      const assistantMsg: ChatMessage = this.ledger.addChatMessage({
        branchId,
        tickSeq: record.tickSeq,
        role: 'assistant',
        text: cleanSpokenText,
        proactive: event.kind !== 'user_message',
        provider: spec.provider,
        model: spec.model,
        createdAtMs: event.wallClockMs,
      });
      this.emit('chat_message', assistantMsg);
      for (const rawCue of collectedCues) {
        try {
          const valid = validateCue(rawCue, this.avatarCatalog);
          this.emit('avatar_cue', { cue: valid, source: 'assistant' });
        } catch {
          // ignore invalid cue fields from model
        }
      }
    }

    this.scheduleNext(effectiveWakeupSec, decision.nextWakeupReason ?? '', event.wallClockMs);
    return record;
  }

  private clearTimer(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    this.nextWakeupAtMs = null;
  }

  private scheduleNextFromPolicy(): void {
    const settings = this.ledger.getSettings();
    if (!settings.autonomousEnabled || settings.mode === 'reactive') {
      this.clearTimer();
      this.nextWakeupReason = settings.mode === 'reactive' ? 'Reactive 模式仅响应用户输入' : '自主运行已暂停';
      return;
    }
    const head = this.ledger.listTransitions(this.activeBranchId, 1).at(-1);
    const sec =
      settings.mode === 'heartbeat'
        ? settings.heartbeatSeconds
        : head?.decision.nextWakeupSeconds ?? settings.heartbeatSeconds;
    const effective = settings.unrestrictedAutonomy
      ? Math.max(5, sec)
      : Math.max(settings.minWakeupSeconds, Math.min(settings.maxWakeupSeconds, sec));
    this.scheduleNext(
      effective,
      head?.decision.nextWakeupReason ?? (settings.mode === 'heartbeat' ? '固定心跳周期' : '等待下一次自主认知唤醒'),
      this.clock(),
    );
  }

  private scheduleNext(delaySeconds: number | null, reason: string, baseMs: number): void {
    this.clearTimer();
    const settings = this.ledger.getSettings();
    if (this.stopped || !settings.autonomousEnabled || settings.mode === 'reactive' || delaySeconds === null) {
      this.nextWakeupReason = reason || (settings.mode === 'reactive' ? 'Reactive 模式' : '已暂停');
      return;
    }
    const delayMs = Math.max(1000, delaySeconds * 1000);
    this.nextWakeupAtMs = baseMs + delayMs;
    this.nextWakeupReason = reason;

    if (!this.enableTimers) return;
    const kind = settings.mode === 'heartbeat' ? 'heartbeat' : 'self_wakeup';
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      if (this.stopped) return;
      void this.triggerWakeup(kind, reason || '计划唤醒时间到达');
    }, delayMs);
    this.wakeTimer.unref?.();
  }
}
