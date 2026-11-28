import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { AssistantMessage, Message, Tool, ToolCall } from "@earendil-works/pi-ai";
import {
  appendStageExchange, appendStageUserTurn, collectStateEvidenceIds, collectStateIntactEvidenceIds,
  createStageContextState, type StageContextState,
} from "./context.ts";
import { targetFileFingerprint } from "./workspace.ts";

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
  tool: string;
  targetPath?: string;
  evidenceId: string;
  fingerprint?: string;
  intact: boolean;
};

export type PreparedPlanTurn = {
  continued: boolean;
  contextState: StageContextState;
  startEvidenceId: number;
  priorValidReadIds: Set<string>;
  staleNotice?: string;
};

export type CommitPlanTurnParams = {
  signature: PlannerThreadSignatureBase;
  publicHistory: readonly Message[];
  finalText: string;
  contextState: StageContextState;
  planNextEvidenceId: number;
  response: AssistantMessage;
  completionCall: ToolCall;
  completionResult: string;
  planReads: readonly PlanReadRecord[];
  workspaceMutated: boolean;
  cwd: string;
};

type TrackedFileEntry = {
  fullPath: string;
  displayPath: string;
  fingerprint: string;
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
  publicHistory: readonly Message[],
): boolean {
  if (publicHistory.length < 1) return false;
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
  const actualPrior = publicHistory.slice(0, -1);
  if (actualPrior.length !== stored.expectedPublicHistoryHashes.length) return false;
  for (let i = 0; i < actualPrior.length; i++) {
    if (hashPublicMessage(actualPrior[i]) !== stored.expectedPublicHistoryHashes[i]) return false;
  }
  return true;
}

/**
 * Maintains session-persistent multi-turn state for the Planner stage while keeping
 * Executor runs isolated and invalidating cleanly on branch/model/session switches.
 */
export class PlannerThread {
  #signature?: PlannerThreadSignature;
  #contextState?: StageContextState;
  #nextEvidenceId = 1;
  readonly #trackedFiles = new Map<string, TrackedFileEntry>();
  readonly #priorGeneralReadIds = new Set<string>();

