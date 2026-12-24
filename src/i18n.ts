export type LocaleSetting = "auto" | "zh" | "en";
export type Language = "zh" | "en";
type ContextLimit = { model: string; window: number; modelWindow: number; used: number; inputLimit: number; reserve: number };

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
  audit: {
    title: (position: number) => position === 1 ? "最近任务" : `倒数第 ${position} 个任务`,
    usage: "用法 /orchestrator audit [序号]，1 表示最近任务，2 表示上一个任务。",
    empty: "当前分支没有对应的任务记录。",
    running: "任务仍在运行。用 /orchestrator status 查看进度，或用 /orchestrator audit 2 查看上一个任务。",
    hint: "用 /orchestrator audit 查看本次验收记录。",
    decisions: { approved: "已同意", declined: "已保留计划", unavailable: "界面无法确认", interrupted: "确认中断" },
    actions: "关键操作",
    effects: { write: "写入工具已完成", changed: "检测到工作区变化", unknown: "工作区影响未知" },
    pending: "未执行",
    states: { passed: "通过", missing: "未找到执行记录", stale: "变更后未重跑", failed: "失败",
      interrupted: "已中断，结果未知", unverified: "缺少可信退出状态" },
    gaps: (n: number) => `还有 ${n} 条必跑命令缺少有效的成功记录。`,
    next: "请先核对失败或中断的操作，再按验收要求验证最终改动。",
  },
  mode: {
    label: "执行模式",
    names: { auto: "自动执行", ask: "确认后执行", plan: "仅看计划" },
    override: (mode: string) => `本次启动参数 --orchestrator-mode ${mode} 优先于已保存的执行模式。`,
    waiting: "等待确认计划",
    waitTime: "等待确认",
    title: "是否交给执行者？",
    scope: (model: string, repairs: number) => `允许 ${model} 使用已启用的工具完成本次任务，最多返工 ${repairs} 轮。实际操作可能包含计划外的命令。`,
    steps: "计划步骤",
    commands: "必跑命令",
    keep: "仅保留计划",
    run: "执行计划",
    keys: "↑↓ 滚动 · ←→ 选择 · Enter 确认 · Esc 保留计划",
    plan: "仅生成计划，未启动执行者。",
    declined: "已保留计划，未启动执行者。",
    unavailable: "当前界面无法确认，已保留计划，未启动执行者。",
    next: "要执行，请在交互式 Pi 中用 /orchestrator config mode ask 切换模式，或以 --orchestrator-mode ask 启动，然后重新发送任务。",
    retry: "可调整要求后重新发送，届时会再次请你确认。",
    plannedCount: (n: number) => `仅计划 ${n}`,
    stats: (yes: number, no: number, unavailable: number, interrupted: number, wait: string) =>
      `计划确认 · 同意 ${yes} · 保留计划 ${no} · 无法确认 ${unavailable} · 中断 ${interrupted} · 等待 ${wait}`,
  },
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
    invalidReceipt: "编排记录不完整，已跳过详情。",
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
    contextReduced: "已裁剪上下文",
    costSoFar: (cost: string) => `累计 ${cost}`,
    toolCallsCount: (n: number) => `${n} 次工具调用`,
    exitCode: (code: number) => `退出码 ${code}`,
    unknownOutcome: "结果未知",
    batchCount: (done: number, total: number) => `已完成 ${done}/${total}`,
    criteriaPassed: (n: number) => `${n}/${n} 项通过`,
    failures: (n: number) => `${n} 次工具失败`,
    retries: (n: number) => `${n} 次模型重试`,
    firstEvent: (time: string) => `最慢首包 ${time}`,
    blocked: "! 验收受阻",
    repairsExhausted: "! 返工次数已用完",
    currentTask: "当前任务",
    unused: "未调用",
    earlierOperations: (n: number) => `… 另有 ${n} 条工具记录，任务结束后可查看`,
    omittedItems: (n: number) => `… 另 ${n} 项`,
    retrying: (attempt: number, max: number, reason: string) =>
      `临时错误，正在第 ${attempt}/${max} 次重试 (${reason})`,
    modelWaiting: "等待模型响应",
    modelThinking: "正在思考",
    modelGenerating: "正在生成",
    modelReplyReady: "回复已就绪",
    summarizing: "Pi 正在总结早期规划记录",
    answerPreview: "正文预览 · 生成中",
    streamed: (n: number) => n + " 字符",
    resume: { length: "输出被截断，正在拆分并继续", overflow: "上下文溢出，正在压缩重试" },
    estimated: "估算",
    sessionTotal: "当前分支累计",
    lastRequest: "上次请求 输入/输出",
    contextReasons: {
      threshold: "达到 Pi 压缩阈值", capacity: "窗口空间不足", overflow: "供应商报告溢出",
      length: "输出提前结束", images: "模型不支持历史图片", output: "工具结果已缩略",
    },
    rebuild: {
      restore: "恢复会话", branch: "切换分支或历史改变", model: "模型改变", profile: "角色环境或工具改变",
      interrupted: "上轮中断", threshold: "Pi 自动压缩", overflow: "Pi 溢出压缩", manual: "手动压缩",
    },
    rebuilt: "已重建规划上下文",
    files: "写入的文件",
    reviewing: "正在核对验收条件",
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
      planned: "○ 仅计划，未执行",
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
    actionSeparator: "、",
    checkLogin: "请检查供应商密钥，或用 /login 重新登录。",
    checkAccess: "请确认账号有权使用该模型，或用 /orchestrator 切换模型。",
    checkQuota: "请检查供应商账户的可用额度，或用 /orchestrator 切换模型。",
    rateLimited: "供应商限制了请求频率。请稍后重试，或用 /orchestrator 切换模型。",
    checkNetwork: "请检查网络连接和供应商服务状态。",
    outputCutShort: "模型达到输出上限，回复不完整。请缩小本次任务范围，或选择输出上限更高的模型。",
    contextFull: "压缩后仍然超过上下文上限。请缩短输入，或用 /orchestrator 选择上下文窗口更大的模型。",
    verifyInterrupted: "中断的操作可能已经产生副作用。请先核对目标和工作区，再决定是否重试。",
    repeatedFailure: (target: string, reason: string) => `${target} 在没有观察到进展时反复失败：${reason}`,
    commandPageRepeat: "当前上下文已包含这次中断操作的完整片段。请换一个偏移量继续，或先核对已恢复的目标。",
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
    commandDescription: "选择双模型组合 · status 任务状态 · audit 验收记录 · stats 分支统计 · swap 互换角色 · config 配置",
    noAvailableModels: "没有可用的实体对话模型。请检查 /login 和 /scoped-models。",
    usageError: "用法：/orchestrator [规划供应商/模型 执行供应商/模型 | status | audit [n] | stats [pairs] | swap | config | help]",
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
    configUsage: "用法：/orchestrator config [mode <auto|ask|plan>] [stream <on|off>] [repair <0-5>] [timeout <0|1-3600>] [lang <auto|zh|en>]",
    invalidStream: "stream 只接受 on 或 off，配置文件中的 streamFinal 必须是布尔值。",
    streamLabel: "正文流式输出",
    writing: "规划者正在生成正文",
    verified: "已核对回答依据",
    firstText: (time: string) => "首段 " + time,
    textDeltas: (count: number) => "原生正文增量 " + count + " 段",
    delivery: {
      pending: "尚未记录正文交付结果", streamed: "正文已流式交付", single: "模型一次返回了完整正文",
      fallback: "已回退到核验后的简答", interrupted: "正文生成中断，未保存草稿",
    },
    streamOn: "开启 · 额外调用一次规划者",
    streamOff: "关闭 · 直接交付核验结果",
    streamOverride: "本次启动参数 --orchestrator-stream 优先于已保存的设置。",
    invalidMode: "执行模式必须为 auto、ask 或 plan。请检查 --orchestrator-mode 或使用 /orchestrator config mode 设置。",
    configIntError: (key: string, raw: string) => `${key} 参数必须为整数：${raw}`,
    configUnknownKey: (key: string) => `未知配置项：${key}（支持 mode、stream、repair、timeout、lang）`,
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
    statusNeedsSetup: "模型组合尚未就绪",
    statusAvailable: (n: number) => `当前范围内有 ${n} 个可用模型。`,
    savedPair: (planner: string, executor: string) => `已保存组合 · ${planner} → ${executor}`,
    roleOverrides: (flags: string) => `本次启动参数优先于已保存的角色配置 · ${flags}`,
    languageOverride: (lang: Language) => `当前进程使用 PI_ORCHESTRATOR_LANG=${lang}。移除该环境变量后，保存的语言设置才会生效。`,
    effectivePair: (planner: string, executor: string) => `实际使用 · ${planner} → ${executor}`,
    statusInactive: "未启用（请用 /model orchestrator 切换）",
    statusHeader: (state: string) => `状态：${state}`,
    statusPlanner: (info: string) => `规划与验收：${info}`,
    statusExecutor: (info: string) => `执行：${info}`,
    statusShared: (win: string, repairs: number, timeout: number, locale: string, lang: Language) =>
      `共享窗口：${win} tokens · 返工上限 ${repairs} 次 · 超时 ${timeout === 0 ? "不限时" : timeout + "s"} · 语言 ${locale} (${lang})`,
    statusLastTask: (statusText: string, dur: string) => `最近任务：${statusText}${dur}`,
    statusUnknownCost: "费用未知",
    knownCost: (amount: string) => `已知费用 ${amount}（部分缺失）`,
    emptyStats: "当前分支还没有可统计的编排记录。",
    emptyPairs: "当前分支还没有可比较的执行任务。用 /orchestrator stats 查看全部任务。",
    pairsHeader: (n: number) => `当前分支 · ${n} 组模型 · 规划与验收 → 执行`,
    perAccepted: (amount: string) => `每项通过任务分摊 ${amount}`,
    statsTotal: "合计",
    statsHeader: (n: number, duration: string) => `当前分支 · ${n} 次任务 · 累计 ${duration}`,
    statsOutcomes: (answers: number, accepted: number, partial: number, steered: number) =>
      `直接回复 ${answers} · 已验收 ${accepted} · 未通过 ${partial} · 中途转向 ${steered}`,
    statsExecution: (n: number, first: number, failed: number) => `进入执行 ${n} · 首轮通过 ${first} · 最终未通过 ${failed}`,
    statsRecovered: (ok: number, attempts: number) => `返工后通过 ${ok}/${attempts}`,
    statsUnknownRounds: (n: number) => `通过但轮次未知 ${n}`,
    statsAverage: (elapsed: string) => `平均耗时 ${elapsed}（扣除确认等待）`,
    statsRepairs: (n: number) => `返工 ${n} 轮`,
    statusRoleRow: (label: string, model: string, calls: number, total: number, inp: number, out: number, cache: number, cost: string) =>
      `  ${label} ${model} · ${calls} 次 · ${total} tokens (in ${inp}/out ${out}${cache ? `/cache ${cache}` : ""}) · ${cost}`,
    statusNames: {
      answered: "规划者已回复",
      planned: "仅计划，未执行",
      accepted: "已验收",
      partial: "未通过验收",
      steered: "按新指令中断",
    },
    statusRolePlanner: "规划",
    statusRoleExecutor: "执行",
    autocomplete: {
      help: "查看命令和参数说明",
      status: "查看模型组合和当前或最近任务的用量",
      audit: "查看验收条件、必跑命令、操作和失败原因，可指定倒数第几个任务",
      stats: "汇总当前分支的任务结果、返工、耗时和用量",
      pairs: "按历史模型组合比较执行结果、耗时和费用",
      swap: "互换已保存的规划与执行模型",
      config: "调整执行模式、正文流式输出、语言、返工次数与超时",
      repair: "最大验收返工次数",
      timeout: "单次任务超时秒数（0 表示不限时）",
      lang: "界面语言 (auto/zh/en)",
      pickPlanner: "指定规划模型",
      pickExecutor: "指定执行模型",
    },
    runMismatch: "编排调用与本轮输入不匹配。",
    missingUserEntry: "缺少当前用户消息。",
    interruptedPrevious: "上一次执行中断。请检查已有改动，再发送新要求以继续。",
    missingReceipt: "没有完成记录，结果未知。",
    cancelledTask: "已取消",
    noDispatchedWork: "未记录可能改动工作区的工具调用。",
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
    noOutputRoom: "Pi 仅能为本次回复分配 1 个 token。请核对模型窗口和输出上限，或改用更大的窗口。",
    windowTooSmall: ({ model, window, modelWindow, used, inputLimit, reserve }: ContextLimit) =>
      `${model} 预计输入约 ${used} token，超过本次输入上限 ${inputLimit}。` +
      (window < modelWindow ? `溢出重试时，窗口从 ${modelWindow} 缩小到 ${window} token。` : `窗口为 ${window} token。`) +
      `已为回复预留 ${reserve} token。请缩短请求、减少附件，或用 /orchestrator 选择窗口更大的模型。`,
  },
  provider: {
    missingResult: "找不到当前任务对应的工具结果。",
    invalidResult: "无法核对任务记录。请先检查已有改动，再决定是否重试。",
    emptyResult: "编排工具没有返回正文。",
    interrupted: "正文生成中断，未保存不完整的回答。可用 /orchestrator audit 核对任务结果。",
    changed: "引用的文件在生成正文时发生了变化，请重新核实。",
    timedOut: "生成正文时任务超时。可用 /orchestrator audit 核对已经完成的工作。",
    notEnabled: "请用 /orchestrator 启用组合，并允许 orchestrate_run 工具。",
  },
};

