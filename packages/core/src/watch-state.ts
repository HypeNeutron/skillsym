import { promises as fs } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./fsutil.js";
import type { Hub } from "./hub.js";

/** One problem `skillsym watch` has reported and that is still there. */
export interface WatchOpenProblem {
  skill: string;
  agent: string;
  kind: string;
  message: string;
  /** ISO time of the first report. */
  since: string;
}

/** What `skillsym watch` leaves in `<hub>/watch.json` while it runs. */
export interface WatchState {
  pid: number;
  startedAt: string;
  lastCheckAt: string;
  intervalSec: number;
  /** The log file watch writes to, or null when logging is off. */
  log: string | null;
  open: WatchOpenProblem[];
}

export interface WatchStatus extends WatchState {
  /** The process in `pid` is alive. */
  running: boolean;
}

export const watchStatePath = (hub: Hub): string => path.join(hub.home, "watch.json");

/** Write the state file atomically (temp file, then rename), so a reader never sees half of it. */
export async function writeWatchState(hub: Hub, state: WatchState): Promise<void> {
  await writeFileAtomic(watchStatePath(hub), `${JSON.stringify(state, null, 2)}\n`);
}

/** Delete the state file; a missing file is fine. */
export async function removeWatchState(hub: Hub): Promise<void> {
  await fs.rm(watchStatePath(hub), { force: true });
}

/** True when a process with this id exists (EPERM means it exists but is not ours). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The state file and whether its process is alive; null when there is no (readable) file. Never creates anything. */
export async function readWatchStatus(hub: Hub): Promise<WatchStatus | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(watchStatePath(hub), "utf8"));
  } catch {
    return null;
  }
  const o = raw as Partial<WatchState> | null;
  if (!o || typeof o.pid !== "number" || typeof o.startedAt !== "string" || typeof o.lastCheckAt !== "string") return null;
  return {
    pid: o.pid,
    startedAt: o.startedAt,
    lastCheckAt: o.lastCheckAt,
    intervalSec: typeof o.intervalSec === "number" ? o.intervalSec : 0,
    log: typeof o.log === "string" ? o.log : null,
    open: Array.isArray(o.open) ? o.open : [],
    running: isPidAlive(o.pid),
  };
}
