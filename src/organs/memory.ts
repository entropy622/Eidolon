import type { EidolonLedger } from '../core/ledger.ts';
import type { ToolDefinition } from './types.ts';

interface SearchCandidate {
  source: 'semantic' | 'episodic' | 'dialogue' | 'diary' | 'reflection';
  id: string;
  tickSeq: number;
  timeMs: number;
  salience: number;
  text: string;
}

function normalizeText(s: string): string {
  return s.normalize('NFKC').toLocaleLowerCase();
}

/**
 * Extracts mixed English words & CJK 2-grams/3-grams so Chinese + English queries
 * recall accurately without any external tokenizer or vector DB server.
 */
export function extractSearchTerms(query: string): string[] {
  const norm = normalizeText(query).trim();
  if (!norm) return [];
  const terms = new Set<string>();

  // Space/punctuation separated tokens (handles English words, numbers, IDs like 2304.15004)
  for (const tok of norm.split(/[\s,，。！？?!；;、()（）\[\]【】《》"'“”‘’:：/\\]+/)) {
    if (tok.length >= 2) terms.add(tok);
    // For CJK runs, also add overlapping 2-grams and 3-grams
    const cjkRuns = tok.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) ?? [];
    for (const run of cjkRuns) {
      if (run.length === 1) {
        terms.add(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          terms.add(run.slice(i, i + 2));
          if (i + 2 < run.length) terms.add(run.slice(i, i + 3));
        }
      }
    }
  }
  return [...terms];
}

function scoreCandidate(
  cand: SearchCandidate,
  rawQueryNorm: string,
  terms: string[],
  nowMs: number,
): number {
  const hay = normalizeText(cand.text);
  if (!hay) return 0;

  let lexical = 0;
  if (rawQueryNorm.length >= 2 && hay.includes(rawQueryNorm)) {
    lexical += 1.0;
  }

  let matched = 0;
  for (const t of terms) {
    if (hay.includes(t)) matched++;
  }
  if (terms.length > 0) {
    lexical += matched / terms.length;
  }

  if (lexical <= 0) return 0;

  // Normalize lexical score into (0, 1]
  const relevance = Math.min(1, lexical / 1.6);
  // Exponential recency decay (~14-day half-life so recent memories get gentle lift without erasing older gems)
  const ageDays = Math.max(0, (nowMs - cand.timeMs) / (1000 * 60 * 60 * 24));
  const recency = Math.exp(-ageDays / 20);
  const importance = Math.max(0.1, Math.min(1, cand.salience));

  // Generative Agents 3-factor weighted fusion
  return 0.65 * relevance + 0.2 * recency + 0.15 * importance;
}

export function createMemoryTools(params: {
  ledger: EidolonLedger;
  getBranchId: () => string;
  onChanged?: () => void;
}): ToolDefinition[] {
  const { ledger, getBranchId, onChanged } = params;
  const currentTick = () => ledger.listTransitions(getBranchId(), 1).at(-1)?.tickSeq ?? 0;

  return [
    {
      name: 'memory_search',
      organ: 'memory',
      description:
        '主动检索你的全部历史记忆！支持中英文混合关键词，跨库联合搜索长期记忆、近期印象、完整历史聊天记录、成长日记（含用户便利贴）和过往内心独白，按「相关性 + 时间新近度 + 重要度」综合排序。',
      parameters: {
        query: '必填，要回忆的关键词、人名、事件或论文编号（如：高中同学群 / 阿贝尔35 / 2304.15004）',
        scope: '可选："all"（默认全部）| "memories" | "dialogue" | "diary" | "reflections"',
        limit: '可选，最多返回条数，默认 12',
      },
      async execute(args) {
        const query = String(args.query ?? '').trim();
        if (!query) throw new Error('query 不能为空');
        const scope = String(args.scope ?? 'all').trim().toLowerCase();
        const limit = Math.max(1, Math.min(40, Number(args.limit) || 12));
        const branchId = getBranchId();
        const nowMs = Date.now();

        const candidates: SearchCandidate[] = [];

        if (scope === 'all' || scope === 'memories') {
          for (const m of ledger.listMemories(branchId)) {
            candidates.push({
              source: m.tier,
              id: m.id,
              tickSeq: m.sourceTick,
              timeMs: m.updatedAtMs,
              salience: m.salience,
              text: m.text,
            });
          }
        }
        if (scope === 'all' || scope === 'dialogue') {
          for (const c of ledger.listChatMessages(branchId, 2000)) {
            candidates.push({
              source: 'dialogue',
              id: c.id,
              tickSeq: c.tickSeq,
              timeMs: c.createdAtMs,
              salience: c.role === 'user' ? 0.72 : 0.62,
              text: `[${c.role === 'user' ? '用户' : '我'}] ${c.text}`,
            });
          }
        }
        if (scope === 'all' || scope === 'diary') {
          for (const d of ledger.listDiaryEntries(branchId, 500)) {
            const notesText = d.userNotes.length
              ? ` | 用户便利贴：${d.userNotes.map((n) => n.text).join('；')}`
              : '';
            candidates.push({
              source: 'diary',
              id: d.id,
              tickSeq: d.tickSeq,
              timeMs: d.createdAtMs,
              salience: 0.85,
              text: `《${d.title}》${d.content}${notesText}`,
            });
          }
        }
        if (scope === 'all' || scope === 'reflections') {
          for (const t of ledger.listTransitions(branchId, 1000)) {
            candidates.push({
              source: 'reflection',
              id: t.id,
              tickSeq: t.tickSeq,
              timeMs: t.wallClockMs,
              salience: 0.58,
              text: t.decision.reflection,
            });
          }
        }

        const rawQueryNorm = normalizeText(query);
        const terms = extractSearchTerms(query);
        const scored = candidates
          .map((c) => ({ c, score: scoreCandidate(c, rawQueryNorm, terms, nowMs) }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);

        if (!scored.length) {
          return `没有在「${scope}」里检索到与「${query}」直接相关的记忆。可以换几个更短的关键词试试，或用 memory_timeline 按时间段翻看。`;
        }

        const labels: Record<SearchCandidate['source'], string> = {
          semantic: '长期记忆',
          episodic: '近期印象',
          dialogue: '历史对话',
          diary: '成长日记',
          reflection: '内心独白',
        };
        return scored
          .map(({ c, score }, idx) => {
            const dt = new Date(c.timeMs).toLocaleString('zh-CN');
            const snippet = c.text.length > 360 ? `${c.text.slice(0, 360)}…` : c.text;
            return `${idx + 1}. [${labels[c.source]} | Tick #${c.tickSeq} | ${dt} | 相关度 ${score.toFixed(2)} | id=${c.id}]\n   ${snippet}`;
          })
          .join('\n\n');
      },
    },
    {
      name: 'memory_timeline',
      organ: 'memory',
      description:
        '时间线上下文回忆：拿到某个 Tick 编号后，可以前后展开那一刻发生过的对话、工具探索记录、内心想法和日记，完整还原当时场景！',
      parameters: {
        around_tick: '必填，目标 Tick 编号（如 21）',
        window: '可选，前后各展开多少个 Tick，默认 3（最多 12）',
      },
      async execute(args) {
        const around = Math.max(1, Math.round(Number(args.around_tick) || currentTick()));
        const win = Math.max(1, Math.min(12, Math.round(Number(args.window) || 3)));
        const lo = Math.max(1, around - win);
        const hi = around + win;
        const branchId = getBranchId();

        const transitions = ledger
          .listTransitions(branchId, 2000)
          .filter((t) => t.tickSeq >= lo && t.tickSeq <= hi);
        const msgs = ledger
          .listChatMessages(branchId, 2000)
          .filter((m) => m.tickSeq >= lo && m.tickSeq <= hi);
        const diaries = ledger
          .listDiaryEntries(branchId, 500)
          .filter((d) => d.tickSeq >= lo && d.tickSeq <= hi);

        if (!transitions.length && !msgs.length && !diaries.length) {
          return `Tick #${lo} ~ #${hi} 之间没有找到记录。`;
        }

        const lines: string[] = [`=== 记忆时间线回顾 (Tick #${lo} ~ #${hi}) ===`];
        for (const t of transitions) {
          const dt = new Date(t.wallClockMs).toLocaleString('zh-CN');
          lines.push(`\n[Tick #${t.tickSeq} · ${dt} · ${t.event.kind}]`);
          lines.push(`  触发事件: ${t.event.text.slice(0, 200)}`);
          lines.push(`  当时想法: ${t.decision.reflection}`);
          if (t.decision.toolTrace?.length) {
            lines.push(`  做过的事: ${t.decision.toolTrace.map((tc) => `${tc.tool}`).join(' → ')}`);
          }
          const tickMsgs = msgs.filter((m) => m.tickSeq === t.tickSeq);
          for (const m of tickMsgs) {
            lines.push(`  ${m.role === 'user' ? '用户说' : '我说'}: ${m.text.slice(0, 260)}`);
          }
          const tickDiaries = diaries.filter((d) => d.tickSeq === t.tickSeq);
          for (const d of tickDiaries) {
            lines.push(`  写下日记《${d.title}》: ${d.content.slice(0, 220)}`);
          }
        }
        return lines.join('\n');
      },
    },
    {
      name: 'memory_save',
      organ: 'memory',
      description: '在探索或聊天中途，主动把一条重要事实、约定或领悟直接存进长期/近期记忆库',
      parameters: {
        text: '必填，要记住的内容（简洁明确）',
        tier: '可选："semantic"（长期记忆，默认）或 "episodic"（近期印象）',
        salience: '可选，重要度 0.1~1.0，默认 0.85',
      },
      async execute(args) {
        const text = String(args.text ?? '').trim();
        if (!text) throw new Error('text 不能为空');
        const tier = args.tier === 'episodic' ? 'episodic' : 'semantic';
        const salience = typeof args.salience === 'number' ? args.salience : 0.85;
        const saved = ledger.addMemory(getBranchId(), { tier, text, salience }, currentTick(), 'causal', true);
        if (!saved) return '未能保存该记忆（可能过长或包含敏感密钥）。';
        onChanged?.();
        return `已写入${tier === 'semantic' ? '长期记忆' : '近期印象'}（id=${saved.id}，重要度 ${saved.salience}）：${saved.text}`;
      },
    },
    {
      name: 'memory_forget',
      organ: 'memory',
      description: '主动遗忘一条已经过时或错误的旧记忆（需传入 memory_search 返回的记忆 id）',
      parameters: {
        id: '必填，记忆条目 id',
      },
      async execute(args) {
        const id = String(args.id ?? '').trim();
        if (!id) throw new Error('id 不能为空');
        const ok = ledger.deleteMemory(getBranchId(), id);
        if (ok) onChanged?.();
        return ok ? `已遗忘记忆 ${id}，并写入防复发墓碑。` : `未找到记忆 ${id}。`;
      },
    },
  ];
}
