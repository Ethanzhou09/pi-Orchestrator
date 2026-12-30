import { createHash } from "node:crypto";
import { mapConcurrent } from "./concurrency.ts";
import type { AssistantMessage, Message, Tool, ToolCall } from "@earendil-works/pi-ai";
import {
  appendControlExchange, appendStageUserTurn, settleDelegation, collectStateEvidenceIds, collectStateIntactEvidenceIds,
  createStageContextState, type StageContextState,
} from "./context.ts";
import { readFileVersion, resolveToolPath } from "./workspace.ts";

export const MAX_TRACKED_FILES = 64;
export const FRESHNESS_CONCURRENCY = 16;
export const MAX_STALE_PATHS_NOTICE = 20;

export type PlannerThreadSignatureBase = {
  hostSessionId?: string;
  cwd: string;
  plannerModel: string;
  thinkingLevel: string;
  systemHash: string;
  toolsKey: string;
};

export type PlannerThreadSignature = PlannerThreadSignatureBase & {
  expectedPublicHistoryHashes: string[];
};

export type PlanReadRecord = {
  targetPath: string;
  evidenceId: string;
  version: string;
};

/** Capture the local file revision before dispatch so concurrent edits cannot bless an older read. */
export async function capturePlanReadVersions(calls: readonly ToolCall[], cwd: string, signal: AbortSignal) {
  const paths = new Set<string>();
  for (const call of calls) {
    const path = call.arguments.path ?? call.arguments.file_path;
    if (call.name === "read" && !call.argumentsError && typeof path === "string" && path.trim()) paths.add(path);
  }
  return versionsForPaths(paths, cwd, signal);
}

async function versionsForPaths(paths: Set<string>, cwd: string, signal: AbortSignal) {
  const current = new Map<string, string | undefined>();
  async function capture(path: string) {
    try { current.set(path, await readFileVersion(resolveToolPath(cwd, path))); }
    catch { /* Leave malformed paths to the host tool's own validation. */ }
  }
  signal.throwIfAborted();
  if (paths.size === 1) await capture(paths.values().next().value!);
  else if (paths.size) await mapConcurrent([...paths], FRESHNESS_CONCURRENCY, signal, capture);
  signal.throwIfAborted();
  return current;
}

/** A user may have edited files while reading the plan. Compare each read with its own dispatch version. */
export async function currentPlanReadIds(reads: readonly PlanReadRecord[], cwd: string, signal: AbortSignal) {
  const current = await versionsForPaths(new Set(reads.map(read => read.targetPath)), cwd, signal);
  // A file can be checked both at read dispatch and at acceptance. A later
  // content check must never mask a stale observation under the same ID.
  const valid = new Set(reads.map(read => read.evidenceId));
  for (const read of reads) {
    if (current.get(read.targetPath) !== read.version) valid.delete(read.evidenceId);
  }
  return valid;
}

export type HistoryChange = "restore" | "branch" | "model" | "profile" | "manual" | "threshold" | "overflow" | "interrupted";
export type PreparedPlanTurn = {
  historyChange?: HistoryChange;
  continued: boolean;
  historyHashes: readonly string[];
  contextState: StageContextState;
  startEvidenceId: number;
  priorValidReadIds: Set<string>;
  priorReads?: PlanReadRecord[];
  staleNotice?: string;
};

export type CommitPlanTurnParams = {
  signature: PlannerThreadSignatureBase;
  finalText: string;
  contextState: StageContextState;
  nextEvidenceId: number;
  response: AssistantMessage;
  completionCall: ToolCall;
  completionResult: string;
  delegated?: boolean;
  planReads: readonly PlanReadRecord[];
  cwd: string;
} & (Pick<PreparedPlanTurn, "historyHashes"> | { publicHistory: readonly Message[] });

type TrackedFileEntry = {
  fullPath: string;
  displayPath: string;
  version: string;
  evidenceIds: Set<string>;
  allEvidenceIds: Set<string>;
};

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function hashTools(tools: readonly Tool[]): string {
  return hashText(JSON.stringify(tools.map(({ name, description, parameters }) => ({ name, description, parameters }))));
}

