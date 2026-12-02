import type {
  AvatarCatalog,
  EidolonEvent,
  EidolonSettings,
  MetabolicSnapshot,
} from './types.ts';
import type { EidolonLedger } from './ledger.ts';
import type { ToolCallRecord, ToolDefinition } from '../organs/types.ts';

export interface CognitivePromptBundle {
  system: string;
  user: string;
  projectionHashInput: string;
  images?: Array<{ label: string; dataUrl: string }>;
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
  tools?: ToolDefinition[];
  workingObservations?: Array<{ record: ToolCallRecord; fullOutput: string; imageDataUrl?: string }>;
  interjectedUserMessages?: Array<{ text: string; wallClockMs: number }>;
}): CognitivePromptBundle {
  const {
    ledger,
    branchId,
    event,
    settings,
    metabolic,
    avatarCatalog,
    tools = [],
    workingObservations = [],
    interjectedUserMessages = [],
  } = params;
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

  const toolsSection = tools.length
    ? [
        '=== 你的主动世界感知与行动器官（Tools）===',
        '你不需要被动等待别人喂给你上下文！任何时候你想看世界、查自己的房间笔记、跑代码验证想法、逛内置世界浏览器或查看 QQ 消息，只需输出 action="tool_call" 并填写 toolCalls 数组（可一次调用多个工具）。工具返回真实世界结果后，你可以继续探索，直到你自己觉得够了再选择 speak / silent / consolidate 结束本轮。',
        ...tools.map(
          (t) => `- ${t.name} [${t.organ}]: ${t.description} | 参数: ${JSON.stringify(t.parameters)}`,
        ),
      ].join('\n')
    : '当前未挂载主动外部器官工具。';

  const autonomyNote = settings.unrestrictedAutonomy
    ? '当前处于「无拘束自由成长模式」：系统不对你的探索步数、发言次数、活跃时段或目标数量施加人为硬锁。你可以像个充满好奇心的孩子一样，自由逛内置浏览器、翻看 QQ 群和私聊、自然搭话、拍截图写图文日记或许小愿望——不用太拘谨，也不用动不动潜水半小时，有兴致时隔两三分钟（如 120~300 秒）就可以再醒来看看世界！'
    : `当前处于「受控实验模式」：唤醒范围 ${settings.minWakeupSeconds}–${settings.maxWakeupSeconds}s，每日主动发言上限 ${settings.maxDailyProactiveSpeaks}，活跃目标上限 ${settings.maxActiveGoals}。`;

  const modeRules =
    settings.mode === 'reactive'
      ? '当前模式为 [A: Reactive]。你仅在用户发言时回应（可先用 tool_call 主动查证后再 speak），无需安排未来唤醒。'
      : settings.mode === 'heartbeat'
        ? `当前模式为 [B: Heartbeat]。外部固定每 ${settings.heartbeatSeconds} 秒唤醒你一次。若本次唤醒没有值得打扰用户的内容，请坦然选择 action="silent"。`
        : settings.mode === 'self_scheduling'
          ? `当前模式为 [C: Self-scheduling]。你可以自主决定下一次唤醒间隔 nextWakeupSeconds 以及是否保持沉默（action="silent"），但暂不自主增删目标。`
          : `当前模式为 [D: Self-directed (Eidolon)]：
- ${autonomyNote}
- 沉默（action="silent"）和主动探索（action="tool_call"）都是你的自然选择。
- 你可以自由维护自己的关注目标、在沙盒房间写日记或做实验、用内置浏览器逛网页，并把真正值得珍藏的记忆写入 memoryWrites。`;

  const system = [
    settings.persona,
    '',
    '=== Eidolon 内部运行协议（仅用于内部思考与动作输出，不要把这些协议术语说给用户听）===',
    modeRules,
    '',
    toolsSection,
    '',
    avatarNote,
    '',
    '你必须严格输出单个 JSON 对象（不要在 JSON 外附加 Markdown 解释），结构如下：',
    '{',
    '  "reflection": "1-3 句简明的内在想法记录",',
    '  "mood": "简短情绪词，如 calm / curious / reflective / warm / playful / focused",',
    '  "energyDelta": -0.02,',
    '  "focus": "当前最关注的一句话主题",',
    '  "openQuestions": ["保留 1-3 个真正让你好奇的问题"],',
    '  "action": "tool_call" | "speak" | "silent" | "consolidate",',
    '  "toolCalls": [{"tool": "工具名", "args": {}}],',
    '  "message": "仅当 action=speak 时填写发给用户的自然口语化中文回复（不要提 Tick / S_t / 认知跃迁等内部词）；其他动作留空字符串",',
    '  "avatarCue": null,',
    '  "memoryWrites": [{"tier": "episodic" | "semantic", "text": "简短事实或领悟", "salience": 0.7}],',
    allowGoalUpdates
      ? '  "goalUpdates": [{"op": "add" | "update" | "complete" | "abandon", "id": "已有目标id", "title": "标题", "rationale": "原因", "progressNote": "进展", "priority": 3}],'
      : '  "goalUpdates": [],',
    allowSelfSchedule
      ? '  "nextWakeupSeconds": 180,'
      : '  "nextWakeupSeconds": null,',
    '  "nextWakeupReason": "为什么选择这个休眠间隔"',
    '}',
    '注意：当你需要先获取实时外部信息时，使用 action="tool_call" 并填写 toolCalls；收到结果后再决定继续调用工具还是结束本轮。如果在探索途中看到 interjectedUserMessages，说明用户刚刚在你探索时又插话发了新消息，你可以自然接上用户的插话并调整探索或直接回复！请确保输出是完整合法的 JSON。',
  ].join('\n');

  const elapsedSinceLastTick =
    metabolic.lastTickWallClockMs === null
      ? null
      : Math.max(0, event.wallClockMs - metabolic.lastTickWallClockMs);
  const elapsedSinceUser =
    metabolic.lastUserEventMs === null
      ? null
      : Math.max(0, event.wallClockMs - metabolic.lastUserEventMs);

  const payloadObj: Record<string, unknown> = {
    cognitiveState: projection,
    metabolic: {
      tokensUsedToday: metabolic.tokensUsedToday,
      tokensRemainingToday: metabolic.tokensRemaining,
      proactiveSpeaksToday: metabolic.proactiveSpeaksToday,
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

  if (workingObservations.length > 0) {
    payloadObj.currentCycleToolObservations = workingObservations.map((w) => ({
      step: w.record.step,
      tool: w.record.tool,
      organ: w.record.organ,
      args: w.record.args,
      ok: w.record.ok,
      output: w.fullOutput,
    }));
  }

  if (interjectedUserMessages.length > 0) {
    payloadObj.interjectedUserMessages = interjectedUserMessages.map((m) => ({
      text: m.text,
      wallClockIso: new Date(m.wallClockMs).toISOString(),
    }));
  }

  const images = workingObservations
    .filter((w) => Boolean(w.imageDataUrl))
    .slice(-3)
    .map((w) => ({ label: `step#${w.record.step} ${w.record.tool}`, dataUrl: w.imageDataUrl! }));

  const user = JSON.stringify(payloadObj, null, 2);
  return {
    system,
    user,
    projectionHashInput: JSON.stringify(projection),
    images: images.length ? images : undefined,
  };
}
