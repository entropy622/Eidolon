import type { ToolCallRecord, ToolCallRequest } from '../organs/types.ts';

export type ExperimentMode =
  | 'reactive'
  | 'heartbeat'
  | 'self_scheduling'
  | 'self_directed';

export type TransitionOrigin = 'causal' | 'injected';

export type CognitivePhase =
  | 'sleeping'
  | 'pondering'
  | 'exploring'
  | 'consolidating'
  | 'speaking'
  | 'paused';

export type ProviderId =
  | 'mock'
  | 'deepseek'
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'openrouter'
  | 'siliconflow'
  | 'qwen'
  | 'moonshot'
  | 'zhipu'
  | 'hunyuan'
  | 'volcengine'
  | 'ollama'
  | 'custom';

export interface ModelSpec {
  provider: ProviderId;
  model: string;
  baseUrl: string;
  apiKey: string;
  temperature: number;
  maxTokens: number;
}

export interface Cue {
  mix?: Record<string, number>;
  params?: Record<string, number>;
  layers?: Record<string, boolean>;
  motion?: string;
  hold?: number;
  clear?: boolean;
}

export interface AvatarParameter {
  id: string;
  min: number;
  max: number;
  default: number;
}

export interface AvatarCatalog {
  name: string;
  expressions: string[];
  layers: string[];
  motions: string[];
  parameters: AvatarParameter[];
}

export interface SelfModel {
  mood: string;
  energy: number; // 0..1
  focus: string;
  phase: CognitivePhase;
  openQuestions: string[];
}