export function hashPublicMessage(msg: Message): string {
  if (msg.role === "assistant") {
    const text = msg.content
      .filter(block => block.type === "text")
      .map(block => block.text)
      .join("\n")
      .trim();
    return hashText(JSON.stringify(["assistant", text]));
  }
  if (msg.role === "user") {
    if (typeof msg.content === "string") {
      return hashText(JSON.stringify(["user", msg.content]));
    }
    const normalized = msg.content.map(block => {
      if (block.type === "text") return ["text", block.text];
      if (block.type === "image") return ["image", block.mimeType, hashText(block.data)];
      return block;
    });
    return hashText(JSON.stringify(["user", normalized]));
  }
  return hashText(JSON.stringify([msg.role, msg.content]));
}

export function hashPublicAssistantText(text: string): string {
  return hashText(JSON.stringify(["assistant", text.trim()]));
}

function signatureMatches(
  stored: PlannerThreadSignature,
  next: PlannerThreadSignatureBase,
  historyHashes: readonly string[],
): boolean {
  if (historyHashes.length !== stored.expectedPublicHistoryHashes.length + 1) return false;
  if (
    stored.hostSessionId !== next.hostSessionId ||
    stored.cwd !== next.cwd ||
    stored.plannerModel !== next.plannerModel ||
    stored.thinkingLevel !== next.thinkingLevel ||
    stored.systemHash !== next.systemHash ||
    stored.toolsKey !== next.toolsKey
  ) {
    return false;
  }
  return stored.expectedPublicHistoryHashes.every((hash, i) => hash === historyHashes[i]);
}

/**
 * Maintains session-persistent multi-turn state for the Planner stage while keeping
 * Executor runs isolated and invalidating cleanly on branch/model/session switches.
 */
export class PlannerThread {
  #signature?: PlannerThreadSignature;
  #historyChange?: HistoryChange;
  #contextState?: StageContextState;
  #nextEvidenceId = 1;
  readonly #trackedFiles = new Map<string, TrackedFileEntry>();

