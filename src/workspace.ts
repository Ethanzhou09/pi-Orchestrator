import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mapConcurrent } from "./concurrency.ts";

const execFileAsync = promisify(execFile);
const IGNORED_DIRS = new Set([".git", "node_modules", ".pytest_cache", "__pycache__", ".vitest", ".nyc_output", "dist", "build", ".next", ".cache", "coverage"]);
const SMALL_FILE_BYTES = 256 * 1024;
const MAX_HASHED_FILES = 500;
export const MAX_TRACKED_PATHS = 2000;
const HASH_CONCURRENCY = 16;

export type PorcelainEntry = { path: string; untracked: boolean };
/** Local to one task. No file contents or directory listing is cached. */
export type WorkspaceFileCache = Map<string, { version: string; digest: string }>;

function sliceAfterFields(entry: string, fieldCount: number): string | undefined {
  let pos = 0;
  for (let f = 0; f < fieldCount; f++) {
    const next = entry.indexOf(" ", pos);
    if (next < 0) return undefined;
    pos = next + 1;
  }
  return entry.slice(pos);
}

/** Parse NUL-delimited `git status --porcelain=v2 --branch -uall -z` output into tracked/untracked entries. */
export function parsePorcelainV2Entries(statusOut: string): PorcelainEntry[] {
  const tokens = statusOut.split("\0");
  const entries: PorcelainEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry[0] === "#" || entry[0] === "!") continue;
    if (entry.startsWith("? ")) {
      entries.push({ path: entry.slice(2), untracked: true });
    } else if (entry.startsWith("1 ")) {
      const p = sliceAfterFields(entry, 8);
      if (p) entries.push({ path: p, untracked: false });
    } else if (entry.startsWith("2 ")) {
      const p = sliceAfterFields(entry, 9);
      if (p) entries.push({ path: p, untracked: false });
      i++; // Skip <origPath> token that follows rename/copy entries in -z mode.
    } else if (entry.startsWith("u ")) {
      const p = sliceAfterFields(entry, 10);
      if (p) entries.push({ path: p, untracked: false });
    }
  }
  return entries;
}

/** Parse NUL-delimited `git status --porcelain=v2 --branch -uall -z` output into affected paths. */
export function parsePorcelainV2Paths(statusOut: string): string[] {
  return parsePorcelainV2Entries(statusOut).map(e => e.path);
}

/** Include the link itself, file permissions, and either small contents or a stat token. */
async function computeFileOrStatToken(
  fullPath: string, hashSmallContent: boolean, signal?: AbortSignal, cache?: WorkspaceFileCache,
): Promise<string> {
  let link = "";
  try {
    let st = await lstat(fullPath, { bigint: true });
    if (st.isSymbolicLink()) {
      link = "link:" + await readlink(fullPath) + "\0";
      st = await stat(fullPath, { bigint: true });
    }
    if (st.isFile() && hashSmallContent && st.size <= BigInt(SMALL_FILE_BYTES)) {
      // Re-stat on every scan. Never reuse a hash for a symlink, coarse ctime,
      // or a file still near the filesystem clock tick of its last change.
      const reusable = cache && !link && st.ctimeNs % 1_000_000n !== 0n &&
        st.ctimeNs < BigInt(Date.now() - 50) * 1_000_000n;
      const version = reusable ? [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(":") : undefined;
      if (cache && version) {
        const cached = cache.get(fullPath);
        if (cached?.version === version) return cached.digest;
      }
      const data = await readFile(fullPath, { signal });
      const digest = link + st.mode + ":" + createHash("sha256").update(data).digest("hex");
      if (cache && version) {
        if (!cache.has(fullPath) && cache.size >= MAX_HASHED_FILES) cache.delete(cache.keys().next().value!);
        cache.set(fullPath, { version, digest });
      }
      return digest;
    }
    return link + [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(":");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return link + "missing";
    throw err;
  }
}

async function hashEntriesConcurrently(
  items: readonly { key: string; fullPath: string }[],
  hashSmallContent: boolean,
  hash: ReturnType<typeof createHash>,
  signal?: AbortSignal,
  cache?: WorkspaceFileCache,
): Promise<void> {
  const results = await mapConcurrent(items, HASH_CONCURRENCY, signal, item =>
    computeFileOrStatToken(item.fullPath, hashSmallContent, signal, cache));
  for (let i = 0; i < items.length; i++) {
    hash.update(items[i].key + "\0");
    hash.update(results[i]);
  }
}

/** Resolve the path forms accepted by Pi's built-in file tools. */
export function resolveToolPath(cwd: string, input: string): string {
  let path = input.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
  if (process.platform === "win32" && !path.includes("\\")) {
    path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i,
      (_, drive: string, rest = "") => drive.toUpperCase() + ":/" + rest);
  }
  if (path === "~") return homedir();
  if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) return join(homedir(), path.slice(2));
  return path.startsWith("file://") ? fileURLToPath(path) : resolve(cwd, path);
}

