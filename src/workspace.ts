import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, opendir, readFile, readlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mapConcurrent } from "./concurrency.ts";
import { waitForReadOnly } from "./deadline.ts";

const execFileAsync = promisify(execFile);
const IGNORED_DIRS = new Set([".git", "node_modules", ".pytest_cache", "__pycache__", ".vitest", ".nyc_output", "dist", "build", ".next", ".cache", "coverage"]);
const SMALL_FILE_BYTES = 256 * 1024;
const MAX_HASHED_FILES = 500;
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const SCAN_TIMEOUT_MS = 5000;
const STAT_PAGE_SIZE = 512;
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

/** Iterate the bounded Git buffer without allocating an object for every path at once. */
function* porcelainEntries(status: string): Generator<PorcelainEntry> {
  let cursor = 0;
  function next() {
    const end = status.indexOf("\0", cursor);
    const token = status.slice(cursor, end === -1 ? status.length : end);
    cursor += token.length + 1;
    return token;
  }
  while (cursor < status.length) {
    const entry = next();
    if (!entry || entry[0] === "#" || entry[0] === "!") continue;
    const untracked = entry.startsWith("? ");
    const rename = entry.startsWith("2 ");
    const fields = rename ? 9 : entry.startsWith("1 ") ? 8 : entry.startsWith("u ") ? 10 : 0;
    const path = untracked ? entry.slice(2) : fields ? sliceAfterFields(entry, fields) : undefined;
    if (!path || (rename && !next())) throw new Error("Incomplete Git status record");
    yield { path, untracked };
  }
}

export function parsePorcelainV2Entries(statusOut: string): PorcelainEntry[] {
  return [...porcelainEntries(statusOut)];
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

type FingerprintItem = { path: string; hashContent: boolean };

/** Bound temporary paths/results independently of worktree size. Never sample a page. */
async function hashPaths(
  root: string, paths: Iterable<FingerprintItem>, hash: ReturnType<typeof createHash>,
  signal: AbortSignal, cache?: WorkspaceFileCache,
) {
  const page: FingerprintItem[] = [];
  async function flush() {
    const tokens = await mapConcurrent(page, HASH_CONCURRENCY, signal, item =>
      computeFileOrStatToken(join(root, item.path), item.hashContent, signal, cache));
    for (let i = 0; i < page.length; i++) hash.update(page[i].path + "\0" + tokens[i] + "\0");
    page.length = 0;
  }
  for (const item of paths) {
    page.push(item);
    if (page.length === STAT_PAGE_SIZE) await flush();
  }
  if (page.length) await flush();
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

async function gitFingerprint(cwd: string, signal: AbortSignal, cache?: WorkspaceFileCache) {
  const { stdout } = await execFileAsync("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-uall", "-z"], {
    cwd, timeout: 2000, maxBuffer: MAX_LIST_BYTES, encoding: "buffer", signal, env: { ...process.env, LC_ALL: "C" },
  });
  signal.throwIfAborted();
  // A lossy path conversion could stat a different file and silently miss an edit.
  const status = new TextDecoder("utf-8", { fatal: true }).decode(stdout);
  const hash = createHash("sha256").update("git:").update(stdout);
  let count = 0, tracked = 0;
  for (const entry of porcelainEntries(status)) {
    count++;
    if (!entry.untracked) tracked++;
  }
  function* paths() {
    for (const {path, untracked} of porcelainEntries(status)) {
      yield { path, hashContent: (untracked ? count : tracked) <= MAX_HASHED_FILES };
    }
  }
  if (count) await hashPaths(await resolveGitTopLevel(cwd, signal), paths(), hash, signal, cache);
  return hash.digest("hex");
}

async function directoryFingerprint(cwd: string, signal: AbortSignal, cache?: WorkspaceFileCache) {
  const files: string[] = [];
  const directories: string[] = [];
  let remaining = MAX_LIST_BYTES;
  async function walk(dir: string, depth: number): Promise<boolean> {
    if (depth > 10) return false;
    for await (const entry of await opendir(dir)) {
      signal.throwIfAborted();
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      const path = relative(cwd, fullPath);
      // Charge per-entry overhead too, even in trees with many very short names.
      remaining -= Buffer.byteLength(path) + 32;
      if (remaining < 0 || entry.name.includes("\ufffd")) return false;
      if (entry.isDirectory()) {
        directories.push(path);
        if (!await walk(fullPath, depth + 1)) return false;
      } else files.push(path);
    }
    return true;
  }
  if (!await walk(cwd, 0)) return null;
  const hash = createHash("sha256").update(JSON.stringify(directories.sort()) + "\0");
  function* paths() {
    for (const path of files.sort()) yield { path, hashContent: files.length <= MAX_HASHED_FILES };
  }
  await hashPaths(cwd, paths(), hash, signal, cache);
  return hash.digest("hex");
}

/** Unknown scans must invalidate earlier evidence. Only a missing Git installation or
 * an actual non-repository may use the directory fallback, never a partial Git scan. */
export async function workspaceFingerprint(cwd: string, signal?: AbortSignal, cache?: WorkspaceFileCache): Promise<string | null> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(SCAN_TIMEOUT_MS);
  const scan = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await waitForReadOnly(scan, async () => {
      try {
        return await gitFingerprint(cwd, scan, cache);
      } catch (err) {
        scan.throwIfAborted();
        const failure = err as NodeJS.ErrnoException & { stderr?: Buffer };
        if (failure.code !== "ENOENT" && !failure.stderr?.includes("not a git repository")) return null;
        return directoryFingerprint(cwd, scan, cache);
      }
    });
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}
