import {
  app,
  BrowserWindow,
  Tray,
  Menu,
  globalShortcut,
  ipcMain,
  protocol,
  screen,
  shell,
  Notification,
  nativeImage,
  dialog,
} from 'electron';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { EidolonLedger } from '../core/ledger.ts';
import { EidolonRuntime } from '../core/runtime.ts';
import { validateCue } from '../core/cues.ts';
import { exportEidolonBackup, restoreEidolonBackup } from '../core/backup.ts';
import { ensureEnvTemplate, envFilePathOf, listDetectedEnvKeys, loadEidolonEnv } from '../core/env.ts';
import { testModelConnection } from '../core/llm.ts';
import type { AvatarCatalog, Cue, EidolonSettings, ModelSpec } from '../core/types.ts';
import { DefaultOrganRegistry } from '../organs/types.ts';
import { createSandboxTools, ensureSandboxRoom } from '../organs/sandbox.ts';
import { createWorldBrowserTools } from '../organs/world-browser.ts';
import { createHomeTools } from '../organs/home.ts';
import { createMemoryTools } from '../organs/memory.ts';
import {
  detectPromptInjectionSignals,
  fetchQqImagesAsDataUrls,
  OneBotQqClient,
  QqChannelCoalescer,
} from '../organs/qq-onebot.ts';
import { OfficialQqBotClient } from '../organs/qq-official.ts';
import { OfficialQqQrBindManager } from '../organs/qq-official-qr.ts';
import { ElectronWorldBrowser } from './world-browser-host.ts';
import { confinedFile, modelDescriptor, modelFile, readAvatarRegistry } from '../desktop/model-library.ts';
import { readModelLocations, setModelLocation } from '../desktop/model-locations.ts';
import { constrainPet, petSize, PetWheelZoom, recoverPet, restorePet, zoomPet } from '../desktop/pet-geometry.ts';
import { portraitIcon } from '../desktop/portrait-icon.ts';
import { runFourGroupBenchmark } from '../experiments/runner.ts';
import { runIdentityProbeExperiment } from '../experiments/identity-probe.ts';

const testMode = process.argv.includes('--eidolon-test');
const root = resolve(process.env.EIDOLON_ROOT || resolve(__dirname, '../..'));
const built = join(root, 'build');
const dataDir = resolve(process.env.EIDOLON_HOME || join(homedir(), '.eidolon'));
mkdirSync(dataDir, { recursive: true });
loadEidolonEnv(dataDir);

if (process.env.EIDOLON_USER_DATA) app.setPath('userData', process.env.EIDOLON_USER_DATA);
app.setName('Eidolon');
if (process.platform === 'win32') app.setAppUserModelId('com.entropy622.eidolon');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'eidolon-app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

const ledger = new EidolonLedger(join(dataDir, 'eidolon.sqlite3'));
const organs = new DefaultOrganRegistry();
const qqClient = new OneBotQqClient();
const officialQqClient = new OfficialQqBotClient();
const qqQrBind = new OfficialQqQrBindManager();
let worldBrowser!: ElectronWorldBrowser;

const runtime = new EidolonRuntime({
  ledger,
  organs,
  enableTimers: !testMode,
  getWorldDashboard: () => {
    const s = ledger.getSettings();
    const isOfficial = s.qqMode === 'official';
    const qqStatus = isOfficial ? officialQqClient.getStatus() : qqClient.getStatus();
    const allowedList = s.qqAllowedTargets
      .split(/[,，\s]+/)
      .map((x) => x.trim())
      .filter(Boolean);
    const allowedSummary = allowedList.length
      ? allowedList.map((id) => {
          const name = !isOfficial ? qqClient.getGroupName(id) : '';
          return name ? `${name}(${id})` : id;
        })
      : ['不限制'];
    return {
      qq: {
        enabled: s.qqEnabled,
        mode: s.qqMode,
        connected: qqStatus.connected,
        lamp: !s.qqEnabled
          ? '未开启'
          : qqStatus.connected
            ? '亮着（已连接）'
            : '灭着（未连接或正在重连）',
        selfId: 'selfId' in qqStatus ? qqStatus.selfId : '',
        adminIds: !isOfficial ? qqClient.getAdminIds() : [],
        allowedTargets: allowedSummary,
        allowPrivate: s.qqAllowPrivate !== false,
        wakeOnlyOnMention: s.qqWakeOnlyOnMention !== false,
        bufferedMessages: qqStatus.bufferedMessages,
        ...(qqStatus.lastError ? { lastError: qqStatus.lastError } : {}),
      },
      worldBrowser: {
        enabled: s.worldBrowserEnabled,
        readOnly: s.worldBrowserReadOnly !== false,
        currentUrl: worldBrowser?.getState().url || '',
      },
      sandbox: {
        enabled: s.sandboxEnabled,
        books: (() => {
          try {
            const bDir = join(resolveSandboxRoot(), 'books');
            if (!existsSync(bDir)) return [];
            return readdirSync(bDir).slice(0, 12);
          } catch {
            return [];
          }
        })(),
      },
    };
  },
});

function resolveSandboxRoot(): string {
  const custom = ledger.getSettings().sandboxRoot.trim();
  return ensureSandboxRoom(custom || join(dataDir, 'sandbox'));
}