/** A missing or unresolved read target cannot vouch for a previous model response. */
export async function readFileVersion(fullPath: string): Promise<string | undefined> {
  try {
    // Node versions supporting throwIfNoEntry avoid allocating an error for remote or missing paths.
    const options = { bigint: true, throwIfNoEntry: false } as const;
    const st = await stat(fullPath, options);
    if (!st?.isFile()) return;
    // On coarse-timestamp filesystems, equal-length writes may share both timestamps.
    if (st.mtimeNs % 1_000_000n === 0n && st.ctimeNs % 1_000_000n === 0n) {
      if (st.size > BigInt(SMALL_FILE_BYTES)) return;
      return await computeFileOrStatToken(fullPath, true);
    }
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
  } catch { /* The host may have resolved a different path or used a remote tool. */ }
}

/** Fingerprint a single known target file without spawning any Git subprocesses. */
export async function targetFileFingerprint(cwd: string, targetPath: string, signal?: AbortSignal): Promise<string | null> {
  signal?.throwIfAborted();
  try {
    const fullPath = resolveToolPath(cwd, targetPath);
    const token = await computeFileOrStatToken(fullPath, true, signal);
    signal?.throwIfAborted();
    return createHash("sha256").update(fullPath + "\0" + token).digest("hex");
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function resolveGitTopLevel(cwd: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_CEILING_DIRECTORIES) {
    let dir = resolve(cwd);
    while (true) {
      signal?.throwIfAborted();
      try {
        await lstat(join(dir, ".git"));
        return dir;
      } catch (err) {
        if (signal?.aborted) throw err;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
    cwd, timeout: 2000, signal,
  });
  return stdout.trim();
}

/** Compute a bounded, abortable SHA-256 fingerprint of workspace state to detect mutations by arbitrary tools. */
export async function workspaceFingerprint(cwd: string, signal?: AbortSignal, cache?: WorkspaceFileCache): Promise<string | null> {
  signal?.throwIfAborted();
  const hash = createHash("sha256");
  try {
    const { stdout: statusOut } = await execFileAsync("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-uall", "-z"], {
      cwd, timeout: 2000, maxBuffer: 4 * 1024 * 1024, signal, env: { ...process.env, LC_ALL: "C" },
    });
    signal?.throwIfAborted();
    const entries = parsePorcelainV2Entries(statusOut);
    if (entries.length > MAX_TRACKED_PATHS) return null;
    hash.update("git:" + statusOut);
    if (entries.length > 0) {
      const gitRoot = await resolveGitTopLevel(cwd, signal);
      const tracked = entries.filter(e => !e.untracked).map(e => ({ key: e.path, fullPath: join(gitRoot, e.path) }));
      const untracked = entries.filter(e => e.untracked).map(e => ({ key: e.path, fullPath: join(gitRoot, e.path) }));
      await hashEntriesConcurrently(tracked, tracked.length <= MAX_HASHED_FILES, hash, signal, cache);
      await hashEntriesConcurrently(untracked, entries.length <= MAX_HASHED_FILES, hash, signal, cache);
    }
    return hash.digest("hex");
  } catch (err) {
    if (signal?.aborted) throw err;
    const failure = err as NodeJS.ErrnoException & { stderr?: string };
    if (failure.code !== "ENOENT" && !failure.stderr?.includes("not a git repository")) return null;
  }
  try {
    const files: string[] = [];
    const directories: string[] = [];
    async function walk(dir: string, depth: number): Promise<boolean> {
      signal?.throwIfAborted();
      if (depth > 10) return false;
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          directories.push(relative(cwd, join(dir, entry.name)));
          if (files.length + directories.length > MAX_TRACKED_PATHS || !await walk(join(dir, entry.name), depth + 1)) return false;
        } else {
          files.push(join(dir, entry.name));
          if (files.length + directories.length > MAX_TRACKED_PATHS) return false;
        }
      }
      return true;
    }
    if (!await walk(cwd, 0)) return null;
    hash.update(JSON.stringify(directories.sort()) + "\0");
    files.sort();
    const items = files.map(fullPath => ({ key: relative(cwd, fullPath), fullPath }));
    await hashEntriesConcurrently(items, files.length <= MAX_HASHED_FILES, hash, signal, cache);
    return hash.digest("hex");
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}
