export type LocaleSetting = "auto" | "zh" | "en";
export type Language = "zh" | "en";

let configuredLocale: LocaleSetting = "en";

export function isLocaleSetting(value: unknown): value is LocaleSetting {
  return value === "auto" || value === "zh" || value === "en";
}

export function setLocaleSetting(setting: LocaleSetting = "en") {
  configuredLocale = setting;
}

export function getLocaleSetting(): LocaleSetting {
  return configuredLocale;
}

export function normalizeLanguage(raw?: string): Language | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (!v || v === "c" || v === "posix" || v === "c.utf-8" || v === "c.utf8") return undefined;
  if (v === "zh" || v === "cn" || v === "chinese" || v.startsWith("zh_") || v.startsWith("zh-")) return "zh";
  if (v === "en" || v === "english" || v.startsWith("en_") || v.startsWith("en-")) return "en";
  return undefined;
}

export function parseLocaleInput(raw: string): LocaleSetting | undefined {
  const v = raw.trim().toLowerCase();
  if (v === "auto") return "auto";
  return normalizeLanguage(v);
}

export function detectSystemLanguage(env: NodeJS.ProcessEnv = process.env): Language {
  for (const key of ["LC_ALL", "LC_MESSAGES", "LANG"] as const) {
    const lang = normalizeLanguage(env[key]);
    if (lang) return lang;
  }
  try {
    const intl = Intl.DateTimeFormat().resolvedOptions().locale;
    if (intl.toLowerCase().startsWith("zh")) return "zh";
  } catch {
    // Ignore Intl errors in restricted runtimes.
  }
  return "en";
}

export function resolveLanguage(setting: LocaleSetting = configuredLocale, env: NodeJS.ProcessEnv = process.env): Language {
  const envLang = normalizeLanguage(env.PI_ORCHESTRATOR_LANG);
  if (envLang) return envLang;
  if (setting === "zh" || setting === "en") return setting;
  return detectSystemLanguage(env);
}

