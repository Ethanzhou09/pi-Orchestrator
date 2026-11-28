# Pi Orchestrator 双模型编排设计

**设计基线**　Pi Coding Agent 1.6.1。本文记录整体设计。可安装的最小版本、已支持的配置与操作见[使用说明](../../README.md)，实际验证结果见[验证记录与交付计划](verification.md)。

用户在 Pi 里选一次模型组合，之后照常输入任务。规划者先判断用当前对话能否完整作答。可以时，在这次调用中直接交付正文。需要操作时，规划者制定验收条件，执行者负责查找、编辑、运行测试和返工，最后由规划者检查证据。用户只收到一条有正文的最终回复。

## 1. 用户怎样选模型

1. 在 Pi 终端运行 `/orchestrator`，左列 **Orchestrator Model** 选择规划与验收模型，右列 **Executor Model** 选择执行模型。左右键切换焦点，上下键选择模型，直接输入关键词可在当前列模糊筛选，Tab 调整当前列可选的思考级别，Ctrl+X 一键互换两列。Enter 保存两列，Esc 在存在筛选词时先清空筛选、否则取消。`/orchestrator swap` 与 `/orchestrator config` 支持直接互换角色和调整返工/超时参数。RPC 客户端继续使用 Pi 的标准选择对话框。
2. 在 Pi 原生 `/model` 中选择 `orchestrator` 即可进入组合，首次选择时也可以直接完成两个角色的配置。进入组合后，Pi 状态栏持续展示当前启用的角色与思考级别，普通输入自动走编排流程，无需为每个任务加命令。
3. 输入任务后，工作流视图通过阶段进度条实时显示分析请求、指派步骤、提交验收和实际发生的返工。执行时显示当前工具，长时间运行时显示耗时。展开工具行可以按节点查看完整交接消息、模型、操作耗时、逐项验收矩阵与分角色用量。`/orchestrator status` 可查看两个模型各自的调用次数、Token 与估算费用。