export interface MemoryItem {
  id: string;
  branchId: string;
  tier: 'episodic' | 'semantic';
  text: string;
  salience: number; // 0..1
  sourceTick: number;
  origin: TransitionOrigin;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface GoalItem {
  id: string;
  branchId: string;
  title: string;
  rationale: string;
  status: 'active' | 'completed' | 'abandoned';
  priority: number; // 1..5
  progressNote: string;
  createdTick: number;
  updatedTick: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface MemoryWriteSpec {
  tier?: 'episodic' | 'semantic';
  text: string;
  salience?: number;
}

export interface GoalUpdateSpec {
  op: 'add' | 'update' | 'complete' | 'abandon';
  id?: string;
  title?: string;
  rationale?: string;
  progressNote?: string;
  priority?: number;
}

export type EventKind =
  | 'user_message'
  | 'self_wakeup'
  | 'heartbeat'
  | 'external_signal'
  | 'manual_wake'
  | 'consolidation_tick';

export interface EidolonEvent {
  id: string;
  kind: EventKind;
  text: string;
  metadata?: Record<string, unknown>;
  wallClockMs: number;
}

export type DecisionAction = 'silent' | 'speak' | 'consolidate' | 'tool_call';

export interface CognitiveDecision {
  reflection: string;
  mood?: string;
  energyDelta?: number;
  focus?: string;
  openQuestions?: string[];
  action: DecisionAction;
  message?: string;
  toolCalls?: ToolCallRequest[];
  toolTrace?: ToolCallRecord[];
  avatarCue?: Cue;
  memoryWrites?: MemoryWriteSpec[];
  goalUpdates?: GoalUpdateSpec[];
  nextWakeupSeconds?: number;
  nextWakeupReason?: string;
  suppressedReason?: string;
}

export interface TransitionRecord {
  id: string;
  branchId: string;
  tickSeq: number;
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
  parentHash: string;
  stateHash: string;
}

export interface BranchInfo {
  id: string;
  name: string;
  parentBranchId: string | null;
  forkedAtTick: number | null;
  origin: TransitionOrigin;
  createdAtMs: number;
  headTick: number;
  headHash: string;
  causalTicks: number;
  injectedTicks: number;
  distinctModels: string[];
}

export interface ChatMessage {
  id: string;
  branchId: string;
  tickSeq: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  proactive: boolean;
  provider?: string;
  model?: string;
  createdAtMs: number;
}

export interface MetabolicSnapshot {
  dayKey: string;
  dailyTokenBudget: number;
  tokensUsedToday: number;
  tokensInToday: number;
  cacheReadTokensToday: number;
  cacheWriteTokensToday: number;
  cacheHitRateToday: number | null;
  tokensRemaining: number;
  proactiveSpeaksToday: number;
  maxDailyProactiveSpeaks: number;
  consecutiveSilentTicks: number;
  lastUserEventMs: number | null;
  lastProactiveSpeakMs: number | null;
  lastTickWallClockMs: number | null;
  lastDeclaredWakeupMs: number | null;
}

export interface EidolonSettings {
  mode: ExperimentMode;
  persona: string;
  provider: ProviderId;
  model: string;
  baseUrl: string;
  apiKey: string;
  temperature: number;
  maxTokens: number;
  dailyTokenBudget: number;
  minWakeupSeconds: number;
  maxWakeupSeconds: number;
  heartbeatSeconds: number;
  maxActiveGoals: number;
  consolidationIntervalTicks: number;
  maxDailyProactiveSpeaks: number;
  activeStartHour: number;
  activeEndHour: number;
  dnd: boolean;
  autonomousEnabled: boolean;
  unrestrictedAutonomy: boolean;
  allowSelfModification: boolean;
  maxToolStepsPerTick: number; // 0 = unlimited
  sandboxEnabled: boolean;
  sandboxRoot: string;
  worldBrowserEnabled: boolean;
  worldBrowserReadOnly: boolean;
  qqEnabled: boolean;
  qqMode: 'official' | 'onebot';
  qqBotAppId: string;
  qqBotAppSecret: string;
  qqBotSandbox: boolean;
  qqWsUrl: string;
  qqAccessToken: string;
  qqAutoWakeOnMessage: boolean;
  qqWakeOnlyOnMention: boolean;
  qqAllowedTargets: string;
  qqAllowPrivate: boolean;
  qqAdminIds: string;
  avatar: string;
  petX: number;
  petY: number;
  petWidth: number;
  petHeight: number;
  petScale: number;
  petMonitor: string;
  petDpi: number;
  topmost: boolean;
  clickThrough: boolean;
}

export interface ChainVerification {
  valid: boolean;
  branchId: string;
  totalTicks: number;
  causalTicks: number;
  injectedTicks: number;
  distinctModels: string[];
  brokenAtTick?: number;
  error?: string;
}

export interface RuntimeSnapshot {
  activeBranchId: string;
  phase: CognitivePhase;
  busy: boolean;
  nextWakeupAtMs: number | null;
  nextWakeupReason: string;
  lastPrefixMatchRate?: number | null;
  lastTurnCacheHitRate?: number | null;
  selfModel: SelfModel;
  metabolic: MetabolicSnapshot;
  chain: ChainVerification;
  branches: BranchInfo[];
  settings: EidolonSettings;
}

export interface DiaryUserNote {
  id: string;
  text: string;
  createdAtMs: number;
}

export interface DiaryEntry {
  id: string;
  branchId: string;
  tickSeq: number;
  title: string;
  content: string;
  mood: string;
  imagePath: string;
  sourceUrl: string;
  userNotes: DiaryUserNote[];
  createdAtMs: number;
}

export interface WishItem {
  id: string;
  branchId: string;
  tickSeq: number;
  title: string;
  reason: string;
  status: 'open' | 'fulfilled' | 'archived';
  fulfilledNote: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface BookmarkItem {
  id: string;
  branchId: string;
  title: string;
  url: string;
  note: string;
  createdAtMs: number;
}

export interface PersonaRevision {
  id: string;
  branchId: string;
  tickSeq: number;
  author: 'self' | 'user' | 'rollback';
  previousPersona: string;
  nextPersona: string;
  reason: string;
  createdAtMs: number;
}