const zh = {
  picker: {
    subtitle: "双模型编排配置",
    sharedWindow: (w: string) => `共享窗口 ${w}`,
    plannerRole: "规划/验收",
    executorRole: "执行",
    filterLabel: "筛选: ",
    typeToFilter: (n: number) => `输入筛选 (${n})`,
    modelCount: (n: number) => `${n} 个模型`,
    noMatches: "无匹配模型",
    thinkingPrefix: "思考 ",
    ctxUnit: "上下文",
    outUnit: "输出",
    imageTag: "图片",
    pairLabel: "组合  ",
    hintCols: "← → 切换列",
    hintNav: "↑ ↓ 选择",
    hintFilter: "输入筛选",
    hintTab: "Tab 思考级别",
    hintSwap: "Ctrl+X 互换",
    hintLang: "Ctrl+L EN",
    hintSave: "Enter 保存",
    hintClearFilter: "Esc 清除筛选",
    hintCancel: "Esc 取消",
    clearFilterToSave: "存在无匹配筛选，请先按 Esc 清除后再保存",
    blockedMessage: "选择模型组合",
  },
  workflow: {
    aborted: "× 编排已中止",
    waiting: "等待编排启动…",
    working: { plan: "正在规划", execute: "执行者正在工作", review: "正在验收" },
    earlierStages: (n: number) => `… 已折叠前 ${n} 个阶段`,
    retryIn: (s: number) => `${s} 秒后重试`,
    stagePlan: "规划",
    stageExecute: "执行",
    stageReview: "验收",
    repairBadge: (n: number) => `返工×${n}`,
    callsCount: (n: number) => `${n} 次调用`,
    contextBudget: (used: string, total: string) => `上下文 ${used}/${total}`,
    toolCallsCount: (n: number) => `${n} 次工具调用`,
    omittedItems: (n: number) => `… 另 ${n} 项`,
    retrying: (attempt: number, max: number, reason: string) =>
      `临时错误，正在第 ${attempt}/${max} 次重试 (${reason})`,
    modelWaiting: "等待模型响应",
    modelThinking: "正在思考",
    modelGenerating: "正在生成",
    modelReplyReady: "回复已就绪",
    criteriaHeader: "验收条件",
    usageHeader: "角色用量",
    usageRow: (label: string, model: string, calls: number, inp: string, out: string, cache: string, cost: string) =>
      `${label}  ${model} · ${calls} 次 · ${inp}/${out} tok${cache ? ` · 缓存 ${cache}` : ""}${cost ? ` · ${cost}` : ""}`,
    cacheHitRate: (percent: number, hit: string, total: string) =>
      `输入缓存命中率 ${percent}%（${hit} / ${total} tok）`,
    transportDiagnostics: (count: number, fallbacks: number, fallbackTransport?: string, firstEvent?: string, reason?: string) => {
      const head = fallbacks > 0
        ? `传输回退 ×${fallbacks}${fallbackTransport ? ` → ${fallbackTransport}` : ""}`
        : `传输诊断 ×${count}`;
      const parts = [head];
      if (firstEvent) parts.push(`最慢首包 ${firstEvent}`);
      if (reason) parts.push(reason);
      return parts.join(" · ");
    },
    statusLabels: {
      answered: "✓ 规划者已回复",
      accepted: "✓ 已验收",
      partial: "! 未通过验收",
      steered: "↻ 已按新指令中断",
    },
    expandHint: "展开详情",
  },
  run: {
    steerDefault: "用户补充了要求，本次执行已中断并准备按新指令重新规划。",
    phases: {plan: "正在思考", execute: "正在执行", review: "正在验收"},
    titles: {
      plan: "Orchestrator · 分析请求",
      execute: "Orchestrator → Executor · 指派任务",
      review: "Executor → Orchestrator · 提交验收",
      repair: "Orchestrator → Executor · 返工",
    },
    actionFailed: "（失败）",
    actionDone: "（已执行）",
    actionInterrupted: "（已中断，结果未知）",
    verifyInterrupted: "中断的操作可能已经产生副作用。请先核对目标和工作区，再决定是否重试。",
    repeatedFailure: (target: string, reason: string) => `${target} 在没有观察到进展时反复失败：${reason}`,
    commandPageRepeat: "该命令片段已完整保存在当前上下文中。请换一个偏移量继续，或先核对已恢复的目标；不要重复读取同一片段。",
    notAcceptedPrefix: "未通过验收。",
    recentActionsLabel: "最近的工具记录：",
    steeredActionsLabel: "中断前已记录的操作：",
    modelUnavailable: (name: string) => `模型不可用：${name}`,
    imageUnsupported: (name: string) => `${name} 不支持本次上下文中的图片。`,
    retryProgress: (phase: string, model: string, attempt: number, max: number) =>
      `${phase} · ${model} · 重试 (${attempt}/${max})`,
    budgetProgress: (phase: string, model: string, est: number, win: number) =>
      `${phase} · ${model} · 约 ${est} / ${win} tokens`,
    noResponse: (model: string, stage: string) => `${model} (${stage}): 未收到模型响应`,
    plainTextIssue: "模型提交了普通文本。",
    validationFailed: (tool: string, issue: string) => `${tool} 校验失败：${issue}`,
    maxRepairsReached: "已达到返工次数上限。",
    timedOut: "任务超时。",
  },
  ext: {
    commandDescription: "选择并启用规划与执行模型；status 查看用量；swap 互换角色；config 调整语言/返工/超时",
    noAvailableModels: "没有可用的实体对话模型。请检查 /login 和 /scoped-models。",
    usageError: "用法：/orchestrator [规划供应商/模型 执行供应商/模型 | status | swap | config]",
    rolePlanner: "规划与验收",
    roleExecutor: "执行",
    selectModelTitle: (label: string) => `选择${label}模型`,
    selectThinkingTitle: (label: string) => `${label}思考级别`,
    waitIdleChange: "当前任务完成后可更换模型。",
    waitIdleSwap: "当前任务完成后可互换模型。",
    waitIdleConfig: "当前任务完成后可修改配置。",
    enableFailed: "配置已保存，但 Pi 未能启用组合。",
    enabledNotify: (planner: string, executor: string) => `已启用 Orchestrator · ${planner} → ${executor}`,
    swappedNotify: (planner: string, executor: string) => `已互换角色 · ${planner} → ${executor}`,
    configUsage: "用法：/orchestrator config [repair <0-5>] [timeout <0|1-3600>] [lang <auto|zh|en>]",
    configIntError: (key: string, raw: string) => `${key} 参数必须为整数：${raw}`,
    configUnknownKey: (key: string) => `未知配置项：${key}（支持 repair、timeout、lang）`,
    configLangError: (raw: string) => `lang 必须为 auto、zh 或 en：${raw}`,
    configPromptTitle: "调整 Orchestrator 运行参数",
    configRepairOption: (cur: number) => `最大返工次数 (当前 ${cur}, 范围 0-5)`,
    configTimeoutOption: (cur: number) => `任务超时秒数 (当前 ${cur === 0 ? "不限时" : cur + "s"}, 0 表示不限时, 范围 1-3600)`,
    configLangOption: (cur: string) => `界面语言 (当前 ${cur}, 可选 auto/zh/en)`,
    configRepairInput: "最大验收返工次数 (0-5)",
    configTimeoutInput: "单次任务超时秒数 (0 表示不限时，或 1-3600)",
    configLangInput: "选择界面语言",
    configRepairIntError: "请输入 0 至 5 的整数。",
    configTimeoutIntError: "请输入 0（不限时）或 1 至 3600 的整数。",
    configUpdated: (parts: string[]) => `已更新配置 · ${parts.join(" · ")}`,
    repairLabel: (n: number) => `返工上限=${n}`,
    timeoutLabel: (n: number) => n === 0 ? "超时=不限时" : `超时=${n}s`,
    langLabel: (l: string) => `语言=${l}`,
    statusActive: "已启用",
    statusInactive: "未启用（请用 /model orchestrator 切换）",
    statusHeader: (state: string) => `状态：${state}`,
    statusPlanner: (info: string) => `规划与验收：${info}`,
    statusExecutor: (info: string) => `执行：${info}`,
    statusShared: (win: string, repairs: number, timeout: number, locale: string, lang: Language) =>
      `共享窗口：${win} tokens · 返工上限 ${repairs} 次 · 超时 ${timeout === 0 ? "不限时" : timeout + "s"} · 语言 ${locale} (${lang})`,
    statusLastTask: (statusText: string, dur: string) => `最近任务：${statusText}${dur}`,
    statusUnknownCost: "费用未知",
    statusRoleRow: (label: string, model: string, calls: number, total: number, inp: number, out: number, cache: number, cost: string) =>
      `  ${label} ${model} · ${calls} 次 · ${total} tokens (in ${inp}/out ${out}${cache ? `/cache ${cache}` : ""}) · ${cost}`,
    statusNames: {
      answered: "规划者已回复",
      accepted: "已验收",
      partial: "未通过验收",
      steered: "按新指令中断",
    },
    statusRolePlanner: "规划",
    statusRoleExecutor: "执行",
    autocomplete: {
      status: "查看当前模型组合、窗口容量与最近任务用量",
      swap: "互换规划与执行模型角色",
      config: "调整语言 (lang)、返工次数 (repair) 与超时 (timeout)",
      repair: "最大验收返工次数",
      timeout: "单次任务超时秒数（0 表示不限时）",
      lang: "界面语言 (auto/zh/en)",
      pickPlanner: "指定规划模型",
      pickExecutor: "指定执行模型",
    },
    runMismatch: "编排调用与本轮输入不匹配。",
    missingUserEntry: "缺少当前用户消息。",
    interruptedPrevious: "上一次执行中断。请检查已有改动，再发送新要求以继续。",
    retryWorking: (base: string, attempt: number, max: number) => `${base} · 重试 (${attempt}/${max})`,
  },
  profile: {
    unavailableModel: (role: string, id: string) => `${role} 模型不可用或不在当前模型范围内：${id}。请检查 /login 或 /scoped-models。`,
    unsupportedThinking: (id: string, level: string) => `${id} 不支持思考级别 ${level}`,
    unknownVersion: "无法识别配置版本",
    readFailed: (msg: string) => `读取 orchestrator.json 失败：${msg}`,
    missingProfile: "请先运行 /orchestrator 选择规划与执行模型，或同时指定两个模型参数。",
    settingRange: (key: string, min: number, max: number) => `${key} 必须在 ${min} 至 ${max} 之间`,
    deadlineRange: (min: number, max: number) => `deadlineSeconds 必须为 0（不限时）或 ${min + 1} 至 ${max} 的整数`,
    invalidLocale: (val: unknown) => `locale 必须为 auto、zh 或 en：${String(val)}`,
  },
  context: {
    missingRequest: "缺少本轮用户请求。",
    windowTooSmall: (modelId: string, win: number, used: number) =>
      `${modelId} 的上下文窗口为 ${win} tokens，本轮请求、指令、交接内容及最近工具结果预计需要 ${used} tokens，无法为回复留出空间。`,
  },
  provider: {
    missingResult: "找不到当前任务对应的工具结果。",
    emptyResult: "编排工具没有返回正文。",
    notEnabled: "请用 /orchestrator 启用组合，并允许 orchestrate_run 工具。",
  },
};

