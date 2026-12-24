import { promises as fs } from "node:fs";
import path from "node:path";
import { isMissing } from "./fsutil.js";

/** "gone": deleted. "unreachable": its drive, share or mount is not there, or the check itself failed. */
export type FolderState = "present" | "gone" | "unreachable";

export interface ReachOptions {
  /** Whose path rules to apply; tests cover other systems with it. */
  platform?: NodeJS.Platform;
  /** Replaced by tests to fake devices and error codes. */
  stat?: (p: string) => Promise<{ isDirectory(): boolean; dev: number }>;
}

/** Where macOS and Linux mount other disks. An unplugged one can leave its folder behind. */
const MOUNT_BASES = ["/Volumes", "/media", "/run/media", "/mnt"];

/**
 * A check for one scan: it remembers what could not be reached, so a dead share (about 1.3 s per
 * try on Windows) is not waited for once per skill.
 */
export function folderChecker(options: ReachOptions = {}): (folder: string) => Promise<FolderState> {
  const platform = options.platform ?? process.platform;
  const stat = options.stat ?? ((p: string) => fs.stat(p));
  const paths = platform === "win32" ? path.win32 : path.posix;
  const dead: string[] = [];

  const within = (base: string, p: string) => {
    const rel = paths.relative(base, p);
    return rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel);
  };
  const tryStat = (p: string) => stat(p).catch(() => undefined);

  /** Remember the highest folder above `p` that fails too; a folder that alone is unreadable hides nothing else. */
  async function remember(p: string): Promise<void> {
    const chain: string[] = [];
    for (let dir = paths.dirname(p); ; dir = paths.dirname(dir)) {
      chain.unshift(dir);
      if (dir === paths.dirname(dir)) break;
    }
    for (const dir of chain) {
      try {
        await stat(dir);
      } catch (err) {
        if (!isMissing(err)) {
          dead.push(dir);
          return;
        }
      }
    }
  }

  /** Whether "not found" can be believed: what the path is on has to be there. */
  async function baseIsThere(p: string): Promise<boolean> {
    if (platform === "win32") {
      const root = paths.parse(p).root;
      if (!root || (await tryStat(root))) return true;
      dead.push(root);
      return false;
    }
    if (platform !== "linux" && platform !== "darwin") return true;
    const base = MOUNT_BASES.find((b) => b !== p && within(b, p));
    if (!base) return true;
    const mounts = await tryStat(base);
    if (!mounts) return false;
    for (let dir = paths.dirname(p); ; dir = paths.dirname(dir)) {
      try {
        // Still on the disk that holds the mount folders: nothing is mounted there.
        return (await stat(dir)).dev !== mounts.dev;
      } catch (err) {
        if (!isMissing(err)) return false;
      }
    }
  }

  return async (folder) => {
    const p = paths.normalize(folder);
    if (dead.some((d) => within(d, p))) return "unreachable";
    try {
      if ((await stat(p)).isDirectory()) return "present";
    } catch (err) {
      if (!isMissing(err)) {
        await remember(p);
        return "unreachable";
      }
    }
    return (await baseIsThere(p)) ? "gone" : "unreachable";
  };
}