function resolveAlbumDir(): string {
  const dir = join(resolveSandboxRoot(), 'album');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function syncOrgans() {
  const s = ledger.getSettings();
  organs.unregisterOrgan('sandbox');
  organs.unregisterOrgan('browser');
  organs.unregisterOrgan('qq');
  organs.unregisterOrgan('home');
  organs.unregisterOrgan('memory');

  organs.registerAll(
    createHomeTools({
      ledger,
      getBranchId: () => runtime.getBranchId(),
      resolveSandboxRoot,
      onChanged: () => publishState(),
      onPersonaChanged: () => runtime.invalidateCacheSession(),
    }),
  );
  organs.registerAll(
    createMemoryTools({
      ledger,
      getBranchId: () => runtime.getBranchId(),
      onChanged: () => publishState(),
    }),
  );

  if (s.sandboxEnabled) {
    organs.registerAll(createSandboxTools(resolveSandboxRoot));
  }
  if (s.worldBrowserEnabled && worldBrowser) {
    organs.registerAll(
      createWorldBrowserTools(worldBrowser, {
        resolveAlbumDir,
        isReadOnly: () => ledger.getSettings().worldBrowserReadOnly !== false,
      }),
    );
  }
  if (s.qqEnabled && s.qqMode === 'official') {
    qqClient.configure({ enabled: false, wsUrl: s.qqWsUrl, accessToken: s.qqAccessToken, allowedTargets: s.qqAllowedTargets, allowPrivate: s.qqAllowPrivate !== false, adminIds: s.qqAdminIds });
    officialQqClient.configure({
      enabled: !testMode,
      appId: s.qqBotAppId,
      appSecret: s.qqBotAppSecret,
      sandbox: s.qqBotSandbox,
      allowedTargets: s.qqAllowedTargets,
    });
    organs.registerAll(officialQqClient.createTools());
  } else {
    officialQqClient.configure({
      enabled: false,
      appId: s.qqBotAppId,
      appSecret: s.qqBotAppSecret,
      sandbox: s.qqBotSandbox,
      allowedTargets: s.qqAllowedTargets,
    });
    qqClient.configure({
      enabled: s.qqEnabled && !testMode,
      wsUrl: s.qqWsUrl,
      accessToken: s.qqAccessToken,
      allowedTargets: s.qqAllowedTargets,
      allowPrivate: s.qqAllowPrivate !== false,
      adminIds: s.qqAdminIds,
    });
    if (s.qqEnabled) {
      organs.registerAll(qqClient.createTools({ resolveSandboxRoot }));
    }
  }
}

const geometryKeys = ['petX', 'petY', 'petWidth', 'petHeight', 'petScale', 'petMonitor', 'petDpi'] as const;
const wheelZoom = new PetWheelZoom();

const uiState: {
  catalog: AvatarCatalog;
  avatarState: { layers: Record<string, boolean> };
  avatarError: string;
  error: string;
  modelPaths: Record<string, string>;
  modelFile: string;
  iconAvatar: string;
  lastAvatarEvent: { source: string; cue: Cue } | null;
} = {
  catalog: { name: '', expressions: [], layers: [], motions: [], parameters: [] },
  avatarState: { layers: {} },
  avatarError: '',
  error: '',
  modelPaths: readModelLocations(dataDir),
  modelFile: '',
  iconAvatar: '',
  lastAvatarEvent: null,
};

let chatWin: BrowserWindow;
let petWin: BrowserWindow;
let tray: Tray | undefined;
let quitting = false;
let stopping: Promise<void> | undefined;
let activeAvatar = '';
let petReady = false;
let refreshPortrait = false;
let gazeTimer: ReturnType<typeof setInterval> | undefined;
let petHit = false;
let petDragging = false;
let petIgnoring: boolean | undefined;

function sendAll(channel: string, payload: unknown) {
  for (const w of [chatWin, petWin]) {
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

function buildAppState() {
  const snap = runtime.getSnapshot();
  const branchId = snap.activeBranchId;
  const qqBridgeExe = join(dataDir, 'qq-bridge', 'LuckyLillia', 'LuckyLillia.exe');
  const s = ledger.getSettings();
  const isOfficialQq = s.qqMode === 'official';
  const qqStatus = isOfficialQq ? officialQqClient.getStatus() : qqClient.getStatus();
  const qqRecent = isOfficialQq ? officialQqClient.getRecentMessages(15) : qqClient.getRecentMessages(15);
  return {
    snapshot: snap,
    messages: ledger.listChatMessages(branchId, 120),
    transitions: ledger.listTransitions(branchId, 120),
    memories: ledger.listMemories(branchId),
    goals: ledger.listGoals(branchId),
    diaryEntries: ledger.listDiaryEntries(branchId, 60),
    wishes: ledger.listWishes(branchId),
    bookmarks: ledger.listBookmarks(branchId),
    personaRevisions: ledger.listPersonaRevisions(branchId, 30),
    activePersona: ledger.getActivePersona(branchId),
    avatarRegistry: readAvatarRegistry(root).avatars,
    envKeys: listDetectedEnvKeys(),
    envFilePath: envFilePathOf(dataDir),
    world: {
      sandboxRoot: resolveSandboxRoot(),
      browser: worldBrowser ? worldBrowser.getState() : { open: false, visible: false, url: '', title: '' },
      qq: qqStatus,
      qqRecent,
      qqQr: qqQrBind.getState(),
      qqBridgeInstalled: existsSync(qqBridgeExe),
      qqBridgeExe,
      tools: organs.listTools().map((t) => ({ name: t.name, organ: t.organ, description: t.description })),
    },
    ...uiState,
  };
}

function publishState() {
  if (!quitting) sendAll('eidolon-state', buildAppState());
}

function iconPath() {
  const avatarId = ledger.getSettings().avatar || activeAvatar || 'deepseek';
  return join(dataDir, 'icons', `${avatarId}-head.png`);
}

function refreshIcon(regenerate = false) {
  const file = iconPath();
  if (!existsSync(file)) return;
  const icon = nativeImage.createFromPath(file);
  if (icon.isEmpty()) return;
  const ico = file.replace(/\.png$/, '.ico');
  if (regenerate || !existsSync(ico)) {
    writeFileSync(ico, portraitIcon(icon.resize({ width: 256, height: 256, quality: 'best' }).toPNG()));
  }
  if (chatWin && !chatWin.isDestroyed()) chatWin.setIcon(icon);
  tray?.setImage(icon.resize({ width: 24, height: 24 }));
  uiState.iconAvatar = ledger.getSettings().avatar || activeAvatar || 'deepseek';
  sendAll('eidolon-portrait', {});
}

function showChat() {
  if (quitting || !chatWin || chatWin.isDestroyed()) return;
  if (!testMode) {
    chatWin.show();
    chatWin.focus();
  }
}

function notifyDesktop(body: string) {
  const s = ledger.getSettings();
  if (!testMode && !s.dnd && Notification.isSupported()) {
    const n = new Notification({
      title: 'Eidolon',
      body,
      icon: existsSync(iconPath()) ? iconPath() : undefined,
    });
    n.on('click', showChat);
    n.show();
  }
}

function applyCue(value: Cue, source = 'debug') {
  const cue = validateCue(value, uiState.catalog);
  if (petReady) uiState.avatarError = '';
  if (cue.clear) uiState.avatarState.layers = {};
  for (const [name, on] of Object.entries(cue.layers || {})) {
    uiState.avatarState.layers[name] = on;
  }
  if (cue.clear || cue.layers) {
    ledger.setAvatarState(runtime.getBranchId(), uiState.avatarState);
  }
  if (petReady && petWin && !petWin.isDestroyed()) {
    petWin.webContents.send('avatar-cue', { cue, sentAt: Date.now(), source });
  }
  publishState();
}

function updatePetHit() {
  if (!petWin || petWin.isDestroyed()) return;
  const s = ledger.getSettings();
  const ignoring = !!s.clickThrough || (!petDragging && !petHit);
  if (ignoring !== petIgnoring) {
    petWin.setIgnoreMouseEvents(ignoring, { forward: true });
    petIgnoring = ignoring;
  }
}

function placePet(value: { x: number; y: number; width: number; height: number; scale: number }, persist = true) {
  if (!petWin || petWin.isDestroyed()) return;
  const bounds = { x: value.x, y: value.y, width: value.width, height: value.height };
  const old = petWin.getBounds();
  if (old.width === bounds.width && old.height === bounds.height) petWin.setPosition(bounds.x, bounds.y);
  else petWin.setBounds(bounds);

  let actual = petWin.getBounds();
  const display = screen.getDisplayMatching(actual);
  const clamped = constrainPet(actual, display.bounds);
  if (actual.x !== clamped.x || actual.y !== clamped.y) {
    petWin.setPosition(clamped.x, clamped.y);
    actual = petWin.getBounds();
  }

  const patch: Partial<EidolonSettings> = {
    petX: actual.x,
    petY: actual.y,
    petWidth: actual.width,
    petHeight: actual.height,
    petScale: value.scale,
    petMonitor: String(display.id),
    petDpi: Math.round(display.scaleFactor * 96),
  };
  if (persist) ledger.updateSettings(patch);
  updatePetHit();
  sendAll('avatar-settings', { scale: value.scale });
  publishState();
}

function resizePet(scale: number, anchor = { x: 0.5, y: 1 }) {
  const bounds = petWin.getBounds();
  const display = screen.getDisplayMatching(bounds);
  placePet(zoomPet(bounds, scale, display.bounds, anchor));
}

function petAction(action: string) {
  const s = ledger.getSettings();
  if (action === 'zoom-in') resizePet((s.petScale || 1) * 1.2);
  else if (action === 'zoom-out') resizePet((s.petScale || 1) / 1.2);
  else if (action === 'reset-size') resizePet(1);
  else if (action === 'recover') {
    const bounds = petWin.getBounds();
    const display = screen.getDisplayMatching(bounds);
    placePet(recoverPet(bounds, s.petScale || 1, display.workArea));
  }
}

function applyWindowSettings() {
  if (quitting) return;
  refreshTray();
  if (!petWin || petWin.isDestroyed()) return;
  const s = ledger.getSettings();
  petWin.setAlwaysOnTop(!!s.topmost, 'floating');
  const current = petWin.getBounds();
  const requested = {
    x: Math.round(s.petX ?? current.x),
    y: Math.round(s.petY ?? current.y),
    width: s.petWidth || current.width,
    height: s.petHeight || current.height,
  };
  const display = screen.getDisplayMatching(requested);
  placePet(restorePet(s, display.bounds), false);
  if (!testMode) petWin.showInactive();
}

async function loadPet(id: string, force = false) {
  if (activeAvatar === id && petReady && !force) return;
  try {
    uiState.modelFile = modelFile(root, dataDir, id);
    uiState.avatarError = '';
  } catch (e) {
    uiState.modelFile = '';
    uiState.avatarError = String(e instanceof Error ? e.message : e);
    publishState();
    return;
  }
  if (activeAvatar && activeAvatar !== id) {
    uiState.avatarState = { layers: {} };
    ledger.setAvatarState(runtime.getBranchId(), uiState.avatarState);
  }
  activeAvatar = id;
  petReady = false;
  refreshPortrait = force;
  await petWin.loadURL('eidolon-app://pet/?avatar=' + encodeURIComponent(id));
  refreshIcon();
}

function petMenu() {
  return Menu.buildFromTemplate([
    { label: '打开 Eidolon', click: showChat },
    { label: '打开内置浏览器', click: () => void worldBrowser.showWindow() },
    { label: '叫她现在醒来看看', click: () => void runtime.triggerWakeup('manual_wake', '从桌宠右键唤醒') },
    { type: 'separator' },
    { label: '放大', click: () => petAction('zoom-in') },
    { label: '缩小', click: () => petAction('zoom-out') },
    { label: '恢复默认大小', click: () => petAction('reset-size') },
    { label: '移回屏幕内', click: () => petAction('recover') },
  ]);
}

function refreshTray() {
  if (!tray) return;
  const s = ledger.getSettings();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开 Eidolon', click: showChat },
      { label: '打开内置世界浏览器', click: () => void worldBrowser.showWindow() },
      { label: '显示／隐藏 Live2D 桌宠', click: () => (petWin.isVisible() ? petWin.hide() : petWin.showInactive()) },
      { label: '移回屏幕内', click: () => petAction('recover') },
      {
        label: '鼠标穿透',
        type: 'checkbox',
        checked: !!s.clickThrough,
        click: (item) => {
          runtime.updateSettings({ clickThrough: item.checked });
          applyWindowSettings();
        },
      },
      {
        label: '置顶',
        type: 'checkbox',
        checked: !!s.topmost,
        click: (item) => {
          runtime.updateSettings({ topmost: item.checked });
          applyWindowSettings();
        },
      },
      { type: 'separator' },
      { label: '退出 Eidolon', click: () => void quit() },
    ]),
  );
}

