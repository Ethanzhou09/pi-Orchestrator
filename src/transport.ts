import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { cleanupSessionResources, PI_ATTRIBUTION, type Api, type ClientIdentity, type Model, type Transport } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, getAgentDir, VERSION, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Role } from "./profile.ts";

export const DEFAULT_HTTP_IDLE_TIMEOUT_MS = 300_000;
export const DISABLED_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
export const MAX_SESSION_ID_LENGTH = 64;

const VALID_TRANSPORTS = new Set<Transport>(["auto", "sse", "websocket", "websocket-cached"]);

export type HostStreamOptions = {
  transport: Transport;
  timeoutMs: number;
  websocketConnectTimeoutMs?: number;
  maxRetryDelayMs: number;
  maxRetries?: number;
  identity: ClientIdentity;
};

export type ResolvedSessionId = {
  sessionId: string;
  ephemeral: boolean;
};

type SessionModel = Pick<Model<Api>, "provider" | "id">;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse Pi timeout settings (`ms` number/string or `"disabled"` -> `0`). */
export function parseTimeoutSettingMs(value: unknown): number | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.toLowerCase() === "disabled") return 0;
    if (!trimmed.length) return undefined;
    return parseTimeoutSettingMs(Number(trimmed));
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

/** Resolve Pi stream transport, timeout, retry-delay ceiling, and client identity from settings JSON. */
export function parseHostStreamSettings(raw: unknown): HostStreamOptions {
  const obj = isPlainObject(raw) ? raw : {};
  const transport = typeof obj.transport === "string" && VALID_TRANSPORTS.has(obj.transport as Transport)
    ? (obj.transport as Transport)
    : "auto";
  const httpIdle = parseTimeoutSettingMs(obj.httpIdleTimeoutMs) ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
  const retry = isPlainObject(obj.retry) ? obj.retry : undefined;
  const providerRetry = retry && isPlainObject(retry.provider) ? retry.provider : undefined;
  const rawTimeout = parseTimeoutSettingMs(providerRetry?.timeoutMs) ?? httpIdle;
  const timeoutMs = rawTimeout === 0 ? DISABLED_TIMEOUT_MS : rawTimeout;
  const websocketConnectTimeoutMs = parseTimeoutSettingMs(obj.websocketConnectTimeoutMs);
  const maxRetryDelayMs = parseTimeoutSettingMs(providerRetry?.maxRetryDelayMs) ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const configuredRetries = providerRetry?.maxRetries;
  const maxRetries = retry?.enabled === false ? 0
    : typeof configuredRetries === "number" && Number.isSafeInteger(configuredRetries) && configuredRetries >= 0
      ? configuredRetries : undefined;
  const identity: ClientIdentity = {
    userAgent: "detailed",
    version: VERSION,
    attribution: PI_ATTRIBUTION,
  };
  return {
    transport,
    timeoutMs,
    ...(websocketConnectTimeoutMs !== undefined ? { websocketConnectTimeoutMs } : {}),
    maxRetryDelayMs,
    ...(maxRetries !== undefined ? { maxRetries } : {}),
    identity,
  };
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(filePath, "utf8");
    const clean = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
    const parsed = JSON.parse(clean);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Load Pi host stream settings from user settings and (only when trusted) project settings. */
export async function loadHostStreamOptions(options?: {
  cwd?: string;
  agentDir?: string;
  projectTrusted?: boolean;
}): Promise<HostStreamOptions> {
  const agentDir = options?.agentDir ?? getAgentDir();
  const [globalSettings, projectSettings] = await Promise.all([
    readJsonObject(join(agentDir, "settings.json")),
    options?.projectTrusted && options.cwd ? readJsonObject(join(options.cwd, CONFIG_DIR_NAME, "settings.json")) : undefined,
  ]);
  let merged = globalSettings;
  if (projectSettings) {
    const globalRetry = isPlainObject(globalSettings.retry) ? globalSettings.retry : undefined;
    const projectRetry = isPlainObject(projectSettings.retry) ? projectSettings.retry : undefined;
    const globalProvider = globalRetry && isPlainObject(globalRetry.provider) ? globalRetry.provider : undefined;
    const projectProvider = projectRetry && isPlainObject(projectRetry.provider) ? projectRetry.provider : undefined;
    merged = { ...globalSettings, ...projectSettings };
    if (globalRetry || projectRetry) {
      merged.retry = {
        ...(globalRetry ?? {}),
        ...(projectRetry ?? {}),
        ...(globalProvider || projectProvider ? { provider: { ...(globalProvider ?? {}), ...(projectProvider ?? {}) } } : {}),
      };
    }
  }
  return parseHostStreamSettings(merged);
}

export async function resolveHostStreamOptionsForContext(
  ctx: Pick<ExtensionContext, "cwd"> & Partial<Pick<ExtensionContext, "isProjectTrusted">>,
): Promise<HostStreamOptions> {
  return loadHostStreamOptions({
    cwd: ctx.cwd,
    agentDir: getAgentDir(),
    projectTrusted: typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false,
  });
}

/** Derive a prompt-cache-key-safe ID for a Pi session, role, and resolved physical model. */
export function formatRoleSessionId(hostSessionId: string, role: Role, model: SessionModel): string {
  const prefix = `pi-orch:${role[0]}:`;
  const key = JSON.stringify([hostSessionId.trim(), model.provider, model.id]);
  return prefix + createHash("sha256").update(key).digest("hex").slice(0, MAX_SESSION_ID_LENGTH - prefix.length);
}

/**
 * Codex's SSE fallback is keyed by sessionId, not by model; closing its socket alone
 * doesn't undo that fallback. Reuse only a role's model-specific session ID.
 */
export class RoleSessionPool {
  #hostSessionId?: string;
  #activeIds = new Map<Role, string>();

  syncHostSession(
    hostSessionId?: string,
    cleanupFn: (sessionId?: string) => void = cleanupSessionResources,
  ): void {
    const next = hostSessionId?.trim() || undefined;
    if (this.#hostSessionId !== next && this.#activeIds.size > 0) {
      this.cleanup(cleanupFn);
    }
    this.#hostSessionId = next;
  }

  sessionIdFor(
    role: Role,
    model: SessionModel,
    hostSessionId?: string,
    cleanupFn: (sessionId?: string) => void = cleanupSessionResources,
  ): ResolvedSessionId {
    this.syncHostSession(hostSessionId, cleanupFn);
    if (this.#hostSessionId) {
      const id = formatRoleSessionId(this.#hostSessionId, role, model);
      const previous = this.#activeIds.get(role);
      if (previous && previous !== id) this.#release(previous, cleanupFn);
      this.#activeIds.set(role, id);
      return { sessionId: id, ephemeral: false };
    }
    return {
      sessionId: `pi-orch:${role[0]}:${randomUUID()}`,
      ephemeral: true,
    };
  }

  #release(id: string, cleanupFn: (sessionId?: string) => void): void {
    try {
      cleanupFn(id);
    } catch {
      // Best-effort cleanup per pooled session ID.
    }
  }

  cleanup(cleanupFn: (sessionId?: string) => void = cleanupSessionResources): void {
    for (const id of this.#activeIds.values()) this.#release(id, cleanupFn);
    this.#activeIds.clear();
    this.#hostSessionId = undefined;
  }

  activeSessionIds(): string[] {
    return [...this.#activeIds.values()];
  }
}