  get isActive(): boolean {
    return Boolean(this.#signature && this.#contextState);
  }

  invalidate(): void {
    this.#signature = undefined;
    this.#contextState = undefined;
    this.#nextEvidenceId = 1;
    this.#trackedFiles.clear();
    this.#priorGeneralReadIds.clear();
  }

  syncHostSession(hostSessionId?: string): void {
    if (this.#signature && this.#signature.hostSessionId !== hostSessionId) {
      this.invalidate();
    }
  }

  async prepareTurn(params: {
    signature: PlannerThreadSignatureBase;
    publicHistory: readonly Message[];
    cwd: string;
    signal?: AbortSignal;
  }): Promise<PreparedPlanTurn> {
    if (!this.#signature || !this.#contextState || !signatureMatches(this.#signature, params.signature, params.publicHistory)) {
      this.invalidate();
      return {
        continued: false,
        contextState: createStageContextState(),
        startEvidenceId: 1,
        priorValidReadIds: new Set(),
      };
    }

    const items = Array.from(this.#trackedFiles.entries());
    const changedDisplayPaths: string[] = [];
    if (items.length > 0) {
      const fingerprints = new Array<string>(items.length);
      let cursor = 0;
      const workers = Math.min(FRESHNESS_CONCURRENCY, items.length);
      await Promise.all(Array.from({ length: workers }, async () => {
        while (true) {
          params.signal?.throwIfAborted();
          const idx = cursor++;
          if (idx >= items.length) return;
          fingerprints[idx] = await targetFileFingerprint(params.cwd, items[idx][1].fullPath, params.signal);
        }
      }));
      params.signal?.throwIfAborted();
      for (let i = 0; i < items.length; i++) {
        const [key, entry] = items[i];
        if (fingerprints[i] !== entry.fingerprint) {
          changedDisplayPaths.push(entry.displayPath);
          this.#trackedFiles.delete(key);
        }
      }
      if (changedDisplayPaths.length > 0) {
        this.#priorGeneralReadIds.clear();
      }
    }

    const intact = collectStateIntactEvidenceIds(this.#contextState);
    const priorValidReadIds = new Set<string>();
    for (const entry of this.#trackedFiles.values()) {
      for (const id of entry.evidenceIds) {
        if (intact.has(id)) priorValidReadIds.add(id);
        else entry.evidenceIds.delete(id);
      }
    }
    for (const id of this.#priorGeneralReadIds) {
      if (intact.has(id)) priorValidReadIds.add(id);
      else this.#priorGeneralReadIds.delete(id);
    }

    let staleNotice: string | undefined;
    if (changedDisplayPaths.length > 0) {
      const uniquePaths = [...new Set(changedDisplayPaths)];
      const shown = uniquePaths.slice(0, MAX_STALE_PATHS_NOTICE).join(", ") +
        (uniquePaths.length > MAX_STALE_PATHS_NOTICE ? ` (+${uniquePaths.length - MAX_STALE_PATHS_NOTICE} more)` : "");
      staleNotice = `[Workspace update: previously read files changed since last read (re-read before relying on their contents): ${shown}]`;
    }

    const currentUser = params.publicHistory.at(-1)!;
    appendStageUserTurn(
      this.#contextState,
      staleNotice ? [currentUser, { role: "user", content: staleNotice, timestamp: currentUser.timestamp }] : [currentUser],
    );

    return {
      continued: true,
      contextState: this.#contextState,
      startEvidenceId: this.#nextEvidenceId,
      priorValidReadIds,
      ...(staleNotice ? { staleNotice } : {}),
    };
  }

  commitTurn(params: CommitPlanTurnParams): void {
    appendStageExchange(params.contextState, [
      params.response,
      {
        role: "toolResult",
        toolCallId: params.completionCall.id,
        toolName: params.completionCall.name,
        content: [{ type: "text", text: params.completionResult }],
        isError: false,
        timestamp: Date.now(),
      },
    ]);

    const intact = collectStateIntactEvidenceIds(params.contextState);
    const present = collectStateEvidenceIds(params.contextState);

    if (params.workspaceMutated) {
      this.#priorGeneralReadIds.clear();
    } else {
      for (const id of this.#priorGeneralReadIds) {
        if (!intact.has(id)) this.#priorGeneralReadIds.delete(id);
      }
    }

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
      const isIntact = read.intact && intact.has(read.evidenceId);
      if (!isPresent) continue;
      if (read.tool === "read" && read.targetPath && read.fingerprint) {
        const fullPath = resolve(params.cwd, read.targetPath);
        const existing = this.#trackedFiles.get(fullPath);
        this.#trackedFiles.delete(fullPath);
        if (existing && existing.fingerprint === read.fingerprint) {
          existing.displayPath = read.targetPath;
          existing.allEvidenceIds.add(read.evidenceId);
          if (isIntact) existing.evidenceIds.add(read.evidenceId);
          this.#trackedFiles.set(fullPath, existing);
        } else {
          this.#trackedFiles.set(fullPath, {
            fullPath,
            displayPath: read.targetPath,
            fingerprint: read.fingerprint,
            evidenceIds: isIntact ? new Set([read.evidenceId]) : new Set(),
            allEvidenceIds: new Set([read.evidenceId]),
          });
        }
        while (this.#trackedFiles.size > MAX_TRACKED_FILES) {
          const oldest = this.#trackedFiles.keys().next().value;
          if (oldest === undefined) break;
          this.#trackedFiles.delete(oldest);
        }
      } else if (!params.workspaceMutated && isIntact) {
        this.#priorGeneralReadIds.add(read.evidenceId);
      }
    }

    this.#contextState = params.contextState;
    this.#nextEvidenceId = params.planNextEvidenceId;
    this.#signature = {
      ...params.signature,
      expectedPublicHistoryHashes: [
        ...params.publicHistory.map(hashPublicMessage),
        hashPublicAssistantText(params.finalText),
      ],
    };
  }
}
