# Eidolon

> *An image of a subject, where one cannot yet tell whether a subject exists behind the image.*
>
> $$S_{t+1} = F_\theta(S_t, E_t), \qquad S_0 \to S_1 \to S_2 \to \cdots$$

**Eidolon** 是一个从零重写后端、保留 Electron + Live2D Cubism Web 桌面具身层的 **持续自驱认知运行时（Persistent Self-Directed Cognitive Runtime）** 与 **主体性实验平台**。

它不是又一个“发一句回一句、没有 tool call 就退出”的 ReAct 聊天壳，而是把 **跨越模型更换与休眠周期、持续演化的认知状态轨迹 $S_0 \to S_1 \to \cdots$** 作为第一公民。

---

## 核心哲学与工程特性

1. **Pattern-Centric 因果轨迹账本（`src/core/ledger.ts`）**
   - 基于 Node 24 原生 `node:sqlite`，每一步状态转移 $S_t \to S_{t+1}$ 都记录 SHA-256 `parentHash → stateHash` 不可变哈希链、逻辑事件序号 `tickSeq` vs 真实物理墙钟 `wallClockMs`、底层模型指纹 $\theta$（`provider/model`）以及来源标记 `origin: causal | injected`。
   - **一键换脑（Brain Swap）**：随时在 `Mock / DeepSeek / OpenAI / Anthropic / Gemini / Custom OpenAI-Compatible` 之间热切换 $\theta$，延续同一条认知轨迹。
   - **一键分叉（Fork）与 Agent A vs B 记忆注入实验**：将 $S_t$ 分叉成两条独立分支，或克隆为「全部历史标记为 `injected`、但对模型投影字节级一致」的 Agent B 副本。

2. **无拘束自主探索、主动世界器官与合法沉默（`src/core/runtime.ts` + `src/organs/`）**
   - 默认开启 **自由成长模式（`unrestrictedAutonomy: true`、`maxToolStepsPerTick: 0` 无步数上限）**：不对她的好奇心步数、发言频率或目标数量施加人为硬锁，只在界面保留随手可点的「暂停本轮探索」。
   - **内置持久化世界浏览器（`persist:eidolon-world`）**：复用 Electron Chromium，保留你在 B 站 / X / GitHub / 知乎 / 微博等平台的真实登录态，模型可通过 `browser_open / browser_snapshot / browser_click / browser_type / browser_scroll / browser_back` 自主看世界。
   - **专属沙盒房间（`EIDOLON_HOME/sandbox/`）**：通过 `sandbox_list / sandbox_read / sandbox_write / sandbox_delete / sandbox_exec` 自由写日记、记笔记、运行 Python/Node 实验并获取真实终端输出反馈。
   - **QQ 实时感知通道（原生 OneBot v11 客户端）**：零依赖兼容 NapCatQQ / Lagrange.Core / LLOneBot，通过 `qq_read_recent / qq_get_group_history / qq_list_contacts / qq_send_message` 主动感知和互动。
   - 同样保留 **4 种受控实验模式**（`A · reactive`、`B · heartbeat`、`C · self_scheduling`、`D · self_directed`）供对照实验使用。

3. **Live2D 桌面具身与 Soft UI 观测站（`src/electron/` + `src/renderer/`）**
   - 移植自 PekoPet 的 Cubism SDK for Web 5-r.5 透明桌宠窗口（拖拽、鼠标锚点滚轮缩放、75% 越界约束、穿透、视线追踪与 `[[eidolon:{...}]]` / `[[peko:{...}]]` 流式表情控制）。
   - 自动兼容读取兄弟仓库 `../PekoPet/models` 与本机自定义 `.model3.json` 路径，零拷贝开箱加载大肥鱼等角色。
   - 极简 React Soft UI 观测站：对话、认知轨迹账本、分支分叉与内置实验面板、记忆与目标、运行时热切与 Live2D 调试。

4. **内置可复现对照实验套件（`src/experiments/`）**
   - `npm run exp:benchmark`：确定性虚拟时钟 72 小时四组对照实验（A/B/C/D），输出沉默率、主动发言数、Token 消耗与思维新颖度（检测回音室塌缩）。
   - `npm run exp:identity`：运行 **Agent A（真实因果）vs Agent B（虚构注入）** 与 **换脑 $\theta_1 \to \theta_2$** 哲学探针实验。

---

## 快速开始

需要 **Node.js 24+**（内置 `node:sqlite`，零 C++ 原生编译依赖）。

```powershell
npm install
npm run typecheck
npm test
npm run exp:benchmark
npm run exp:identity
npm run dev
```

数据默认保存在 `%USERPROFILE%\.eidolon\eidolon.sqlite3`（可通过环境变量 `EIDOLON_HOME` 指定）。
默认内置本地离线 `mock` 认知模型，开箱即可体验完整自主唤醒、分叉、注入和 Live2D 联动；在「运行时」面板配置 DeepSeek / OpenAI / Claude / Gemini 或本地 Ollama 的 API Key 即可一键热切换真实大脑。
