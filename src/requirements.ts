import type { Message } from "@earendil-works/pi-ai";
import type { DirectAnswer, Plan, ShellTool } from "./contracts.ts";
import { requiredCommandsForPlan, type CommandRequirement } from "./criteria.ts";
import { t } from "./i18n.ts";

export type FileRequirement = NonNullable<Plan["requiredFiles"]>[number];
export type Requirements = {
  files: FileRequirement[];
  commands: CommandRequirement[];
  standaloneCommand?: CommandRequirement;
  independent: boolean;
};

/** Only literal requests create host requirements. Never dispatch a command inferred from prose. */
function exactFile(line: string, criterion: string): FileRequirement | undefined {
  const text = line.trim().replace(/^(?:please\s+|请)/i, "");
  const match =
    text.match(
      /^(?:(?:create|write|set|update)\s+)?(?:the\s+)?(?:file\s+)?(`[^`\r\n]+`|[^\s`]+)\s+(?:containing|contains?|must contain|with content|to)\s+exactly\s+(.+)$/i
    ) ??
    text.match(
      /^(?:(?:创建|写入|修改|更新)\s*)?(?:文件\s*)?(`[^`\r\n]+`|[^\s`，,]+)[，,\s]+(?:文件)?内容(?:必须|应)?(?:严格|精确|恰好|仅)(?:等于|为|是)\s*(.+)$/
    );
  if (!match) return;
  const path = match[1].replace(/^`|`$/g, "");
  const value = match[2].trim();
  const quoted = value.match(/^(?:`([^`]*)`|"([^"]*)"|'([^']*)'|“([^”]*)”)[.。]?$/);
  const bare = value.match(/^([\w+-]+)[.。]?$/)?.[1];
  const content = quoted?.slice(1).find(s => s !== undefined) ?? bare;
  if (content !== undefined && path && path.length <= 8000 && content.length <= 8000) return { criterion, path, content };
}

function literalCommand(line: string, shell: ShellTool) {
  const text = line.trim().replace(/^(?:please\s+|请)/i, "");
  const quoted = requiredCommandsForPlan({ kind: "work", steps: [], criteria: [text] }, shell)[0];
  if (quoted) return quoted;
  // Unquoted shell arguments in ordinary sentences have ambiguous boundaries. Restrict
  // this shorthand to a standalone, single invocation with simple arguments.
  const match = text.match(
    /^(?:run\s+|execute\s+|运行\s*|执行\s*)((?:printf|echo|node|pytest|git|cargo|go) [\w:@/+=-]+|(?:npm|pnpm|yarn|bun) (?:test|build|run [\w:-]+))[.。]?$/i
  );
  if (match) return { criterion: "C1", tool: shell, command: match[1] };
}

/** A short list of explicit, quoted commands at the end of a direct request.
 * Do not split shell arguments, guess an executable or extract examples from prose. */
function quotedCommands(text: string, shell: ShellTool): CommandRequirement[] {
  const tail = text
    .trim()
    .replace(/^(?:please\s+|请)/i, "")
    .replace(
      /^(?:fix|implement|create|update|change|write|edit|refactor)\s+.+?[,]?\s+(?:and |then |and then )(?=run |execute )/i,
      ""
    )
    .replace(/^(?:修复|修改|更新|创建|实现|重构).+?(?:然后|并|再)(?=运行|执行)/, "");
  const prefix = /^(?:(?:run|execute)\s+|(?:运行|执行)\s*)/i;
  if (!prefix.test(tail)) return [];
  let rest = tail.replace(prefix, "");
  const checks: CommandRequirement[] = [];
  while (checks.length < 24) {
    const next = rest.match(/^`([^`\r\n]{1,8000})`/);
    if (!next?.[1].trim()) return [];
    checks.push({ criterion: "C1", tool: shell, command: next[1].trim() });
    rest = rest.slice(next[0].length).trim();
    if (/^[.。]?$/.test(rest)) return checks;
    const separator = rest.match(/^(?:,?\s*(?:and then|then|and)\s+|[，、,]|和|以及|并|然后|再)\s*/i);
    if (!separator) return [];
    rest = rest.slice(separator[0].length).replace(prefix, "");
  }
  return [];
}

/** Examine the latest user message only. Previous tasks and tool output never grant permission. */
export function requestRequirements(latest: Message | undefined, shell: ShellTool): Requirements {
  const result: Requirements = { files: [], commands: [], independent: false };
  if (latest?.role !== "user") return result;
  const text =
    typeof latest.content === "string"
      ? latest.content
      : latest.content
          .filter(part => part.type === "text")
          .map(part => part.text)
          .join("\n");
  result.independent =
    /^(?:please\s+)?(?:perform|do|request|run|provide)\s+an?\s+independent (?:code )?review\b|^(?:请)?(?:进行|执行|安排)?(?:一次)?独立(?:代码)?(?:审查|审核|复核)/i.test(
      text.trim()
    );
  // Do not treat a quoted transcript, example or source listing as an instruction.
  if (text.length > 16000 || /[`]{3}|[\r\n]/.test(text.trim())) return result;
  const command = literalCommand(text, shell);
  if (command && command.command.length <= 8000) {
    result.commands.push(command);
    result.standaloneCommand = command;
  } else {
    result.commands = quotedCommands(text, shell);
  }
  const file = exactFile(text, "C1");
  if (file) result.files.push(file);
  return result;
}

export function bindRequirements(plan: Plan, shell: ShellTool, request: Requirements): Plan {
  const commands = requiredCommandsForPlan(plan, shell);
  for (const item of request.commands) {
    if (!commands.some(c => c.tool === item.tool && c.command === item.command)) commands.push(item);
  }
  const files = [...(plan.requiredFiles ?? [])];
  for (const file of files) {
    if (!file.path.trim() || Number(file.criterion.slice(1)) > plan.criteria.length) {
      throw new Error("Bind each exact file to an existing criterion and a non-empty file path.");
    }
  }
  for (const [i, text] of plan.criteria.entries()) {
    const item = exactFile(text, "C" + (i + 1));
    if (item && !files.some(f => f.criterion === item.criterion && f.path === item.path && f.content === item.content))
      files.push(item);
  }
  for (const item of request.files) {
    if (!files.some(f => f.path === item.path && f.content === item.content)) files.push(item);
  }
  const seen = new Map<string, string>();
  for (const { path, content } of files) {
    if (seen.has(path) && seen.get(path) !== content)
      throw new Error("Conflicting exact content requirements. Correct the plan.");
    seen.set(path, content);
  }
  if (commands.length > 48) throw new Error("Too many distinct command checks. Combine duplicate criteria.");
  return {
    ...plan,
    ...(commands.length ? { requiredCommands: commands } : {}),
    ...(files.length ? { requiredFiles: files } : {}),
    ...(request.independent ? { independent: true } : {}),
  };
}

export function directPlan(answer: DirectAnswer, request: Requirements, shell: ShellTool): Plan {
  const requiredCommands = answer.commands?.map(command => ({ criterion: "C1", tool: shell, command }));
  return bindRequirements(
    { kind: "work", steps: [], criteria: [t().run.directCriterion], requiredCommands },
    shell,
    request
  );
}
