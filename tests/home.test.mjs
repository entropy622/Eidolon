import test from 'node:test';
import assert from 'node:assert/strict';
import { EidolonLedger } from '../src/core/ledger.ts';
import { DefaultOrganRegistry } from '../src/organs/types.ts';
import { createHomeTools } from '../src/organs/home.ts';
import { createWorldBrowserTools } from '../src/organs/world-browser.ts';
import { buildCognitivePrompt } from '../src/core/prompt.ts';

test('home tools support illustrated diary, user sticky notes, wishlist, and bookmarks', async () => {
  const ledger = new EidolonLedger(':memory:');
  const registry = new DefaultOrganRegistry();
  registry.registerAll(createHomeTools({ ledger, getBranchId: () => 'main' }));

  const writeRes = await registry.execute('diary_write', {
    title: '今晚的 NASA 星空',
    content: '我终于亲眼看见了今晚的猎户座星云！',
    mood: 'moved',
    image_path: 'shot-123.jpg',
    source_url: 'https://apod.nasa.gov/apod/astropix.html',
  });
  assert.equal(writeRes.ok, true);
  assert.match(writeRes.output, /今晚的 NASA 星空/);

  const entries = ledger.listDiaryEntries('main');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].imagePath, 'shot-123.jpg');

  // User sticks a note on her diary entry
  ledger.addDiaryUserNote('main', entries[0].id, '真好看呀，明天再一起看！');
  const readRes = await registry.execute('diary_read', { limit: 5 });
  assert.match(readRes.output, /真好看呀，明天再一起看！/);

  // Wish mailbox
  const wishRes = await registry.execute('wish_add', {
    title: '想要一个小音乐盒',
    reason: '逛网页时听点轻音乐会更放松',
  });
  assert.equal(wishRes.ok, true);
  const wishes = ledger.listWishes('main');
  assert.equal(wishes.length, 1);
  ledger.updateWishStatus('main', wishes[0].id, 'fulfilled', '下次版本安排上！');
  const wishListRes = await registry.execute('wish_list', {});
  assert.match(wishListRes.output, /已实现/);
  assert.match(wishListRes.output, /下次版本安排上/);

  // Bookmarks
  await registry.execute('bookmark_add', {
    title: 'NASA 每日星空',
    url: 'https://apod.nasa.gov/apod/astropix.html',
    note: '每天一张宇宙照片',
  });
  const bmRes = await registry.execute('bookmark_list', {});
  assert.match(bmRes.output, /NASA 每日星空/);

  ledger.close();
});

test('browser_search and browser_screenshot attach multimodal image to cognitive prompt bundle', async () => {
  const ledger = new EidolonLedger(':memory:');
  const openedUrls = [];
  const mockDriver = {
    async open(url) {
      openedUrls.push(url);
      return { url, title: '搜索结果', text: 'NASA APOD 星空', elements: [] };
    },
    async snapshot() {
      return { url: 'https://apod.nasa.gov', title: 'APOD', text: '星空', elements: [] };
    },
    async click() { return 'ok'; },
    async type() { return 'ok'; },
    async scroll() { return 'ok'; },
    async back() { return { url: 'https://apod.nasa.gov', title: 'APOD', text: '', elements: [] }; },
    async screenshot() {
      return {
        url: 'https://apod.nasa.gov',
        title: 'APOD',
        imagePath: 'shot-test.jpg',
        imageDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      };
    },
    getState() { return { open: true, visible: false, url: 'https://apod.nasa.gov', title: 'APOD' }; },
  };

  const registry = new DefaultOrganRegistry();
  let readOnly = true;
  registry.registerAll(createWorldBrowserTools(mockDriver, { isReadOnly: () => readOnly }));

  const searchRes = await registry.execute('browser_search', { query: '猎户座星云', engine: 'bilibili' });
  assert.equal(searchRes.ok, true);
  assert.match(openedUrls[0], /search\.bilibili\.com/);

  // Read-only mode blocks click & type (posting/liking/commenting) while allowing browsing/search/screenshot
  const blockedClick = await registry.execute('browser_click', { ref: 'e1' });
  assert.equal(blockedClick.ok, false);
  assert.match(blockedClick.output, /只读模式/);
  const blockedType = await registry.execute('browser_type', { ref: 'e2', text: '发帖测试', submit: true });
  assert.equal(blockedType.ok, false);
  assert.match(blockedType.output, /只读模式/);
  readOnly = false;
  const allowedClick = await registry.execute('browser_click', { ref: 'e1' });
  assert.equal(allowedClick.ok, true);

  const shotRes = await registry.execute('browser_screenshot', {});
  assert.equal(shotRes.ok, true);
  assert.equal(shotRes.imagePath, 'shot-test.jpg');
  assert.match(shotRes.imageDataUrl || '', /^data:image\/jpeg;base64,/);

  const bundle = buildCognitivePrompt({
    ledger,
    branchId: 'main',
    event: { id: 'e1', kind: 'user_message', text: '看看这张图', wallClockMs: Date.now() },
    settings: ledger.getSettings(),
    metabolic: ledger.getMetabolicSnapshot('main', Date.now()),
    workingObservations: [
      {
        record: {
          step: 1,
          tool: 'browser_screenshot',
          organ: 'browser',
          args: {},
          resultPreview: shotRes.output,
          ok: true,
          durationMs: 12,
          imagePath: shotRes.imagePath,
        },
        fullOutput: shotRes.output,
        imageDataUrl: shotRes.imageDataUrl,
      },
    ],
  });
  assert.equal(bundle.images?.length, 1);
  assert.equal(bundle.images?.[0].dataUrl, 'data:image/jpeg;base64,/9j/4AAQSkZJRg==');
  ledger.close();
});
