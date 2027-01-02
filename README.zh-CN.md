<div align="center">

<img src="docs/assets/hero-banner.png" alt="Pi Orchestrator — 双模型规划与执行编排" width="100%" />

# Pi Orchestrator

**在 [Pi Coding Agent](https://docs.pi.dev) 里用主模型直接处理任务，需要时并行委派或独立复核。结果核对后，在主会话里流式交付。**

[![Pi Coding Agent](https://img.shields.io/badge/Pi_Coding_Agent-1.6.1%2B-6366F1?style=flat-square)](https://docs.pi.dev)
[![Node.js](https://img.shields.io/badge/Node.js-22.19%2B-339933?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-10B981?style=flat-square)](LICENSE)

[English](README.md) · **简体中文**

[快速开始](#快速开始) · [审查改动](#审查文件改动) · [常用命令](#斜杠命令一览) · [性能实测](docs/orchestrator/verification.md)

</div>

---

## 项目简介

在 Pi 的 `/model` 菜单里选中 `orchestrator`，可以在一次对话里完成代码分析、修改和验收。两个角色可以用不同的模型，也可以共用同一个模型。

- **主模型（Planner）** 在默认的 `auto` 下可以直接读代码、修改文件、运行命令和测试。一次简单修改可以完全由它完成。
- **执行模型（Executor）** 可同时处理多个独立任务。主模型决定是否委派、委派多少项，以及哪些任务可以并行。
- **复核** 可以跟随正式计划，也可以只检查已有改动。每次工程交付都要有实际工具证据，复核是可选的模型调用。

**升级提示**　原先的 `auto` 配置会自动使用新行为。需要所有工程操作都先委派再复核时，执行 `/orchestrator config mode reviewed`。需要先确认计划时用 `ask`。两个角色仍需配置，可以选择同一个模型。

**数据范围**　主模型和正式计划的执行者可能看到公开历史、项目指令、附件和工具结果。按需启动的执行者收到项目指令、主模型给出的任务以及自己读取的数据。委派中可能包含源码，请为两个角色选择适合的供应商。

---

## 快速开始

### 1. 安装扩展

运行环境需要 **Pi Coding Agent `1.6.1+`** 和 **Node.js `22.19.0+`**。用以下命令从 GitHub 安装扩展。

```sh
pi install git:github.com/Ethanzhou09/pi-Orchestrator
```

> 如需本地开发调试，可在克隆后的仓库根目录运行 `pi install "$PWD"`。

如果 Pi 已在运行，输入 `/reload` 重新加载扩展即可。

### 2. 选择模型并检查配置

1. 在 Pi 中输入 `/orchestrator` 打开选择器，按 `Ctrl+L` 可切换到中文。也可以提前运行 `/orchestrator config lang zh`。
2. 选好「主控模型」后，按 `Ctrl+S` 让两个角色使用同一模型，或按 `→` 另选「执行模型」。按 `Enter` 保存并启用，以后可以通过 `/model orchestrator` 切回。
3. 输入 `/orchestrator status` 查看当前模型、执行模式、共享窗口和临时覆盖项。这一步不调用模型。想在执行前审核计划，可输入 `/orchestrator config mode ask`。
4. 先问「这个项目从哪里启动？」再试一项需要动手的任务，如「修复 `paginate.ts` 处理空列表的问题，补一个回归测试并运行」。按 `Ctrl+O` 查看工具记录和验收结果。任务结束后，按 `Alt+R` 审查本次文件改动。

### 更新扩展

```sh
# 更新全部已安装的 Pi 扩展
pi update --extensions

# 或单独更新 Pi Orchestrator
pi update --extension git:github.com/Ethanzhou09/pi-Orchestrator
```

如果启动时报 `Cannot find module`，缺少 `@earendil-works/pi-ai/utils/estimate` 或 `@earendil-works/pi-ai/api/simple-options`，请在终端执行上面的单独更新命令，然后重新启动 Pi。Git 安装的扩展使用 Pi 提供的依赖，无需进入扩展目录运行 `npm install`。

升级后，已保存的设置继续生效。如需采用当前默认值（最多返工 3 轮，任务不限时），运行 `/orchestrator config repair 3 timeout 0`。

---

## 核心特性

### 选择执行模式

| 在 Pi 中保存偏好 | 行为 |
| --- | --- |
| `/orchestrator config mode auto` | 默认。主模型可直接操作、按需委派或提交正式计划，无额外路由请求。 |
| `/orchestrator config mode reviewed` | 主模型只读规划，工程操作由执行者处理，最后复核。无需人工批准。 |
| `/orchestrator config mode ask` | 展示执行模型、返工上限、步骤、验收条件和必跑命令。获批后执行并复核。无法确认时只交付计划。 |
| `/orchestrator config mode plan` | 只读分析并返回计划，不执行改动或命令。 |

四种模式都可以直接回答问题。`ask`、`plan` 和 `reviewed` 的规划阶段不能通过按需委派或直接调用绕过权限。受限角色仅能使用 `read`、`grep`、`find`、`ls` 及已启用且标注 `readOnlyHint: true` 的自定义或 MCP 工具。请只启用可信工具。

在终端用 `↑` / `↓`、翻页键或滚轮查看计划。**默认按 `Enter` 只保留计划**。按 `→` 再按 `Enter` 执行，或用鼠标先选中执行选项，再点一次确认。`Esc` 保留计划。确认范围是本次任务，包含后续返工。除必跑命令外，执行者还可使用其他已启用的工具和命令。Pi 的工具权限继续生效。

确认后，扩展会核对规划者读过的文件。已变更文件、目录列表、搜索和无法核对的结果需要重新取证。等待确认计入任务时限。保留计划后可以调整要求再发送，新任务会重新规划和判断是否需要确认。

在 `/orchestrator stats` 中可以分别查看同意、保留计划、无法确认、中断的次数和累计等待时间。统计只读取当前会话分支。一次同意执行的任务，最终仍可能未通过验收。

### 查看步骤与回答提问

多步骤任务中，主模型可以用 `update_steps` 更新清单。输入框上方显示当前进度，计数包含已完成和已跳过的步骤。任务回执保留最后一次清单。步骤状态由模型填写，验收依据见 `/orchestrator audit`。

```text
已工作 12s · ◐ 2/3 步骤
╭────────────────────────────────────────╮
│ ✓ 检查 paginate.ts                     │
│ ✓ 修复空列表处理                       │
│ ◐ 运行 npm test                        │
╰────────────────────────────────────────╯
已更改 1 个文件  +5 -2          Alt+R 审查
```

需求有歧义时，主模型可以通过 `ask_user` 一次提 1–4 个问题，每题有 2–6 个选项和自定义输入。回答问题只用于澄清需求。`ask` 模式下，执行计划仍需单独批准。两种等待都计入任务时限。

- **终端**　单选时按数字键直接选择，或用方向键选择后按 `Enter`。多选时用空格或数字键勾选，再按 `Enter` 提交。按 `Esc` 退出自定义输入，回到选项后再按可取消本组提问。
- **RPC**　客户端逐题接收单选请求，即使模型允许多选，每题也只能选一项。选择自定义输入后会再收到一次文本请求。
- **Print 和 JSON**　主模型无法使用交互提问。无人值守运行时，建议在请求中写明约束与偏好。

### 审查文件改动

输入框上方的变更条汇总本次任务通过 Pi `write` 和 `edit` 跟踪的文件及增删行数。同一文件多次编辑时，通常以首次操作前的内容为基准。Shell 脚本和外部程序单独修改的文件可能不在列表中。提交前可用 `git status` 和 `git diff` 核对工作区。

任务结束后，按 **`Alt+R`** 或运行 **`/orchestrator diff`** 打开只读审查器。`←` / `→` 或 `Tab` 切换文件，`↑` / `↓` 或 `j` / `k` 滚动，`Esc` 或 `q` 关闭。

- 差异正文只在内存中保留，建议在下一次任务开始前查看。重开会话后，最近一条任务回执可提供文件路径和行数统计。RPC 也只返回统计。
- 每个文件的差异预览最多保留 320 行，改动范围很大时可能只显示片段。文件超过 256 KiB 或含二进制内容时，只有工具提供了差异才可能看到预览。

### 怎样分配任务

主模型按任务需要自行决定使用零个、一个或多个执行者。同批独立任务通过检查后一起启动，扩展不限制执行者数量。每个执行者有独立的上下文和临时会话，不能继续委派。Pi 的只读工具并发保持不变。供应商的并发与速率限制仍适用，更多执行者可能增加用量。

| 主模型调用 | 适用场景与边界 |
| --- | --- |
| `delegate`，默认 `read` | 并行调查互不依赖的问题。`background: true` 时，主模型可继续读取，操作或完成前必须用 `collect_workers` 收齐这一批结果。 |
| `delegate`，`patch` | 为 `paths` 列出的互不重叠的文件准备独立内存草稿。已有文件要先完整读取，`stage_file` 只更新本人的草稿。整批通过检查后按提交顺序调用 Pi 的 `write`。 |
| `delegate`，`work` | 独占使用 Pi 工作工具，适合运行命令、修改大文件或处理相互依赖的改动。 |
| `submit_plan` | 执行正式计划并复核。`independent: true` 用新上下文复核。`auto` 下的 `reviewOnly: true` 只独立检查现状，发现问题直接返回，不自动改文件。 |

**并行修改的边界**　`patch` 只适用能完整读写的文本文件，不提供独立 Shell 或 Git 工作树。发布前检查路径、别名、链接、文件版本和所有执行者的结果。每次写入仍由 Pi 决定是否允许。外部程序可能在最后一次核对与实际写入之间修改文件。多文件发布不具备事务性，后续写入失败时会停止并记录已经落盘的操作，避免自动回滚覆盖他人修改。用 `/orchestrator audit` 查看详情。

### 问答与验收

- 主模型用 `answer_directly` 完成问答或提交工程结果。直接操作和按需委派共用本轮证据。正式复核用 `finish_review`。简单命令或文件操作可直接生成带证据编号的回执。
- **问候和查询**　问候可以直接回答。工作区扫描不完整时，审计会保留「工作区影响未知」。本轮没有写入文件、也未检测到改动时，主模型可引用当前成功的查询或宿主确认的命令结果，无需额外测试。此前成功的自定义工具结果可以作为回答背景，不能替代当前证据。过期的内置文件读取、命令检查和失败记录仍无法通过校验。确实只读的扩展工具可以声明 `readOnlyHint: true`，跳过工作区扫描并使用 Pi 的只读调度。
- **在同一会话中追问代码。** 规划者读过 `paginate.ts` 后，你可以接着问「列表为空时会怎样？」规划者会先核对文件版本。如果文件没变，且上次的读取结果仍完整保留在上下文中，就可以直接复用。文件有改动时要重新读取。要确认当前目录有哪些文件或哪些位置匹配搜索条件，也要重新列目录或搜索。[文件版本检查实测](docs/orchestrator/verification.md#规划者的文件版本检查)
- **文件与证据**　Pi 工具结果带有证据 ID（`E1` 等）与修订号。直接写入可校验目标、版本和实际字节，编辑需要确认文件发生变化。明确要求精确内容时还会核对最终字节。读错文件、引用失效记录、只提供执行者总结均不足以证明这类改动。
- **指定命令**　命令按完整参数和 Shell 匹配，须引用最终修订上最近一次运行的记录，且宿主确认退出码为零。新失败会覆盖旧成功。运行命令通过只证明执行结果，无法保证生成文件的业务正确性。
- **表达验收要求**　例如「请运行 `npm test`」或「创建 `note.txt`，内容严格等于“OK”」。宿主保守识别少量明确的中英文写法，不会从文本自动执行命令。复杂任务由模型通过 `requiredCommands`、`requiredFiles` 绑定到 `C1` 等条件，直接完成时可用 `commands` 声明检查。自然语言中的隐含条件仍然依赖模型判断。

### 长任务与中断

- **项目记忆**　同一 Pi 分支上的规划、常规复核和追问共用规划者对话，保留已经交付的结果。文件版本有变时须重新取证。重启、切换分支、更换模型或宿主压缩时，从可见历史与匹配的已验收记录重建。
- **角色隔离**　独立复核使用新会话，接收公开历史、计划和证据，不接收原先的私有规划过程。Pi 外层指示器显示两个模型中较小的窗口，各角色分别使用自己的实际窗口。启用时限后，模型还能获得剩余时间和已报告的用量。
- **压缩时机。** 扩展读取 Pi 的压缩配置和模型覆盖项，按 SDK 规范化后的消息估算输入、核对输出上限。压缩时保留当前请求，工具调用与结果成组处理。小窗口下，只要能给回复留出足够空间，就优先保留最近一次完整的工具结果。达到 Pi 阈值且需要移除以往决策时，规划者可能额外调用一次模型生成摘要，费用计入本次任务。完成一轮任务本身不会触发压缩。
- **输出截断。** `length` 响应中的全部工具调用均不执行。每个阶段最多续作一次，要求拆分大型操作、复用已完成的结果。确认上下文溢出时最多重新打包两次，模型窗口保持不变。恢复期间会拦截已下发的相同写入和命令，包括结果未知的操作。恢复未完成时，请先核对现场。
- **并发读取。** 规划者和执行者都会收到同轮提交独立读取的提示。扩展将响应中连续的只读调用交给 Pi 并发调度，按原顺序登记证据，不加并发上限。标为 `sequential` 的工具、Shell 命令和写入仍是顺序边界。模型分多轮提交时，每轮仍需等待上一次响应。
- **重复读取提醒。** 已经看过的恢复片段和重复读取合并判断。重读上下文中仍完整可见的内容，或紧接着用相同参数读到同一份被截短的结果时，模型会收到提醒。连续两批都没有新信息时要求结束当前阶段。多个工具交替返回相同错误时，也会提示更换方法，持续失败则要求收尾。中间完成了其他工作后，仍可重读已移出窗口的内容。正常探索没有总调用次数上限。
- **超时或转向。** 已下发的操作可能已生效。即使旧对话被裁剪，下一轮规划者也可以核对被中断操作的目标。超长路径、网址和命令可分段读取。查询历史数据不会执行命令或访问网址。
- **手动取消。** 如果 Pi 丢弃了最终工具结果，可用 `/orchestrator status` 或 `/orchestrator audit` 查看取消时的阶段和最近最多六条可能影响工作区的操作标签。请先核对现场再决定是否重试。只有启动记录时，界面提示结果未知。
- **会话恢复。** 扩展在当前分支保存任务起点。重试时只复用本次任务匹配的有效结果。结果丢失或命令摘要与实际操作记录矛盾时，先检查工作区再决定是否发起新任务，避免重复执行。
- **权限**　直接操作、正式执行、草稿发布和按需委派都经由 Pi 的工具接口，继续受工具启用状态和权限钩子限制。

---

## 交互式 TUI 展示

底栏显示两个模型和思考级别。使用非默认模式时显示模式名，设置启动参数覆盖时显示 `CLI`。默认界面语言 `auto` 跟随系统。用 `/orchestrator config lang zh` 保存中文偏好，或设置 `PI_ORCHESTRATOR_LANG=en` 临时切换到英文。

| 入口 | 常用操作 |
| --- | --- |
| `/orchestrator config` | 空闲时打开设置。用 `↑` / `↓` 选择设置项，`←` / `→` 调整值。返工次数和时限可直接输入数字。`Enter` 或 `Ctrl+S` 保存 |
| `/orchestrator status` | 打开只读面板。按 `Tab` 或 `1`–`5` 依次切换状态、审计、统计、模型组合统计和帮助。审计页用 `←` 看更早的任务，`→` 看更新的任务。帮助页按 `End` 直达底部快捷键，按 `q` 关闭面板 |
| `/orchestrator diff` | 查看最近任务的文件改动。快捷键为 `Alt+R` |

### 模型选择器

在 Pi 中输入 `/orchestrator` 配置两个角色。终端宽度不足 62 列时，上方两行可以点击切换角色，下方显示当前角色的候选列表。两个角色独立筛选，选择器打开期间会记住为各模型调整过的思考级别。空间足够时还会显示每百万输入和输出 token 的价格。

下面是两个示例模型在 80 列终端中的布局。

```text
Pi Orchestrator · 双模型编排配置                                    共享窗口 32K
▸ 主控模型 · 规划/验收                 │   执行模型 · 执行
───────────────────────────────────────┼────────────────────────────────────────
  / 输入筛选 (2)                       │   2 个模型
  demo/fast                        32K │ • demo/fast                         32K
→ demo/large                      128K │   demo/large                       128K
  思考 high [Tab]                      │   思考 low
  128K 上下文 · 8.2K 输出              │   32K 上下文 · 8.2K 输出
────────────────────────────────────────────────────────────────────────────────
组合  demo/large (high)  →  demo/fast (low)
← → 切换列 · ↑ ↓ 选择 · 输入筛选 · Tab 思考级别 · Ctrl+X 互换 · Ctrl+S 同模型
Ctrl+L EN
Enter 保存组合 · Esc 取消
```

| 快捷键 / 操作 | 功能说明 |
| --- | --- |
| `←` / `→` | 在左侧**主控模型**和右侧**执行模型**之间切换 |
| 输入或粘贴 | 根据模型 ID 或名称模糊筛选。完整的 `provider/model` 优先匹配。`Backspace` 删除一个字符，`Ctrl+U` 清空 |
| `↑` / `↓` / `PageUp` / `PageDown` / `Home` / `End` | 上下移动、翻页或跳到首尾，也支持鼠标点击与滚轮 |
| `Tab` / `Shift+Tab` | 向前或向后切换思考级别，也可点击思考级别所在行。Pi 已指定的固定级别保持不变 |
| `Ctrl+X` | 一起互换模型、思考级别和筛选词 |
| `Ctrl+S` | 让另一角色使用当前模型并清空其筛选词。两个角色的思考级别仍可分别设置 |
| `Ctrl+L` | 在选择器内实时切换界面语言（中文 ↔ English） |
| `Enter` | 保存配置至 `orchestrator.json` 并立即启用 `orchestrator`（任一列存在零匹配筛选词时阻止保存并提示先清空） |
| `Esc` | 清空当前筛选。筛选已空时放弃修改并关闭选择器 |

### 实时工作流与展开审计视图

**折叠视图**的工具进度最多占 5 行，结束后通常保留 0–2 行结果。步骤清单和输入框上方的变更条另占空间。纯对话直接显示回复。单次查询只占 1 行，影响未知的工具仅标明已返回。失败时优先显示受阻的检查和已经写入的文件。草稿待写入和实际写入分开标明。

前台和后台任务按执行者编号分别更新。失败、重试、恢复和等待较久的任务优先显示，其余入选任务按启动顺序排好。显示行数不限制并发数量。下面是 40 个任务只剩两个仍在等待时的折叠视图。

```text
● 委派任务 · 38/40 已结束         ctrl+o
  W39 src/module-39.ts · 等待模型
  W40 src/module-40.ts · 等待模型
```

Pi 的工作提示显示当前阶段和等待时间。Bash、构建、测试、自定义和 MCP 工具上报日志时，卡片优先展示失败行和测试汇总。工具结束后，下一次模型请求期间最多保留 3 行脱敏摘录，共 512 个字符以内。读取、搜索和文件修改不会在预览中回显源码。展开长清单时，当前动作和日志位于最下方。

**终端交互、JSON 和 RPC 默认开启正式正文流式输出。** 通过校验后，规划者会额外发起一次无工具请求，正文以同一条 assistant 消息交付。此次请求会增加用量和首段等待。卡片不显示规划草稿、私有推理或验收草稿。

- **已验收的工程任务**按通过校验的 `answer_directly.answer`、`finish_review.message` 或宿主回执逐字交付。原生增量与核准文本一致时才显示，模型正常结束但改写结论时只补齐剩余原文。此前的错误判断仍可能保留。
- **直接回答和只读分析**允许规划者根据公开对话补充解释。仅返回完整消息的供应商会一次性显示全文。已开始输出后发生传输错误，或遇到转向、超时、取消、引用失效，交付中断。

用 `/orchestrator config stream off` 或仅本进程有效的 `--orchestrator-stream off` 跳过额外请求，直接交付工具回执中的原文。关闭后，直接回答仍可在卡片中显示临时预览。纯文本 `pi -p`、只交付计划和未完成任务也会跳过该请求。脚本可用 `pi --mode json --model orchestrator -p "介绍这个项目"` 读取流式正文。

按 `Ctrl+O` 展开完整时间线、返工原因、写入的文件、工具耗时、逐项验收和分角色上下文。并发执行者各有独立窗口，汇总处标明最近采样的执行者编号。请求尚未返回时标明估算。每个角色可查看最近一次请求的输入、输出及输入缓存命中率。命中率按 `cacheRead / (input + cacheRead + cacheWrite)` 计算。本轮用量和当前分支累计单独显示。阶段耗时只计算一次并发读取的重叠时间。

<div align="center">
<img src="docs/assets/tui-workflow.svg" alt="正式复核任务的计划、编辑、测试与最终文件检查" width="92%" />

*图中是 `reviewed` 模式的任务示例，采用早期终端布局。*
</div>

---

## 命令与配置

### 斜杠命令一览

| 命令 | 说明 |
| --- | --- |
| `/orchestrator` | 打开自适应模型选择器（TUI）或分步选择对话框（RPC） |
| `/orchestrator help` | 查看可用命令、角色顺序和配置参数 |
| `/orchestrator <规划模型> <执行模型>` | 命令行快速指定两个 `provider/model`（例：`/orchestrator deepseek/deepseek-v4-pro deepseek/deepseek-flash`） |
| `/orchestrator status` | 查看生效的模型组合、命令行覆盖项、窗口与限制、当前任务进度。空闲时显示最近一次任务的阶段耗时、工具失败次数、重试和分角色用量 |
| `/orchestrator audit [n]` | 查询当前分支的任务结果、验收条件、必跑命令、关键操作和失败原因。省略序号查看最近任务，用 `audit 2` 查看上一个任务 |
| `/orchestrator diff` | 审查最近任务跟踪的文件。终端可按 `Alt+R` 打开，RPC 以通知返回文件名和增删行数 |
| `/orchestrator stats` | 查看首轮通过、返工后通过、最终未通过及必跑命令结果，汇总耗时、重试、工具调用、费用和输入缓存命中率 |
| `/orchestrator stats pairs` | 按任务当时的「规划与验收 → 执行」模型组合，比较执行结果、耗时、用量和费用 |
| `/orchestrator swap` | 互换已保存的规划与执行模型。临时启动参数在当前进程继续生效，不会写入保存的组合 |
| `/orchestrator config` | 交互式设置模式、正文流式、语言、返工上限和时限 |
| `/orchestrator config mode <auto\|ask\|plan\|reviewed>` | 保存执行模式，可与其他行内设置组合 |
| `/orchestrator config stream <on\|off>` | 开启或关闭负责生成正式正文的额外规划者请求。用 `/orchestrator status` 查看当前设置 |
| `/orchestrator config repair <n> timeout <s> lang <l>` | 行内直接更新最大返工次数、超时秒数（`0` 关闭时限）或界面语言 |

子命令和可用模型支持 Tab 补全。命令输入完整后，按一次 Enter 即可提交。`help`、`status`、`audit`、`diff` 和 `stats` 都在本地运行，不调用模型。

**任务中断或验收失败时**，先用 `/orchestrator audit` 查看当时的模型组合、执行模式和确认决定。没有调用的角色会单独标明。最多展示六条关键操作，优先保留影响未知的调用、写入、工作区变化和失败记录。即使命令失败，也可能已改动文件。按 `Ctrl+O` 展开原任务可查看完整操作列表。有任务正在运行时，`audit 2` 查看前一个任务。

例如，`npm test` 第一次成功（`E1`），第二次失败（`E2`），验收记录会指向 `E2`。修复后在最终版本上重跑成功（`E3`），验收者必须在对应条件下引用 `E3`。

**怎样看统计**　`stats` 对每次有效用户提交只计一次，包含 `steered` 转向。直接操作、按需委派、正式复核和独立复核分开计数。按需执行者显示累计数量、并发峰值和失败数。模型配对的执行质量统计不计入零执行者任务。运行中、损坏记录和宿主错误不计入结果。

**等待时间与稳定性**　`stats` 分开显示问答和工程任务的首次反馈、请求到首段正文、最长静默和净耗时，给出 P50、P95 和样本数。净耗时扣除等待用户回答问题和确认计划的时间，读秒和心跳不会重置静默时间。关闭正文流式时没有首段样本。还可查看规划者跨轮复用、并发读取分组、执行者截断、溢出与恢复次数。

**怎样比较模型组合。** `stats pairs` 按任务当时的规划者与执行者组合分组。每项通过任务分摊的 Token 包含同组未通过任务和交付请求的用量。假如 3 个任务通过 2 个，合计花费 0.90 美元，每项通过任务分摊 0.45 美元。缺价时省略费用均值，零通过时省略两项均值。请用相似的任务与权限比较，同组仍可能包含不同思考级别和执行模式。执行者窗口发生变化时，截断次数和请求数按实际调用窗口分别显示。缺失的窗口数据不参与该项分组。

### 无头模式与 CLI 参数

使用 `--orchestrator-mode` 只覆盖当前进程的执行模式。例如，先查看修改计划。

```sh
pi --model orchestrator --orchestrator-mode plan -p "修复 paginate.ts 处理空列表的问题并运行测试"
```

Print 和 JSON 模式无法弹窗确认。`ask` 需要批准计划时，Pi 只返回计划，执行者不会启动。退出码为 0 也可能只表示计划已交付。自动化脚本应使用 `--mode json`，同时检查 `orchestrate_run` 结果的 `details.status` 和最后一条 assistant 消息的 `stopReason`。纯文本模式只返回答复。

保存模型组合后，用 `--model orchestrator` 以非交互模式运行。

```sh
pi --model orchestrator -p "检查当前目录下的示例并总结结果"
```

也可以用启动参数临时覆盖模型组合，只对本次运行生效。

```sh
pi --model orchestrator \
  --orchestrator-planner anthropic/claude-opus-4-6 \
  --orchestrator-executor deepseek/deepseek-flash \
  -p "修复 src/parser.ts 中的解析问题并运行 npm test 验证"
```

> 若使用 `--tools` 指定严格的工具白名单，请确保包含 `orchestrate_run` 以及任务所需的宿主工具（如 `--tools orchestrate_run,read,edit,write,bash`）。

**JSON 与 RPC 客户端。** 每条 `tool_execution_update.partialResult.details` 都是当时的进度快照。筛选 `toolName === "orchestrate_run"`，用每条新快照替换旧快照。聊天正文只保留最终 assistant 消息。

- `steps` 是当前清单，最多 12 项。每项包含 `title` 和 `status`，状态为 `pending`、`in_progress`、`done`、`skipped` 或 `failed`。`focus` 是可选的实时说明。最终回执保留最后一版 `steps`。
- `fileChanges` 在进度和最终回执中均为可选字段。每项包含 `path`、`added`、`removed` 和可选的 `created: true`。该字段不含差异正文。
- `modelState` 包含阶段、计时起点以及可选的当前分块字符数、工具名和调用序号 `toolIndex`。交错返回的工具调用独立计数。`modelState.draft` 只含计数或文件名，其中 `contentChars` 统计已生成的内容长度，核对记录数不代表通过数。`batchProgress.pending` 最多列出三个尚未完成的读取目标。
- `toolProgress.output` 是当前滚动日志，`recentOutput` 关联最近一次操作的 ID 和脱敏后的日志摘录。两者只用于过程展示。关闭正文流式输出时，`answerPreview` 和 `streamingPreview` 仅用于卡片预览。
- 工具返回后，终端工作提示和 RPC 的 `setStatus` 会区分复核文件、等待响应、整理答复和生成正文。正式正文继续通过原生 assistant 文本事件交付。
- 正文从 `message_update.assistantMessageEvent` 中的 `text_delta` 事件读取，逐段追加 `delta`。收到 `message_end` 且 `stopReason: "stop"` 时，用最终消息**替换**当前正文。收到 `error` 或 `aborted` 时丢弃本次草稿。用户已经看到的片段无法撤回。首段出现前遇到普通供应商故障会回退到核验过的回答，正文开始后不会重试或再发一份。
- 工具回执的 `details.delivery: "pending"` 表示生成正文时这条回执已经写入，其中的文字可用于回退。会话条目 `pi-orchestrator.delivery` 另存交付状态、供应商上报的用量、可用时的首段耗时和原生增量数。状态、审计与统计命令按当前分支的任务 ID 合并记录。用 `/orchestrator status` 或 `/orchestrator audit` 查看正文耗时、首段等待和实际增量数。
- 新回执的 `details.metrics` 包含 `timing`、`plannerReads`、`executor` 和可选的 `plannerContinued`。交付条目中的 `timing` 覆盖工具阶段计时，不累加。`firstReplyMs` 从扩展接收请求起算，`metric.firstTextMs` 仅从交付请求开始计到首个可公开的原生增量。`approvedText: true` 表示按工程验收原文交付。发生 `fallback` 时，`textDeltas` 只计已转发的原生增量。
- `contexts.planner` 和 `contexts.executor` 分别提供占用量 `tokens`、窗口 `window`、可选的估算标记 `estimated`、最近请求 `request` 和裁剪原因 `reduction`。委派时 `contexts.executor.workerId` 指出读数所属的执行者。`sessionTokens` 表示当前分支累计。`historyChange` 说明重建原因。`summarizing` 和 `recovery` 表示正在生成摘要或恢复。最终 `callMetrics` 包含摘要调用。
- `inputWaitingStartedAt` 表示正在等待澄清。RPC 通过 `extension_ui_request` 逐题发送 `select`。从 `options` 选取原始字符串，回复 `{"type":"extension_ui_response","id":"<请求 ID>","value":"<选项原文>"}`。选择自定义输入后，用新收到的 `input` 请求 ID 和 `value` 提交文本。取消时将 `value` 换成 `"cancelled":true`。
- `executionMode` 记录生效模式。等待确认时的进度包含 `approvalStartedAt`。RPC 客户端会收到方法为 `confirm` 的 `extension_ui_request`。要执行，回复 `{"type":"extension_ui_response","id":"<请求 ID>","confirmed":true}`。拒绝或取消确认只保留计划。未设时限时会等到收到响应或任务中断，无法处理确认的客户端可使用 `plan`。
- `planned` 表示只交付计划。`approval` 记录适用时的决定和等候时长。`accepted` 表示工程结果通过对应校验，不能据此推断有独立复核。
- `route` 在适用时标明 `direct`、`delegated`、`reviewed` 或 `independent`。`workers` 包含 `total`、`active`、`peak`、`finished`、`failed`，仅统计按需执行者。`operations`、`callMetrics` 和进度事件可带 `workerId`。旧记录与普通问答可能没有这些字段。
- `partial` 记录可包含简短的 `failureReason`。计划绑定了必跑命令时，`commandChecks` 会列出对应的验收条件、Shell、脱敏预览、最近一次匹配的证据 ID（如有）和结果。状态包括 `passed`（成功）、`failed`（失败）、`missing`（无匹配记录）、`stale`（变更后未重跑）、`interrupted`（已中断）和 `unverified`（缺少可信退出状态）。仅计划时，命令列为待执行。旧会话可能缺少这些字段。
- `operations[].workspaceEffect` 区分写入工具成功返回（`write`）、检测到工作区变化（`changed`）和影响未知（`unknown`）。字段缺失时仍可能有工作区外部的副作用。
- `operations` 保留最近 32 条工具记录。`operationOffset` 表示省略的早期记录数，缺省为零。`nodeOperationCounts` 保留每个阶段的完整计数。宿主返回命令退出码时，记录包含 `exitCode`。
- 阶段切换时会发送完整的 `timeline` 和 `criteria`。后续更新中的 `handoffReduced: true` 表示交接文字和验收条件共用 4,096 个 UTF-16 码元的预览空间。需要展示全文时，可保留最近一次完整版本。
- 最终工具结果和交互式终端始终保留完整的有序记录。进度预览不会改变发给模型的内容。
- `currentBudget.contextReduced: true` 表示当前模型请求中有历史、工具结果或交接内容被裁剪。最终记录的 `contextReduced: true` 表示任务中至少一次出现裁剪。可在 `/orchestrator status` 或展开视图中查看。

### 配置文件（`orchestrator.json`）

模型组合与运行时参数以 `0600` 权限原子写入 Pi 配置目录下的 `orchestrator.json`（通常为 `~/.pi/agent/orchestrator.json`）：

```json
{
  "version": 1,
  "executionMode": "auto",
  "streamFinal": true,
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
  "locale": "auto"
}
```

| 字段 | 取值范围 / 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `planner` / `executor` | `{ provider, id, thinkingLevel }` | — | 实体模型引用与推理级别（复用 Pi 已有凭证） |
| `executionMode` | `"auto"` \| `"ask"` \| `"plan"` \| `"reviewed"` | `"auto"` | 自主调度、确认后执行、仅计划或委派并复核 |
| `streamFinal` | 布尔值 | `true` | 在支持的模式中额外调用一次规划者，流式生成正式正文。旧配置默认开启。 |
| `maxRepairRounds` | 整数 `0–5` | `3` | 验收返回 `revise` 后的最大返工轮次 |
| `deadlineSeconds` | 整数 `0` 或 `1–3600` | `0` | 单次编排任务的超时时间（秒）。`0` 表示不限时，探索性长任务会一直运行到完成、手动取消或转向 |
| `locale` | `"en" \| "zh" \| "auto"` | `"auto"` | 界面显示语言（`"auto"` 跟随系统环境；也可用 `PI_ORCHESTRATOR_LANG=zh\|en` 单次覆盖） |

扩展读写版本为 `1` 的配置，遇到其他版本会保留原文件。旧版 v1 配置中的 `maxModelCalls` 和 `maxWorkers` 已停用。扩展读取时忽略它们，下次保存时移除。

#### 验收返工与模型请求重试

| 触发条件 | `main` 的默认行为 | 设置位置 |
| --- | --- | --- |
| 验收返回 `revise` | 执行者针对未通过的条件返工并重新提交。最多返工 3 轮，加上首次验收，共最多验收 4 次。 | `orchestrator.json` 中的 `maxRepairRounds` |
| 规划、执行或验收请求遇到临时错误，如 HTTP 429 | 对该次请求最多重试 2 次，连同首次请求共最多尝试 3 次。 | Pi 的 `settings.json` 中的 `retry.provider.maxRetries`。将 `retry.enabled` 设为 `false` 可关闭这类重试。 |

工作流会显示重试前的等待时间。如果服务端指定的 `Retry-After` 超过配置的 `retry.provider.maxRetryDelayMs` 上限，本次请求会报错结束。

供应商报错时，回复会指出出错阶段和模型。鉴权失败时检查密钥或用 `/login` 重新登录。续作后仍达到输出上限时，可以缩小任务范围，或选择输出上限更高的模型。取消后会停止等待卡住的模型流和只读工具，包括受信任的只读扩展工具。对中断的写入，请先核对结果再重试。

**凭证与会话记录。** 诊断和预览会遮盖常见凭证。工具仍收到原始参数。即使手动取消任务，Pi 也可能把嵌套工具的原始参数保存到会话文件。转向或超时后，下一轮规划者可以查询被中断的命令或操作目标。请通过环境变量或凭证管理器提供密钥，分享会话文件、日志和 RPC 输出前先检查内容。

---

## 架构设计

```mermaid
flowchart TD
    U[用户请求] --> M[主模型]
    M -->|问答或分析| Q[核对引用]
    M -->|auto| T[Pi 工具直接操作]
    M -->|auto 按需委派| W[只读调查、独立草稿或独占操作]
    W -->|汇总结果与证据| M
    T --> M
    M -->|提交工程结果| V[核对证据、命令和文件版本]
    M -->|正式计划| P{模式与授权}
    P -->|仅计划或未获准| H[交付计划]
    P -->|允许执行| E[执行模型]
    E --> R[常规或独立复核]
    R -->|有限返工| E
    M -->|auto 只复核| I[独立只读复核]
    I --> V
    R --> V
    V -->|未通过| B[纠正或说明阻塞]
    Q --> D[无工具的正式交付]
    V -->|通过| D
```

`orchestrate_run` 在执行期间报告实时进度，完成校验后授权本地适配器生成一条正式答复。Pi 自身的 `reason === "direct"` 摘要请求在 `auto` 使用执行模型，其他模式使用主模型。摘要不会创建编排任务。

修订号在明确写入、检测到变化或副作用未知时推进。独立文件可以按当前版本重新核验。Shell 和未标注只读的自定义工具采用工作区指纹，大型 Git 变更按页扫描。扫描不完整时，旧记录不能证明当前工作区的状态。忽略文件、外部系统和两次扫描之间已恢复的变动不在检测保证内。

### 模块职责

| 模块 | 职责 |
| --- | --- |
| [`src/extension.ts`](src/extension.ts) | 注册虚拟模型 `orchestrator`、本地适配器、CLI 标志、转向/关闭钩子、状态栏及 `orchestrate_run` 工具 |
| [`src/commands.ts`](src/commands.ts) | 斜杠命令解析、当前状态、自动补全及角色选择流程 |
| [`src/settings.ts`](src/settings.ts) | 设置的默认值、取值范围及输入解析 |
| [`src/config-view.ts`](src/config-view.ts) | 终端设置面板、临时覆盖提示与数值校验 |
| [`src/inspect-view.ts`](src/inspect-view.ts) | 状态、审计、统计、模型组合和帮助面板及历史任务翻页 |
| [`src/ask-user.ts`](src/ask-user.ts) | 终端单选、多选、自定义输入与 RPC 逐题提问 |
| [`src/plan-approval.ts`](src/plan-approval.ts) | 显示计划、在终端滚动查看、处理 RPC 确认与取消 |
| [`src/session-recovery.ts`](src/session-recovery.ts) | 在当前分支定位历史任务、记录取消信息、从压缩后的会话恢复核对提示 |
| [`src/task-audit.ts`](src/task-audit.ts) | 本地查询任务详情，展示必跑命令的最终结果 |
| [`src/task-status.ts`](src/task-status.ts) | 展示当前活动、已结束任务状态和交付耗时 |
| [`src/session-stats.ts`](src/session-stats.ts) | 按用户消息去重，统计当前分支的结果、返工成效、耗时和用量 |
| [`src/diagnostics.ts`](src/diagnostics.ts) | 限制供应商诊断文本长度、遮盖常见凭证字段并给出处理建议 |
| [`src/deadline.ts`](src/deadline.ts) | 任务时限和模型、只读工具的取消处理 |
| [`src/provider.ts`](src/provider.ts) | 本地流适配器，将每次编排工具调用与对应的结果配对 |
| [`src/transport.ts`](src/transport.ts) | 宿主请求配置与各角色的供应商会话管理 |
| [`src/task-input.ts`](src/task-input.ts) | 提取公开对话快照，并保留被中断操作的原始目标或命令 |
| [`src/steering.ts`](src/steering.ts) | 仅供规划者使用的中断提醒及命令、路径、网址分段读取 |
| [`src/planner-thread.ts`](src/planner-thread.ts) | 规划者跨轮对话复用及文件版本核对 |
| [`src/run.ts`](src/run.ts) | 任务生命周期、阶段交接、验收返工、规划者跨轮上下文与最终结果 |
| [`src/delegation.ts`](src/delegation.ts) | 按需执行者的并发启动、汇合、取消和发布 |
| [`src/worker-workspace.ts`](src/worker-workspace.ts) | 单个执行者的文件草稿、路径和冲突检测 |
| [`src/requirements.ts`](src/requirements.ts) | 用户明确要求和结构化验收条件的绑定 |
| [`src/work-proof.ts`](src/work-proof.ts) | 校验最终文件、命令和引用，生成操作回执 |
| [`src/change-tracker.ts`](src/change-tracker.ts) | 跟踪本次写入前后的文件内容，计算行数和差异预览 |
| [`src/task-progress.ts`](src/task-progress.ts) | 阶段进度、心跳、稳定的快照与终态回执 |
| [`src/worker-progress.ts`](src/worker-progress.ts) | 分别跟踪当前批次执行者的阶段、工具、草稿元数据和上下文采样 |
| [`src/task-metrics.ts`](src/task-metrics.ts) | 跨工具和公开交付的计时、计数与校验 |
| [`src/metric-report.ts`](src/metric-report.ts) | 分支和模型组合的延迟分位数、执行恢复及上下文连续性 |
| [`src/stage-config.ts`](src/stage-config.ts) | 选择阶段所用模型、工具权限和提示词，校验规划者提交的答复或计划 |
| [`src/stage-runner.ts`](src/stage-runner.ts) | 单个阶段内的模型与工具调用、私有对话记录和完成条件校验 |
| [`src/stage-tools.ts`](src/stage-tools.ts) | 批次校验、并行或顺序调度以及恢复查询 |
| [`src/tool-dispatch.ts`](src/tool-dispatch.ts) | Pi 工具调用、进度和并发读取，按原顺序返回结果 |
| [`src/stage-loop-guard.ts`](src/stage-loop-guard.ts) | 识别重复读取、纠错和工具失败，控制截断与溢出后的恢复 |
| [`src/model-call.ts`](src/model-call.ts) | 通过 Pi 注册表调用模型及生成摘要，记录重试、用量和耗时 |
| [`src/delivery.ts`](src/delivery.ts) | 无工具请求、文件复核与工程正文逐段核对 |
| [`src/host-replies.ts`](src/host-replies.ts) | Pi 交付队列、取消、状态提示及跨版本计费 |
| [`src/live-stream.ts`](src/live-stream.ts) | 公开正文预览、模型活动计数和工具输出节流 |
| [`src/workflow-state.ts`](src/workflow-state.ts) | 工作流状态、阶段显示和调用诊断 |
| [`src/usage.ts`](src/usage.ts) | 用量、费用和缓存命中率汇总 |
| [`src/receipt.ts`](src/receipt.ts) | 持久化回执、命令结果与可选字段的一致性校验 |
| [`src/criteria.ts`](src/criteria.ts) | 轻量级验收条件匹配（`findCriterionCheck`）、关键词提取与“通过态/证据引用”分离解析 |
| [`src/host-tools.ts`](src/host-tools.ts) | 识别内置和带只读标注的工具，提取操作目标和显示标签 |
| [`src/evidence.ts`](src/evidence.ts) | 登记工具结果、核对工作区副作用并维护证据修订号 |
| [`src/concurrency.ts`](src/concurrency.ts) | 限制工作区指纹计算和文件版本检查的并发数 |
| [`src/evidence-checks.ts`](src/evidence-checks.ts) | 校验直接答复和验收引用的证据，包括必跑命令的成功记录 |
| [`src/retry.ts`](src/retry.ts) | 临时流错误/异常判定与有界退避重试器（`callModelWithRetry`） |
| [`src/workspace.ts`](src/workspace.ts) | 可取消的 Git 变更分批扫描、非 Git 目录指纹与目标文件快照 |
| [`src/pi-budget.ts`](src/pi-budget.ts) | 使用宿主同版本 SDK 公开的预算接口，独立可执行版使用 Pi 内置估算 |
| [`src/context-budget.ts`](src/context-budget.ts) | 计算每个模型的输入窗口、输出余量与压缩条件 |
| [`src/context.ts`](src/context.ts) | 通过具名请求组装上下文，维护历史、工具配对和证据可见性 |
| [`src/contracts.ts`](src/contracts.ts) | 主模型、委派、步骤、澄清、草稿、完成与复核工具的 TypeBox 契约 |
| [`src/profile.ts`](src/profile.ts) | 纯函数式候选模型解析（无语言环境副作用）、角色互换与校验、配置版本校验、原子化写入 `orchestrator.json` 及运行参数更新 |
| [`src/picker.ts`](src/picker.ts) | 角色选择、筛选、键盘和鼠标输入处理 |
| [`src/picker-view.ts`](src/picker-view.ts) | 宽屏和窄屏布局、可见行计算、模型能力和价格展示 |
| [`src/tui-chrome.ts`](src/tui-chrome.ts) | 终端卡片、滚动条、高亮和实时计时格式 |
| [`src/steps-view.ts`](src/steps-view.ts) | 实时步骤卡片与任务回执中的步骤摘要 |
| [`src/diff-view.ts`](src/diff-view.ts) | 文件变更条和只读差异审查器 |
| [`src/terminal-text.ts`](src/terminal-text.ts) | 清理终端控制字符，按显示宽度缩短模型 ID 和路径 |
| [`src/workflow.ts`](src/workflow.ts) | Pi 工作提示、预览、展开的时间线、验收和分角色用量明细 |
| [`src/compact-view.ts`](src/compact-view.ts) | 折叠视图的行数、列宽和快捷键提示 |
| [`src/task-presentation.ts`](src/task-presentation.ts) | 从结构化记录选择文件、检查和执行者，筛选展示用日志 |
| [`src/i18n.ts`](src/i18n.ts) | 系统语言自动识别与中英文双语界面文案目录 |
| [`src/format.ts`](src/format.ts) | Token 数量、美元费用、耗时、短模型名与文本截断的统一工具 |

---

## 测试与文档

在仓库根目录运行测试。集成测试使用离线脚本模型、隔离配置目录和真实 Pi CLI。安装 `expect` 后会同时运行伪终端测试。

```sh
npm install
npm run typecheck
npm test
npm run benchmark
```

离线基准测量大小窗口下的编排、进度消息序列化、最多一万段正文的转发、工作区指纹、展开视图重绘和长会话追问。测试和基准均无需 API 密钥。[查看测量方法和示例结果](docs/orchestrator/verification.md)

[自主调度规格](docs/orchestrator/adaptive-spec.md)对应 `test/direct-work.test.mjs`、`test/delegation.test.mjs` 和 `test/pi-adaptive.test.mjs`。真实 Pi 配合固定模型响应验证文件、命令、流式交付和模型请求数。线上质量、耗时和费用需要在实际模型上另测。

[优化规格与验收指标](docs/orchestrator/spec.md)列出了工程交付、工作区、上下文和成本的验收条件。`node --test test/architecture.test.mjs` 单独检查静态依赖环、主函数复杂度和请求接口。`npm run benchmark` 还对照同一批读取的不同分组方式，检查验收原文交付的输入量不会随对话增长。

回归测试覆盖以下场景。

- `test/dynamic-ui.test.mjs` 覆盖步骤、文件统计、差异审查、交互提问和 RPC 回退。`test/panels.test.mjs` 覆盖设置、检查器和审计翻页。`test/tui.test.mjs` 覆盖折叠结果、并发进度和窄屏展示。
- `test/pi-fixture.mjs` 共享离线 Pi 环境与 RPC 断言。`orchestrator.test.mjs`、`pi-session.test.mjs`、`pi-approval.test.mjs`、`pi-delivery.test.mjs` 分别覆盖命令行、会话、审批和公开交付。
- `test/installed.test.mjs` 从开发仓库外的独立 Git 安装目录启动 Pi，分别在有无外部 SDK 文件时检查注册、正文流和预算估算。
- `test/delivery.test.mjs` 要求客户端先收到第一段，模型才允许继续生成。集成测试覆盖终端、JSON、RPC、纯文本打印、中断、计量和会话恢复。
- `test/runtime.test.mjs` 覆盖 SDK 请求参数、8K 窗口下的证据保留、中断恢复时的重复执行防护、增量正文与工具输出、连续十轮工程任务、Pi 摘要及会话重建。基准测试分别模拟十万次连续工具更新和十万段写入增量。
- 长任务回归：重复失败与正常探索、文件写入后转向、原始上下文有界保留及淘汰证据的重读、精确命令验收
- 单元测试（`test/unit.test.mjs`）：阶段状态流转、验收条件匹配与修订版本校验、`EvidenceLedger` 写入/抛异常/熔断态变更判定、并发读取与结果顺序、大段重复读取折叠、支持取消的 Git 根目录与非 Git 指纹、临时错误重试、格式化辅助及输入缓存命中率计算
- 直接问答（`direct`、`direct-image`）、只读源码/架构分析（`architecture`、`project-analysis`）、缺失文件澄清与读/搜循环收敛（`missing-file-clarify`、`read-loop`、`grep-loop`）
- 规划、执行与验收全流程（`success`、`en-success`）、返工修复（`repair`）、Shell 副作用变更（`shell-mutation`）、大量证据/超长验收正文（`many-evidence-review`、`long-review`）、历史图片轮次（`historical-image`）、宿主拒绝工具（`denied`、`en-denied`）及 `--print` 输出
- 临时 `429` 重试恢复（`transient-retry`）、规划阶段报错（`plan-error`）、非连续格式纠错（`non-consecutive-corrections`）、分角色上下文裁剪与溢出提示（`windows`、`oversize`）、旧版 `maxModelCalls` 迁移（`legacy-call-limit`）、配置无副作用读取、`StageContextState` 前缀稳定性与展开/折叠态缓存命中率 UI 渲染
- 真实终端 PTY 双列选择、模糊筛选、`Esc` 清空筛选、零匹配禁止 `Enter` 保存、`Ctrl+X` 互换角色、`Ctrl+L` 实时语言切换与实时工作流展开（`interactive.exp`、`interactive-picker.exp`、`interactive-picker-empty.exp`、`interactive-en.exp`）
- 窄屏与宽屏布局、粘贴、筛选、鼠标和键盘输入、切换模型后重开历史会话（`test/picker.test.mjs`、`interactive-compact.exp`、`interactive-history.exp`）
- RPC 模型选择、`/orchestrator swap`、`/orchestrator config`、运行中查询 `/orchestrator status`、分支统计 `/orchestrator stats`、执行中 `steer` 转向与热重载升级
- 执行模式、窄屏计划预览、确认期间的文件变更、超时和转向、跨轮确认隔离、会话压缩路由（`test/approval.test.mjs`、`test/interactive-approval.exp`、`test/orchestrator.test.mjs`）
- 取消与超时后重开会话、本地验收查询、必跑命令重试和返工成效（`test/recovery.test.mjs`、`test/audit.test.mjs`、`test/interactive-history.exp` 和 `test/orchestrator.test.mjs`）

更多设计细节与实测记录可查阅：
- [双模型编排设计文档 (`docs/orchestrator/design.md`)](docs/orchestrator/design.md)
- [验证记录与交付计划 (`docs/orchestrator/verification.md`)](docs/orchestrator/verification.md)

---

## 开源协议

[MIT](LICENSE)