runtime.on('state_changed', () => publishState());
runtime.on('transition', (record) => {
  sendAll('eidolon-transition', record);
  publishState();
});
runtime.on('chat_message', (msg) => {
  sendAll('eidolon-chat', msg);
  if (msg.role === 'assistant' && msg.proactive) {
    notifyDesktop(msg.text.slice(0, 80));
  }
  publishState();
});
runtime.on('avatar_cue', ({ cue, source }) => {
  try {
    applyCue(cue, source);
  } catch {
    // ignore invalid cue
  }
});
runtime.on('error', (err) => {
  uiState.error = String(err instanceof Error ? err.message : err);
  publishState();
});

const qqCoalescer = new QqChannelCoalescer({
  groupDelayMs: 4000,
  directDelayMs: 700,
  maxBatchSize: 6,
  resolveMeta: (item) => {
    const targetId = item.messageType === 'group' ? String(item.groupId ?? '') : item.userId;
    const { channelName, channelLabel } = qqClient.formatChannelLabel(
      item.messageType,
      targetId,
      item.messageType === 'group' ? item.groupName : item.senderName,
    );
    return { channelName, channelLabel, selfId: qqClient.getStatus().selfId };
  },
  onFlush: (batch) => {
    void (async () => {
      const s = ledger.getSettings();
      if (!s.qqEnabled || s.qqMode !== 'onebot' || !s.qqAutoWakeOnMessage || quitting) return;
      if (!qqClient.isChannelAllowed(batch.channelType, batch.targetId)) return;
      const lines = batch.items
        .map((m) => `${m.senderName}(${m.userId})${qqClient.isAdmin(m.userId) ? '[主人/管理员]' : ''}: ${m.text}`)
        .join('\n');
      const nonAdminText = batch.items
        .filter((m) => !qqClient.isAdmin(m.userId))
        .map((m) => m.text)
        .join('\n');
      const injectionSignals = nonAdminText ? detectPromptInjectionSignals(nonAdminText) : [];
      const adminIds = qqClient.getAdminIds();
      const hasAdminMessage = batch.items.some((m) => qqClient.isAdmin(m.userId));
      const fromAdminOnly = batch.items.length > 0 && batch.items.every((m) => qqClient.isAdmin(m.userId));
      const imageUrls = batch.items.flatMap((m) => m.imageUrls ?? []);
      const incomingImages = imageUrls.length > 0 ? await fetchQqImagesAsDataUrls(imageUrls, 2) : [];
      const summary = `[QQ 实时消息 · ${batch.channelLabel}${batch.mentionsSelf ? ' · 有人@你' : ''}]\n${lines}`;
      await runtime.injectExternalSignal(summary, {
        source: 'qq',
        channelKey: batch.channelKey,
        channelType: batch.channelType,
        targetId: batch.targetId,
        channelName: batch.channelName,
        channelLabel: batch.channelLabel,
        selfId: qqClient.getStatus().selfId,
        adminIds,
        hasAdminMessage,
        fromAdminOnly,
        mentionsSelf: batch.mentionsSelf,
        ...(injectionSignals.length > 0 ? { injectionSignals } : {}),
        ...(incomingImages.length > 0 ? { incomingImages } : {}),
        newMessages: batch.items.map((m) => ({
          senderName: m.senderName,
          userId: m.userId,
          isAdmin: qqClient.isAdmin(m.userId),
          text: m.text,
          time: new Date(m.timeMs).toLocaleTimeString('zh-CN'),
        })),
        channelTranscript: qqClient.getChannelTranscript(batch.channelKey, 16),
      });
    })();
  },
});

