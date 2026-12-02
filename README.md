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

2. **合法沉默、自主唤醒与代谢边界（`src/core/runtime.ts`）**
   - `speak` 只是众多 Action 之一，**沉默（`silent`）** 是一等合法动作；`consolidate` 执行周期性睡眠记忆整合（3 层记忆 + 遗忘墓碑 + 有界活跃目标槽）。
   - 支持 **4 种运行/实验模式** 实时切换：
     - `A · reactive`：仅被动应答用户消息
     - `B · heartbeat`：固定周期心跳唤醒
     - `C · self_scheduling`：模型自主决定 `nextWakeupSeconds` 与沉默，受每日 Token 代谢预算与退避约束
     - `D · self_directed`：完整 Eidolon（自主唤醒 + 沉默 + 有界活跃目标 + 睡眠记忆整合 + 勿扰/时段边界）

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
