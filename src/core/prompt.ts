import type {
  AvatarCatalog,
  EidolonEvent,
  EidolonSettings,
  MetabolicSnapshot,
} from './types.ts';
import type { EidolonLedger } from './ledger.ts';

export interface CognitivePromptBundle {
  system: string;
  user: string;
  projectionHashInput: string;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '未知（首次）';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

export function buildCognitivePrompt(params: {
  ledger: EidolonLedger;
  branchId: string;
  event: EidolonEvent;
  settings: EidolonSettings;
  metabolic: MetabolicSnapshot;
  avatarCatalog?: AvatarCatalog | null;
}): CognitivePromptBundle {
  const { ledger, branchId, event, settings, metabolic, avatarCatalog } = params;
  const projection = ledger.buildModelStateProjection(branchId);

  const allowSelfSchedule =
    settings.mode === 'self_scheduling' || settings.mode === 'self_directed';
  const allowGoalUpdates = settings.mode === 'self_directed';

  const avatarNote =
    avatarCatalog && (avatarCatalog.expressions.length || avatarCatalog.layers.length || avatarCatalog.motions.length)
      ? [
          `当前具身 Live2D 角色：${avatarCatalog.name}`,
          avatarCatalog.expressions.length ? `- 可混合表情(mix): ${avatarCatalog.expressions.join('、')}` : '',
          avatarCatalog.layers.length ? `- 持续姿势/道具(layers): ${avatarCatalog.layers.join('、')}` : '',
          avatarCatalog.motions.length ? `- 动作(motion): ${avatarCatalog.motions.join('、')}` : '',
          '可在 JSON 的 avatarCue 字段填写 {"mix":{"表情名":0.7},"hold":2500}，不要编造未列出的名称。',
        ]
          .filter(Boolean)
          .join('\n')
      : '当前未加载 Live2D 表情目录，avatarCue 留空即可。';

  const modeRules =
    settings.mode === 'reactive'
      ? '当前模式为 [A: Reactive]。你仅在用户发言时回应：action 必须为 "speak"，无需安排未来唤醒。'
      : settings.mode === 'heartbeat'
        ? `当前模式为 [B: Heartbeat]。外部固定每 ${settings.heartbeatSeconds} 秒唤醒你一次。若本次唤醒没有值得打扰用户的内容，请坦然选择 action="silent"。`
        : settings.mode === 'self_scheduling'
          ? `当前模式为 [C: Self-scheduling]。你可以自主决定下一次唤醒间隔 nextWakeupSeconds（范围 ${settings.minWakeupSeconds}–${settings.maxWakeupSeconds} 秒）以及是否保持沉默（action="silent"），但暂不自主增删目标。`
          : `当前模式为 [D: Self-directed (Eidolon)]。你是持续演化的认知轨迹 S_t -> S_{t+1}：
- 沉默（action="silent"）是一等合法动作！当没有真正值得向用户分享的进展、发现或关心时，宁可保持沉默并拉长休眠时间，也绝不为了证明自己在运行而刷屏或复读空洞反思。
- 你必须参考代谢状态（剩余 Token 预算、连续沉默次数、距上次用户发言时长）理性决定 nextWakeupSeconds（${settings.minWakeupSeconds}–${settings.maxWakeupSeconds} 秒）。
- 你可以维护有界活跃目标（最多 ${settings.maxActiveGoals} 个）：推进已有目标、标记完成/放弃，或在出现真正有价值的外部信号/对话线索时新建目标。
- 仅在出现值得长期保留的新事实或深度领悟时写入 memoryWrites；不要反复写入高度重复的内心独白。`;

  const system = [
    settings.persona,
    '',
    '=== Eidolon 认知状态转移协议 (S_{t+1} = F_theta(S_t, E_t)) ===',
    modeRules,
    '',
    avatarNote,
    '',
    '你必须严格输出单个 JSON 对象（不要在 JSON 外附加 Markdown 解释），结构如下：',
    '{',
    '  "reflection": "1-3 句简明的内在认知记录（记录你对当前事件 E_t、状态 S_t 或开放问题的真实思考，不要套话空转）",',
    '  "mood": "简短情绪词，如 calm / curious / reflective / warm / playful / focused",',
    '  "energyDelta": -0.05,',
    '  "focus": "当前最关注的一句话主题",',
    '  "openQuestions": ["保留 1-3 个真正尚未解决的开放问题"],',
    '  "action": "speak" | "silent" | "consolidate",',
    '  "message": "仅当 action=speak 时填写发给用户的自然中文回复；silent/consolidate 时留空字符串",',
    '  "avatarCue": null,',
    '  "memoryWrites": [{"tier": "episodic" | "semantic", "text": "简短事实或领悟", "salience": 0.7}],',
    allowGoalUpdates
      ? '  "goalUpdates": [{"op": "add" | "update" | "complete" | "abandon", "id": "已有目标id", "title": "标题", "rationale": "原因", "progressNote": "进展", "priority": 3}],'
      : '  "goalUpdates": [],',
    allowSelfSchedule
      ? `  "nextWakeupSeconds": 1800,`
      : '  "nextWakeupSeconds": null,',
    '  "nextWakeupReason": "为什么选择这个休眠间隔"',
    '}',
    '注意：当事件类型是 user_message 时，通常应选择 action="speak" 并认真回应用户。',
  ].join('\n');

  const elapsedSinceLastTick =
    metabolic.lastTickWallClockMs === null
      ? null
      : Math.max(0, event.wallClockMs - metabolic.lastTickWallClockMs);
  const elapsedSinceUser =
    metabolic.lastUserEventMs === null
      ? null
      : Math.max(0, event.wallClockMs - metabolic.lastUserEventMs);

  const payloadObj = {
    cognitiveState: projection,
    metabolic: {
      tokensUsedToday: metabolic.tokensUsedToday,
      tokensRemainingToday: metabolic.tokensRemaining,
      proactiveSpeaksToday: metabolic.proactiveSpeaksToday,
      maxDailyProactiveSpeaks: metabolic.maxDailyProactiveSpeaks,
      consecutiveSilentTicks: metabolic.consecutiveSilentTicks,
      elapsedSinceLastTick: formatDuration(elapsedSinceLastTick),
      elapsedSinceLastUserMessage: formatDuration(elapsedSinceUser),
      lastRequestedWakeup: formatDuration(metabolic.lastDeclaredWakeupMs),
    },
    incomingEvent: {
      kind: event.kind,
      text: event.text,
      metadata: event.metadata ?? {},
      wallClockIso: new Date(event.wallClockMs).toISOString(),
    },
  };

  const user = JSON.stringify(payloadObj, null, 2);
  return {
    system,
    user,
    projectionHashInput: JSON.stringify(projection),
  };
}
