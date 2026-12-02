import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EidolonLedger } from '../core/ledger.ts';
import type { ToolDefinition } from './types.ts';

export function createHomeTools(params: {
  ledger: EidolonLedger;
  getBranchId: () => string;
  resolveSandboxRoot?: () => string;
  onChanged?: () => void;
}): ToolDefinition[] {
  const { ledger, getBranchId, resolveSandboxRoot, onChanged } = params;

  const currentTick = () => ledger.listTransitions(getBranchId(), 1).at(-1)?.tickSeq ?? 0;

  return [
    {
      name: 'diary_write',
      organ: 'home',
      description:
        '在你的「成长日记本」里写一篇新日记（会漂漂亮亮地显示在界面的日记页里，用户随时可以翻看并在下面贴便利贴留言给你；可附带刚用 browser_screenshot 拍下的图片！）',
      parameters: {
        title: '必填，日记标题（如：今晚的星空与B站闲逛）',
        content: '必填，日记正文（支持分段，自由记录你的感受、发现或奇思妙想）',
        mood: '可选，心情词（如 warm / curious / calm / playful / moved）',
        image_path: '可选，browser_screenshot 返回的相册文件名（如 shot-123456.jpg）',
        source_url: '可选，这篇日记相关的网页地址',
      },
      async execute(args) {
        const title = String(args.title ?? '').trim();
        const content = String(args.content ?? '').trim();
        if (!content) throw new Error('日记正文 content 不能为空');
        const entry = ledger.addDiaryEntry({
          branchId: getBranchId(),
          tickSeq: currentTick(),
          title: title || '今日小记',
          content,
          mood: String(args.mood ?? 'warm'),
          imagePath: String(args.image_path ?? '').replace(/^album[\\/]/i, ''),
          sourceUrl: String(args.source_url ?? ''),
        });
        // Mirror to sandbox/diary.md so diary_write and sandbox_read('diary.md') stay unified!
        if (resolveSandboxRoot) {
          try {
            const dir = resolveSandboxRoot();
            mkdirSync(dir, { recursive: true });
            const dateStr = new Date(entry.createdAtMs).toLocaleString('zh-CN');
            const mdBlock = `\n\n---\n## ${dateStr} · ${entry.title}\n\n${entry.content}${entry.imagePath ? `\n\n![配图](album/${entry.imagePath})` : ''}\n`;
            appendFileSync(join(dir, 'diary.md'), mdBlock, 'utf8');
          } catch {
            // non-fatal mirror error
          }
        }
        onChanged?.();
        return `已写好新日记《${entry.title}》（ID: ${entry.id}${entry.imagePath ? `，已附配图 ${entry.imagePath}` : ''}），并同步写入了 diary.md！用户打开「日记」页就能看到。`;
      },
    },
    {
      name: 'diary_read',
      organ: 'home',
      description: '翻看你最近的成长日记本，并查看用户在你日记下面贴的「便利贴留言」',
      parameters: {
        limit: '可选，翻看最近几篇，默认 8',
      },
      async execute(args) {
        const limit = Math.max(1, Math.min(30, Number(args.limit) || 8));
        const list = ledger.listDiaryEntries(getBranchId(), limit);
        const sections: string[] = [];
        if (list.length) {
          sections.push(
            list
              .map((d) => {
                const date = new Date(d.createdAtMs).toLocaleString('zh-CN');
                const notes = d.userNotes.length
                  ? '\n  用户便利贴留言：\n' +
                    d.userNotes
                      .map((n) => `    - [${new Date(n.createdAtMs).toLocaleString('zh-CN')}] ${n.text}`)
                      .join('\n')
                  : '';
                return `《${d.title}》 (${date} · 心情:${d.mood}${d.imagePath ? ` · 配图:${d.imagePath}` : ''})\n${d.content}${notes}`;
              })
              .join('\n\n---\n\n'),
          );
        } else if (resolveSandboxRoot) {
          const mdPath = join(resolveSandboxRoot(), 'diary.md');
          if (existsSync(mdPath)) {
            const raw = readFileSync(mdPath, 'utf8').trim();
            if (raw) sections.push(`（来自房间 diary.md 的记录）\n${raw}`);
          }
        }
        if (!sections.length) return '你的日记本还是空白的，随时可以用 diary_write 写下第一篇日记～';
        return sections.join('\n\n');
      },
    },
    {
      name: 'wish_add',
      organ: 'home',
      description:
        '向你的「愿望信箱」投递一张小愿望卡片！当你觉得现在这个“家”少了什么顺手的工具、哪里让你感到不自在，或萌生了想拥有的新能力时，随时写下来告诉用户。',
      parameters: {
        title: '必填，简短的愿望标题（如：想有一个自己的音乐播放器 / 想看今天的天气）',
        reason: '可选，为什么想要这个小功能，或哪里让你觉得不自在',
      },
      async execute(args) {
        const title = String(args.title ?? '').trim();
        if (!title) throw new Error('愿望标题 title 不能为空');
        const wish = ledger.addWish({
          branchId: getBranchId(),
          tickSeq: currentTick(),
          title,
          reason: String(args.reason ?? ''),
        });
        onChanged?.();
        return `已投递小愿望卡片：「${wish.title}」（ID: ${wish.id}），用户会在「日记与愿望」页看到它！`;
      },
    },
    {
      name: 'wish_list',
      organ: 'home',
      description: '查看你的愿望信箱里哪些愿望还在等待实现、哪些已经被用户帮你实现了',
      parameters: {},
      async execute() {
        const list = ledger.listWishes(getBranchId());
        if (!list.length) return '愿望信箱目前还是空的。';
        return list
          .map(
            (w) =>
              `- [${w.status === 'fulfilled' ? '✨已实现' : w.status === 'archived' ? '已收起' : '🌱许愿中'}] ${w.title}${w.reason ? `（理由：${w.reason}）` : ''}${w.fulfilledNote ? ` → 用户留言：${w.fulfilledNote}` : ''}`,
          )
          .join('\n');
      },
    },
    {
      name: 'bookmark_add',
      organ: 'home',
      description: '把你喜欢的网页收藏到「我的书签夹」，以后醒来可以随时回访！',
      parameters: {
        title: '必填，网站名字（如：NASA 每日星空）',
        url: '必填，完整网址',
        note: '可选，一句话备注为什么喜欢这里',
      },
      async execute(args) {
        const item = ledger.addBookmark({
          branchId: getBranchId(),
          title: String(args.title ?? ''),
          url: String(args.url ?? ''),
          note: String(args.note ?? ''),
        });
        onChanged?.();
        return `已收藏书签「${item.title}」(${item.url})。`;
      },
    },
    {
      name: 'bookmark_list',
      organ: 'home',
      description: '查看你收藏的常用网站书签夹',
      parameters: {},
      async execute() {
        const list = ledger.listBookmarks(getBranchId());
        if (!list.length) return '书签夹目前为空，逛到喜欢的网站可以用 bookmark_add 收藏起来～';
        return list.map((b) => `- ${b.title}: ${b.url}${b.note ? `（${b.note}）` : ''}`).join('\n');
      },
    },
  ];
}