const en: typeof zh = {
  picker: {
    subtitle: "Dual-Model Setup",
    sharedWindow: (w: string) => `Shared ${w}`,
    plannerRole: "Plan / Review",
    executorRole: "Execute",
    filterLabel: "Filter: ",
    typeToFilter: (n: number) => `Type to filter (${n})`,
    modelCount: (n: number) => `${n} models`,
    noMatches: "No matching models",
    thinkingPrefix: "Thinking ",
    ctxUnit: "ctx",
    outUnit: "out",
    imageTag: "img",
    pairLabel: "Pair  ",
    hintCols: "← → column",
    hintNav: "↑ ↓ select",
    hintFilter: "type to filter",
    hintTab: "Tab thinking",
    hintSwap: "Ctrl+X swap",
    hintLang: "Ctrl+L 中文",
    hintSave: "Enter save",
    hintClearFilter: "Esc clear filter",
    hintCancel: "Esc cancel",
    clearFilterToSave: "Clear empty filter (Esc) before saving",
    blockedMessage: "Select model pairing",
  },
  workflow: {
    aborted: "× Orchestration aborted",
    waiting: "Waiting for orchestrator…",
    working: { plan: "Orchestrator is planning", execute: "Executor is working", review: "Orchestrator is reviewing" },
    earlierStages: (n: number) => `… ${n} earlier stages`,
    retryIn: (s: number) => `retry in ${s}s`,
    stagePlan: "Plan",
    stageExecute: "Execute",
    stageReview: "Review",
    repairBadge: (n: number) => `Repair×${n}`,
    callsCount: (n: number) => `${n} calls`,
    contextBudget: (used: string, total: string) => `ctx ${used}/${total}`,
    toolCallsCount: (n: number) => `${n} tool calls`,
    omittedItems: (n: number) => `… +${n} more`,
    retrying: (attempt: number, max: number, reason: string) =>
      `Transient error, retry ${attempt}/${max} (${reason})`,
    modelWaiting: "Waiting for model response",
    modelThinking: "Thinking",
    modelGenerating: "Generating",
    modelReplyReady: "Reply ready",
    criteriaHeader: "Acceptance Criteria",
    usageHeader: "Role Usage",
    usageRow: (label: string, model: string, calls: number, inp: string, out: string, cache: string, cost: string) =>
      `${label}  ${model} · ${calls} calls · ${inp}/${out} tok${cache ? ` · cache ${cache}` : ""}${cost ? ` · ${cost}` : ""}`,
    cacheHitRate: (percent: number, hit: string, total: string) =>
      `Input cache hit rate ${percent}% (${hit} / ${total} tok)`,
    transportDiagnostics: (count: number, fallbacks: number, fallbackTransport?: string, firstEvent?: string, reason?: string) => {
      const head = fallbacks > 0
        ? `Transport fallback ×${fallbacks}${fallbackTransport ? ` → ${fallbackTransport}` : ""}`
        : `Transport diagnostics ×${count}`;
      const parts = [head];
      if (firstEvent) parts.push(`slowest first event ${firstEvent}`);
      if (reason) parts.push(reason);
      return parts.join(" · ");
    },
    statusLabels: {
      answered: "✓ Answered by planner",
      accepted: "✓ Accepted",
      partial: "! Not accepted",
      steered: "↻ Interrupted by steering",
    },
    expandHint: "expand details",
  },
  run: {
    steerDefault: "User provided new steering instructions; interrupted this run to replan.",
    phases: {plan: "Planning", execute: "Executing", review: "Reviewing"},
    titles: {
      plan: "Orchestrator · Analyze request",
      execute: "Orchestrator → Executor · Assign task",
      review: "Executor → Orchestrator · Submit for review",
      repair: "Orchestrator → Executor · Repair",
    },
    actionFailed: " (failed)",
    actionDone: " (done)",
    actionInterrupted: " (interrupted; outcome unknown)",
    verifyInterrupted: "Interrupted operations may have taken effect. Check their targets and the workspace before retrying.",
    repeatedFailure: (target: string, reason: string) => `${target} failed repeatedly without observed progress: ${reason}`,
    commandPageRepeat: "That interrupted-command slice is already fully present in this context. Read a different offset, or check the recovered target; do not fetch the same slice again.",
    notAcceptedPrefix: "Not accepted. ",
    recentActionsLabel: "Recent tool records: ",
    steeredActionsLabel: "Operations recorded before interruption: ",
    modelUnavailable: (name: string) => `Model unavailable: ${name}`,
    imageUnsupported: (name: string) => `${name} does not support images in this context.`,
    retryProgress: (phase: string, model: string, attempt: number, max: number) =>
      `${phase} · ${model} · retry (${attempt}/${max})`,
    budgetProgress: (phase: string, model: string, est: number, win: number) =>
      `${phase} · ${model} · ~${est} / ${win} tokens`,
    noResponse: (model: string, stage: string) => `${model} (${stage}): no model response received`,
    plainTextIssue: "Model responded with plain text.",
    validationFailed: (tool: string, issue: string) => `${tool} validation failed: ${issue}`,
    maxRepairsReached: "Maximum repair rounds reached.",
    timedOut: "Task timed out.",
  },
  ext: {
    commandDescription: "Configure planner & executor models; status; swap roles; config lang/repair/timeout",
    noAvailableModels: "No usable chat models available. Check /login and /scoped-models.",
    usageError: "Usage: /orchestrator [planner/model executor/model | status | swap | config]",
    rolePlanner: "Planner & Reviewer",
    roleExecutor: "Executor",
    selectModelTitle: (label: string) => `Select ${label} model`,
    selectThinkingTitle: (label: string) => `${label} thinking level`,
    waitIdleChange: "Finish the current task before changing models.",
    waitIdleSwap: "Finish the current task before swapping roles.",
    waitIdleConfig: "Finish the current task before updating settings.",
    enableFailed: "Saved configuration, but Pi could not enable orchestrator.",
    enabledNotify: (planner: string, executor: string) => `Orchestrator enabled · ${planner} → ${executor}`,
    swappedNotify: (planner: string, executor: string) => `Swapped roles · ${planner} → ${executor}`,
    configUsage: "Usage: /orchestrator config [repair <0-5>] [timeout <0|1-3600>] [lang <auto|zh|en>]",
    configIntError: (key: string, raw: string) => `${key} must be an integer: ${raw}`,
    configUnknownKey: (key: string) => `Unknown setting: ${key} (supported: repair, timeout, lang)`,
    configLangError: (raw: string) => `lang must be auto, zh, or en: ${raw}`,
    configPromptTitle: "Orchestrator Settings",
    configRepairOption: (cur: number) => `Max repair rounds (current ${cur}, range 0-5)`,
    configTimeoutOption: (cur: number) => `Task timeout in seconds (current ${cur === 0 ? "unlimited" : cur + "s"}, 0 disables, range 1-3600)`,
    configLangOption: (cur: string) => `UI language (current ${cur}, options: auto/zh/en)`,
    configRepairInput: "Max repair rounds (0-5)",
    configTimeoutInput: "Task timeout in seconds (0 for no limit, or 1-3600)",
    configLangInput: "Select UI language",
    configRepairIntError: "Enter an integer between 0 and 5.",
    configTimeoutIntError: "Enter 0 (no limit) or an integer between 1 and 3600.",
    configUpdated: (parts: string[]) => `Settings updated · ${parts.join(" · ")}`,
    repairLabel: (n: number) => `maxRepairRounds=${n}`,
    timeoutLabel: (n: number) => n === 0 ? "timeout=unlimited" : `timeout=${n}s`,
    langLabel: (l: string) => `lang=${l}`,
    statusActive: "Active",
    statusInactive: "Inactive (switch via /model orchestrator)",
    statusHeader: (state: string) => `Status: ${state}`,
    statusPlanner: (info: string) => `Planner & Reviewer: ${info}`,
    statusExecutor: (info: string) => `Executor: ${info}`,
    statusShared: (win: string, repairs: number, timeout: number, locale: string, lang: Language) =>
      `Shared window: ${win} tokens · maxRepairRounds ${repairs} · timeout ${timeout === 0 ? "unlimited" : timeout + "s"} · lang ${locale} (${lang})`,
    statusLastTask: (statusText: string, dur: string) => `Last task: ${statusText}${dur}`,
    statusUnknownCost: "cost unknown",
    statusRoleRow: (label: string, model: string, calls: number, total: number, inp: number, out: number, cache: number, cost: string) =>
      `  ${label} ${model} · ${calls} calls · ${total} tokens (in ${inp}/out ${out}${cache ? `/cache ${cache}` : ""}) · ${cost}`,
    statusNames: {
      answered: "Answered by planner",
      accepted: "Accepted",
      partial: "Not accepted",
      steered: "Interrupted by steering",
    },
    statusRolePlanner: "Planner ",
    statusRoleExecutor: "Executor",
    autocomplete: {
      status: "Show active pairing, context windows, and last task usage",
      swap: "Swap Planner and Executor models",
      config: "Configure UI language (lang), repair rounds (repair), and timeout",
      repair: "Max repair rounds",
      timeout: "Task timeout in seconds (0 disables)",
      lang: "UI language (auto/zh/en)",
      pickPlanner: "Set planner model",
      pickExecutor: "Set executor model",
    },
    runMismatch: "Orchestrator call does not match the current input.",
    missingUserEntry: "Missing current user message.",
    interruptedPrevious: "Previous execution was interrupted. Inspect existing workspace changes and send a new message to continue.",
    retryWorking: (base: string, attempt: number, max: number) => `${base} · retry (${attempt}/${max})`,
  },
  profile: {
    unavailableModel: (role: string, id: string) => `${role} model unavailable or out of scope: ${id}. Check /login or /scoped-models.`,
    unsupportedThinking: (id: string, level: string) => `${id} does not support thinking level ${level}`,
    unknownVersion: "Unrecognized profile version",
    readFailed: (msg: string) => `Failed to read orchestrator.json: ${msg}`,
    missingProfile: "Run /orchestrator to select planner and executor models first, or pass both flags.",
    settingRange: (key: string, min: number, max: number) => `${key} must be between ${min} and ${max}`,
    deadlineRange: (min: number, max: number) => `deadlineSeconds must be 0 (no limit) or an integer between ${min + 1} and ${max}`,
    invalidLocale: (val: unknown) => `locale must be auto, zh, or en: ${String(val)}`,
  },
  context: {
    missingRequest: "Missing current user request.",
    windowTooSmall: (modelId: string, win: number, used: number) =>
      `${modelId} has a context window of ${win} tokens, and this request, instructions, handoff, and latest tool output require ~${used} tokens with no room left for a reply.`,
  },
  provider: {
    missingResult: "Could not match the tool result to the active orchestration task.",
    emptyResult: "Orchestrator tool returned empty content.",
    notEnabled: "Enable the pairing with /orchestrator and allow the orchestrate_run tool.",
  },
};

const catalogs = {zh, en} as const;

export function t(lang: Language = resolveLanguage()) {
  return catalogs[lang];
}