  get isActive(): boolean {
    return Boolean(this.#signature && this.#contextState);
  }

  invalidate(reason?: HistoryChange): void {
    this.#historyChange = reason;
    this.#signature = undefined;
    this.#contextState = undefined;
    this.#nextEvidenceId = 1;
    this.#trackedFiles.clear();
  }

  syncHostSession(hostSessionId?: string): void {
    if (this.#signature && this.#signature.hostSessionId !== hostSessionId) {
      this.invalidate("restore");
    }
  }

  async prepareTurn(params: {
    signature: PlannerThreadSignatureBase;
    publicHistory: readonly Message[];
    cwd: string;
    signal?: AbortSignal;
  }): Promise<PreparedPlanTurn> {
    params.signal?.throwIfAborted();
    // Verify the actual transcript anew each turn. Commit the same snapshot
    // without hashing older messages and image payloads a second time.
    const historyHashes = params.publicHistory.map(hashPublicMessage);
    if (!this.#signature || !this.#contextState || !signatureMatches(this.#signature, params.signature, historyHashes)) {
      const previous = this.#signature;
      const historyChange = this.#historyChange ?? (!previous
        ? historyHashes.length > 1 ? "restore" : undefined
        : previous.hostSessionId !== params.signature.hostSessionId ? "restore"
        : previous.plannerModel !== params.signature.plannerModel ? "model"
        : previous.systemHash !== params.signature.systemHash || previous.toolsKey !== params.signature.toolsKey ||
          previous.thinkingLevel !== params.signature.thinkingLevel || previous.cwd !== params.signature.cwd ? "profile" : "branch");
      this.invalidate();
      return {
        continued: false,
        ...(historyChange ? { historyChange } : {}),
        historyHashes,
        contextState: createStageContextState(),
        startEvidenceId: 1,
        priorValidReadIds: new Set(),
      };
    }

    const items = Array.from(this.#trackedFiles.entries());
    const changedDisplayPaths: string[] = [];
    if (items.length > 0) {
      const versions = await mapConcurrent(items, FRESHNESS_CONCURRENCY, params.signal, ([, entry]) =>
        readFileVersion(entry.fullPath));
      for (let i = 0; i < items.length; i++) {
        const [key, entry] = items[i];
        if (versions[i] !== entry.version) {
          changedDisplayPaths.push(entry.displayPath);
          this.#trackedFiles.delete(key);
        }
      }
    }

    const intact = collectStateIntactEvidenceIds(this.#contextState);
    const priorValidReadIds = new Set<string>();
    const priorReads: PlanReadRecord[] = [];
    for (const entry of this.#trackedFiles.values()) {
      for (const id of entry.evidenceIds) {
        if (!intact.has(id)) entry.evidenceIds.delete(id);
        else {
          priorValidReadIds.add(id);
          priorReads.push({ evidenceId: id, targetPath: entry.displayPath, version: entry.version });
        }
      }
    }
    let staleNotice: string | undefined;
    if (changedDisplayPaths.length > 0) {
      const uniquePaths = [...new Set(changedDisplayPaths)];
      const shown = uniquePaths.slice(0, MAX_STALE_PATHS_NOTICE).join(", ") +
        (uniquePaths.length > MAX_STALE_PATHS_NOTICE ? ` (+${uniquePaths.length - MAX_STALE_PATHS_NOTICE} more)` : "");
      staleNotice = `[Workspace update: previously read files changed since last read (re-read before relying on their contents): ${shown}]`;
    }

    const currentUser = params.publicHistory.at(-1)!;
    appendStageUserTurn(this.#contextState, currentUser, staleNotice);

    return {
      continued: true,
      historyHashes,
      contextState: this.#contextState,
      startEvidenceId: this.#nextEvidenceId,
      priorValidReadIds,
      priorReads,
      ...(staleNotice ? { staleNotice } : {}),
    };
  }

  commitTurn(params: CommitPlanTurnParams): void {
    if (params.delegated) settleDelegation(params.contextState, params.completionCall, params.completionResult);
    else appendControlExchange(params.contextState, params.response, params.completionCall, params.completionResult);

    const intact = collectStateIntactEvidenceIds(params.contextState);
    const present = collectStateEvidenceIds(params.contextState);

    for (const [key, entry] of this.#trackedFiles) {
      for (const id of entry.evidenceIds) {
        if (!intact.has(id)) entry.evidenceIds.delete(id);
      }
      for (const id of entry.allEvidenceIds) {
        if (!present.has(id)) entry.allEvidenceIds.delete(id);
      }
      if (entry.allEvidenceIds.size === 0) {
        this.#trackedFiles.delete(key);
      }
    }

    for (const read of params.planReads) {
      const isPresent = present.has(read.evidenceId);
      const isIntact = intact.has(read.evidenceId);
      if (!isPresent) continue;
      const fullPath = resolveToolPath(params.cwd, read.targetPath);
      const existing = this.#trackedFiles.get(fullPath);
      this.#trackedFiles.delete(fullPath);
      if (existing && existing.version === read.version) {
        existing.displayPath = read.targetPath;
        existing.allEvidenceIds.add(read.evidenceId);
        if (isIntact) existing.evidenceIds.add(read.evidenceId);
        this.#trackedFiles.set(fullPath, existing);
      } else {
        this.#trackedFiles.set(fullPath, {
          fullPath,
          displayPath: read.targetPath,
          version: read.version,
          evidenceIds: isIntact ? new Set([read.evidenceId]) : new Set(),
          allEvidenceIds: new Set([read.evidenceId]),
        });
      }
      while (this.#trackedFiles.size > MAX_TRACKED_FILES) {
        const oldest = this.#trackedFiles.keys().next().value;
        if (oldest === undefined) break;
        this.#trackedFiles.delete(oldest);
      }
    }

    this.#contextState = params.contextState;
    this.#nextEvidenceId = params.nextEvidenceId;
    const hashes = "historyHashes" in params ? params.historyHashes : params.publicHistory.map(hashPublicMessage);
    this.#signature = {
      ...params.signature,
      expectedPublicHistoryHashes: [...hashes, hashPublicAssistantText(params.finalText)],
    };
  }
}
