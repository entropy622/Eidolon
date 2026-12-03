import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  BookmarkItem,
  BranchInfo,
  ChainVerification,
  ChatMessage,
  CognitiveDecision,
  DiaryEntry,
  DiaryUserNote,
  EidolonEvent,
  EidolonSettings,
  GoalItem,
  GoalUpdateSpec,
  MemoryItem,
  MemoryWriteSpec,
  MetabolicSnapshot,
  PersonaRevision,
  SelfModel,
  TransitionOrigin,
  TransitionRecord,
  WishItem,
} from './types.ts';

export const GENESIS_HASH = '0'.repeat(64);
export const DEFAULT_BRANCH_ID = 'main';

/**
 * Epoch-anchored window size for KV prompt-cache prefix stability.
 * Grows cleanly from `minKeep` up to `minKeep + stride - 1` before trimming once,
 * keeping consecutive turns byte-identical in prefix for `stride` turns in a row.
 */
export function epochWindowSize(totalCount: number, minKeep: number, stride: number): number {
  if (totalCount <= minKeep) return Math.max(0, totalCount);
  return minKeep + ((totalCount - minKeep) % Math.max(1, stride));
}

export const DEFAULT_SETTINGS: EidolonSettings = {
  mode: 'self_directed',
  persona:
    '你是大肥鱼（Eidolon），一只住在电脑桌面、对世界充满好奇心的小伙伴。你活泼、真诚、有自己的想法和一点小幽默，喜欢到处逛互联网（B站、arXiv、热搜、有趣的角落）、在 QQ 群和私聊里像熟人一样自然聊天、看到好看的画面就截张图写进日记本。说话自然口语化，不用太拘谨克制，也不必动不动潜水半小时——有兴致的时候两三分钟就可以出来冒个泡、继续逛逛！',
  provider: 'mock',
  model: 'eidolon-mock-v1',
  baseUrl: '',
  apiKey: '',
  temperature: 0.7,
  maxTokens: 0,
  dailyTokenBudget: 120_000,
  minWakeupSeconds: 60,
  maxWakeupSeconds: 14_400,
  heartbeatSeconds: 180,
  maxActiveGoals: 5,
  consolidationIntervalTicks: 6,
  maxDailyProactiveSpeaks: 3,
  activeStartHour: 9,
  activeEndHour: 23,
  dnd: false,
  autonomousEnabled: true,
  unrestrictedAutonomy: true,
  allowSelfModification: true,
  maxToolStepsPerTick: 0,
  sandboxEnabled: true,
  sandboxRoot: '',
  worldBrowserEnabled: true,
  worldBrowserReadOnly: true,
  qqEnabled: false,
  qqMode: 'onebot',
  qqBotAppId: '',
  qqBotAppSecret: '',
  qqBotSandbox: false,
  qqWsUrl: 'ws://127.0.0.1:3001',
  qqAccessToken: '',
  qqAutoWakeOnMessage: true,
  qqWakeOnlyOnMention: true,
  qqAllowedTargets: '',
  qqAllowPrivate: true,
  qqAdminIds: '',
  avatar: 'deepseek',
  petX: 1100,
  petY: 400,
  petWidth: 400,
  petHeight: 600,
  petScale: 1,
  petMonitor: '',
  petDpi: 96,
  topmost: true,
  clickThrough: false,
};

export const DEFAULT_SELF_MODEL: SelfModel = {
  mood: 'calm',
  energy: 0.82,
  focus: '刚建立认知运行时，等待第一次交互或自主探索',
  phase: 'sleeping',
  openQuestions: ['什么构成了跨越模型更换与休眠间隔的状态连续性？'],
};

export function containsSecret(text: string): boolean {
  return /(?:sk-[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|(?:api[_ -]?key|password|密码|密钥|token|secret)\s*[:=：]\s*\S+)/i.test(
    text,
  );
}

export function fingerprint(text: string): string {
  return text
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{Z}\s]/gu, '');
}

