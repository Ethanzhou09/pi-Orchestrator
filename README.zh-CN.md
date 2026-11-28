<div align="center">

<img src="docs/assets/hero-banner.png" alt="Pi Orchestrator — 双模型规划与执行编排" width="100%" />

# Pi Orchestrator

**为 [Pi Coding Agent](https://docs.pi.dev) 打造的 AGY 风格双模型编排扩展 —— 强模型规划与验收，快模型动手执行，主会话只交付一条干净的最终回复。**

[![Pi Coding Agent](https://img.shields.io/badge/Pi_Coding_Agent-1.6.1%2B-6366F1?style=flat-square)](https://docs.pi.dev)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-10B981?style=flat-square)](LICENSE)

[English](README.md) · **简体中文**

</div>

---

## 项目简介

**Pi Orchestrator** 通过一个原生可选的虚拟模型入口（`orchestrator`），为 Pi Coding Agent 引入类似 AGY Orchestrator 的 **「规划 → 执行 → 独立验收」** 双模型协同架构。

你可以用推理模型负责规划和验收、用速度更快的编码模型负责执行，也可以给两个角色选择同一款模型。

1. **规划与验收者（`Orchestrator Model`）** —— 负责分析请求：简单问答与只读源码分析直接作答；需要改动或验证时制定具体步骤与可核验的验收条件（`C1, C2, ...`）。
2. **执行者（`Executor Model`）** —— 只接收批准后的计划、约束与相关证据，调用宿主工具修改文件、运行命令或测试，并提交工作报告。
3. **基于证据的独立验收** —— 规划者核对与最新文件修订版本（`rev`）绑定的真实工具证据（`E1, E2, ...`），全部条件满足后才批准交付（`accept`），否则精准退回返工（`revise`）或报告阻塞（`blocked`）。

所有内部规划草稿、中间工具对话与返工过程都隔离在工作流卡片内，用户所在的主会话最终**只收到一条干净的公开答复**。

---

## 核心特性

- **双路径智能路由**：纯问答与只读代码分析通过 `answer_directly` 当场完成（执行者 0 次调用）；涉及文件修改、命令执行或独立验证的任务自动进入 `submit_plan` → 执行者 → `finish_review` 闭环。
- **在同一会话中追问代码。** 规划者读过 `paginate.ts` 后，你可以接着问「列表为空时会怎样？」规划者会先核对文件版本。如果文件没变，且上次的读取结果仍完整保留在上下文中，就可以直接复用。文件有改动时要重新读取。要确认当前目录有哪些文件或哪些位置匹配搜索条件，也要重新列目录或搜索。[文件版本检查实测](docs/orchestrator/verification.md#规划者的文件版本检查)
- **证据链与修订版本校验**：宿主工具调用记录证据 ID（`E1..En`）与工作区修订版本（`rev`）。检测到变更、明确写入成功，或已下发操作的副作用无法判定时，推进修订版本。每个工作验收条件（`C1..Cn`）必须引用当前修订的成功证据。
- **必跑命令验收**：计划可将精确的 `bash` 或 `powershell` 命令绑定到验收条件。每条绑定都必须在当前修订上成功执行，并在对应条件下引用宿主记录。退出状态来自宿主元数据，不靠 stdout 或执行者报告判断；`Save changes` 一类带反引号的界面标签不会被当成必跑命令。
- **分角色上下文与提示词缓存。** Pi 显示两个模型中较小的上下文窗口。每个阶段按所用模型的窗口和输出上限计算预算，分别维护工具调用记录。在同一 Pi 会话中，规划与验收共用规划模型的 `sessionId`。执行者有独立的 ID，即使两个角色选择同一款模型也一样。上下文空间不足时会保留证据摘要，并尽量复用提示词前缀。
- **精细打磨的终端 TUI 体验**：
  - **中英文双语界面**：默认使用英文（`locale: "en"`），支持随时通过 `/orchestrator config lang en|zh|auto`、环境变量 `PI_ORCHESTRATOR_LANG` 或在双列选择器内按 `Ctrl+L` 实时切换中英文与系统自动检测。
  - **双列模糊搜索选择器**（`/orchestrator`）：左右列独立输入模糊筛选（任一列存在零匹配筛选词时阻止按 `Enter` 误保存）、实时展示共享窗口预警、`Tab` 切换思考级别、能力/价格信息条、`Ctrl+X` 一键互换角色、`Ctrl+L` 实时切换语言，支持鼠标点击与滚轮。
  - **响应式工作流视图**（`workflow.ts`）：实时阶段进度条（`规划 ── 执行 ── 验收`）、模型响应阶段实时反馈（`等待响应` → `正在生成` 及耗时计时）、当前工具与上下文预算、折叠摘要以及 `Ctrl+O` 展开后的完整时间线、验收条件矩阵与分角色 Token、费用和**输入缓存命中率**（`cacheRead / (input + cacheRead + cacheWrite)`）明细。
  - **持久化底栏状态**：启用组合后，在 Pi 状态栏持续展示当前规划与执行模型及思考级别。
- **高可靠容错机制**：
  - **有界并发只读执行**：同一批互不依赖的内置只读工具调用（`read` / `grep` / `find` / `ls`）自动按上限 4 并发执行，并按原调用顺序提交证据。
  - 遇到厂商上下文溢出错误时最多分两级自动缩容重打包。
  - **中断后核对**：已下发的潜在写操作被 `steer` 中断时，只记一条「结果未知」记录。工具有明确路径或 URL 时，下一轮规划收到完整目标，而不是截短的界面标签；不会自动重放操作。
  - **无进展保护**：只要发给模型的上下文中还有任意一份完整副本，相同重读就计为无进展。多个批次在没有新证据或可确认的工作区变化时返回相同工具错误，会先提示更换方法，持续重复则要求提交或报告阻塞。不增加总调用上限或任务时限。
  - **崩溃恢复保护**：通过 `pi.appendEntry` 记录分支检查点，防止中断后盲目重放有副作用的操作。
- **自定义与 MCP 工具兼容**：执行阶段开放宿主启用的全部工作工具；规划与验收阶段除内置只读工具外，自动放行带有 `readOnlyHint: true` 注解的自定义/MCP 只读工具。

---

## 交互式 TUI 展示

### 双列模型组合选择器

在 Pi 中输入 `/orchestrator`（或首次在 `/model` 中选择 `orchestrator`），即可打开双列配置界面：

<div align="center">
<img src="docs/assets/tui-picker.svg" alt="Pi Orchestrator 双列模型选择器" width="92%" />
</div>

| 快捷键 / 操作 | 功能说明 |
| --- | --- |
| `←` / `→` | 在 **Orchestrator Model**（左列，规划/验收）与 **Executor Model**（右列，执行）间切换焦点 |
| 直接输入字符 | 对当前焦点列进行实时模糊筛选（`Backspace` 退格，`Ctrl+U` 清空） |
| `↑` / `↓` / `PageUp` / `PageDown` | 在当前列上下选择模型（同时支持鼠标点击与滚轮） |
| `Tab` | 循环切换当前选中模型的思考级别（`off` / `minimal` / `low` / `medium` / `high` 等） |
| `Ctrl+X` | 一键互换左右两列的模型及思考级别（自动校验兼容性） |
| `Ctrl+L` | 在选择器内实时切换界面语言（中文 ↔ English） |
| `Enter` | 保存配置至 `orchestrator.json` 并立即启用 `orchestrator`（任一列存在零匹配筛选词时阻止保存并提示先清空） |
| `Esc` | 若当前列存在筛选词则先清空筛选；否则放弃修改并关闭弹窗 |

### 实时工作流与展开审计视图

折叠视图显示最近三个阶段、当前工具或模型状态，以及长时间等待的耗时。按 `Ctrl+O`（默认展开快捷键）可查看完整时间线、工具耗时、逐项验收结果和分角色用量。

<div align="center">
<img src="docs/assets/tui-workflow.svg" alt="Pi Orchestrator 工作流视图" width="92%" />
</div>

---

## 快速开始

### 1. 安装扩展

运行环境需要 **Pi Coding Agent `1.6.1+`** 和 **Node.js `22+`**。用以下命令从 GitHub 安装扩展。

```sh
pi install git:github.com/Ethanzhou09/pi-Orchestrator
```

> 如需本地开发调试，可在克隆后的仓库根目录运行 `pi install "$PWD"`。

如果 Pi 已在运行，输入 `/reload` 重新加载扩展即可。

#### 更新扩展

```sh
# 更新全部已安装的 Pi 扩展
pi update --extensions

# 或单独更新 Pi Orchestrator
pi update --extension git:github.com/Ethanzhou09/pi-Orchestrator
```

升级后，已保存的设置继续生效。如需采用当前默认值（最多返工 3 轮，任务不限时），运行 `/orchestrator config repair 3 timeout 0`。

### 2. 配置组合并开始使用

1. 打开 Pi，输入 `/model orchestrator` 或 `/orchestrator`。
2. 在左列选择 **Orchestrator Model**（如 `anthropic/claude-opus-4-6` 或 `deepseek/deepseek-v4-pro`），右列选择 **Executor Model**（如 `deepseek/deepseek-flash`），按 `Enter` 保存启用。
3. 像平常一样直接提问或下达任务，例如：「修复 `paginate.ts` 在空列表时的边界问题，补一个回归测试并运行」。

### 斜杠命令一览

| 命令 | 说明 |
| --- | --- |
| `/orchestrator` | 打开双列模糊选择器（TUI）或分步选择对话框（RPC） |
| `/orchestrator <规划模型> <执行模型>` | 命令行快速指定两个 `provider/model`（例：`/orchestrator deepseek/deepseek-v4-pro deepseek/deepseek-flash`） |
| `/orchestrator status` | 查看启用状态、角色模型、思考级别、共享窗口容量、返工/超时设置及最近任务的分角色 Token、费用与输入缓存命中率明细 |
| `/orchestrator swap` | 快速互换当前的规划与执行模型 |
| `/orchestrator config` | 交互式修改 `locale`（`auto`/`zh`/`en`）、`maxRepairRounds`（`0–5`）和 `deadlineSeconds`（`0` 表示不限时，`1–3600`） |
| `/orchestrator config repair <n> timeout <s> lang <l>` | 行内直接更新最大返工次数、超时秒数（`0` 关闭时限）或界面语言 |

> 所有子命令（`status`、`swap`、`config`）及可用 `provider/model` 均支持斜杠命令参数自动补全。

### 无头模式与 CLI 参数

保存组合后，可以直接通过 `--model orchestrator` 以非交互模式运行：

```sh
pi --model orchestrator -p "检查当前目录下的示例并总结结果"
```

也可通过 CLI 标志在单次运行中临时覆盖已保存的模型组合：

```sh
pi --model orchestrator \
  --orchestrator-planner anthropic/claude-opus-4-6 \
  --orchestrator-executor deepseek/deepseek-flash \
  -p "修复 src/parser.ts 中的解析问题并运行 npm test 验证"
```

> 若使用 `--tools` 指定严格的工具白名单，请确保包含 `orchestrate_run` 以及任务所需的宿主工具（如 `--tools orchestrate_run,read,edit,write,bash`）。

### 配置文件（`orchestrator.json`）

模型组合与运行时参数以 `0600` 权限原子写入 Pi 配置目录下的 `orchestrator.json`（通常为 `~/.pi/agent/orchestrator.json`）：

```json
{
  "version": 1,
  "planner": {
    "provider": "anthropic",
    "id": "claude-opus-4-6",
    "thinkingLevel": "high"
  },
  "executor": {
    "provider": "deepseek",
    "id": "deepseek-flash",
    "thinkingLevel": "low"
  },
  "maxRepairRounds": 3,
  "deadlineSeconds": 0,
  "locale": "en"
}
```

| 字段 | 取值范围 / 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `planner` / `executor` | `{ provider, id, thinkingLevel }` | — | 实体模型引用与推理级别（复用 Pi 已有凭证） |
| `maxRepairRounds` | 整数 `0–5` | `3` | 验收返回 `revise` 后的最大返工轮次 |
| `deadlineSeconds` | 整数 `0` 或 `1–3600` | `0` | 单次编排任务的超时时间（秒）。`0` 表示不限时，探索性长任务会一直运行到完成、手动取消或转向 |
| `locale` | `"en" \| "zh" \| "auto"` | `"en"` | 界面显示语言（`"auto"` 跟随系统环境；也可用 `PI_ORCHESTRATOR_LANG=zh\|en` 单次覆盖） |

扩展读写版本为 `1` 的配置，遇到其他版本会保留原文件。读写旧版 v1 配置时会清理遗留的 `maxModelCalls` 字段。

#### 验收返工与模型请求重试

| 触发条件 | `main` 的默认行为 | 设置位置 |
| --- | --- | --- |
| 验收返回 `revise` | 执行者针对未通过的条件返工并重新提交。最多返工 3 轮，加上首次验收，共最多验收 4 次。 | `orchestrator.json` 中的 `maxRepairRounds` |
| 模型请求遇到临时错误，如 HTTP 429 | 对该次请求最多重试 2 次，连同首次请求共最多尝试 3 次。 | Pi 的 `settings.json` 中的 `retry.provider.maxRetries`。将 `retry.enabled` 设为 `false` 可关闭这类重试。 |

工作流会显示重试前的等待时间。如果服务端指定的 `Retry-After` 超过配置的 `retry.provider.maxRetryDelayMs` 上限，本次请求会报错结束。

---

## 架构设计

<div align="center">
<img src="docs/assets/architecture.svg" alt="Pi Orchestrator 系统架构图" width="96%" />
</div>

### 执行与验收时序

```mermaid
sequenceDiagram
    actor U as 用户
    participant P as Pi 主会话 (orchestrator)
    participant A as 本地流适配器 (provider.ts)
    participant O as orchestrate_run (run.ts)
    participant PL as 规划与验收模型
    participant EX as 执行模型
    participant T as Pi 宿主工具

    U->>P: 提交任务
    P->>A: 路由普通任务请求
    A->>O: 发出 toolCall orchestrate_run({ runId })
    O->>PL: 按规划模型预算准备上下文与只读工具

    alt 纯问答或只读代码分析
        opt 需要查阅源码
            PL->>O: read / grep / find / ls / readOnlyHint
            O->>T: ctx.executeTool()
            T-->>O: 返回结果与证据 ID (E1..En)
            O-->>PL: JSON 封装 { evidenceId, isError, output }
        end
        PL-->>O: answer_directly(answer, evidence?)
    else 需要修改工作区或执行验证
        PL-->>O: submit_plan(kind, steps, criteria C1..Cn)
        loop 直至通过验收、阻塞或耗尽返工次数
            O->>EX: 批准的步骤、C1..Cn 与规划阶段证据
            loop 查找、修改与测试
                EX->>O: 工具调用 (edit, write, bash, MCP...)
                O->>T: ctx.executeTool()（递增文件修订版本号 rev）
                T-->>O: 执行结果 + E_k
                O-->>EX: JSON 封装
            end
            EX-->>O: submit_work(summary)
            O->>PL: 计划、改动文件、当前修订有效证据 E_k
            opt 验收者核对最终状态
                PL->>O: read / grep / readOnlyHint
                O->>T: ctx.executeTool()
                T-->>O: 最新证据
            end
            PL-->>O: finish_review(verdict, checks, message)
        end
    end

    O-->>A: 终态结果 (answered | accepted | partial | steered)
    A-->>P: 仅在本地流式发出一条公开 assistant 正文
    P-->>U: 交付最终回复
```

### 核心设计要点

1. **单条公开回复边界**：Pi 的 `message_update` 会实时向客户端推送正文。为避免内部规划草稿或未经核验的执行声明提前泄露，`extension.ts` 将普通请求路由到本地流适配器（`provider.ts`），先发出 `orchestrate_run` 工具调用，待编排进入终态后再由适配器将唯一最终正文流式交付给主会话。（而 `reason === "direct"` 的内部压缩摘要请求则直连执行模型，不启动编排。）
2. **结构化内部契约（`contracts.ts`）**：内部阶段的普通文本输出不会改变状态或结束阶段，模型必须调用经 TypeBox 校验的控制工具（`answer_directly`、`submit_plan`、`submit_work`、`finish_review`）。
3. **证据与修订版本账本（`evidence.ts`、`workspace.ts`、`evidence-checks.ts`）**：`edit` / `write` 使用目标文件快照，Shell 和其他可能修改工作区的工具使用可取消的 Git 或目录指纹。副作用无法判定时使旧证据失效。`checkReview()` 要求每个工作条件有当前修订的证据，改动后至少有一次非变更检查，绑定命令还须在对应条件下引用匹配的成功 Shell 记录。
4. **分角色上下文预算与缓存友好打包（`context.ts`、`stage-runner.ts`）**：`StageContextState` 增量追加配对的交换组和预算估算，直接替换或移除不再保留的原始载荷。`prepareRoleRequest()` 保留最新交换，并尽量复用稳定前缀。`intactEvidenceIds` 只包含实际发给模型且未缩减的证据。

### 模块职责

| 模块 | 职责 |
| --- | --- |
| [`src/extension.ts`](src/extension.ts) | 注册虚拟模型 `orchestrator`、本地适配器、CLI 标志、转向/关闭钩子、状态栏及 `orchestrate_run` 工具 |
| [`src/commands.ts`](src/commands.ts) | `/orchestrator` 斜杠命令解析、子命令路由（`status`、`swap`、`config`）、自动补全及角色选择流程 |
| [`src/provider.ts`](src/provider.ts) | 本地流适配器，将每次编排工具调用与对应的结果配对 |
| [`src/task-input.ts`](src/task-input.ts) | 提取公开对话快照，并保留被中断操作的原始目标或命令 |
| [`src/run.ts`](src/run.ts) | 任务生命周期、阶段交接、验收返工、规划者跨轮上下文与最终结果 |
| [`src/stage-config.ts`](src/stage-config.ts) | 选择阶段所用模型、工具权限和提示词，校验规划者提交的答复或计划 |
| [`src/stage-runner.ts`](src/stage-runner.ts) | 单个阶段内的模型与工具调用、私有对话记录和完成条件校验 |
| [`src/stage-loop-guard.ts`](src/stage-loop-guard.ts) | 识别连续批次中的重复读取、重复命令分页查询和相同工具错误 |
| [`src/model-call.ts`](src/model-call.ts) | 模型请求、流式响应状态、重试等待与每次调用的用量和耗时 |
| [`src/workflow-state.ts`](src/workflow-state.ts) | 纯净工作流状态类型、`Usage` 与输入缓存命中率汇总（`summarizeInputCacheHit` / `summarizeTotalsCacheHit`）、`SteerAbortError` 与确定性阶段进度条状态解析 |
| [`src/criteria.ts`](src/criteria.ts) | 轻量级验收条件匹配（`findCriterionCheck`）、关键词提取与“通过态/证据引用”分离解析 |
| [`src/host-tools.ts`](src/host-tools.ts) | 识别内置和带只读标注的工具，提取操作目标和显示标签 |
| [`src/evidence.ts`](src/evidence.ts) | 执行宿主工具、并发读取、记录结果并维护工作区修订版本 |
| [`src/evidence-checks.ts`](src/evidence-checks.ts) | 校验直接答复和验收引用的证据，包括必跑命令的成功记录 |
| [`src/retry.ts`](src/retry.ts) | 临时流错误/异常判定与有界退避重试器（`callModelWithRetry`） |
| [`src/workspace.ts`](src/workspace.ts) | 支持取消信号的 Git 根目录工作区指纹（含大仓库熔断与非 Git 受限目录兜底）及目标文件快照，用于检测任意工具对工作区的变更 |
| [`src/context.ts`](src/context.ts) | 分角色 Token 估算、前缀稳定的 `StageContextState`、高水位分批压缩、`intactEvidenceIds` 追踪与溢出缩容重打包 |
| [`src/contracts.ts`](src/contracts.ts) | `answer_directly`、`submit_plan`、`submit_work`、`finish_review` 的 TypeBox 参数契约 |
| [`src/profile.ts`](src/profile.ts) | 纯函数式候选模型解析（无语言环境副作用）、角色互换与校验、配置版本校验、原子化写入 `orchestrator.json` 及运行参数更新 |
| [`src/picker.ts`](src/picker.ts) | 交互式双列 TUI 选择器（支持独立模糊搜索、零匹配保存拦截、思考级别切换、能力价格展示、`Ctrl+X` 互换、`Ctrl+L` 语言切换及鼠标操作） |
| [`src/workflow.ts`](src/workflow.ts) | 响应式 TUI 渲染器（`workflowCallView` 与 `workflowView`），支持 O(1) 折叠计数、模型响应实时状态、嵌套工具日志、验收矩阵与分角色用量/费用/缓存命中率明细 |
| [`src/i18n.ts`](src/i18n.ts) | 系统语言自动识别与中英文双语界面文案目录 |
| [`src/format.ts`](src/format.ts) | Token 数量、美元费用、耗时、短模型名与文本截断的统一工具 |

---

## 测试与文档

在仓库根目录安装本地测试依赖后运行测试（`test/unit.test.mjs`、`test/long-run.test.mjs` 和 `test/orchestrator.test.mjs`）。集成测试使用离线脚本模型、隔离配置目录、真实 Pi CLI 和 Expect 伪终端：

```sh
npm install
npm test
```

测试矩阵覆盖：
- 长任务回归：重复失败与正常探索、文件写入后转向、原始上下文有界保留及淘汰证据的重读、精确命令验收
- 单元测试（`test/unit.test.mjs`）：阶段状态流转、验收条件匹配与修订版本校验、`EvidenceLedger` 写入/抛异常/熔断态变更判定、有界并发只读批处理、大段重复读取折叠、支持取消的 Git 根目录与非 Git 指纹、临时错误重试、格式化辅助及输入缓存命中率计算
- 直接问答（`direct`、`direct-image`）、只读源码/架构分析（`architecture`、`project-analysis`）、缺失文件澄清与读/搜循环收敛（`missing-file-clarify`、`read-loop`、`grep-loop`）
- 完整 规划 → 执行 → 验收 闭环（`success`、`en-success`）、返工修复（`repair`）、Shell 副作用变更（`shell-mutation`）、大量证据/超长验收正文（`many-evidence-review`、`long-review`）、历史图片轮次（`historical-image`）、宿主拒绝工具（`denied`、`en-denied`）及 `--mode print` 输出
- 临时 `429` 重试恢复（`transient-retry`）、规划阶段报错（`plan-error`）、非连续格式纠错（`non-consecutive-corrections`）、分角色上下文裁剪与溢出提示（`windows`、`oversize`）、旧版 `maxModelCalls` 迁移（`legacy-call-limit`）、配置无副作用读取、`StageContextState` 前缀稳定性与展开/折叠态缓存命中率 UI 渲染
- 真实终端 PTY 双列选择、模糊筛选、`Esc` 清空筛选、零匹配禁止 `Enter` 保存、`Ctrl+X` 互换角色、`Ctrl+L` 实时语言切换与实时工作流展开（`interactive.exp`、`interactive-picker.exp`、`interactive-picker-empty.exp`、`interactive-en.exp`）
- RPC 模型选择、`/orchestrator swap`、`/orchestrator config`、`/orchestrator status`、执行中 `steer` 转向与热重载升级

更多设计细节与实测记录可查阅：
- [双模型编排设计文档 (`docs/orchestrator/design.md`)](docs/orchestrator/design.md)
- [验证记录与交付计划 (`docs/orchestrator/verification.md`)](docs/orchestrator/verification.md)

---

## 开源协议

[MIT](LICENSE)
