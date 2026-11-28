import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const IGNORED_DIRS = new Set([".git", "node_modules", ".pytest_cache", "__pycache__", ".vitest", ".nyc_output", "dist", "build", ".next", ".cache", "coverage"]);
const SMALL_FILE_BYTES = 256 * 1024;
const MAX_HASHED_FILES = 500;
const HASH_CONCURRENCY = 16;

function sliceAfterFields(entry: string, fieldCount: number): string | undefined {
  let pos = 0;
  for (let f = 0; f < fieldCount; f++) {
    const next = entry.indexOf(" ", pos);
    if (next < 0) return undefined;
    pos = next + 1;
  }
  return entry.slice(pos);
}

/** Parse NUL-delimited `git status --porcelain=v2 --branch -uall -z` output into affected paths. */
export function parsePorcelainV2Paths(statusOut: string): string[] {
  const tokens = statusOut.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry[0] === "#" || entry[0] === "!") continue;
    if (entry.startsWith("? ")) {
      paths.push(entry.slice(2));
    } else if (entry.startsWith("1 ")) {
      const p = sliceAfterFields(entry, 8);
      if (p) paths.push(p);
    } else if (entry.startsWith("2 ")) {
      const p = sliceAfterFields(entry, 9);
      if (p) paths.push(p);
      i++; // Skip <origPath> token that follows rename/copy entries in -z mode.
    } else if (entry.startsWith("u ")) {
      const p = sliceAfterFields(entry, 10);
      if (p) paths.push(p);
    }
  }
  return paths;
}

async function computeFileOrStatToken(fullPath: string, hashSmallContent: boolean): Promise<string> {
  try {
    const st = await stat(fullPath);
    if (st.isFile() && hashSmallContent && st.size <= SMALL_FILE_BYTES) {
      const data = await readFile(fullPath);
      return createHash("sha256").update(data).digest("hex");
    }
    return `${st.mode}:${st.size}:${st.mtimeMs}`;
  } catch {
    return "missing";
  }
}

async function hashEntriesConcurrently(
  items: readonly { key: string; fullPath: string }[],
  hashSmallContent: boolean,
  hash: ReturnType<typeof createHash>,
  signal?: AbortSignal,
): Promise<void> {
  if (!items.length) return;
  const results = new Array<string>(items.length);
  let cursor = 0;
  const workerCount = Math.min(HASH_CONCURRENCY, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      signal?.throwIfAborted();
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await computeFileOrStatToken(items[idx].fullPath, hashSmallContent);
      signal?.throwIfAborted();
    }
  }));
  for (let i = 0; i < items.length; i++) {
    hash.update(items[i].key + "\0");
    hash.update(results[i]);
  }
}

/** Fingerprint a single known target file without spawning any Git subprocesses. */
export async function targetFileFingerprint(cwd: string, targetPath: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const fullPath = resolve(cwd, targetPath);
  const hash = createHash("sha256");
  hash.update(fullPath + "\0");
  try {
    const lst = await lstat(fullPath);
    signal?.throwIfAborted();
    if (lst.isSymbolicLink()) {
      hash.update("link:" + await readlink(fullPath) + "\0");
    }
    const st = lst.isSymbolicLink() ? await stat(fullPath).catch(() => null) : lst;
    signal?.throwIfAborted();
    if (!st) {
      hash.update("dangling");
    } else if (st.isFile() && st.size <= SMALL_FILE_BYTES) {
      const data = await readFile(fullPath);
      signal?.throwIfAborted();
      hash.update(createHash("sha256").update(data).digest("hex"));
    } else {
      hash.update(`${st.mode}:${st.size}:${st.mtimeMs}`);
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    hash.update("missing");
  }
  return hash.digest("hex");
}

/** Compute a bounded, abortable SHA-256 fingerprint of workspace state to detect mutations by arbitrary tools. */
export async function workspaceFingerprint(cwd: string, signal?: AbortSignal): Promise<string | null> {
  signal?.throwIfAborted();
  const hash = createHash("sha256");
  try {
    const { stdout: statusOut } = await execFileAsync("git", ["status", "--porcelain=v2", "--branch", "-uall", "-z"], {
      cwd, timeout: 2000, maxBuffer: 4 * 1024 * 1024, signal,
    });
    signal?.throwIfAborted();
    hash.update("git:" + statusOut);
    const paths = parsePorcelainV2Paths(statusOut).map(p => ({ key: p, fullPath: join(cwd, p) }));
    await hashEntriesConcurrently(paths, paths.length <= MAX_HASHED_FILES, hash, signal);
    return hash.digest("hex");
  } catch (err) {
    if (signal?.aborted) throw err;
    // Not a git repository or git unavailable; fall back to bounded directory walk.
  }
  try {
    const files: string[] = [];
    async function walk(dir: string, depth: number): Promise<boolean> {
      signal?.throwIfAborted();
      if (depth > 10) return false;
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          if (!await walk(join(dir, entry.name), depth + 1)) return false;
        } else {
          files.push(join(dir, entry.name));
          if (files.length > 2000) return false;
        }
      }
      return true;
    }
    if (!await walk(cwd, 0)) return null;
    files.sort();
    const items = files.map(fullPath => ({ key: relative(cwd, fullPath), fullPath }));
    await hashEntriesConcurrently(items, files.length <= MAX_HASHED_FILES, hash, signal);
    return hash.digest("hex");
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}