qqClient.on('status', () => publishState());
qqClient.on('message', (item) => {
  publishState();
  const s = ledger.getSettings();
  if (s.qqEnabled && s.qqMode === 'onebot' && s.qqAutoWakeOnMessage && !quitting) {
    // When wakeOnlyOnMention is enabled, ordinary group chatter is silently buffered for context
    // without waking the LLM; only @self mentions (or allowed private DMs) trigger immediate wakeup.
    if (item.messageType === 'group' && s.qqWakeOnlyOnMention && !qqClient.isMentioningSelf(item)) {
      return;
    }
    qqCoalescer.push(item);
  }
});

officialQqClient.on('status', () => publishState());
qqQrBind.on('state', () => publishState());
officialQqClient.on('message', (item) => {
  publishState();
  const s = ledger.getSettings();
  if (s.qqEnabled && s.qqMode === 'official' && s.qqAutoWakeOnMessage && !quitting) {
    const label =
      item.messageType === 'group'
        ? `QQ群(group_id=${item.groupId})`
        : item.messageType === 'channel'
          ? `QQ频道(group_id=${item.channelId})`
          : `QQ私聊(user_id=${item.userId})`;
    void runtime.injectExternalSignal(
      `[QQ 官方机器人消息] ${label} ${item.senderName}: ${item.text}`,
      { source: 'qq-official', ...item },
    );
  }
});

