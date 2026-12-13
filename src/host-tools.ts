import type { Plan } from "./contracts.ts";
import { commandLabel, diagnosticText } from "./diagnostics.ts";

export const READ_TOOLS = new Set(["read", "find", "grep", "ls"]);
export const WRITE_TOOLS = new Set(["edit", "write"]);

export type ShellTool = NonNullable<Plan["requiredCommands"]>[number]["tool"];
export const defaultShell: ShellTool = process.platform === "win32" ? "powershell" : "bash";

export function isShellTool(name: string): name is ShellTool {
  return name === "bash" || name === "powershell";
}

export function isReadOnlyTool(name: string, annotatedReadOnly: ReadonlySet<string>): boolean {
  return READ_TOOLS.has(name) || (!isShellTool(name) && !WRITE_TOOLS.has(name) && annotatedReadOnly.has(name));
}

function filePathArgument(args: Record<string, unknown>): string | undefined {
  return typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
}

export function targetArgument(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value;
  }
}

export function describeToolCall(name: string, args: Record<string, unknown>): { target?: string; detail?: string } {
  const path = filePathArgument(args);
  if (name === "read") {
    const offset = typeof args.offset === "number" ? args.offset : undefined;
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    let detail: string | undefined;
    if (offset !== undefined && limit !== undefined) detail = `L${offset}-${offset + Math.max(0, limit - 1)}`;
    else if (offset !== undefined) detail = `L${offset}+`;
    else if (limit !== undefined) detail = `L1-${limit}`;
    return { target: path, detail };
  }
  if (name === "write" || name === "edit") return { target: path };
  if (name === "grep" || name === "find") {
    const pattern = typeof args.pattern === "string" ? args.pattern : undefined;
    const label = pattern ? diagnosticText(pattern, 40) : undefined;
    return {
      target: path ?? label,
      detail: path && pattern ? (name === "grep" ? `"${label}"` : label) : undefined,
    };
  }
  if (name === "ls") return { target: path ?? "." };
  if (isShellTool(name)) {
    const command = typeof args.command === "string" ? commandLabel(args.command, name, 60) : undefined;
    return { target: command };
  }
  const target = targetArgument(args, ["path", "file_path", "url", "query", "name", "target"]);
  return target ? { target: diagnosticText(target, 60) } : {};
}

export function extractWriteTargetPath(name: string, args: Record<string, unknown>): string | undefined {
  if (!WRITE_TOOLS.has(name)) return undefined;
  const path = filePathArgument(args);
  return path?.trim() ? path : undefined;
}
