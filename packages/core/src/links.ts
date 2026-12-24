import { promises as fs } from "node:fs";
import path from "node:path";
import { isMissing, pathExists } from "./fsutil.js";
import type { LinkKind } from "./state.js";

/**
 * Create a directory link at `linkPath` pointing to `target`.
 * Windows gets a junction, which needs neither admin rights nor Developer Mode (verified in
 * spike 01; symlinks failed there). Other platforms get a directory symlink.
 */
export async function createDirLink(target: string, linkPath: string): Promise<LinkKind> {
  if (process.platform === "win32") {
    await fs.symlink(path.resolve(target), linkPath, "junction");
    return "junction";
  }
  await fs.symlink(path.resolve(target), linkPath, "dir");
  return "symlink";
}

/**
 * Whether links to `folder` would be dead: a Windows junction cannot lead to a network share, not
 * even through a mapped drive, although creating it succeeds.
 */
export async function isBeyondLinks(folder: string): Promise<boolean> {
  if (process.platform !== "win32") return false;
  // The real path of a folder on a mapped drive starts with \\server\share too.
  return (await fs.realpath(folder).catch(() => folder)).startsWith("\\\\");
}

/**
 * Remove the link at `p` without touching what it points to. Refuses anything that is not a link,
 * so a real folder can never be deleted through this path.
 */
export async function removeDirLink(p: string): Promise<void> {
  const stat = await fs.lstat(p);
  if (!stat.isSymbolicLink()) throw new Error(`Refusing to remove ${p}: not a link`);
  try {
    await fs.unlink(p);
  } catch (err) {
    // Windows junctions are removed with rmdir; rmdir never recurses into the target.
    if (process.platform !== "win32") throw err;
    await fs.rmdir(p);
  }
}

/** Remove the link at `p` if there is one. Returns where it pointed, or null if that is not known. */
export async function dropDirLink(p: string): Promise<string | null> {
  const target = await readLinkTarget(p);
  if (target !== null) {
    await removeDirLink(p);
  } else if (process.platform === "win32" && !(await pathExists(p))) {
    // Windows says a junction to a \\server\share path is missing, yet it still takes the name.
    // rmdir removes it, and fails on a folder that is not empty.
    await fs.rmdir(p).catch((err: unknown) => {
      if (!isMissing(err)) throw err;
    });
  }
  return target;
}

/** The absolute target of a link at `p`, or null if `p` is missing or not a link. */
export async function readLinkTarget(p: string): Promise<string | null> {
  try {
    const stat = await fs.lstat(p);
    if (!stat.isSymbolicLink()) return null;
    const raw = await fs.readlink(p);
    return path.resolve(path.dirname(p), raw.replace(/^\\\\\?\\/, ""));
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}