function allowSender(event: Electron.IpcMainInvokeEvent, host: 'app' | 'pet') {
  const win = host === 'app' ? chatWin : petWin;
  if (!win || win.isDestroyed() || event.sender.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('拒绝非主框架 IPC');
  }
  const url = new URL(event.senderFrame!.url);
  if (url.protocol !== 'eidolon-app:' || url.hostname !== host) {
    throw new Error('拒绝外部来源 IPC');
  }
}

ipcMain.handle('eidolon:invoke', async (event, command: string, args: any = {}) => {
  if (quitting) return;
  const isPet = event.sender === petWin?.webContents;
  allowSender(event, isPet ? 'pet' : 'app');

  if (command === 'avatar_descriptor' && isPet) {
    return {
      ...modelDescriptor(root, dataDir, activeAvatar),
      portraitCached: !refreshPortrait && uiState.iconAvatar === activeAvatar,
      test: testMode,
    };
  }
  if (command === 'avatar_ready' && isPet) {
    if (args.id !== activeAvatar) return;
    uiState.catalog = args.catalog;
    uiState.avatarError = '';
    petReady = true;
    runtime.setAvatarCatalog(uiState.catalog);
    uiState.avatarState = ledger.getAvatarState(runtime.getBranchId());
    sendAll('avatar-settings', { scale: ledger.getSettings().petScale || 1 });
    sendAll('avatar-state', { layers: uiState.avatarState.layers });
    if (!testMode && petWin && !petWin.isDestroyed()) petWin.showInactive();
    publishState();
    return;
  }
  if (command === 'avatar_portrait' && isPet) {
    if (args.id !== activeAvatar) return;
    const data = Buffer.from(args.png.split(',')[1], 'base64');
    if (data.length > 4 * 1024 * 1024) throw new Error('头像过大');
    mkdirSync(dirname(iconPath()), { recursive: true });
    writeFileSync(iconPath(), data);
    refreshIcon(true);
    publishState();
    return;
  }
  if (command === 'avatar_applied' && isPet) {
    uiState.lastAvatarEvent = { source: args.source, cue: args.cue };
    publishState();
    return;
  }
  if (command === 'avatar_error' && isPet) {
    if (args.recovering) petReady = false;
    uiState.avatarError = args.message;
    publishState();
    return;
  }
  if (command === 'pet_click' && isPet) {
    showChat();
    return;
  }
  if (command === 'pet_hit' && isPet) {
    petHit = !!args.hit;
    updatePetHit();
    return;
  }
  if (command === 'pet_drag' && isPet) {
    petDragging = !!args.active;
    updatePetHit();
    return;
  }
  if (command === 'pet_context_menu' && isPet) {
    if (!testMode) petMenu().popup({ window: petWin });
    return;
  }
  if (command === 'pet_move' && isPet) {
    if (!Number.isFinite(args.x) || !Number.isFinite(args.y)) return;
    const s = ledger.getSettings();
    const old = petWin.getBounds();
    const requested = { ...old, x: old.x + args.x, y: old.y + args.y };
    const display = screen.getDisplayMatching(requested);
    const size = petSize(s.petScale || 1, display.bounds);
    const dims = size.scale === (s.petScale || 1) ? { width: old.width, height: old.height } : size;
    placePet({ ...constrainPet({ ...requested, ...dims }, display.bounds), scale: size.scale });
    return;
  }
  if (command === 'pet_scale' && isPet) {
    if (!Number.isFinite(args.delta)) return;
    const s = ledger.getSettings();
    if (Number.isFinite(args.screenX) && Number.isFinite(args.screenY)) {
      const bounds = petWin.getBounds();
      const display = screen.getDisplayMatching(bounds);
      placePet(
        wheelZoom.next(bounds, s.petScale || 1, args.delta, display.bounds, { x: args.screenX, y: args.screenY }, performance.now()),
      );
      return;
    }
    resizePet((s.petScale || 1) * Math.exp(-args.delta * 0.001));
    return;
  }
  if (isPet) throw new Error('桌宠窗口无权访问此操作');

  if (command === 'get_state') return buildAppState();
  if (command === 'clear_error') {
    uiState.error = '';
    publishState();
    return;
  }
  if (command === 'send_message') {
    uiState.error = '';
    return runtime.sendUserMessage(String(args.text || ''));
  }
  if (command === 'inject_signal') {
    uiState.error = '';
    return runtime.injectExternalSignal(String(args.text || ''));
  }
  if (command === 'wake_now') {
    uiState.error = '';
    return runtime.triggerWakeup(args.kind || 'manual_wake', String(args.reason || '用户手动触发认知跃迁'));
  }
  if (command === 'consolidate_now') {
    uiState.error = '';
    return runtime.triggerWakeup('consolidation_tick', '手动触发睡眠记忆整合');
  }
  if (command === 'abort_cycle') {
    runtime.abortCurrentCycle();
    return;
  }
  if (command === 'open_world_browser') {
    await worldBrowser.showWindow(typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined);
    publishState();
    return;
  }
  if (command === 'hide_world_browser') {
    worldBrowser.hideWindow();
    publishState();
    return;
  }
  if (command === 'open_sandbox_folder') {
    const dir = resolveSandboxRoot();
    if (!testMode) await shell.openPath(dir);
    return dir;
  }
  if (command === 'import_sandbox_file') {
    if (testMode) return { canceled: true };
    const picked = await dialog.showOpenDialog(chatWin, {
      title: '选择要放入她书架的本地文档 / PDF / 图片',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '文档与书籍', extensions: ['pdf', 'txt', 'md', 'epub', 'docx', 'csv', 'json'] },
        { name: '图片与表情包', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (picked.canceled || !picked.filePaths.length) return { canceled: true, imported: [] };
    const booksDir = join(resolveSandboxRoot(), 'books');
    mkdirSync(booksDir, { recursive: true });
    const imported: Array<{ rel: string; bytes: number }> = [];
    for (const src of picked.filePaths) {
      const st = statSync(src);
      if (st.size > 150 * 1024 * 1024) continue;
      const fname = basename(src);
      const dest = join(booksDir, fname);
      copyFileSync(src, dest);
      imported.push({ rel: `books/${fname}`, bytes: st.size });
    }
    return { canceled: false, imported };
  }
  if (command === 'open_data_dir') {
    if (!testMode) await shell.openPath(dataDir);
    return dataDir;
  }
  if (command === 'backup_export') {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
    const backupsDir = join(dataDir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    let targetPath = join(backupsDir, `eidolon-backup-${stamp}.eidolon.gz`);
    if (args.choosePath && !testMode) {
      const picked = await dialog.showSaveDialog(chatWin, {
        title: '导出 Eidolon 记忆与日记备份包',
        defaultPath: targetPath,
        filters: [{ name: 'Eidolon 备份包', extensions: ['gz'] }],
      });
      if (picked.canceled || !picked.filePath) return { canceled: true };
      targetPath = picked.filePath;
    }
    const manifest = exportEidolonBackup({
      sourceDbPath: join(dataDir, 'eidolon.sqlite3'),
      sandboxRoot: resolveSandboxRoot(),
      outputFilePath: targetPath,
      stripSecrets: args.stripSecrets !== false,
    });
    return { canceled: false, filePath: targetPath, manifest };
  }
  if (command === 'backup_import') {
    if (testMode) return { canceled: true };
    const picked = await dialog.showOpenDialog(chatWin, {
      title: '选择 Eidolon 备份包 (.eidolon.gz) 恢复 / 迁移',
      defaultPath: join(dataDir, 'backups'),
      properties: ['openFile'],
      filters: [{ name: 'Eidolon 备份包', extensions: ['gz'] }],
    });
    if (picked.canceled || !picked.filePaths[0]) return { canceled: true };
    const sourceFile = picked.filePaths[0];
    const dbPath = join(dataDir, 'eidolon.sqlite3');
    const sandboxDir = resolveSandboxRoot();
    runtime.stop();
    qqCoalescer.clear();
  qqClient.disconnect();
    officialQqClient.disconnect();
    ledger.close();
    const res = restoreEidolonBackup({
      backupFilePath: sourceFile,
      targetDbPath: dbPath,
      sandboxRoot: sandboxDir,
      preserveCurrentSecrets: true,
    });
    app.relaunch();
    app.exit(0);
    return { canceled: false, ...res };
  }
  if (command === 'open_env_file') {
    const file = ensureEnvTemplate(dataDir);
    if (!testMode) await shell.openPath(file);
    return file;
  }
  if (command === 'reload_env_file') {
    loadEidolonEnv(dataDir, { override: true });
    publishState();
    return listDetectedEnvKeys();
  }
  if (command === 'test_llm_connection') {
    loadEidolonEnv(dataDir, { override: true });
    const s = ledger.getSettings();
    const spec: ModelSpec = {
      provider: (args.provider || s.provider) as ModelSpec['provider'],
      model: String(args.model ?? s.model),
      baseUrl: String(args.baseUrl ?? s.baseUrl),
      apiKey: String(args.apiKey ?? s.apiKey),
      temperature: s.temperature,
      maxTokens: 64,
    };
    return testModelConnection(spec);
  }
  if (command === 'launch_qq_bridge') {
    const exe = join(dataDir, 'qq-bridge', 'LuckyLillia', 'LuckyLillia.exe');
    if (!existsSync(exe)) {
      throw new Error('未找到本地 QQ 桥接程序（LuckyLillia.exe）');
    }
    if (!testMode) await shell.openPath(exe);
    return exe;
  }
  if (command === 'detect_public_ip') {
    try {
      const res = await fetch('http://myip.ipip.net', { signal: AbortSignal.timeout(6000) });
      const text = await res.text();
      const match = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(text);
      if (match?.[1]) return { ip: match[1], raw: text.trim() };
    } catch {
      // fallback below
    }
    const res2 = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(6000) });
    const data = (await res2.json()) as { ip?: string };
    return { ip: data.ip || '', raw: data.ip || '' };
  }
  if (command === 'start_qq_qr_bind') {
    return qqQrBind.start(async ({ appId, appSecret }) => {
      runtime.updateSettings({
        qqEnabled: true,
        qqMode: 'official',
        qqBotAppId: appId,
        qqBotAppSecret: appSecret,
      });
      syncOrgans();
      publishState();
    });
  }
  if (command === 'cancel_qq_qr_bind') {
    return qqQrBind.cancel();
  }
  if (command === 'switch_branch') {
    const snap = runtime.switchBranch(String(args.branchId));
    uiState.avatarState = ledger.getAvatarState(snap.activeBranchId);
    sendAll('avatar-state', { layers: uiState.avatarState.layers });
    publishState();
    return buildAppState();
  }
  if (command === 'fork_branch') {
    const created = runtime.forkActiveBranch(String(args.name || ''), {
      upToTick: typeof args.upToTick === 'number' ? args.upToTick : undefined,
      asInjectedClone: args.asInjectedClone === true,
    });
    if (args.switchTo !== false) runtime.switchBranch(created.id);
    publishState();
    return { branch: created, state: buildAppState() };
  }
  if (command === 'create_branch') {
    const created = ledger.createBranch(String(args.name || '新认知轨迹'), 'causal');
    runtime.switchBranch(created.id);
    publishState();
    return { branch: created, state: buildAppState() };
  }
  if (command === 'update_settings') {
    const prevAvatar = ledger.getSettings().avatar;
    const next = runtime.updateSettings(args.patch || {});
    syncOrgans();
    const isGeom = geometryKeys.some((k) => Object.hasOwn(args.patch || {}, k));
    if (isGeom || Object.hasOwn(args.patch || {}, 'topmost') || Object.hasOwn(args.patch || {}, 'clickThrough')) {
      applyWindowSettings();
    }
    if (prevAvatar !== next.avatar) {
      await loadPet(next.avatar);
    }
    publishState();
    return buildAppState();
  }
  if (command === 'memory_action') {
    const branchId = runtime.getBranchId();
    if (args.action === 'add') {
      ledger.addMemory(branchId, { tier: args.tier || 'semantic', text: String(args.text || ''), salience: 0.85 }, 0, 'causal', true);
    } else if (args.action === 'edit') {
      ledger.editMemory(branchId, String(args.id), String(args.text || ''));
    } else if (args.action === 'delete') {
      ledger.deleteMemory(branchId, String(args.id));
    }
    publishState();
    return buildAppState();
  }
  if (command === 'goal_action') {
    const branchId = runtime.getBranchId();
    const headTick = ledger.listTransitions(branchId, 1).at(-1)?.tickSeq ?? 0;
    const s = ledger.getSettings();
    ledger.applyGoalUpdates(branchId, [args.update], headTick, s.unrestrictedAutonomy ? 0 : s.maxActiveGoals);
    publishState();
    return buildAppState();
  }
  if (command === 'diary_add_note') {
    const branchId = runtime.getBranchId();
    ledger.addDiaryUserNote(branchId, String(args.diaryId || ''), String(args.text || ''));
    publishState();
    return buildAppState();
  }
  if (command === 'diary_delete') {
    const branchId = runtime.getBranchId();
    ledger.deleteDiaryEntry(branchId, String(args.diaryId || ''));
    publishState();
    return buildAppState();
  }
  if (command === 'wish_update') {
    const branchId = runtime.getBranchId();
    const status = args.status === 'fulfilled' || args.status === 'archived' ? args.status : 'open';
    ledger.updateWishStatus(branchId, String(args.wishId || ''), status, String(args.fulfilledNote || ''));
    publishState();
    return buildAppState();
  }
  if (command === 'bookmark_delete') {
    const branchId = runtime.getBranchId();
    ledger.deleteBookmark(branchId, String(args.bookmarkId || ''));
    publishState();
    return buildAppState();
  }
  if (command === 'rollback_persona') {
    const branchId = runtime.getBranchId();
    const headTick = ledger.listTransitions(branchId, 1).at(-1)?.tickSeq ?? 0;
    ledger.rollbackPersonaRevision(branchId, String(args.revisionId || ''), headTick);
    runtime.invalidateCacheSession();
    publishState();
    return buildAppState();
  }
  if (command === 'avatar_cue') {
    applyCue(args.cue, 'debug');
    return;
  }
  if (command === 'avatar_pick') {
    const avatars = readAvatarRegistry(root).avatars;
    if (!avatars[args.id]) throw new Error('未知角色');
    const result = await dialog.showOpenDialog(chatWin, {
      title: '选择 ' + avatars[args.id].name + ' 的 model3.json',
      properties: ['openFile'],
      filters: [{ name: 'Live2D 模型', extensions: ['json'] }],
    });
    return result.canceled ? null : result.filePaths[0];
  }
  if (command === 'avatar_location') {
    uiState.modelPaths = setModelLocation(dataDir, args.id, args.path, readAvatarRegistry(root).avatars);
    if (args.id === ledger.getSettings().avatar) {
      await loadPet(args.id, true);
    }
    publishState();
    return uiState.modelPaths;
  }
  if (command === 'run_experiment') {
    if (args.kind === 'benchmark') return runFourGroupBenchmark({ durationHours: 72 });
    if (args.kind === 'identity') return runIdentityProbeExperiment();
    throw new Error('未知实验类型');
  }
  if (command === 'window_action') {
    if (args.action === 'minimize') chatWin.minimize();
    else if (args.action === 'maximize') chatWin.isMaximized() ? chatWin.unmaximize() : chatWin.maximize();
    else if (args.action === 'close') chatWin.close();
    else if (args.action === 'exit') void quit();
    return;
  }
  throw new Error('未知指令：' + command);
});

function staticResponse(file: string) {
  const ext = file.split('.').pop();
  const types: Record<string, string> = {
    html: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    json: 'application/json; charset=utf-8',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    ico: 'image/x-icon',
    svg: 'image/svg+xml',
    webp: 'image/webp',
    wasm: 'application/wasm',
  };
  return new Response(readFileSync(file), {
    headers: { 'Content-Type': types[ext ?? ''] || 'application/octet-stream', 'Cache-Control': 'no-store' },
  });
}

async function handleProtocol(request: Request) {
  try {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);
    if (url.hostname === 'app') {
      if (path === '/' || path === '/index.html') return staticResponse(join(built, 'app/index.html'));
      if (path === '/app.js') return staticResponse(join(built, 'app/app.js'));
      if (path === '/styles.css') return staticResponse(join(built, 'app/styles.css'));
      if (path === '/portrait.png') {
        return staticResponse(existsSync(iconPath()) ? iconPath() : join(root, 'assets/icon.png'));
      }
      if (path.startsWith('/album/')) {
        const fileName = path.slice('/album/'.length);
        return staticResponse(confinedFile(resolveAlbumDir(), fileName));
      }
    }
    if (url.hostname === 'pet') {
      if (path === '/' || path === '/index.html') return staticResponse(join(built, 'pet/index.html'));
      if (path === '/pet.js') return staticResponse(join(built, 'pet/pet.js'));
      if (path === '/core.js') return staticResponse(join(root, 'vendor/cubism-web-core/live2dcubismcore.min.js'));
      if (path.startsWith('/shaders/')) {
        return staticResponse(confinedFile(join(root, 'vendor/cubism-web-framework/Shaders/WebGL'), path.slice('/shaders/'.length)));
      }
      if (path.startsWith('/model/')) {
        const match = /^\/model\/([^/]+)\/(.*)$/.exec(path);
        if (!match || match[1] !== activeAvatar) return new Response(null, { status: 403 });
        return staticResponse(confinedFile(dirname(modelFile(root, dataDir, activeAvatar)), match[2]));
      }
    }
    return new Response(null, { status: 404 });
  } catch (err) {
    console.error('[Eidolon resource]', err);
    return new Response('资源不可用', { status: 404 });
  }
}