const en: typeof zh = {
  audit: {
    title: (position: number) => position === 1 ? "Last task" : `Task #${position} (newest first)`,
    usage: "Usage /orchestrator audit [number]. Use 1 for the latest task, 2 for the preceding task.",
    empty: "No matching task on this branch.",
    running: "Task in progress. Use /orchestrator status for progress or /orchestrator audit 2 for the preceding task.",
    hint: "Use /orchestrator audit to inspect this task.",
    decisions: { approved: "Approved", declined: "Kept plan", unavailable: "No confirmation UI", interrupted: "Approval interrupted" },
    actions: "Key operations",
    effects: { write: "Write completed", changed: "Workspace change detected", unknown: "Workspace impact unknown" },
    pending: "Not run",
    states: { passed: "Passed", missing: "No matching run", stale: "Outdated after changes", failed: "Failed",
      interrupted: "Interrupted, outcome unknown", unverified: "No confirmed exit status" },
    gaps: (n: number) => `${n} required command${n === 1 ? " lacks" : "s lack"} a current success record.`,
    next: "Inspect any failed or interrupted operations before verifying the final changes.",
  },
  mode: {
    label: "Execution mode",
    names: { auto: "Run automatically", ask: "Ask before execution", plan: "Plan only" },
    override: (mode: string) => `--orchestrator-mode ${mode} overrides the saved mode for this process.`,
    waiting: "Waiting for plan approval",
    waitTime: "Approval wait",
    title: "Send this plan to the executor?",
    scope: (model: string, repairs: number) => `Allow ${model} to use enabled tools for this task and up to ${repairs} repair round${repairs === 1 ? "" : "s"}. It may run additional commands.`,
    steps: "Plan",
    commands: "Required commands",
    keep: "Keep plan only",
    run: "Run plan",
    keys: "↑↓ scroll · ←→ choose · Enter confirm · Esc keep plan",
    plan: "Plan only. The executor did not start.",
    declined: "Plan kept. The executor did not start.",
    unavailable: "Approval is unavailable in this interface. The executor did not start.",
    next: "To run it, use /orchestrator config mode ask in interactive Pi or launch with --orchestrator-mode ask, then send the task again.",
    retry: "You can revise the request and send it again for approval.",
    plannedCount: (n: number) => `Plan only ${n}`,
    stats: (yes: number, no: number, unavailable: number, interrupted: number, wait: string) =>
      `Plan approval · Approved ${yes} · Declined ${no} · Unavailable ${unavailable} · Interrupted ${interrupted} · Wait ${wait}`,
  },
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
    invalidReceipt: "Incomplete orchestration record. Details unavailable.",
    waiting: "Waiting for orchestrator…",
    working: { plan: "Orchestrator is planning", execute: "Executor is working", review: "Orchestrator is reviewing" },
    earlierStages: (n: number) => `… ${n} earlier stages`,
    retryIn: (s: number) => `retry in ${s}s`,
    stagePlan: "Plan",
    stageExecute: "Execute",
    stageReview: "Review",
    repairBadge: (n: number) => `Repair×${n}`,
    callsCount: (n: number) => `${n} call${n === 1 ? "" : "s"}`,
    contextBudget: (used: string, total: string) => `ctx ${used}/${total}`,
    contextReduced: "Context trimmed",
    costSoFar: (cost: string) => `${cost} so far`,
    toolCallsCount: (n: number) => `${n} tool call${n === 1 ? "" : "s"}`,
    exitCode: (code: number) => `exit ${code}`,
    unknownOutcome: "unknown",
    batchCount: (done: number, total: number) => `${done}/${total} completed`,
    criteriaPassed: (n: number) => `${n}/${n} passed`,
    failures: (n: number) => `${n} failed tool call${n === 1 ? "" : "s"}`,
    retries: (n: number) => `${n} model retr${n === 1 ? "y" : "ies"}`,
    firstEvent: (time: string) => `Slowest first event ${time}`,
    blocked: "! Review blocked",
    repairsExhausted: "! Repair limit reached",
    currentTask: "Current task",
    unused: "No calls",
    earlierOperations: (n: number) => `… ${n} earlier tool records available after completion`,
    omittedItems: (n: number) => `… +${n} more`,
    retrying: (attempt: number, max: number, reason: string) =>
      `Transient error, retry ${attempt}/${max} (${reason})`,
    modelWaiting: "Waiting for model response",
    modelThinking: "Thinking",
    modelGenerating: "Generating",
    modelReplyReady: "Reply ready",
    summarizing: "Pi is summarizing earlier decisions",
    answerPreview: "Answer preview · generating",
    streamed: (n: number) => n + " chars",
    resume: { length: "Output truncated, continuing in smaller steps", overflow: "Context overflow, compacting and retrying" },
    estimated: "estimated",
    sessionTotal: "Branch total",
    lastRequest: "Last request in/out",
    contextReasons: {
      threshold: "Pi compaction threshold", capacity: "window capacity", overflow: "provider overflow",
      length: "early length stop", images: "unsupported images", output: "abbreviated tool output",
    },
    rebuild: {
      restore: "session restored", branch: "branch or history changed", model: "model changed", profile: "role environment or tools changed",
      interrupted: "previous run interrupted", threshold: "Pi automatic compaction", overflow: "Pi overflow recovery", manual: "manual compaction",
    },
    rebuilt: "Planner context rebuilt",
    files: "Files written",
    reviewing: "Checking acceptance criteria",
    criteriaHeader: "Acceptance Criteria",
    usageHeader: "Role Usage",
    usageRow: (label: string, model: string, calls: number, inp: string, out: string, cache: string, cost: string) =>
      `${label}  ${model} · ${calls} call${calls === 1 ? "" : "s"} · ${inp}/${out} tok${cache ? ` · cache ${cache}` : ""}${cost ? ` · ${cost}` : ""}`,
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
      planned: "○ Planned, no execution",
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
    actionSeparator: ", ",
    checkLogin: "Check the provider key or sign in again with /login.",
    checkAccess: "Check your access to this model or switch models with /orchestrator.",
    checkQuota: "Check the provider account quota or switch models with /orchestrator.",
    rateLimited: "The provider is rate limiting requests. Try again later or switch models with /orchestrator.",
    checkNetwork: "Check your network connection and the provider's service status.",
    outputCutShort: "The reply hit the output limit. Narrow the task or choose a model with a higher output limit.",
    contextFull: "The request still exceeds the context window after compression. Shorten the input or choose a larger window with /orchestrator.",
    verifyInterrupted: "Interrupted operations may have taken effect. Check their targets and the workspace before retrying.",
    repeatedFailure: (target: string, reason: string) => `${target} failed repeatedly without observed progress: ${reason}`,
    commandPageRepeat: "That slice of the interrupted operation is already present in this context. Read a different offset or check the recovered target.",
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
    commandDescription: "Choose models · status · audit a task · stats for this branch · swap roles · config",
    noAvailableModels: "No usable chat models available. Check /login and /scoped-models.",
    usageError: "Usage: /orchestrator [planner/model executor/model | status | audit [n] | stats [pairs] | swap | config | help]",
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
    configUsage: "Usage: /orchestrator config [mode <auto|ask|plan>] [stream <on|off>] [repair <0-5>] [timeout <0|1-3600>] [lang <auto|zh|en>]",
    invalidStream: "Use stream on or off. The streamFinal profile setting must be a boolean.",
    streamLabel: "Stream final reply",
    writing: "Planner is writing the final reply",
    verified: "Answer validated",
    firstText: (time: string) => "First text " + time,
    textDeltas: (count: number) => count + (count === 1 ? " text delta" : " text deltas"),
    delivery: {
      pending: "No recorded delivery outcome yet", streamed: "Reply streamed", single: "Model returned the reply in one piece",
      fallback: "Delivered the verified short answer", interrupted: "Reply interrupted. Draft discarded.",
    },
    streamOn: "On · one extra planner call",
    streamOff: "Off · deliver the verified reply directly",
    streamOverride: "--orchestrator-stream overrides the saved setting for this process.",
    invalidMode: "Execution mode must be auto, ask or plan. Check --orchestrator-mode or set /orchestrator config mode.",
    configIntError: (key: string, raw: string) => `${key} must be an integer: ${raw}`,
    configUnknownKey: (key: string) => `Unknown setting: ${key} (supported: mode, stream, repair, timeout, lang)`,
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
    statusNeedsSetup: "Pairing unavailable",
    statusAvailable: (n: number) => `${n} model${n === 1 ? "" : "s"} available in the current scope.`,
    savedPair: (planner: string, executor: string) => `Saved pairing · ${planner} → ${executor}`,
    roleOverrides: (flags: string) => `CLI flags override the saved pairing for this process · ${flags}`,
    languageOverride: (lang: Language) => `PI_ORCHESTRATOR_LANG=${lang} overrides the saved language for this process. Unset it to use the saved setting.`,
    effectivePair: (planner: string, executor: string) => `Effective pair · ${planner} → ${executor}`,
    statusInactive: "Inactive (switch via /model orchestrator)",
    statusHeader: (state: string) => `Status: ${state}`,
    statusPlanner: (info: string) => `Planner & Reviewer: ${info}`,
    statusExecutor: (info: string) => `Executor: ${info}`,
    statusShared: (win: string, repairs: number, timeout: number, locale: string, lang: Language) =>
      `Shared window: ${win} tokens · maxRepairRounds ${repairs} · timeout ${timeout === 0 ? "unlimited" : timeout + "s"} · lang ${locale} (${lang})`,
    statusLastTask: (statusText: string, dur: string) => `Last task: ${statusText}${dur}`,
    statusUnknownCost: "cost unknown",
    knownCost: (amount: string) => `${amount} known (some costs missing)`,
    emptyStats: "No completed orchestration records on this branch yet.",
    emptyPairs: "No delegated results on this branch yet. Use /orchestrator stats for all tasks.",
    pairsHeader: (n: number) => `Current branch · ${n} model pair${n === 1 ? "" : "s"} · Planner & Reviewer → Executor`,
    perAccepted: (amount: string) => `Per accepted task ${amount}`,
    statsTotal: "Total",
    statsHeader: (n: number, duration: string) => `Current branch · ${n} task${n === 1 ? "" : "s"} · ${duration} total`,
    statsOutcomes: (answers: number, accepted: number, partial: number, steered: number) =>
      `Direct replies ${answers} · Accepted ${accepted} · Not accepted ${partial} · Steered ${steered}`,
    statsExecution: (n: number, first: number, failed: number) => `Delegated ${n} · First-pass accepts ${first} · Not accepted ${failed}`,
    statsRecovered: (ok: number, attempts: number) => `Accepted after repair ${ok}/${attempts}`,
    statsUnknownRounds: (n: number) => `Accepted with unknown round ${n}`,
    statsAverage: (elapsed: string) => `Average ${elapsed} excluding approval`,
    statsRepairs: (n: number) => `${n} repair round${n === 1 ? "" : "s"}`,
    statusRoleRow: (label: string, model: string, calls: number, total: number, inp: number, out: number, cache: number, cost: string) =>
      `  ${label} ${model} · ${calls} call${calls === 1 ? "" : "s"} · ${total} tokens (in ${inp}/out ${out}${cache ? `/cache ${cache}` : ""}) · ${cost}`,
    statusNames: {
      answered: "Answered by planner",
      planned: "Planned, no execution",
      accepted: "Accepted",
      partial: "Not accepted",
      steered: "Interrupted by steering",
    },
    statusRolePlanner: "Planner ",
    statusRoleExecutor: "Executor",
    autocomplete: {
      help: "Show commands and available settings",
      status: "Show active pairing and current or last task usage",
      audit: "Inspect checks, required commands, recent operations and blockers. Optional task number from latest",
      stats: "Summarize outcomes, repairs, time and usage on this branch",
      pairs: "Compare delegated outcomes, time and cost by recorded model pair",
      swap: "Swap the saved Planner and Executor models",
      config: "Configure execution mode, final streaming, language, repair rounds and timeout",
      repair: "Max repair rounds",
      timeout: "Task timeout in seconds (0 disables)",
      lang: "UI language (auto/zh/en)",
      pickPlanner: "Set planner model",
      pickExecutor: "Set executor model",
    },
    runMismatch: "Orchestrator call does not match the current input.",
    missingUserEntry: "Missing current user message.",
    interruptedPrevious: "Previous execution was interrupted. Inspect existing workspace changes and send a new message to continue.",
    missingReceipt: "No final receipt. The outcome is unknown.",
    cancelledTask: " cancelled",
    noDispatchedWork: "No potentially mutating tool calls recorded.",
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
    noOutputRoom: "Pi can allocate only 1 token to this reply. Check the model window and output limit or select a larger window.",
    windowTooSmall: ({ model, window, modelWindow, used, inputLimit, reserve }: ContextLimit) =>
      `${model} needs about ${used} input tokens, above the current input limit of ${inputLimit}. ` +
      (window < modelWindow ? `The overflow retry reduced the window from ${modelWindow} to ${window} tokens. ` : `The window is ${window} tokens. `) +
      `${reserve} tokens are reserved for the reply. Shorten the request, remove attachments or use /orchestrator to choose a larger window.`,
  },
  provider: {
    missingResult: "Could not match the tool result to the active orchestration task.",
    invalidResult: "Could not verify this task record. Inspect existing changes before retrying.",
    emptyResult: "Orchestrator tool returned empty content.",
    interrupted: "Reply interrupted. Incomplete text was discarded. Check the task with /orchestrator audit.",
    changed: "A cited file changed during delivery. Verify the current state again.",
    timedOut: "The task deadline expired during delivery. Check completed work with /orchestrator audit.",
    notEnabled: "Enable the pairing with /orchestrator and allow the orchestrate_run tool.",
  },
};

const catalogs = {zh, en} as const;

export function t(lang: Language = resolveLanguage()) {
  return catalogs[lang];
}