角色选择器在已配置模型范围时使用 `ctx.scopedModels`，否则使用 `ctx.modelRegistry.getAvailable()`。候选限当前可用的实体对话模型，排除虚拟模型和扩展自己的本地适配器。保存时检查模型存在、凭证配置和推理档位，首次实际请求再处理登录过期或服务端不支持工具等错误。界面明确展示将接收任务上下文的两个供应商。[Pi 模型选择与注册表](https://docs.pi.dev/latest/extensions#ctxmodelregistry--ctxmodel--ctxthinkinglevel--ctxscopedmodels)

个人默认组合保存到 Pi agent 配置目录下的 `orchestrator.json`。下例的模型 ID 由选择器填入。远端认证复用 Pi。配置保存模型引用、推理级别、返工次数和超时时间（`0` 表示不限时）。切换组合在下一项任务生效，当前任务使用启动时的快照。

```json
{
  "version": 1,
  "planner":  { "provider": "<规划供应商>", "id": "<强模型>", "thinkingLevel": "high" },
  "executor": { "provider": "<执行供应商>", "id": "<快模型>", "thinkingLevel": "low" },
  "maxRepairRounds": 3,
  "deadlineSeconds": 0
}
```

## 2. 接入 Pi 的位置

**采用一个虚拟模型入口、一个本地流适配器和一个编排工具。** 虚拟模型负责接入原生选择器；本地适配器控制什么可以成为公开正文；编排工具持有 Pi 提供的工具执行上下文。只有用户选定的两个实体模型产生推理调用。

| 组件 | 调用路径与职责 |
| --- | --- |
| 模型入口 | 扩展用 `pi.registerVirtualModel` 注册菜单显示名和模型 ID 都为 `orchestrator` 的入口。普通任务请求路由至隐藏的本地适配器。宿主共享窗口按两角色容量较小者设置，各阶段分别使用其实体模型的容量。压缩摘要等 `reason === "direct"` 请求单独路由至配置的执行模型，不创建编排任务。 |
| 本地流适配器 | 首次请求生成一个只有 `toolCall` 的 assistant 消息，调用 `orchestrate_run({runId})`。收到该次调用对应的终态工具结果后，按 Pi 流协议发出最终文本并结束。两步都在本地完成。工具报错、结果不匹配或任务已取消时进入对应错误分支。 |
| 编排工具 | 用 `pi.registerTool` 注册 `orchestrate_run`，设 `exposure: "model-only"` 以防嵌套调用自己。仅在启用组合时激活。其 `execute(..., ctx)` 负责驱动状态机，通过 `ctx.modelRegistry.streamSimple` 调用实体模型，通过 `ctx.executeTool` 执行当前角色获准使用的工具。 |
| 交互与会话 | 编排工具通过 `onUpdate` 报告已提交的交接消息和实际工具活动，`renderResult` 把它们显示为可展开的阶段列表。完成记录保存这些节点和操作，最终 assistant 消息承载答复正文。 |

首次请求的上下文也通过这条链路交接。当本地流适配器（`src/provider.ts`）收到普通用户请求时，调用 `captureTaskSnapshot`（`src/task-input.ts`）从 `context.messages` 提取公开对话。发生转向时，快照还保留中断摘要、操作目标和最近一次中断的 Shell 命令。适配器为快照分配 `runId = randomUUID()` 暂存到 `pending`，然后发出只带 `{ runId }` 的 `orchestrate_run` 工具调用（且使 `toolCallId === runId`）。工具执行时校验模型状态、`toolCallId === runId` 与分支用户条目（`pi.appendEntry`），随后读取并消费该快照。这样多会话可以并存，工具参数和界面上也不会重复出现整段用户输入。

Pi 官方的 Jev 路由例子已经能在首次成功编辑后从强模型切换到快模型。单纯依赖这个路由，执行模型可以输出文字并自行结束，且没有强制验收边界。Pi 的 `message_update` 会实时发布文本；等到 `turn_end` 再替换消息，之前的文字已经抵达客户端。这是将公开回复的出口放在本地适配器里的原因。[Pi 虚拟模型与路由示例](https://docs.pi.dev/latest/virtual-models) · [Pi 消息事件](https://docs.pi.dev/latest/json) · [自定义 provider 的流协议](https://docs.pi.dev/latest/custom-provider)

```mermaid
sequenceDiagram
    actor U as 用户
    participant P as Pi 主会话
    participant O as 编排工具
    participant A as 规划与验收模型
    participant E as 执行模型
    participant T as Pi 已启用工具
    U->>P: 提交一次任务
    P->>O: 本地适配器发起工具调用
    O->>A: 用户目标、相关上下文、约束
    alt 问答、只读分析或澄清
    opt 需要查阅源码
        A->>O: 请求只读工具
        O->>T: 读取相关源码
        T-->>O: 工具结果
        O-->>A: 内容和证据 ID
    end
    A-->>O: answer_directly 提交最终正文
    else 需要执行
    A-->>O: 计划与验收条件
    O->>E: 工作包
    loop 查找、修改、验证
        E-->>O: 请求工具
        O->>T: 通过宿主执行
        T-->>O: 实际结果
        O->>E: 返回本次工具结果
    end
    E-->>O: 提交工作报告
    O->>A: 计划、变更与验证证据
    A-->>O: 通过并给出正文，或指出缺口
    opt 需要返工且还有返工机会
        O->>E: 仅下发未满足的条件
        E-->>O: 补充实现与证据
        O->>A: 重新验收
        A-->>O: 裁决及正文
    end
    end
    O-->>P: 终态结果
    P-->>U: 同一会话内的一条最终正文
```

**“同一条回复”的验收口径**是一次用户提交、一个 Pi 会话、一条带公开正文的 assistant 回复。Pi 底层还会有一条发起工具调用的 assistant 消息和一个工具结果。JSON/RPC 消费方可从 `tool_execution_update.partialResult.details` 读取当前阶段、交接消息和工具记录。规划者提交直接答复或委派任务结束后，主会话展示正文。

## 3. 两个模型交接什么

编排器持有状态并校验每次转换。模型使用带 schema 的内部操作提交计划、报告与裁决。普通文本不会触发写入、切换阶段或批准交付。格式纠错有单独的阶段上限（连续 2 次、累计 6 次）；工具执行失败不计入格式纠错。

| 阶段 | 输入、工具和退出条件 |
| --- | --- |
| 规划 | 规划者可根据对话作答、提出澄清，或按需查看源码并解释架构。通过 `answer_directly` 提交正文。成功使用只读工具后，宿主要求引用成功的只读证据 ID；若全部只读探测均失败（如目标文件不存在），允许携带失败证据 ID 或空数组直接说明缺口并请求澄清。需要修改、运行命令、独立验证或用户明确要求委派时，通过 `submit_plan` 进入执行。 |
| 执行 | 执行者收到编号步骤、验收条件（`C1, C2, ...`）、命令绑定和规划证据，按需调用宿主工具。编排器用 JSON 回送工具结果和证据 ID。执行者通过 `submit_work` 提交报告后，控制权回到规划者。 |
| 验收 | 规划者收到批准计划、执行报告、变更摘要和按当前修订优先保留的证据。绑定命令须逐条引用同一条件下、当前修订的成功 Shell 记录；宿主核对完整命令参数与结构化退出码，不为验收自动执行命令。带反引号的界面标签仍按定性条件处理。通过 `finish_review` 返回 `accept`、`revise` 或 `blocked`。 |
| 返工与结束 | `revise` 将未通过的条件发回执行者。用完返工次数后仍未通过验收，或任务达到设定的超时时间（默认不限时）时，返回未完成的原因。取消与 `steer` 转向分别作为独立终态处理。 |

内部交接工具的字段由 `src/contracts.ts` 定义，运行时证据记录的字段由 `src/evidence-checks.ts` 定义。

| 对象 | 字段 |
| --- | --- |
| `answer_directly` | `answer`、`evidence?[]`（引用的只读证据 ID）。 |
| `submit_plan` | `kind`（`"work"` \| `"answer"`）、`steps[]`、`criteria[]`（编号 `C1, C2, ...`）、可选的 `requiredCommands[{criterion, tool, command}]`（Shell 及完整命令参数）。 |
| `submit_work` | `summary`（包含实际变更、引用证据 ID 与未完成项的简明报告）。 |
| `finish_review` | `verdict`（`"accept"` \| `"revise"` \| `"blocked"`）、`checks[{criterion, evidence[]}]`、`message`（验收通过时作为最终正文交付）。 |
| `Evidence`（运行时内部） | `id`、`tool`、`target`、`detail`、`args`、`result`、`error`、`revision`、`mutated`，以及可选的 `interrupted` 和成功 Shell 命令的精确参数摘要 `commandDigest`。 |

例如，用户要求“修复分页在相同时间戳下偶发漏项”。规划者约定用相同时间戳、不同 ID 的记录跨两页验证无遗漏，并保留原有排序。执行者更改游标条件，只提交了普通翻页测试的通过记录。即使测试退出码为零，规划者仍应对「相同时间戳跨页」退回返工。第二轮执行者补上边界用例，规划者核对排序、游标条件和最新测试结果后，最终回复才可以说这个问题已修复。

## 4. 上下文、权限与成本

- **上下文交接。** 从 Pi 准备好的本轮上下文提取用户原文、有效项目指令、有关历史摘要和附件；为每个角色单独构造系统提示和工具声明。图片能力校验仅针对本轮最新用户消息与当次工具返回图片；历史轮次中的图片在发往纯文本模型前会自动降级为文本占位标记，以免阻断后续无关的纯文本任务。阶段内按交换组追加工具调用及结果，窗口压力下实际释放被裁剪的载荷，只保留预算内上下文和必要的证据/重查线索。验收阶段按修订版本及验收条件关键词对证据和索引做预算内裁剪。
- **工作区与证据。** 各阶段使用主会话的工作目录。对任意非只读工具（含 `write`、`edit`、`bash` 及其他自定义/MCP 工作工具）在执行前后采集工作区指纹（Git 仓结合 `HEAD`、`git status` 与受影响文件摘要，非 Git 仓通过受限目录遍历与文件内容摘要）；检测到变更、写入成功或副作用无法判定时递增 `revision`，使先前证据失效；修改后必须存在新的非变更检查才允许通过验收。
- **工具权限。** 角色工具集取 `ctx.tools` 与角色允许列表的交集，实际执行前再检查。规划和验收默认使用可用的 `read/grep/find/ls`，执行者可用宿主已开放的编辑和命令工具；读补丁或跑测试需要命令时，走宿主授权路径。可组合调用其他工具的入口也受同一角色限制。嵌套调用沿用 Pi 的校验、`tool_call` 拦截和 `tool_result` 处理，拒绝或 `outcome.isError` 记为证据。[Pi 工具可见性与嵌套调用](https://docs.pi.dev/latest/extensions#calling-other-tools)
- **模型用量。** 每次实体模型响应记下角色、供应商、模型、输入/输出、缓存读写、耗时及可用的估算费用。将各次 `Usage` 汇总一次，挂在外层编排工具结果的 `usage` 上；本地适配器自身记零。分角色明细由扩展展示。缺计价信息时显示「费用未知」，仍统计可用的 token 数。[Pi 自定义工具用量](https://docs.pi.dev/latest/extensions#custom-tools)
- **阶段结束条件。** 各阶段按需调用模型，直到模型提交答复、计划、报告或验收结论。连续两批只重复读取仍有任意一份完整副本可见的结果时，要求提交；所有副本均已裁剪的内容可重读。连续两批出现相同错误且无新证据或可确认的工作区变化时提示换方法，第三批仍重复则要求提交或报告阻塞。默认允许 3 次返工；任务超时默认关闭（`deadlineSeconds: 0` 表示不限时），也可设为 1–3600 秒。

## 5. 中断、重试与会话恢复

| 情况 | 处理约定 |
| --- | --- |
| 凭证失效、模型不可用 | 开始执行前校验两个模型。返回出错角色、模型和可操作的原因。实际调用出现鉴权错误时同样停止，用户可修改组合后重试。 |
| 流中断、429、格式错误 | 检查 provider 错误终态并处理抛出的异常。只执行已完整接收并校验的工具参数。 |
| Esc 或超时 | 将同一取消信号传给模型请求和 `ctx.executeTool`，停止发起后续动作，清除状态行。保留已经落盘的改动与最后已知结果；取消之后到达的模型裁决不得发布为成功。 |
| 用户中途纠正需求 | 收到 Pi 的 `steer` 时停止分配新操作。已下发但未结算的潜在写操作在运行时账本标记「结果未知」。完整路径或 URL 独立于短显示标签交接给下一轮，提醒先核对，不自动重放。`followUp` 按 Pi 队列作为下一项任务处理。 |
| 进程退出、切分支、重试外层请求 | 当前分支用 `pi.appendEntry` 记录外层任务启动。已有终态结果时可重放最终输出；没有终态时拒绝盲目重做。步骤账本不是可跨进程恢复的检查点，重新开始前需核对工作区。 |

外层工具调用和最终结果用 `runId + toolCallId` 配对。路由重试复用当前任务；压缩用的直接请求或旧分支的完成结果都不能触发新写入。`--no-session` 模式使用内存状态，进程退出后无法恢复。[Pi 分支状态与路由原因](https://docs.pi.dev/latest/virtual-models#keep-routing-state)

对外层适配器而言，`answered` 表示规划者直接作答或提问澄清，`accepted` 表示委派的工作已通过验收，`partial` 描述未完成的工作。三者都通过已配对的工具结果交付一次正文。工具异常映射为 Pi 的错误终态，Esc 映射为取消终态。底层流只发送一次终止事件；检查点记录最终内容及关联的消息条目，恢复时据此判断是否已经交付。

## 6. 代码模块边界

| 模块 | 职责 |
| --- | --- |
| `src/extension.ts`、`src/commands.ts`、`src/profile.ts` | 注册模型、CLI 标志与工具；`/orchestrator` 命令解析、补全与交互选择；纯读写配置校验与原子持久化；处理会话切换、模型切换、转向与状态栏。 |
| `src/picker.ts`、`src/workflow.ts`、`src/workflow-state.ts`、`src/criteria.ts`、`src/format.ts` | 双列模糊搜索选择器（含思考级别与互换）；纯净阶段状态推导、轻量验收匹配与响应式阶段进度条、嵌套操作日志、验收矩阵与用量/费用渲染。 |
| `src/provider.ts`、`src/task-input.ts` | 适配器校验工具调用与结果的配对，并发布最终答复。快照提取逻辑负责公开对话和中断记录。 |
| `src/run.ts` | 编排整场任务，交接计划和报告，处理验收返工、取消和最终结果。 |
| `src/stage-config.ts`、`src/stage-runner.ts`、`src/stage-loop-guard.ts` | 配置每个阶段的模型和可用工具，驱动单阶段的模型与工具调用，识别连续重复的工具结果。验收阶段必须携带已批准的计划。 |
| `src/host-tools.ts`、`src/evidence.ts`、`src/workspace.ts` | 识别工具及其目标，在执行前后核对文件或工作区，记录结果和证据修订版本。 |
| `src/contracts.ts`、`src/evidence-checks.ts` | 定义阶段交接契约，依据当前修订和命令执行记录校验提交的证据引用。 |
| `src/model-call.ts`、`src/retry.ts` | 调用实体模型，处理临时错误重试，统计每次尝试的耗时和用量。 |
| `src/context.ts` | 分角色 Token 估算、溢出缩容重打包、早期工具输出压缩与历史证据索引保留。 |

第一条可用链路是「选两个模型 → 完成一个真实修改 → 强模型依据证据验收 → 原会话交付」。验收场景与成本对照方法见[验证记录与交付计划](verification.md)。