async function quit() {
  if (stopping) return stopping;
  quitting = true;
  petReady = false;
  clearInterval(gazeTimer);
  gazeTimer = undefined;
  globalShortcut.unregisterAll();
  qqCoalescer.clear();
  qqClient.disconnect();
  officialQqClient.disconnect();
  qqQrBind.cancel();
  worldBrowser?.destroy();
  runtime.stop();
  stopping = (async () => {
    for (const w of BrowserWindow.getAllWindows()) w.destroy();
    tray?.destroy();
    ledger.close();
    app.exit(0);
  })();
  return stopping;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showChat);
  app.on('before-quit', (e) => {
    if (!quitting) {
      e.preventDefault();
      void quit();
    }
  });
  app.on('window-all-closed', () => {});

  void app.whenReady().then(async () => {
    protocol.handle('eidolon-app', handleProtocol);
    worldBrowser = new ElectronWorldBrowser({ testMode, onStateChange: () => publishState() });
    syncOrgans();

    const preload = join(built, 'electron/preload.cjs');
    const icon = join(root, 'assets/icon.ico');
    const webPreferences: Electron.WebPreferences = {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      offscreen: testMode,
    };

    chatWin = new BrowserWindow({
      width: 960,
      height: 780,
      minWidth: 680,
      minHeight: 600,
      show: !testMode,
      frame: false,
      backgroundColor: '#f1f5f9',
      icon,
      webPreferences,
    });
    petWin = new BrowserWindow({
      width: 400,
      height: 600,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      thickFrame: false,
      hasShadow: false,
      resizable: false,
      skipTaskbar: true,
      focusable: false,
      webPreferences,
    });

    for (const w of [chatWin, petWin]) {
      w.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:/.test(url) && !testMode) void shell.openExternal(url);
        return { action: 'deny' };
      });
      w.webContents.on('will-navigate', (event, url) => {
        const target = new URL(url);
        if (target.protocol !== 'eidolon-app:' || !['app', 'pet'].includes(target.hostname)) {
          event.preventDefault();
        }
      });
      w.webContents.session.setPermissionRequestHandler((_c, _p, cb) => cb(false));
    }

    chatWin.on('close', (e) => {
      if (!quitting) {
        e.preventDefault();
        chatWin.hide();
      }
    });

    if (!testMode) {
      tray = new Tray(icon);
      tray.setToolTip('Eidolon');
      tray.on('click', showChat);
      refreshTray();
      globalShortcut.register('CommandOrControl+Alt+E', showChat);
      globalShortcut.register('CommandOrControl+Alt+Shift+E', () => {
        const cur = ledger.getSettings().clickThrough;
        runtime.updateSettings({ clickThrough: !cur });
        applyWindowSettings();
      });
    }

    gazeTimer = setInterval(() => {
      if (!quitting && petReady && !petWin.isDestroyed() && !petWin.webContents.isDestroyed() && !testMode) {
        const pt = screen.getCursorScreenPoint();
        const b = petWin.getBounds();
        petWin.webContents.send('avatar-gaze', {
          x: Math.max(-1, Math.min(1, (pt.x - b.x - b.width / 2) / (b.width / 2))),
          y: Math.max(-1, Math.min(1, -(pt.y - b.y - b.height / 2) / (b.height / 2))),
          visible: petWin.isVisible(),
          clientX: pt.x - b.x,
          clientY: pt.y - b.y,
          inside: pt.x >= b.x && pt.x < b.x + b.width && pt.y >= b.y && pt.y < b.y + b.height,
        });
      }
    }, 33);
    gazeTimer.unref();

    runtime.start();
    applyWindowSettings();
    await chatWin.loadURL('eidolon-app://app/');
    if (!testMode && !chatWin.isDestroyed()) {
      chatWin.show();
      chatWin.focus();
    }
    void loadPet(ledger.getSettings().avatar || 'deepseek');

    if (testMode) {
      console.log('[Eidolon smoke] App window, organs & runtime ready');
      setTimeout(() => void quit(), 1500);
    }
  });
}
