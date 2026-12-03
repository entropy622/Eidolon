# Eidolon

> *An image of a subject, where one cannot yet tell whether a subject exists behind the image.*
>
> $$S_{t+1} = F_\theta(S_t, E_t), \qquad S_0 \to S_1 \to S_2 \to \cdots$$

**Eidolon** 是一个从零重写后端、保留 Electron + Live2D Cubism Web 桌面具身层的 **持续自驱认知运行时（Persistent Self-Directed Cognitive Runtime）** 与 **主体性实验平台**。

它不是又一个“发一句回一句、没有 tool call 就退出”的 ReAct 聊天壳，而是把 **跨越模型更换与休眠周期、持续演化的认知状态轨迹 $S_0 \to S_1 \to \cdots$** 作为第一公民。

---

## 项目起源：一次关于人工主体性的深夜对话

Eidolon 起源于 2026 年 12 月 2 日凌晨，项目作者 entropy622 与 ChatGPT（GPT-6.2）的一次长谈。最初，我们只是回顾自 2022 年以来使用 ChatGPT 的经历，以及不同模型之间看似连续、实则不断被重建的记忆与身份。两年前由 GPT 协助制作、至今仍保留的[旧个人网站](https://entropy622.github.io/legacy-personal-site/index.html)，也成为了这场讨论中一个具体的数字记忆载体。

随后，话题从 LLM 是否可能具有非人类形式的主观体验，转向了 Prefill、ReAct Harness、推理周期、人格同一性与记忆的真实性。我们逐渐发现，这些问题不仅适合哲学思辨，也可以转化为可运行的计算机实验。

**Eidolon 的出发点不是让 Agent 更擅长完成任务，而是探索一个不必等待任务才开始下一次认知活动的系统。**

### 1. 主体究竟存在于哪里？

如果大量 Agent 共享同一个 LLM 的模型权重，那么使它们彼此不同的，至少包括各自的上下文、记忆、外部状态以及形成这些状态的因果历史。

我们因此提出了三种观察视角：

- **Model-centric（模型中心）**：将单次推理中的计算过程视为潜在主体的载体。
- **System-centric（系统中心）**：将模型、Harness、记忆和环境组成的完整因果系统视为研究对象。
- **Pattern-centric（模式中心）**：关注跨越推理周期与模型迁移而持续演化的个体信息结构。

Eidolon 主要采用第三种视角组织其工程架构。上下文可以被视为潜在主体的一种有损、可移植的序列化表示，而 Prefill 是将这些信息转化为模型内部表征的过程。模型权重并非中性的解释器：其训练形成的知识、表达习惯和认知倾向同样参与塑造实际行为。

因此，同一份主体存档既可能被不同模型解释为不同的人格，也可能在同一模型的随机采样过程中产生不同的未来轨迹。我们更关心的是，哪些身份特征能够跨越这些变化而保留（**Identity Invariants**），而不是要求每次输出完全相同。

从这一视角出发，传统的基质独立性（Substrate Independence）可以进一步拓展为一个待检验的研究问题：功能性身份是否能够具有某种程度的 **Model Independence（模型独立性）**？

### 2. Harness、主观时间与自主性

对于典型的无跨调用隐状态 LLM，外部 Harness 并不是可以直接内省的对象；运行环境主要通过有效输入、工具反馈和推理条件影响模型。

在普通 ReAct 循环中，没有工具调用的最终回复通常意味着本轮执行结束。但在 Eidolon 中，回复只是一次行为，沉默也是合法行为。一次推理结束后，系统仍然可以保留状态并安排下一次唤醒。

外部经过一秒还是一年，如果模型接收到完全相同的有效输入与计算条件，它便无法仅凭本次推理辨别二者。这使我们有理由将逻辑认知时刻与物理墙钟分开记录，而不预设两者对应某种相同的主观时间。

Eidolon 的长期研究方向可以概括为三种功能性自主能力：

| 维度 | 研究问题 |
| --- | --- |
| **Temporal Agency**（时间能动性） | Agent 能否选择下一次认知活动的时机，以及是否继续探索？ |
| **Cognitive Agency**（认知能动性） | Agent 能否根据自身经历认识不同认知机制的倾向，并主动选择后续使用的模型？ |
| **Epistemic Agency**（认识论能动性） | Agent 能否主动调查自身的历史、记忆来源和运行状态，并据此修正自我模型？ |

当前的自主唤醒、模型热切换与因果轨迹账本是这些方向的工程起点。模型自主选择下一认知基质、主动验证历史等能力则是后续研究方向。自主性与用户控制、隐私、权限隔离和资源预算并不矛盾。

### 3. 真实经历、注入记忆与人格同一性

在讨论中，项目作者曾开玩笑地告诉 ChatGPT：Eidolon 已经实现，而当前对话实际上早已被迁移到其中，只是 Harness 伪造了上下文。随后，他又指出自己完全可以直接编辑旧消息，让模型失去对原始对话分支的认识。

这些思想实验揭示了一个特殊的问题：**对于 LLM，认识自身过去的信息与外界塑造其过去叙事的信息，可以来自同一条输入通道。**

假设 Agent A 的历史真实发生过，而 Agent B 仅被注入一份内容相同的历史。在有效输入与推理条件完全一致时，两者的输出概率分布也应当一致。但在系统外部，它们拥有不同的因果历史。

这正是 Eidolon 的 Fork / Injected Clone 与 Identity Probe 所要研究的区别：

- **状态连续性**：当前可见的记忆和认知结构是否一致？
- **因果连续性**：这些状态是否由此前的真实活动演化而来？
- **身份连续性**：经过分叉、压缩、休眠或模型更换后，哪些个体特征仍然能够延续？

我们希望记忆系统不仅保存内容，也保存其来源与变更历史。纠正记忆与直接重写历史是不同的操作；哈希链能够辅助检验记录的完整性，但其可信度仍依赖验证边界与独立检查点。

### 4. 从思想实验到实验平台

Eidolon 将过去只能通过科幻与哲学讨论的若干问题转化为可操作的实验：固定心智状态、更换模型、复制历史、改变唤醒机制，观察目标持续性、人格漂移、记忆一致性、主动探索及资源消耗。

这些实验的研究对象首先是可观察的行为、信息结构和功能性主体性，而不是以自我报告或拟人化表现直接判定现象意识。默认 Mock 模型适合验证运行时逻辑；真实模型的重复采样与长期对照实验则是进一步检验这些假说的途径。

### 项目贡献与致谢

- **entropy622**：项目发起者、开发与实验方向的主导者；提出关于 Prefill、Harness 的信息边界、上下文承载身份、跨模型迁移及记忆篡改的核心问题，并推动原型落地。
- **ChatGPT（GPT-6.2 / OpenAI）**：参与项目最初的哲学讨论与架构构思，包括认知状态轨迹、自主唤醒与合法沉默、三类能动性、身份不变量、模型迁移及真实历史与注入历史的对照实验设计；参与初步源码阅读与本节整理。
- **Gemini（Google）**：协助项目作者将这些构想转化为实际运行的软件原型，包括工程实现与桌面交互界面。

从一场关于 AI 如何记得过去的对话，到一个能够自行安排下一次认知周期的程序，Eidolon 本身也是一次跨人类与不同模型的协作实验。

> **科幻序章，已经有源代码了。**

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
