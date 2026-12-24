import { promises as fs } from "node:fs";
import path from "node:path";
import { SkillsymError } from "./errors.js";
import { isMissing } from "./fsutil.js";
import { readLinkTarget } from "./links.js";

/** "gone": deleted. "unreachable": its drive, share or mount is not there, or the check itself failed. */
export type FolderState = "present" | "gone" | "unreachable";

export interface ReachOptions {
  /** Whose path rules to apply; tests cover other systems with it. */
  platform?: NodeJS.Platform;
  /** Replaced by tests to fake devices and error codes. */
  stat?: (p: string) => Promise<{ isDirectory(): boolean; dev: number }>;
  /** The target of the link at `p`, or null if it is not one; replaced by tests like `stat`. */
  readLink?: (p: string) => Promise<string | null>;
}

export const notConnected = (folder: string) => `Not available: ${folder} (its drive or share is not connected; reconnect it)`;

/** Whether `folder` is there, for a command that needs it; throws when its drive or share is away. */
export async function folderIsThere(folder: string, check = folderChecker()): Promise<boolean> {
  const state = await check(folder);
  if (state === "unreachable") throw new SkillsymError("FOLDER_NOT_AVAILABLE", notConnected(folder), { path: folder });
  return state === "present";
}

/** Where macOS and Linux mount other disks. An unplugged one can leave its folder behind. */
const MOUNT_BASES = ["/Volumes", "/media", "/run/media", "/mnt", "/var/mnt"];

/**
 * A check for one scan: it remembers what could not be reached, so a dead share (about 1.3 s per
 * try on Windows) is not waited for once per skill.
 */
export function folderChecker(options: ReachOptions = {}): (folder: string) => Promise<FolderState> {
  const platform = options.platform ?? process.platform;
  const stat = options.stat ?? ((p: string) => fs.stat(p));
  const readLink = options.readLink ?? readLinkTarget;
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

  /** `p` with every link in it replaced by where it points, or null when that cannot be worked out. */
  async function follow(p: string): Promise<string | null> {
    let done = paths.parse(p).root;
    const rest = p.slice(done.length).split(paths.sep).filter(Boolean);
    for (let hops = 0; rest.length; ) {
      const next = paths.join(done, rest.shift()!);
      let target: string | null;
      try {
        target = await readLink(next);
      } catch {
        return null;
      }
      // A volume mount point has no path to follow: pass through it while it works.
      if (target !== null && /Volume\{/i.test(target)) {
        if (!(await tryStat(next))) return null;
        target = null;
      }
      if (target === null) {
        done = next;
        continue;
      }
      if (++hops > 40) return null; // a loop
      // `done` holds no links, so a relative target counts from the link's real folder.
      const to = paths.resolve(done, target);
      done = paths.parse(to).root;
      rest.unshift(...to.slice(done.length).split(paths.sep).filter(Boolean));
    }
    return done;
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
        if (!isMissing(err) || dir === paths.dirname(dir)) return false;
      }
    }
  }

  const isDead = (p: string) => dead.some((d) => within(d, p));

  /** "present" or "unreachable" as `stat` sees it; undefined when there is no folder at `p`. */
  async function look(p: string): Promise<FolderState | undefined> {
    if (isDead(p)) return "unreachable";
    // Links of its own can lead into what is already known to be dead: hub skills all do, on a share.
    const link = await readLink(p).catch(() => null);
    const target = link === null ? p : paths.resolve(paths.dirname(p), link);
    if (isDead(target)) return "unreachable";
    try {
      if ((await stat(p)).isDirectory()) return "present";
    } catch (err) {
      if (!isMissing(err)) {
        await remember(target);
        return "unreachable";
      }
    }
    return undefined;
  }

  return async (folder) => {
    const p = paths.normalize(folder);
    const seen = await look(p);
    if (seen) return seen;
    // "Not found" says nothing about a link to elsewhere: judge where the path really leads.
    const real = await follow(p);
    if (real === null) return "unreachable";
    if (real !== p) {
      const there = await look(real);
      // Found only by its real path: unsure, so never "gone".
      if (there) return "unreachable";
    }
    // Both: a mount base can itself be a link (/mnt -> /var/mnt), which only the path as written shows.
    return (await baseIsThere(p)) && (await baseIsThere(real)) ? "gone" : "unreachable";
  };
}
