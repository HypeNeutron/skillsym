import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { SkillsymError } from "./errors.js";

export interface LockOptions {
  /** How long to wait for another process to release the lock. */
  timeoutMs?: number;
  retryMs?: number;
}

interface LockInfo {
  pid: number;
  createdAt: string;
  /** Tells this lock apart from any other, even one written later by a process with the same pid. */
  token?: string;
}

/**
 * Run `fn` while holding the hub's lock file, so the CLI and a future daemon never write at the
 * same time. The lock is a file created with O_EXCL; a lock left behind by a dead process is
 * reclaimed.
 */
export async function withLock<T>(lockPath: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  const token = await acquire(lockPath, options);
  try {
    return await fn();
  } finally {
    await release(lockPath, token);
  }
}

/** Windows can briefly refuse to delete a file another process is opening; rm retries those errors. */
function removeFile(file: string): Promise<void> {
  return fs.rm(file, { force: true, maxRetries: 5, retryDelay: 20 });
}

async function readLock(file: string): Promise<Partial<LockInfo> | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Remove the lock only if it is still ours: never delete a lock another process now holds. */
async function release(lockPath: string, token: string): Promise<void> {
  const info = await readLock(lockPath);
  if (info?.token === token) await removeFile(lockPath);
}

async function acquire(lockPath: string, options: LockOptions): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const retryMs = options.retryMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  const info: LockInfo = { pid: process.pid, createdAt: new Date().toISOString(), token: randomUUID() };

  for (;;) {
    try {
      await fs.writeFile(lockPath, JSON.stringify(info), { encoding: "utf8", flag: "wx" });
      return info.token!;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // On Windows, opening a lock file that is being deleted fails with EPERM: it is about to be free.
      const beingDeleted = process.platform === "win32" && code === "EPERM";
      if (code !== "EEXIST" && !(beingDeleted && Date.now() < deadline)) throw err;
    }
    const stale = await staleLock(lockPath);
    if (stale) {
      await reclaimStale(lockPath, stale);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new SkillsymError("LOCK_TIMEOUT", `Another skillsym process is using the hub (lock: ${lockPath}).`, { lockPath });
    }
    await new Promise((r) => setTimeout(r, retryMs));
  }
}

/** What the lock file held when it was judged stale; `raw` identifies a lock with no token. */
export interface StaleLock {
  raw: string;
}

/** The current lock's content, if its holder is gone (or it is unreadable and clearly old). */
async function staleLock(lockPath: string): Promise<StaleLock | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(lockPath, "utf8");
  } catch (err) {
    // Vanished between our create attempt and this read: let the caller retry.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return (await olderThan(lockPath, 30_000)) ? { raw: "" } : undefined;
  }
  let info: Partial<LockInfo>;
  try {
    info = JSON.parse(raw);
  } catch {
    // Half-written; only treat as stale once it is clearly old.
    return (await olderThan(lockPath, 30_000)) ? { raw } : undefined;
  }
  if (typeof info.pid !== "number") return (await olderThan(lockPath, 30_000)) ? { raw } : undefined;
  return processAlive(info.pid) ? undefined : { raw };
}

/**
 * Remove the lock judged stale, and only that one. Between judging and removing, its holder may have
 * released it and another process taken a fresh lock; deleting by path would then break that live
 * lock and let two processes write the hub at once. So reclaiming happens under a guard file (one
 * reclaimer at a time) and deletes the lock only if it still holds exactly the stale content. Under
 * the guard that content cannot change before the delete: its holder is dead, a release removes only
 * its own lock, and every other reclaimer waits for the guard. The live lock itself is never moved.
 */
export async function reclaimStale(lockPath: string, stale: StaleLock): Promise<void> {
  const guard = `${lockPath}.reclaim`;
  try {
    await fs.writeFile(guard, String(process.pid), { encoding: "utf8", flag: "wx" });
  } catch {
    // Another process is reclaiming. A guard can only outlive a reclaim (milliseconds) if its process
    // died mid-way: clear it once clearly old. Either way, go back to acquiring.
    if (await olderThan(guard, 5_000)) await removeFile(guard);
    return;
  }
  try {
    const raw = await fs.readFile(lockPath, "utf8").catch(() => undefined);
    // An unreadable lock is judged by age alone (raw ""): remove it only if it is still unreadable and old.
    const unreadable = raw === undefined && stale.raw === "" && (await olderThan(lockPath, 30_000));
    if (raw === stale.raw || unreadable) await removeFile(lockPath);
  } finally {
    await removeFile(guard);
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function olderThan(file: string, ms: number): Promise<boolean> {
  try {
    return Date.now() - (await fs.stat(file)).mtimeMs > ms;
  } catch {
    return false;
  }
}
