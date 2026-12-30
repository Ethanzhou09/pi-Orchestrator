import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { stageFileTool } from "./contracts.ts";
import type { Evidence } from "./evidence-checks.ts";
import { fileDigest } from "./work-proof.ts";
import { readFileVersion, resolveToolPath } from "./workspace.ts";

type Target = { path: string; version: string | null; content?: string };
export type Publication = { call: ToolCall; check: () => Promise<void> };

/** Staged writes use unambiguous paths. Live Pi tools keep their own full path semantics. */
function localPath(cwd: string, raw: string) {
  const path = relative(cwd, resolve(cwd, raw));
  if (
    !raw.trim() ||
    raw !== raw.trim() ||
    !path ||
    isAbsolute(raw) ||
    isAbsolute(path) ||
    /[\x00-\x1f:]/.test(raw) ||
    raw.split(/[\\/]/).some(p => p === ".." || /^\.git$/i.test(p)) ||
    resolveToolPath(cwd, raw) !== resolve(cwd, raw) ||
    resolveToolPath(cwd, path) !== resolve(cwd, path)
  ) {
    throw new Error("Patch targets must be literal relative files inside the workspace.");
  }
  return path;
}

async function snapshot(cwd: string, path: string, signal: AbortSignal) {
  const parts = path.split(sep);
  let target = cwd;
  for (const [i, part] of parts.entries()) {
    signal.throwIfAborted();
    target = join(target, part);
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (i !== parts.length - 1 ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) {
      throw new Error("Patch targets must be regular, unlinked files with real parent directories.");
    }
  }
  const version = await readFileVersion(target);
  if (!version) throw new Error("Cannot establish the current patch target version.");
  return version;
}

/** Each worker owns only its declared drafts. No directory copies, shell access or
 * disk writes here. Live mutations are replayed once via Pi after the batch joins. */
export class WorkerWorkspace {
  readonly #cwd: string;
  readonly #targets = new Map<string, Target>();
  readonly #signal: AbortSignal;
  readonly #evidence: () => readonly Evidence[];

  private constructor(cwd: string, signal: AbortSignal, evidence: () => readonly Evidence[]) {
    this.#cwd = cwd;
    this.#signal = signal;
    this.#evidence = evidence;
  }

  static async create(
    cwd: string,
    paths: string[],
    signal: AbortSignal,
    reserved: Set<string>,
    evidence: () => readonly Evidence[]
  ) {
    const workspace = new WorkerWorkspace(cwd, signal, evidence);
    for (const raw of paths) {
      const path = localPath(cwd, raw);
      // Reject aliases conservatively across case-insensitive and normalizing volumes.
      const key = path.normalize("NFC").toLowerCase();
      if ([...reserved].some(p => p === key || p.startsWith(key + sep) || key.startsWith(p + sep))) {
        throw new Error("Overlapping patch paths. Give each file to one worker or use a separate batch.");
      }
      reserved.add(key);
      workspace.#targets.set(path, { path, version: await snapshot(cwd, path, signal) });
    }
    return workspace;
  }

  stage = (call: ToolCall) => {
    const args = validateToolArguments(stageFileTool, call);
    const file = this.#targets.get(localPath(this.#cwd, args.path));
    if (!file) throw new Error("File outside this worker's assignment.");
    if (args.content === undefined) {
      if (file.content === undefined) throw new Error("No draft yet. Use read for the original.");
      return JSON.stringify({ draft: file.content });
    }
    if (file.version !== null && !this.#original(file))
      throw new Error("Read the original file before staging its replacement.");
    file.content = args.content;
    return JSON.stringify({ staged: true, published: false, bytes: Buffer.byteLength(args.content) });
  };

  #original(file: Target) {
    return this.#evidence().findLast(
      entry =>
        entry.tool === "read" &&
        !entry.error &&
        entry.target &&
        resolveToolPath(this.#cwd, entry.target) === resolve(this.#cwd, file.path)
    );
  }

  async #check(file: Target) {
    const now = await snapshot(this.#cwd, file.path, this.#signal);
    if (now !== file.version) throw new Error("Patch target changed externally. Inspect the current file and re-plan.");
    if (now === null) return;
    const original = this.#original(file);
    const actual = await fileDigest(resolve(this.#cwd, file.path), this.#signal);
    if (!original || createHash("sha256").update(original.result).digest("hex") !== actual) {
      throw new Error(
        "Patch requires a complete current text read. Use a focused live edit for large or transformed files."
      );
    }
    if ((await snapshot(this.#cwd, file.path, this.#signal)) !== now)
      throw new Error("Patch target changed during preflight.");
  }

  publications(): Publication[] {
    const jobs: Publication[] = [];
    for (const file of this.#targets.values()) {
      if (file.content === undefined) continue;
      jobs.push({
        call: { type: "toolCall", id: randomUUID(), name: "write", arguments: { path: file.path, content: file.content } },
        check: () => this.#check(file),
      });
    }
    if (!jobs.length) throw new Error("No drafts submitted. No patch was published.");
    return jobs;
  }
}
