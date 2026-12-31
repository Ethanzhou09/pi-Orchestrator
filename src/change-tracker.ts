import { readFile } from "node:fs/promises";
import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import { resolveToolPath } from "./workspace.ts";

export type FileChangeStat = {
  path: string;
  added: number;
  removed: number;
  created?: true;
};

export type FileChangeRecord = FileChangeStat & {
  diff?: string;
};

const MAX_SNAPSHOT_BYTES = 256 * 1024;
const MAX_LCS_CELLS = 250_000;
const DEFAULT_MAX_DIFF_LINES = 320;
const CONTEXT_LINES = 3;

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const parts = normalized.split("\n");
  if (parts.length > 0 && parts.at(-1) === "") parts.pop();
  return parts;
}

function sanitizeDiffText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map(line => replaceControlCharacters(stripTerminalSequences(line)))
    .join("\n");
}

function clipDiffLines(lines: string[], maxLines: number): string {
  if (lines.length <= maxLines) return lines.join("\n");
  const omitted = lines.length - maxLines;
  return [...lines.slice(0, maxLines), `… (+${omitted} more lines)`].join("\n");
}

export function parseDiffCounts(diffText: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { added, removed };
}

type DiffOp = { kind: "eq" | "add" | "del"; text: string; oldLine: number; newLine: number };

function lcsDiffOps(a: string[], b: string[], oldStart: number, newStart: number): DiffOp[] | undefined {
  const m = a.length;
  const n = b.length;
  if (m * n > MAX_LCS_CELLS) return undefined;
  const cols = n + 1;
  // Store suffix LCS lengths in a compact Uint32Array for zero object churn.
  const dp = new Uint32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i--) {
    const row = i * cols;
    const nextRow = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[row + j] = dp[nextRow + j + 1] + 1;
      else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: "eq", text: a[i], oldLine: oldStart + i, newLine: newStart + j });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      ops.push({ kind: "del", text: a[i], oldLine: oldStart + i, newLine: newStart + j });
      i++;
    } else {
      ops.push({ kind: "add", text: b[j], oldLine: oldStart + i, newLine: newStart + j });
      j++;
    }
  }
  while (i < m) {
    ops.push({ kind: "del", text: a[i], oldLine: oldStart + i, newLine: newStart + j });
    i++;
  }
  while (j < n) {
    ops.push({ kind: "add", text: b[j], oldLine: oldStart + i, newLine: newStart + j });
    j++;
  }
  return ops;
}

function formatHunks(ops: DiffOp[], maxDiffLines: number): string {
  const changedIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== "eq") changedIndices.push(i);
  }
  if (!changedIndices.length) return "";
  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + CONTEXT_LINES);
    const prev = ranges.at(-1);
    if (prev && start <= prev[1] + 1) prev[1] = Math.max(prev[1], end);
    else ranges.push([start, end]);
  }
  const out: string[] = [];
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1);
    const oldStart = slice[0].oldLine;
    const newStart = slice[0].newLine;
    const oldCount = slice.filter(op => op.kind !== "add").length;
    const newCount = slice.filter(op => op.kind !== "del").length;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      const prefix = op.kind === "add" ? "+" : op.kind === "del" ? "-" : " ";
      out.push(prefix + op.text);
    }
  }
  return sanitizeDiffText(clipDiffLines(out, maxDiffLines));
}

export function computeLineDiff(
  before: string | undefined,
  after: string,
  maxDiffLines = DEFAULT_MAX_DIFF_LINES,
): { added: number; removed: number; diff: string } {
  const afterLines = splitLines(after);
  if (before === undefined) {
    const out = afterLines.length
      ? [`@@ -0,0 +1,${afterLines.length} @@`, ...afterLines.map(line => "+" + line)]
      : [];
    return {
      added: afterLines.length,
      removed: 0,
      diff: sanitizeDiffText(clipDiffLines(out, maxDiffLines)),
    };
  }
  if (before === after) return { added: 0, removed: 0, diff: "" };
  const beforeLines = splitLines(before);
  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midBefore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const midAfter = afterLines.slice(prefix, afterLines.length - suffix);
  const lcs = lcsDiffOps(midBefore, midAfter, prefix + 1, prefix + 1);
  if (!lcs) {
    const removed = midBefore.length;
    const added = midAfter.length;
    const header = `@@ -${prefix + 1},${removed} +${prefix + 1},${added} @@`;
    const sample = [
      header,
      ...midBefore.slice(0, 20).map(line => "-" + line),
      ...(midBefore.length > 20 ? [`… (-${midBefore.length - 20} more removed lines)`] : []),
      ...midAfter.slice(0, 20).map(line => "+" + line),
      ...(midAfter.length > 20 ? [`… (+${midAfter.length - 20} more added lines)`] : []),
    ];
    return { added, removed, diff: sanitizeDiffText(clipDiffLines(sample, maxDiffLines)) };
  }
  const leadStart = Math.max(0, prefix - CONTEXT_LINES);
  const leadOps: DiffOp[] = [];
  for (let i = leadStart; i < prefix; i++) {
    leadOps.push({ kind: "eq", text: beforeLines[i], oldLine: i + 1, newLine: i + 1 });
  }
  const trailEnd = Math.min(suffix, CONTEXT_LINES);
  const trailOps: DiffOp[] = [];
  for (let i = 0; i < trailEnd; i++) {
    const bIdx = beforeLines.length - suffix + i;
    const aIdx = afterLines.length - suffix + i;
    trailOps.push({ kind: "eq", text: beforeLines[bIdx], oldLine: bIdx + 1, newLine: aIdx + 1 });
  }
  let added = 0;
  let removed = 0;
  for (const op of lcs) {
    if (op.kind === "add") added++;
    else if (op.kind === "del") removed++;
  }
  const diff = formatHunks([...leadOps, ...lcs, ...trailOps], maxDiffLines);
  return { added, removed, diff };
}