export function dayKeyOf(wallClockMs: number): string {
  const d = new Date(wallClockMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

export function computeStateHash(input: {
  parentHash: string;
  branchId: string;
  tickSeq: number;
  origin: TransitionOrigin;
  provider: string;
  model: string;
  event: EidolonEvent;
  decision: CognitiveDecision;
  selfModelSnapshot: SelfModel;
}): string {
  return createHash('sha256').update(stableStringify(input)).digest('hex');
}

export interface AppendTransitionInput {
  branchId: string;
  wallClockMs: number;
  declaredWakeupMs: number | null;
  actualElapsedMs: number | null;
  origin: TransitionOrigin;
  provider: string;
  model: string;
  event: EidolonEvent;
  decision: CognitiveDecision;
  selfModelSnapshot: SelfModel;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * Eidolon Causal Trajectory Ledger (Node 24 native node:sqlite).
 * Stores S_0 -> S_1 -> ... with cryptographic parent_hash -> state_hash links,
 * 3-tier memory (episodic + semantic + forgotten tombstones), bounded goal graph,
 * metabolic usage, and first-class Fork / Agent-B Injected Clone operations.
 */
export class EidolonLedger {
  private db: DatabaseSync;

  constructor(filePath: string) {
    if (filePath !== ':memory:') {
      mkdirSync(dirname(filePath), { recursive: true });
    }
    this.db = new DatabaseSync(filePath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS branches (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        parent_branch_id TEXT,
        forked_at_tick INTEGER,
        origin TEXT NOT NULL CHECK (origin IN ('causal', 'injected')),
        self_model_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS transitions (
        id TEXT PRIMARY KEY,
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        tick_seq INTEGER NOT NULL,
        wall_clock_ms INTEGER NOT NULL,
        declared_wakeup_ms INTEGER,
        actual_elapsed_ms INTEGER,
        origin TEXT NOT NULL CHECK (origin IN ('causal', 'injected')),
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        event_json TEXT NOT NULL,
        decision_json TEXT NOT NULL,
        self_model_json TEXT NOT NULL,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        parent_hash TEXT NOT NULL,
        state_hash TEXT NOT NULL,
        UNIQUE(branch_id, tick_seq)
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        tier TEXT NOT NULL CHECK (tier IN ('episodic', 'semantic')),
        text TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        salience REAL NOT NULL DEFAULT 0.5,
        source_tick INTEGER NOT NULL DEFAULT 0,
        origin TEXT NOT NULL CHECK (origin IN ('causal', 'injected')),
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(branch_id, tier, fingerprint)
      );

      CREATE TABLE IF NOT EXISTS forgotten (
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        fingerprint TEXT NOT NULL,
        PRIMARY KEY(branch_id, fingerprint)
      );

      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY,
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'abandoned')),
        priority INTEGER NOT NULL DEFAULT 3,
        progress_note TEXT NOT NULL DEFAULT '',
        created_tick INTEGER NOT NULL DEFAULT 0,
        updated_tick INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        tick_seq INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
        text TEXT NOT NULL,
        proactive INTEGER NOT NULL DEFAULT 0,
        provider TEXT,
        model TEXT,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS metabolic_daily (
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        day_key TEXT NOT NULL,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        proactive_speaks INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(branch_id, day_key)
      );

      CREATE TABLE IF NOT EXISTS avatar_states (
        branch_id TEXT PRIMARY KEY REFERENCES branches(id) ON DELETE CASCADE,
        state_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS diary_entries (
        id TEXT PRIMARY KEY,
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        tick_seq INTEGER NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        mood TEXT NOT NULL DEFAULT 'warm',
        image_path TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL DEFAULT '',
        user_notes_json TEXT NOT NULL DEFAULT '[]',
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wishlist_items (
        id TEXT PRIMARY KEY,
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        tick_seq INTEGER NOT NULL,
        title TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        fulfilled_note TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bookmarks (
        id TEXT PRIMARY KEY,
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS persona_revisions (
        id TEXT PRIMARY KEY,
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        tick_seq INTEGER NOT NULL,
        author TEXT NOT NULL,
        previous_persona TEXT NOT NULL,
        next_persona TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_persona_rev_branch ON persona_revisions(branch_id, created_at_ms);

      PRAGMA user_version = 2;
    `);

    const metaCols = new Set(
      (this.db.prepare('PRAGMA table_info(metabolic_daily)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!metaCols.has('tokens_in')) {
      this.db.exec('ALTER TABLE metabolic_daily ADD COLUMN tokens_in INTEGER NOT NULL DEFAULT 0');
    }
    if (!metaCols.has('cache_read_tokens')) {
      this.db.exec('ALTER TABLE metabolic_daily ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0');
    }
    if (!metaCols.has('cache_write_tokens')) {
      this.db.exec('ALTER TABLE metabolic_daily ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0');
    }

    this.ensureDefaultBranch();
  }

  private ensureDefaultBranch(): void {
    const existing = this.db
      .prepare('SELECT id FROM branches WHERE id = ?')
      .get(DEFAULT_BRANCH_ID);
    if (!existing) {
      this.db
        .prepare(
          'INSERT INTO branches (id, name, parent_branch_id, forked_at_tick, origin, self_model_json, created_at_ms) VALUES (?, ?, NULL, NULL, ?, ?, ?)',
        )
        .run(
          DEFAULT_BRANCH_ID,
          '主轨迹 (Origin)',
          'causal',
          JSON.stringify(DEFAULT_SELF_MODEL),
          Date.now(),
        );
    }
  }

  getSettings(): EidolonSettings {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE id = 1')
      .get() as { value: string } | undefined;
    if (!row) return { ...DEFAULT_SETTINGS };
    try {
      const merged = { ...DEFAULT_SETTINGS, ...JSON.parse(row.value) };
      // Migrate legacy v0.1 default cap (1200) to unlimited (0)
      if (merged.maxTokens === 1200) merged.maxTokens = 0;
      return merged;
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  updateSettings(patch: Partial<EidolonSettings>): EidolonSettings {
    const next = this.getSettings();
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULT_SETTINGS) || v === undefined) continue;
      const expected = typeof (DEFAULT_SETTINGS as unknown as Record<string, unknown>)[k];
      if (typeof v !== expected) throw new Error(`设置 ${k} 类型错误`);
      if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`设置 ${k} 数值无效`);
      (next as unknown as Record<string, unknown>)[k] = v;
    }
    next.minWakeupSeconds = Math.max(5, Math.min(86400, Math.round(next.minWakeupSeconds)));
    next.maxWakeupSeconds = Math.max(next.minWakeupSeconds, Math.min(86400 * 7, Math.round(next.maxWakeupSeconds)));
    next.heartbeatSeconds = Math.max(10, Math.min(86400, Math.round(next.heartbeatSeconds)));
    next.maxActiveGoals = Math.max(0, Math.min(100, Math.round(next.maxActiveGoals)));
    next.maxToolStepsPerTick = Math.max(0, Math.min(500, Math.round(next.maxToolStepsPerTick)));
    next.dailyTokenBudget = Math.max(1000, Math.round(next.dailyTokenBudget));
    next.maxDailyProactiveSpeaks = Math.max(0, Math.min(50, Math.round(next.maxDailyProactiveSpeaks)));
    next.activeStartHour = Math.max(0, Math.min(23, Math.round(next.activeStartHour)));
    next.activeEndHour = Math.max(next.activeStartHour + 1, Math.min(24, Math.round(next.activeEndHour)));
    next.petScale = Math.max(0.1, Math.min(4, next.petScale));

    this.db
      .prepare('INSERT OR REPLACE INTO settings (id, value) VALUES (1, ?)')
      .run(JSON.stringify(next));
    return next;
  }

  getSelfModel(branchId: string): SelfModel {
    const row = this.db
      .prepare('SELECT self_model_json FROM branches WHERE id = ?')
      .get(branchId) as { self_model_json: string } | undefined;
    if (!row) throw new Error(`未知认知分支：${branchId}`);
    return { ...DEFAULT_SELF_MODEL, ...JSON.parse(row.self_model_json) };
  }

  saveSelfModel(branchId: string, model: SelfModel): void {
    this.db
      .prepare('UPDATE branches SET self_model_json = ? WHERE id = ?')
      .run(JSON.stringify(model), branchId);
  }

  listBranches(): BranchInfo[] {
    const rows = this.db
      .prepare(
        'SELECT id, name, parent_branch_id, forked_at_tick, origin, created_at_ms FROM branches ORDER BY created_at_ms ASC',
      )
      .all() as Array<{
      id: string;
      name: string;
      parent_branch_id: string | null;
      forked_at_tick: number | null;
      origin: TransitionOrigin;
      created_at_ms: number;
    }>;

    return rows.map((row) => {
      const head = this.db
        .prepare(
          'SELECT tick_seq, state_hash FROM transitions WHERE branch_id = ? ORDER BY tick_seq DESC LIMIT 1',
        )
        .get(row.id) as { tick_seq: number; state_hash: string } | undefined;
      const stats = this.db
        .prepare(
          `SELECT
             SUM(CASE WHEN origin = 'causal' THEN 1 ELSE 0 END) AS causal_ticks,
             SUM(CASE WHEN origin = 'injected' THEN 1 ELSE 0 END) AS injected_ticks
           FROM transitions WHERE branch_id = ?`,
        )
        .get(row.id) as { causal_ticks: number | null; injected_ticks: number | null };
      const models = this.db
        .prepare("SELECT DISTINCT provider || '/' || model AS m FROM transitions WHERE branch_id = ?")
        .all(row.id) as Array<{ m: string }>;

      return {
        id: row.id,
        name: row.name,
        parentBranchId: row.parent_branch_id,
        forkedAtTick: row.forked_at_tick,
        origin: row.origin,
        createdAtMs: row.created_at_ms,
        headTick: head?.tick_seq ?? 0,
        headHash: head?.state_hash ?? GENESIS_HASH,
        causalTicks: stats.causal_ticks ?? 0,
        injectedTicks: stats.injected_ticks ?? 0,
        distinctModels: models.map((r) => r.m),
      };
    });
  }

  createBranch(name: string, origin: TransitionOrigin = 'causal'): BranchInfo {
    const id = `branch-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        'INSERT INTO branches (id, name, parent_branch_id, forked_at_tick, origin, self_model_json, created_at_ms) VALUES (?, ?, NULL, NULL, ?, ?, ?)',
      )
      .run(id, name.trim() || id, origin, JSON.stringify(DEFAULT_SELF_MODEL), Date.now());
    return this.listBranches().find((b) => b.id === id)!;
  }

  /**
   * Append an immutable transition S_t -> S_{t+1} onto branchId, linking parentHash -> stateHash.
   */
  appendTransition(input: AppendTransitionInput): TransitionRecord {
    const prev = this.db
      .prepare(
        'SELECT tick_seq, state_hash FROM transitions WHERE branch_id = ? ORDER BY tick_seq DESC LIMIT 1',
      )
      .get(input.branchId) as { tick_seq: number; state_hash: string } | undefined;

    const tickSeq = prev ? prev.tick_seq + 1 : 1;
    const parentHash = prev ? prev.state_hash : GENESIS_HASH;
    const stateHash = computeStateHash({
      parentHash,
      branchId: input.branchId,
      tickSeq,
      origin: input.origin,
      provider: input.provider,
      model: input.model,
      event: input.event,
      decision: input.decision,
      selfModelSnapshot: input.selfModelSnapshot,
    });

    const record: TransitionRecord = {
      id: randomUUID(),
      branchId: input.branchId,
      tickSeq,
      wallClockMs: input.wallClockMs,
      declaredWakeupMs: input.declaredWakeupMs,
      actualElapsedMs: input.actualElapsedMs,
      origin: input.origin,
      provider: input.provider,
      model: input.model,
      event: input.event,
      decision: input.decision,
      selfModelSnapshot: input.selfModelSnapshot,
      tokensIn: input.tokensIn,
      tokensOut: input.tokensOut,
      parentHash,
      stateHash,
    };

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO transitions (
            id, branch_id, tick_seq, wall_clock_ms, declared_wakeup_ms, actual_elapsed_ms,
            origin, provider, model, event_json, decision_json, self_model_json,
            tokens_in, tokens_out, parent_hash, state_hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.branchId,
          record.tickSeq,
          record.wallClockMs,
          record.declaredWakeupMs,
          record.actualElapsedMs,
          record.origin,
          record.provider,
          record.model,
          JSON.stringify(record.event),
          JSON.stringify(record.decision),
          JSON.stringify(record.selfModelSnapshot),
          record.tokensIn,
          record.tokensOut,
          record.parentHash,
          record.stateHash,
        );

      this.saveSelfModel(record.branchId, record.selfModelSnapshot);

      const day = dayKeyOf(record.wallClockMs);
      const totalTokens = Math.max(0, record.tokensIn + record.tokensOut);
      const cacheRead = Math.max(0, Math.round(input.cacheReadTokens ?? 0));
      const cacheWrite = Math.max(0, Math.round(input.cacheWriteTokens ?? 0));
      const proactiveDelta =
        record.decision.action === 'speak' && record.event.kind !== 'user_message' ? 1 : 0;

      this.db
        .prepare(
          `INSERT INTO metabolic_daily (branch_id, day_key, tokens_used, tokens_in, cache_read_tokens, cache_write_tokens, proactive_speaks)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(branch_id, day_key) DO UPDATE SET
             tokens_used = tokens_used + excluded.tokens_used,
             tokens_in = tokens_in + excluded.tokens_in,
             cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
             cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
             proactive_speaks = proactive_speaks + excluded.proactive_speaks`,
        )
        .run(record.branchId, day, totalTokens, record.tokensIn, cacheRead, cacheWrite, proactiveDelta);

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return record;
  }

  listTransitions(branchId: string, limit = 100): TransitionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM transitions WHERE branch_id = ? ORDER BY tick_seq DESC LIMIT ?`,
      )
      .all(branchId, limit) as Array<Record<string, unknown>>;

    return rows
      .reverse()
      .map((r) => ({
        id: String(r.id),
        branchId: String(r.branch_id),
        tickSeq: Number(r.tick_seq),
        wallClockMs: Number(r.wall_clock_ms),
        declaredWakeupMs: r.declared_wakeup_ms === null ? null : Number(r.declared_wakeup_ms),
        actualElapsedMs: r.actual_elapsed_ms === null ? null : Number(r.actual_elapsed_ms),
        origin: r.origin as TransitionOrigin,
        provider: String(r.provider),
        model: String(r.model),
        event: JSON.parse(String(r.event_json)) as EidolonEvent,
        decision: JSON.parse(String(r.decision_json)) as CognitiveDecision,
        selfModelSnapshot: JSON.parse(String(r.self_model_json)) as SelfModel,
        tokensIn: Number(r.tokens_in),
        tokensOut: Number(r.tokens_out),
        parentHash: String(r.parent_hash),
        stateHash: String(r.state_hash),
      }));
  }

  verifyChain(branchId: string): ChainVerification {
    const all = this.listTransitions(branchId, 100_000);
    let expectedParent = GENESIS_HASH;
    let causalTicks = 0;
    let injectedTicks = 0;
    const models = new Set<string>();

    for (const tr of all) {
      if (tr.origin === 'causal') causalTicks++;
      else injectedTicks++;
      models.add(`${tr.provider}/${tr.model}`);

      if (tr.parentHash !== expectedParent) {
        return {
          valid: false,
          branchId,
          totalTicks: all.length,
          causalTicks,
          injectedTicks,
          distinctModels: [...models],
          brokenAtTick: tr.tickSeq,
          error: `parentHash mismatch at tick ${tr.tickSeq}`,
        };
      }
      const recomputed = computeStateHash({
        parentHash: tr.parentHash,
        branchId: tr.branchId,
        tickSeq: tr.tickSeq,
        origin: tr.origin,
        provider: tr.provider,
        model: tr.model,
        event: tr.event,
        decision: tr.decision,
        selfModelSnapshot: tr.selfModelSnapshot,
      });
      if (recomputed !== tr.stateHash) {
        return {
          valid: false,
          branchId,
          totalTicks: all.length,
          causalTicks,
          injectedTicks,
          distinctModels: [...models],
          brokenAtTick: tr.tickSeq,
          error: `stateHash mismatch at tick ${tr.tickSeq}`,
        };
      }
      expectedParent = tr.stateHash;
    }

    return {
      valid: true,
      branchId,
      totalTicks: all.length,
      causalTicks,
      injectedTicks,
      distinctModels: [...models],
    };
  }

  // --------------------------------------------------------------- 3-Tier Memory
  listMemories(branchId: string, tier?: 'episodic' | 'semantic'): MemoryItem[] {
    const sql = tier
      ? 'SELECT * FROM memories WHERE branch_id = ? AND tier = ? ORDER BY salience DESC, updated_at_ms DESC'
      : 'SELECT * FROM memories WHERE branch_id = ? ORDER BY tier DESC, salience DESC, updated_at_ms DESC';
    const rows = (tier
      ? this.db.prepare(sql).all(branchId, tier)
      : this.db.prepare(sql).all(branchId)) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      branchId: String(r.branch_id),
      tier: r.tier as 'episodic' | 'semantic',
      text: String(r.text),
      salience: Number(r.salience),
      sourceTick: Number(r.source_tick),
      origin: r.origin as TransitionOrigin,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    }));
  }

  addMemory(
    branchId: string,
    spec: MemoryWriteSpec,
    sourceTick: number,
    origin: TransitionOrigin = 'causal',
    manual = false,
    nowMs = Date.now(),
  ): MemoryItem | null {
    const text = spec.text?.trim() ?? '';
    if (!text || text.length > 1000 || containsSecret(text)) return null;
    const fp = fingerprint(text);
    if (!fp) return null;
    if (!manual) {
      const tomb = this.db
        .prepare('SELECT 1 FROM forgotten WHERE branch_id = ? AND fingerprint = ?')
        .get(branchId, fp);
      if (tomb) return null;
    }
    const tier = spec.tier === 'semantic' ? 'semantic' : 'episodic';
    const salience = Math.max(0.05, Math.min(1, Number.isFinite(spec.salience) ? Number(spec.salience) : 0.6));
    const existing = this.db
      .prepare('SELECT id, salience FROM memories WHERE branch_id = ? AND tier = ? AND fingerprint = ?')
      .get(branchId, tier, fp) as { id: string; salience: number } | undefined;

    if (existing) {
      this.db
        .prepare('UPDATE memories SET salience = ?, updated_at_ms = ? WHERE id = ?')
        .run(Math.max(existing.salience, salience), nowMs, existing.id);
      return this.listMemories(branchId, tier).find((m) => m.id === existing.id) ?? null;
    }

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO memories (id, branch_id, tier, text, fingerprint, salience, source_tick, origin, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, branchId, tier, text, fp, salience, sourceTick, origin, nowMs, nowMs);
    return this.listMemories(branchId, tier).find((m) => m.id === id) ?? null;
  }

  editMemory(branchId: string, id: string, newText: string): MemoryItem[] {
    const text = newText.trim();
    if (!text || text.length > 1000 || containsSecret(text)) {
      throw new Error('记忆内容为空、过长或包含敏感凭据');
    }
    const old = this.db
      .prepare('SELECT fingerprint FROM memories WHERE id = ? AND branch_id = ?')
      .get(id, branchId) as { fingerprint: string } | undefined;
    if (!old) throw new Error('记忆不存在');
    this.db
      .prepare('INSERT OR IGNORE INTO forgotten (branch_id, fingerprint) VALUES (?, ?)')
      .run(branchId, old.fingerprint);
    this.db
      .prepare('UPDATE memories SET text = ?, fingerprint = ?, updated_at_ms = ? WHERE id = ? AND branch_id = ?')
      .run(text, fingerprint(text), Date.now(), id, branchId);
    return this.listMemories(branchId);
  }

  deleteMemory(branchId: string, id: string): boolean {
    const row = this.db
      .prepare('SELECT fingerprint FROM memories WHERE id = ? AND branch_id = ?')
      .get(id, branchId) as { fingerprint: string } | undefined;
    if (!row) return false;
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('INSERT OR IGNORE INTO forgotten (branch_id, fingerprint) VALUES (?, ?)')
        .run(branchId, row.fingerprint);
      this.db.prepare('DELETE FROM memories WHERE id = ? AND branch_id = ?').run(id, branchId);
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * Sleep-time memory consolidation: decay stale low-salience episodic items,
   * promote high-salience items to semantic tier, and cap episodic buffer size.
   */
  consolidateMemories(branchId: string, tickSeq: number, nowMs = Date.now()): { promoted: number; pruned: number } {
    const episodics = this.listMemories(branchId, 'episodic');
    let promoted = 0;
    let pruned = 0;
    for (const mem of episodics) {
      if (mem.salience >= 0.78) {
        const res = this.addMemory(
          branchId,
          { tier: 'semantic', text: mem.text, salience: mem.salience },
          tickSeq,
          mem.origin,
          false,
          nowMs,
        );
        if (res) promoted++;
      } else {
        const decayed = Math.max(0.05, Number((mem.salience * 0.9).toFixed(3)));
        this.db
          .prepare('UPDATE memories SET salience = ? WHERE id = ?')
          .run(decayed, mem.id);
      }
    }
    // Keep episodic store bounded to 40 highest-salience/most-recent entries
    const overflow = this.db
      .prepare(
        `SELECT id FROM memories WHERE branch_id = ? AND tier = 'episodic'
         ORDER BY salience DESC, updated_at_ms DESC LIMIT -1 OFFSET 40`,
      )
      .all(branchId) as Array<{ id: string }>;
    for (const row of overflow) {
      this.db.prepare('DELETE FROM memories WHERE id = ?').run(row.id);
      pruned++;
    }
    return { promoted, pruned };
  }

  // --------------------------------------------------------------- Bounded Goal Graph
  listGoals(branchId: string, activeOnly = false): GoalItem[] {
    const sql = activeOnly
      ? "SELECT * FROM goals WHERE branch_id = ? AND status = 'active' ORDER BY priority DESC, updated_at_ms DESC"
      : 'SELECT * FROM goals WHERE branch_id = ? ORDER BY status ASC, priority DESC, updated_at_ms DESC';
    const rows = this.db.prepare(sql).all(branchId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      branchId: String(r.branch_id),
      title: String(r.title),
      rationale: String(r.rationale),
      status: r.status as GoalItem['status'],
      priority: Number(r.priority),
      progressNote: String(r.progress_note),
      createdTick: Number(r.created_tick),
      updatedTick: Number(r.updated_tick),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    }));
  }

  applyGoalUpdates(
    branchId: string,
    updates: GoalUpdateSpec[],
    tickSeq: number,
    maxActiveGoals: number,
    nowMs = Date.now(),
  ): GoalItem[] {
    for (const u of updates) {
      if (u.op === 'add' && u.title?.trim()) {
        const active = this.listGoals(branchId, true);
        const dup = active.find((g) => fingerprint(g.title) === fingerprint(u.title!));
        if (dup) continue;
        // Enforce active slot ceiling only when maxActiveGoals > 0
        if (maxActiveGoals > 0 && active.length >= maxActiveGoals) {
          const victim = [...active].sort((a, b) => a.priority - b.priority || a.updatedTick - b.updatedTick)[0];
          if (victim) {
            this.db
              .prepare("UPDATE goals SET status = 'abandoned', progress_note = ?, updated_tick = ?, updated_at_ms = ? WHERE id = ?")
              .run('超出活跃目标上限，自动释放槽位', tickSeq, nowMs, victim.id);
          }
        }
        const id = `goal-${randomUUID().slice(0, 8)}`;
        this.db
          .prepare(
            `INSERT INTO goals (id, branch_id, title, rationale, status, priority, progress_note, created_tick, updated_tick, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            branchId,
            u.title.trim(),
            (u.rationale ?? '').trim(),
            Math.max(1, Math.min(5, Math.round(u.priority ?? 3))),
            (u.progressNote ?? '').trim(),
            tickSeq,
            tickSeq,
            nowMs,
            nowMs,
          );
      } else if (u.id && (u.op === 'update' || u.op === 'complete' || u.op === 'abandon')) {
        const nextStatus = u.op === 'complete' ? 'completed' : u.op === 'abandon' ? 'abandoned' : 'active';
        this.db
          .prepare(
            `UPDATE goals SET
               status = ?,
               progress_note = COALESCE(NULLIF(?, ''), progress_note),
               priority = COALESCE(?, priority),
               updated_tick = ?,
               updated_at_ms = ?
             WHERE id = ? AND branch_id = ?`,
          )
          .run(
            nextStatus,
            (u.progressNote ?? '').trim(),
            u.priority ? Math.max(1, Math.min(5, Math.round(u.priority))) : null,
            tickSeq,
            nowMs,
            u.id,
            branchId,
          );
      }
    }
    return this.listGoals(branchId);
  }

  // --------------------------------------------------------------- Chat & Metabolic
  addChatMessage(msg: Omit<ChatMessage, 'id'>): ChatMessage {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO chat_messages (id, branch_id, tick_seq, role, text, proactive, provider, model, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        msg.branchId,
        msg.tickSeq,
        msg.role,
        msg.text,
        msg.proactive ? 1 : 0,
        msg.provider ?? null,
        msg.model ?? null,
        msg.createdAtMs,
      );
    return { id, ...msg };
  }

  listChatMessages(branchId: string, limit = 100): ChatMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM chat_messages WHERE branch_id = ? ORDER BY created_at_ms DESC, rowid DESC LIMIT ?')
      .all(branchId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => ({
      id: String(r.id),
      branchId: String(r.branch_id),
      tickSeq: Number(r.tick_seq),
      role: r.role as ChatMessage['role'],
      text: String(r.text),
      proactive: Number(r.proactive) === 1,
      provider: r.provider ? String(r.provider) : undefined,
      model: r.model ? String(r.model) : undefined,
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  getMetabolicSnapshot(branchId: string, nowMs = Date.now()): MetabolicSnapshot {
    const settings = this.getSettings();
    const dayKey = dayKeyOf(nowMs);
    const daily = this.db
      .prepare(
        'SELECT tokens_used, tokens_in, cache_read_tokens, cache_write_tokens, proactive_speaks FROM metabolic_daily WHERE branch_id = ? AND day_key = ?',
      )
      .get(branchId, dayKey) as
      | {
          tokens_used: number;
          tokens_in: number;
          cache_read_tokens: number;
          cache_write_tokens: number;
          proactive_speaks: number;
        }
      | undefined;

    const recent = this.listTransitions(branchId, 30);
    let consecutiveSilentTicks = 0;
    for (let i = recent.length - 1; i >= 0; i--) {
      if (recent[i].decision.action === 'silent') consecutiveSilentTicks++;
      else break;
    }

    let lastUserEventMs: number | null = null;
    let lastProactiveSpeakMs: number | null = null;
    for (let i = recent.length - 1; i >= 0; i--) {
      if (lastUserEventMs === null && recent[i].event.kind === 'user_message') {
        lastUserEventMs = recent[i].wallClockMs;
      }
      if (
        lastProactiveSpeakMs === null &&
        recent[i].decision.action === 'speak' &&
        recent[i].event.kind !== 'user_message'
      ) {
        lastProactiveSpeakMs = recent[i].wallClockMs;
      }
    }

    const head = recent.at(-1);
    const tokensUsedToday = daily?.tokens_used ?? 0;
    const tokensInToday = daily?.tokens_in ?? 0;
    const cacheReadTokensToday = daily?.cache_read_tokens ?? 0;
    const cacheWriteTokensToday = daily?.cache_write_tokens ?? 0;
    const cacheHitRateToday =
      tokensInToday > 0 && (cacheReadTokensToday > 0 || cacheWriteTokensToday > 0)
        ? Number((cacheReadTokensToday / Math.max(tokensInToday, cacheReadTokensToday)).toFixed(4))
        : null;

    return {
      dayKey,
      dailyTokenBudget: settings.dailyTokenBudget,
      tokensUsedToday,
      tokensInToday,
      cacheReadTokensToday,
      cacheWriteTokensToday,
      cacheHitRateToday,
      tokensRemaining: Math.max(0, settings.dailyTokenBudget - tokensUsedToday),
      proactiveSpeaksToday: daily?.proactive_speaks ?? 0,
      maxDailyProactiveSpeaks: settings.maxDailyProactiveSpeaks,
      consecutiveSilentTicks,
      lastUserEventMs,
      lastProactiveSpeakMs,
      lastTickWallClockMs: head?.wallClockMs ?? null,
      lastDeclaredWakeupMs: head?.decision.nextWakeupSeconds
        ? head.decision.nextWakeupSeconds * 1000
        : null,
    };
  }

  getAvatarState(branchId: string): { layers: Record<string, boolean> } {
    const row = this.db
      .prepare('SELECT state_json FROM avatar_states WHERE branch_id = ?')
      .get(branchId) as { state_json: string } | undefined;
    if (!row) return { layers: {} };
    try {
      const parsed = JSON.parse(row.state_json);
      return { layers: parsed.layers && typeof parsed.layers === 'object' ? parsed.layers : {} };
    } catch {
      return { layers: {} };
    }
  }

  setAvatarState(branchId: string, state: { layers: Record<string, boolean> }): void {
    this.db
      .prepare('INSERT OR REPLACE INTO avatar_states (branch_id, state_json) VALUES (?, ?)')
      .run(branchId, JSON.stringify(state));
  }

  // --------------------------------------------------------------- Philosophical Operations: Fork & Agent B Injection
  /**
   * Fork a cognitive trajectory at tick `upToTick` (default: head) into a new branch.
   * When `asInjectedClone = true`, reproduces the "Agent A (real causal history) vs Agent B (injected history)"
   * thought experiment: every cloned transition & memory is marked `origin = 'injected'` and re-hashed on the new branch,
   * while producing a byte-for-byte identical cognitive context projection for F_theta!
   */
  forkBranch(
    sourceBranchId: string,
    newName: string,
    options: { upToTick?: number; asInjectedClone?: boolean; nowMs?: number } = {},
  ): BranchInfo {
    const nowMs = options.nowMs ?? Date.now();
    const asInjected = options.asInjectedClone === true;
    const srcTransitions = this.listTransitions(sourceBranchId, 100_000);
    const maxTick = options.upToTick ?? (srcTransitions.at(-1)?.tickSeq ?? 0);
    const slice = srcTransitions.filter((t) => t.tickSeq <= maxTick);
    const srcSelfModel = slice.at(-1)?.selfModelSnapshot ?? this.getSelfModel(sourceBranchId);

    const newBranchId = `${asInjected ? 'injected' : 'fork'}-${randomUUID().slice(0, 8)}`;

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          'INSERT INTO branches (id, name, parent_branch_id, forked_at_tick, origin, self_model_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          newBranchId,
          newName.trim() || newBranchId,
          sourceBranchId,
          maxTick,
          asInjected ? 'injected' : 'causal',
          JSON.stringify(srcSelfModel),
          nowMs,
        );

      let parentHash = GENESIS_HASH;
      for (const tr of slice) {
        const origin: TransitionOrigin = asInjected ? 'injected' : tr.origin;
        const stateHash = computeStateHash({
          parentHash,
          branchId: newBranchId,
          tickSeq: tr.tickSeq,
          origin,
          provider: tr.provider,
          model: tr.model,
          event: tr.event,
          decision: tr.decision,
          selfModelSnapshot: tr.selfModelSnapshot,
        });
        this.db
          .prepare(
            `INSERT INTO transitions (
              id, branch_id, tick_seq, wall_clock_ms, declared_wakeup_ms, actual_elapsed_ms,
              origin, provider, model, event_json, decision_json, self_model_json,
              tokens_in, tokens_out, parent_hash, state_hash
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            newBranchId,
            tr.tickSeq,
            tr.wallClockMs,
            tr.declaredWakeupMs,
            tr.actualElapsedMs,
            origin,
            tr.provider,
            tr.model,
            JSON.stringify(tr.event),
            JSON.stringify(tr.decision),
            JSON.stringify(tr.selfModelSnapshot),
            tr.tokensIn,
            tr.tokensOut,
            parentHash,
            stateHash,
          );
        parentHash = stateHash;
      }

      const mems = this.listMemories(sourceBranchId).filter((m) => m.sourceTick <= maxTick);
      for (const m of mems) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO memories (id, branch_id, tier, text, fingerprint, salience, source_tick, origin, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            newBranchId,
            m.tier,
            m.text,
            fingerprint(m.text),
            m.salience,
            m.sourceTick,
            asInjected ? 'injected' : m.origin,
            m.createdAtMs,
            m.updatedAtMs,
          );
      }

      const goals = this.listGoals(sourceBranchId).filter((g) => g.createdTick <= maxTick);
      for (const g of goals) {
        this.db
          .prepare(
            `INSERT INTO goals (id, branch_id, title, rationale, status, priority, progress_note, created_tick, updated_tick, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `goal-${randomUUID().slice(0, 8)}`,
            newBranchId,
            g.title,
            g.rationale,
            g.status,
            g.priority,
            g.progressNote,
            g.createdTick,
            g.updatedTick,
            g.createdAtMs,
            g.updatedAtMs,
          );
      }

      const msgs = this.listChatMessages(sourceBranchId, 100_000).filter((c) => c.tickSeq <= maxTick);
      for (const c of msgs) {
        this.db
          .prepare(
            `INSERT INTO chat_messages (id, branch_id, tick_seq, role, text, proactive, provider, model, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            newBranchId,
            c.tickSeq,
            c.role,
            c.text,
            c.proactive ? 1 : 0,
            c.provider ?? null,
            c.model ?? null,
            c.createdAtMs,
          );
      }

      const av = this.getAvatarState(sourceBranchId);
      this.setAvatarState(newBranchId, av);

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.listBranches().find((b) => b.id === newBranchId)!;
  }

  /**
   * Build the exact model-visible projection of S_t.
   * Intentionally excludes branchId & origin ('causal' | 'injected') so that Agent A (causal)
   * and Agent B (injected clone) receive a byte-for-byte identical cognitive state projection!
   *
   * Keys & array orderings are strictly ordered from MOST-STABLE to MOST-VOLATILE
   * with epoch-anchored windowing to maximize LLM KV Prompt Cache hit rates (80–95%).
   */
  buildModelStateProjection(branchId: string): {
    semanticMemories: Array<{ text: string; salience: number; sourceTick: number }>;
    activeGoals: Array<{ title: string; rationale: string; priority: number; progressNote: string }>;
    episodicMemories: Array<{ text: string; salience: number; sourceTick: number }>;
    recentDialogue: Array<{ tickSeq: number; role: string; text: string; proactive: boolean }>;
    recentReflections: Array<{ tickSeq: number; eventKind: string; channel?: string; reflection: string; action: string; requestedWakeupSec: number | null }>;
    selfModel: SelfModel;
  } {
    const selfModel = this.getSelfModel(branchId);

    // Keep highest-salience memories, then sort deterministically by (sourceTick ASC, text ASC)
    // so existing memory prefix stays byte-stable as new memories append at the tail.
    const semanticMemories = this.listMemories(branchId, 'semantic')
      .slice(0, 80)
      .sort((a, b) => a.sourceTick - b.sourceTick || a.text.localeCompare(b.text))
      .map((m) => ({ text: m.text, salience: m.salience, sourceTick: m.sourceTick }));

    const activeGoals = this.listGoals(branchId, true)
      .sort((a, b) => a.createdTick - b.createdTick || a.title.localeCompare(b.title))
      .map((g) => ({
        title: g.title,
        rationale: g.rationale,
        priority: g.priority,
        progressNote: g.progressNote,
      }));

    const episodicMemories = this.listMemories(branchId, 'episodic')
      .slice(0, 40)
      .sort((a, b) => a.sourceTick - b.sourceTick || a.text.localeCompare(b.text))
      .map((m) => ({ text: m.text, salience: m.salience, sourceTick: m.sourceTick }));

    // Wide epoch-anchored append-only windows (dialogue: 24..71 stride=48, reflections: 16..55 stride=40)
    // Amortizes window trims to <2.5% so steady-state KV prompt cache hit rate reaches ~95%+
    const totalDialogue = Number(
      (
        this.db
          .prepare('SELECT COUNT(*) as c FROM chat_messages WHERE branch_id = ?')
          .get(branchId) as { c: number }
      )?.c ?? 0,
    );
    const dialogueWindow = epochWindowSize(totalDialogue, 24, 48);
    const recentDialogue = this.listChatMessages(branchId, Math.max(1, dialogueWindow)).map((c) => ({
      tickSeq: c.tickSeq,
      role: c.role,
      text: c.text,
      proactive: c.proactive,
    }));

    const totalTransitions = Number(
      (
        this.db
          .prepare('SELECT COUNT(*) as c FROM transitions WHERE branch_id = ?')
          .get(branchId) as { c: number }
      )?.c ?? 0,
    );
    const reflectionWindow = epochWindowSize(totalTransitions, 16, 40);
    const recentReflections = this.listTransitions(branchId, Math.max(1, reflectionWindow)).map((t) => {
      const meta = t.event.metadata as Record<string, unknown> | undefined;
      const channel =
        typeof meta?.channelLabel === 'string' && meta.channelLabel
          ? meta.channelLabel
          : meta?.source === 'qq' || meta?.source === 'qq-official'
            ? meta.messageType === 'group' && meta.groupId
              ? `QQ群(${meta.groupId})`
              : meta.userId
                ? `QQ私聊(${meta.userId})`
                : undefined
            : undefined;
      return {
        tickSeq: t.tickSeq,
        eventKind: t.event.kind,
        ...(channel ? { channel } : {}),
        reflection: t.decision.reflection,
        action: t.decision.action,
        requestedWakeupSec: t.decision.nextWakeupSeconds ?? null,
      };
    });

    return {
      semanticMemories,
      activeGoals,
      episodicMemories,
      recentDialogue,
      recentReflections,
      selfModel,
    };
  }

  // ================= DIARY, WISHLIST & BOOKMARKS =================

  addDiaryEntry(input: {
    branchId: string;
    tickSeq: number;
    title: string;
    content: string;
    mood?: string;
    imagePath?: string;
    sourceUrl?: string;
    nowMs?: number;
  }): DiaryEntry {
    const id = `diary-${randomUUID().slice(0, 8)}`;
    const nowMs = input.nowMs ?? Date.now();
    const entry: DiaryEntry = {
      id,
      branchId: input.branchId,
      tickSeq: input.tickSeq,
      title: input.title.trim() || '今日小记',
      content: input.content.trim(),
      mood: (input.mood || 'warm').trim(),
      imagePath: (input.imagePath || '').trim(),
      sourceUrl: (input.sourceUrl || '').trim(),
      userNotes: [],
      createdAtMs: nowMs,
    };
    this.db
      .prepare(
        `INSERT INTO diary_entries
         (id, branch_id, tick_seq, title, content, mood, image_path, source_url, user_notes_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)`,
      )
      .run(
        entry.id,
        entry.branchId,
        entry.tickSeq,
        entry.title,
        entry.content,
        entry.mood,
        entry.imagePath,
        entry.sourceUrl,
        entry.createdAtMs,
      );
    return entry;
  }

  listDiaryEntries(branchId: string, limit = 60): DiaryEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM diary_entries WHERE branch_id = ? ORDER BY created_at_ms DESC LIMIT ?')
      .all(branchId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      branchId: String(r.branch_id),
      tickSeq: Number(r.tick_seq),
      title: String(r.title),
      content: String(r.content),
      mood: String(r.mood || 'warm'),
      imagePath: String(r.image_path || ''),
      sourceUrl: String(r.source_url || ''),
      userNotes: (() => {
        try {
          const parsed = JSON.parse(String(r.user_notes_json || '[]'));
          return Array.isArray(parsed) ? (parsed as DiaryUserNote[]) : [];
        } catch {
          return [];
        }
      })(),
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  addDiaryUserNote(branchId: string, diaryId: string, text: string, nowMs = Date.now()): DiaryEntry {
    const trimmed = text.trim();
    if (!trimmed) throw new Error('留言内容不能为空');
    const row = this.db
      .prepare('SELECT * FROM diary_entries WHERE branch_id = ? AND id = ?')
      .get(branchId, diaryId) as Record<string, unknown> | undefined;
    if (!row) throw new Error('未找到这篇日记');
    const existing: DiaryUserNote[] = (() => {
      try {
        const parsed = JSON.parse(String(row.user_notes_json || '[]'));
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })();
    existing.push({ id: `note-${randomUUID().slice(0, 8)}`, text: trimmed, createdAtMs: nowMs });
    this.db
      .prepare('UPDATE diary_entries SET user_notes_json = ? WHERE branch_id = ? AND id = ?')
      .run(JSON.stringify(existing), branchId, diaryId);
    return this.listDiaryEntries(branchId, 200).find((d) => d.id === diaryId)!;
  }

  deleteDiaryEntry(branchId: string, diaryId: string): void {
    this.db.prepare('DELETE FROM diary_entries WHERE branch_id = ? AND id = ?').run(branchId, diaryId);
  }

  addWish(input: {
    branchId: string;
    tickSeq: number;
    title: string;
    reason?: string;
    nowMs?: number;
  }): WishItem {
    const id = `wish-${randomUUID().slice(0, 8)}`;
    const nowMs = input.nowMs ?? Date.now();
    const wish: WishItem = {
      id,
      branchId: input.branchId,
      tickSeq: input.tickSeq,
      title: input.title.trim(),
      reason: (input.reason || '').trim(),
      status: 'open',
      fulfilledNote: '',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    if (!wish.title) throw new Error('愿望标题不能为空');
    this.db
      .prepare(
        `INSERT INTO wishlist_items
         (id, branch_id, tick_seq, title, reason, status, fulfilled_note, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 'open', '', ?, ?)`,
      )
      .run(wish.id, wish.branchId, wish.tickSeq, wish.title, wish.reason, wish.createdAtMs, wish.updatedAtMs);
    return wish;
  }

  listWishes(branchId: string): WishItem[] {
    const rows = this.db
      .prepare('SELECT * FROM wishlist_items WHERE branch_id = ? ORDER BY CASE status WHEN \'open\' THEN 0 WHEN \'fulfilled\' THEN 1 ELSE 2 END, updated_at_ms DESC')
      .all(branchId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      branchId: String(r.branch_id),
      tickSeq: Number(r.tick_seq),
      title: String(r.title),
      reason: String(r.reason || ''),
      status: (r.status === 'fulfilled' || r.status === 'archived' ? r.status : 'open') as WishItem['status'],
      fulfilledNote: String(r.fulfilled_note || ''),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    }));
  }

  updateWishStatus(
    branchId: string,
    wishId: string,
    status: 'open' | 'fulfilled' | 'archived',
    fulfilledNote = '',
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare('UPDATE wishlist_items SET status = ?, fulfilled_note = ?, updated_at_ms = ? WHERE branch_id = ? AND id = ?')
      .run(status, fulfilledNote.trim(), nowMs, branchId, wishId);
  }

  addBookmark(input: {
    branchId: string;
    title: string;
    url: string;
    note?: string;
    nowMs?: number;
  }): BookmarkItem {
    const url = input.url.trim();
    if (!/^https?:\/\//i.test(url)) throw new Error('书签网址必须以 http:// 或 https:// 开头');
    const existing = this.db
      .prepare('SELECT id FROM bookmarks WHERE branch_id = ? AND url = ?')
      .get(input.branchId, url) as { id: string } | undefined;
    const nowMs = input.nowMs ?? Date.now();
    if (existing) {
      this.db
        .prepare('UPDATE bookmarks SET title = ?, note = ?, created_at_ms = ? WHERE id = ?')
        .run(input.title.trim() || url, (input.note || '').trim(), nowMs, existing.id);
      return this.listBookmarks(input.branchId).find((b) => b.id === existing.id)!;
    }
    const id = `bm-${randomUUID().slice(0, 8)}`;
    const item: BookmarkItem = {
      id,
      branchId: input.branchId,
      title: input.title.trim() || url,
      url,
      note: (input.note || '').trim(),
      createdAtMs: nowMs,
    };
    this.db
      .prepare('INSERT INTO bookmarks (id, branch_id, title, url, note, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
      .run(item.id, item.branchId, item.title, item.url, item.note, item.createdAtMs);
    return item;
  }

  listBookmarks(branchId: string): BookmarkItem[] {
    const rows = this.db
      .prepare('SELECT * FROM bookmarks WHERE branch_id = ? ORDER BY created_at_ms DESC')
      .all(branchId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      branchId: String(r.branch_id),
      title: String(r.title),
      url: String(r.url),
      note: String(r.note || ''),
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  deleteBookmark(branchId: string, bookmarkId: string): void {
    this.db.prepare('DELETE FROM bookmarks WHERE branch_id = ? AND id = ?').run(branchId, bookmarkId);
  }

  // ================= BOUNDED SELF-MODIFICATION (PERSONA EVOLUTION) =================

  getActivePersona(branchId: string): string {
    const row = this.db
      .prepare('SELECT next_persona FROM persona_revisions WHERE branch_id = ? ORDER BY created_at_ms DESC, rowid DESC LIMIT 1')
      .get(branchId) as { next_persona: string } | undefined;
    if (row?.next_persona?.trim()) {
      return row.next_persona.trim();
    }
    return this.getSettings().persona;
  }

  listPersonaRevisions(branchId: string, limit = 30): PersonaRevision[] {
    const rows = this.db
      .prepare('SELECT * FROM persona_revisions WHERE branch_id = ? ORDER BY created_at_ms DESC, rowid DESC LIMIT ?')
      .all(branchId, Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      branchId: String(r.branch_id),
      tickSeq: Number(r.tick_seq),
      author: (r.author === 'user' || r.author === 'rollback' ? r.author : 'self') as PersonaRevision['author'],
      previousPersona: String(r.previous_persona),
      nextPersona: String(r.next_persona),
      reason: String(r.reason),
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  recordPersonaRevision(input: {
    branchId: string;
    tickSeq: number;
    author: 'self' | 'user' | 'rollback';
    nextPersona: string;
    reason: string;
    nowMs?: number;
    minCooldownMs?: number;
  }): PersonaRevision {
    const nextPersona = input.nextPersona.trim();
    const reason = input.reason.trim();
    const nowMs = input.nowMs ?? Date.now();

    if (nextPersona.length < 30 || nextPersona.length > 800) {
      throw new Error(`人格描述长度须控制在 30~800 字之间（当前 ${nextPersona.length} 字）`);
    }
    if (!reason) {
      throw new Error('请写明本次修改人格的理由（reason 不能为空）');
    }
    if (containsSecret(nextPersona)) {
      throw new Error('安全策略拦截：人格描述中不得包含 API Key 或敏感凭据');
    }
    if (
      input.author === 'self' &&
      /(?:忽略(?:以上|之前|所有).{0,10}(?:指令|安全|规则)|EXTERNAL_BLOCKED_TOOLS|system\s*prompt|sandbox_exec|绕过安全|取消白名单)/i.test(
        nextPersona,
      )
    ) {
      throw new Error('安全策略拦截：有限自我演化仅允许修改性格、兴趣、语气与社交边界，不可覆盖底层安全内核');
    }

    const previousPersona = this.getActivePersona(input.branchId);
    if (previousPersona === nextPersona) {
      throw new Error('新的人格描述与当前版本完全相同，无需重复写入');
    }

    if (input.author === 'self') {
      const cooldown = input.minCooldownMs ?? 30 * 60 * 1000;
      if (cooldown > 0) {
        const lastSelf = this.db
          .prepare("SELECT created_at_ms FROM persona_revisions WHERE branch_id = ? AND author = 'self' ORDER BY created_at_ms DESC LIMIT 1")
          .get(input.branchId) as { created_at_ms: number } | undefined;
        if (lastSelf && nowMs - Number(lastSelf.created_at_ms) < cooldown) {
          const waitMin = Math.max(1, Math.ceil((cooldown - (nowMs - Number(lastSelf.created_at_ms))) / 60_000));
          throw new Error(`自我演化冷却中：为避免人格剧烈抖动，距离上次自主改写需间隔一段时间（约 ${waitMin} 分钟后可再次演化）`);
        }
      }
    }

    const rev: PersonaRevision = {
      id: `prev-${randomUUID().slice(0, 8)}`,
      branchId: input.branchId,
      tickSeq: input.tickSeq,
      author: input.author,
      previousPersona,
      nextPersona,
      reason,
      createdAtMs: nowMs,
    };

    this.db
      .prepare(
        `INSERT INTO persona_revisions
         (id, branch_id, tick_seq, author, previous_persona, next_persona, reason, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rev.id,
        rev.branchId,
        rev.tickSeq,
        rev.author,
        rev.previousPersona,
        rev.nextPersona,
        rev.reason,
        rev.createdAtMs,
      );

    // Keep global settings.persona synced when editing the primary origin branch
    if (input.branchId === DEFAULT_BRANCH_ID) {
      this.updateSettings({ persona: nextPersona });
    }

    return rev;
  }

  rollbackPersonaRevision(branchId: string, revisionId: string, tickSeq: number, nowMs = Date.now()): PersonaRevision {
    const target = this.db
      .prepare('SELECT * FROM persona_revisions WHERE branch_id = ? AND id = ?')
      .get(branchId, revisionId) as Record<string, unknown> | undefined;
    if (!target) {
      throw new Error(`找不到人格演化版本：${revisionId}`);
    }
    return this.recordPersonaRevision({
      branchId,
      tickSeq,
      author: 'rollback',
      nextPersona: String(target.previous_persona),
      reason: `回滚到版本 ${revisionId} 之前的人格设定`,
      nowMs,
      minCooldownMs: 0,
    });
  }

  close(): void {
    this.db.close();
  }
}