type Snapshot = { exists: boolean; content?: string; oversize?: boolean };
type Entry = { stat: FileChangeRecord; initial: Snapshot };

async function readSnapshot(absPath: string, signal?: AbortSignal): Promise<Snapshot> {
  try {
    const buf = await readFile(absPath, { signal });
    if (buf.byteLength > MAX_SNAPSHOT_BYTES) return { exists: true, oversize: true };
    if (buf.includes(0)) return { exists: true, oversize: true };
    return { exists: true, content: buf.toString("utf8") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { exists: false };
    return { exists: true, oversize: true };
  }
}

/** Tracks net per-file line diffs across one orchestration task without mutating evidence records. */
export class ChangeTracker {
  readonly #entries = new Map<string, Entry>();
  readonly #order: string[] = [];

  async captureBefore(cwd: string, target: string, signal?: AbortSignal): Promise<void> {
    const abs = resolveToolPath(cwd, target);
    if (this.#entries.has(abs)) return;
    const initial = await readSnapshot(abs, signal);
    this.#entries.set(abs, {
      initial,
      stat: { path: target, added: 0, removed: 0, ...(initial.exists ? {} : { created: true }) },
    });
    this.#order.push(abs);
  }

  async recordAfter(
    cwd: string,
    target: string,
    argsContent: string | undefined,
    editDiff: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const abs = resolveToolPath(cwd, target);
    let entry = this.#entries.get(abs);
    if (!entry) {
      entry = {
        initial: { exists: false },
        stat: { path: target, added: 0, removed: 0, created: true },
      };
      this.#entries.set(abs, entry);
      this.#order.push(abs);
    }
    const { initial } = entry;
    const afterSnap = await readSnapshot(abs, signal);
    if (afterSnap.oversize || initial.oversize) {
      if (editDiff) {
        const counts = parseDiffCounts(editDiff);
        entry.stat = {
          path: target,
          added: counts.added,
          removed: counts.removed,
          ...(initial.exists ? {} : { created: true }),
          diff: sanitizeDiffText(clipDiffLines(editDiff.split(/\r?\n/), DEFAULT_MAX_DIFF_LINES)),
        };
      }
      return;
    }
    const afterContent = afterSnap.exists ? (afterSnap.content ?? "") : argsContent;
    if (afterContent !== undefined) {
      const beforeContent = initial.exists ? initial.content : undefined;
      const computed = computeLineDiff(beforeContent, afterContent);
      entry.stat = {
        path: target,
        added: computed.added,
        removed: computed.removed,
        ...(initial.exists ? {} : { created: true }),
        ...(computed.diff ? { diff: computed.diff } : {}),
      };
      return;
    }
    if (editDiff) {
      const counts = parseDiffCounts(editDiff);
      entry.stat = {
        path: target,
        added: entry.stat.added + counts.added,
        removed: entry.stat.removed + counts.removed,
        ...(initial.exists ? {} : { created: true }),
        diff: sanitizeDiffText(clipDiffLines(editDiff.split(/\r?\n/), DEFAULT_MAX_DIFF_LINES)),
      };
    }
  }

  stats(): FileChangeStat[] {
    return this.#order
      .map(key => this.#entries.get(key)?.stat)
      .filter((item): item is FileChangeRecord => Boolean(item))
      .map(({ path, added, removed, created }) => ({
        path, added, removed, ...(created ? { created } : {}),
      }));
  }

  records(): FileChangeRecord[] {
    return this.#order
      .map(key => this.#entries.get(key)?.stat)
      .filter((item): item is FileChangeRecord => Boolean(item))
      .map(item => ({ ...item }));
  }

  totals(): { files: number; added: number; removed: number } {
    let added = 0;
    let removed = 0;
    for (const key of this.#order) {
      const item = this.#entries.get(key)?.stat;
      if (!item) continue;
      added += item.added;
      removed += item.removed;
    }
    return { files: this.#order.length, added, removed };
  }
}
