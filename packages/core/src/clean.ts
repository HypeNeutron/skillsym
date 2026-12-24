import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { agentDelivery, builtinAgents, type AgentProfile } from "./agents.js";
import { isDirectory, isMissing, pathExists, writeFileAtomic } from "./fsutil.js";
import { hashSkillDir } from "./hash.js";
import type { Hub } from "./hub.js";
import { forgetLibraryLocked, replaceHubLink, skillsOf } from "./libraries.js";
import { readLinkTarget, removeDirLink } from "./links.js";
import { withLock, type LockOptions } from "./lock.js";
import { readManifest, writeManifest, type Manifest, type ManifestSkill } from "./manifest.js";
import { folderChecker, type ReachOptions } from "./reach.js";
import { removeSkillsLocked } from "./remove.js";
import {
  applySkillsJsonDelivery,
  computeSkillsJsonEntries,
  findStateManifest,
  generatedManifestPath,
  hashText,
  readTargetSkillsJson,
  serializeSkillsJson,
  upsertInheritsRef,
} from "./skills-json.js";
import { hasLibrarySnapshot, librarySnapshotDir, removeLibrarySnapshot } from "./snapshots.js";
import { readState, writeState, type State } from "./state.js";
import { agentFolders, storedState } from "./status.js";

export type CleanItem =
  | { kind: "skill"; name: string; agents: string[]; remote?: string }
  /** `keep` has a snapshot and stays as a real copy; `lose` is removed. */
  | { kind: "library"; path: string; keep: string[]; lose: string[] }
  | { kind: "foreign-link"; path: string; target: string; agents: string[] };

export interface CleanPlan {
  items: CleanItem[];
  unreachable: { kind: CleanItem["kind"]; path: string }[];
}

export interface CleanOptions {
  profiles?: AgentProfile[];
  reach?: ReachOptions;
}

export interface CleanResult {
  item: CleanItem;
  outcome: "cleaned" | "skipped" | "failed";
  reason?: string;
}

export interface ApplyCleanOptions extends CleanOptions {
  /** Names the backup folder; the one the person was shown. */
  stamp: string;
  lock?: LockOptions;
}

export class CleanRefusedError extends Error {
  readonly code = "HUB_LOOKS_EMPTY";
  constructor(
    message: string,
    readonly details: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CleanRefusedError";
  }
}

const skillItem = (name: string, entry: ManifestSkill): CleanItem => ({
  kind: "skill",
  name,
  agents: [...entry.agents],
  ...(entry.remote ? { remote: entry.remote.url } : {}),
});

const key = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
const realDir = (dir: string) => fs.realpath(dir).catch(() => dir);
/** One link can be reached by several paths when a folder above it is a link; this names it once. */
const linkKey = async (p: string) => key(path.join(await realDir(path.dirname(p)), path.basename(p)));

/** `folderChecker` alone calls a link to a file "gone", so the file check is made as well. */
async function linkState(p: string, target: string, check: ReturnType<typeof folderChecker>): Promise<"broken" | "unreachable" | "fine"> {
  const reach = await check(p);
  if (reach !== "gone") return reach === "present" ? "fine" : "unreachable";
  for (const at of [p, target]) {
    try {
      await fs.stat(at);
      return "fine";
    } catch (err) {
      if (!isMissing(err)) return "unreachable";
    }
  }
  return "broken";
}

/** Every skill gone at once means a moved or emptied hub far more often than deleted skills. */
async function refuseIfHubLooksEmpty(hub: Hub, ghosts: number, stored: number, check: ReturnType<typeof folderChecker>): Promise<void> {
  if (!ghosts) return;
  const all = stored >= 2 && ghosts === stored;
  if (!all && (await check(hub.skillsDir)) === "present") return;
  const what = all ? `all ${stored} skills stored in the hub have lost their folders` : `the hub's skills folder is not there`;
  throw new CleanRefusedError(
    `Nothing changed: ${what} (${hub.skillsDir}). The hub was more likely moved or emptied than every skill deleted. ` +
      "Restore the folder, or remove the skills one by one with `skillsym remove <skill>`.",
    { skillsDir: hub.skillsDir, ghosts, stored },
  );
}

/** Find the leftovers. Read-only. */
export async function planClean(hub: Hub, options: CleanOptions = {}): Promise<CleanPlan> {
  const profiles = options.profiles ?? builtinAgents();
  const manifest = await readManifest(hub.manifestPath);
  const state = await readState(hub.statePath);
  const check = folderChecker(options.reach);
  const items: CleanItem[] = [];
  const unreachable: CleanPlan["unreachable"] = [];

  let storedCount = 0;
  for (const name of Object.keys(manifest.skills).sort()) {
    const entry = manifest.skills[name]!;
    if (entry.mode === "source-link") continue;
    storedCount++;
    const stored = await storedState(hub, name, entry, check);
    if (stored === "gone") items.push(skillItem(name, entry));
    else if (stored === "unreachable") unreachable.push({ kind: "skill", path: path.join(hub.skillsDir, name) });
  }
  await refuseIfHubLooksEmpty(hub, items.length, storedCount, check);

  // Nested libraries share skills; each goes with the first library that holds it.
  const claimed = new Set<string>();
  for (const library of manifest.libraries ?? []) {
    const reach = await check(library);
    if (reach === "present") continue;
    const skills = skillsOf(manifest, library).filter((name) => !claimed.has(name));
    let sure = reach === "gone";
    for (const name of skills) {
      if (!sure) break;
      sure = (await check(manifest.skills[name]!.source!)) === "gone" && (await check(path.join(hub.skillsDir, name))) !== "unreachable";
    }
    if (!sure) {
      unreachable.push({ kind: "library", path: library });
      continue;
    }
    const keep: string[] = [];
    const lose: string[] = [];
    for (const name of skills) {
      claimed.add(name);
      ((await hasLibrarySnapshot(hub, name)) ? keep : lose).push(name);
    }
    items.push({ kind: "library", path: library, keep, lose });
  }

  const seen = new Set<string>();
  for (const link of state.links) seen.add(await linkKey(link.path));
  const hubSkills = key(await realDir(hub.skillsDir));
  for (const folder of agentFolders(profiles)) {
    let names: string[];
    try {
      names = await fs.readdir(folder.dir);
    } catch (err) {
      if (!isMissing(err)) unreachable.push({ kind: "foreign-link", path: folder.dir });
      continue;
    }
    // An agent pointed at the hub itself has no links of its own in there.
    if (key(await realDir(folder.dir)) === hubSkills) continue;
    for (const name of names.sort()) {
      if (folder.skips(name)) continue;
      const p = path.join(folder.dir, name);
      const id = await linkKey(p);
      if (seen.has(id)) continue;
      seen.add(id);
      const target = await readLinkTarget(p).catch(() => null);
      if (target === null) continue;
      const found = await linkState(p, target, check);
      if (found === "broken") items.push({ kind: "foreign-link", path: p, target, agents: folder.agents.map((a) => a.id) });
      else if (found === "unreachable") unreachable.push({ kind: "foreign-link", path: p });
    }
  }
  return { items, unreachable };
}

/** Why an item can no longer be cleaned; reported as skipped, not as a failure. */
const CHANGED = "it changed after the list was shown";

const identity = (item: CleanItem) => `${item.kind}\0${item.kind === "skill" ? item.name : item.path}`;

/** Clean the chosen items under one lock: re-check, back up, then one item after the other. */
export async function applyClean(hub: Hub, chosen: CleanItem[], options: ApplyCleanOptions): Promise<{ backup?: string; results: CleanResult[] }> {
  const profiles = options.profiles ?? builtinAgents();
  await fs.mkdir(hub.home, { recursive: true });
  return withLock(
    hub.lockPath,
    async () => {
      // Planning again also applies the refusal again.
      const now = new Map((await planClean(hub, options)).items.map((item) => [identity(item), item]));
      const todo = chosen.filter((item) => isDeepStrictEqual(now.get(identity(item)), item));
      const backup = todo.length ? await writeBackup(hub, options.stamp, todo) : undefined;
      const results: CleanResult[] = [];
      for (const item of chosen) {
        if (!todo.includes(item)) {
          results.push({ item, outcome: "skipped", reason: CHANGED });
          continue;
        }
        try {
          const reason = await cleanItem(hub, item, profiles, options.reach);
          results.push(reason ? { item, outcome: "skipped", reason } : { item, outcome: "cleaned" });
        } catch (err) {
          results.push({ item, outcome: "failed", reason: (err as Error).message });
        }
      }
      return { ...(backup ? { backup } : {}), results };
    },
    options.lock,
  );
}

/** The manifest, the state and the links about to go, as they are now. Never overwrites an older backup. */
async function writeBackup(hub: Hub, stamp: string, items: CleanItem[]): Promise<string> {
  const dir = path.join(hub.backupsDir, stamp, "clean");
  await fs.mkdir(dir, { recursive: true });
  for (const file of [hub.manifestPath, hub.statePath]) {
    await fs.copyFile(file, path.join(dir, path.basename(file)), fsConstants.COPYFILE_EXCL).catch((err) => {
      if (!isMissing(err)) throw err;
    });
  }
  const state = await readState(hub.statePath);
  const paths: string[] = [];
  for (const item of items) {
    if (item.kind === "foreign-link") {
      paths.push(item.path);
      continue;
    }
    for (const name of item.kind === "skill" ? [item.name] : [...item.keep, ...item.lose]) {
      paths.push(...state.links.filter((l) => l.skill === name).map((l) => l.path), path.join(hub.skillsDir, name));
    }
  }
  const links: { path: string; target: string }[] = [];
  for (const p of paths) {
    const target = await readLinkTarget(p);
    if (target !== null) links.push({ path: p, target });
  }
  await fs.writeFile(path.join(dir, "links.json"), JSON.stringify(links, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
  return dir;
}

/** Clean one item, checking once more right before each change. Returns why it was skipped, if it was. */
async function cleanItem(hub: Hub, item: CleanItem, profiles: AgentProfile[], reach: ReachOptions | undefined): Promise<string | undefined> {
  // A new checker each time: what an earlier one remembered may have changed.
  const look = (p: string) => folderChecker(reach)(p);
  // Read from disk each time, so a failed item's half-made changes are never saved by the next one.
  const manifest = await readManifest(hub.manifestPath);

  if (item.kind === "foreign-link") {
    const state = await readState(hub.statePath);
    const recorded = await Promise.all(state.links.map((l) => linkKey(l.path)));
    const same =
      !recorded.includes(await linkKey(item.path)) &&
      (await readLinkTarget(item.path)) === item.target &&
      (await linkState(item.path, item.target, folderChecker(reach))) === "broken";
    if (!same) return CHANGED;
    await removeDirLink(item.path);
    return undefined;
  }

  /** Remove one skill by name, keeping any snapshot. */
  const remove = async (name: string) => {
    const agents = manifest.skills[name]?.agents ?? [];
    await removeSkillsLocked(hub, { skills: [name], profiles }, undefined, {
      keepSnapshots: true,
      deliver: (next, state) => deliver(hub, profiles, name, agents, next, state, reach),
    });
  };

  if (item.kind === "skill") {
    const entry = manifest.skills[item.name];
    if (!entry || entry.mode === "source-link" || (await storedState(hub, item.name, entry, folderChecker(reach))) !== "gone") return CHANGED;
    await remove(item.name);
    return undefined;
  }

  const names = [...item.keep, ...item.lose].sort();
  const libraryGone =
    manifest.libraries?.includes(item.path) &&
    (await look(item.path)) === "gone" &&
    isDeepStrictEqual(skillsOf(manifest, item.path), names);
  if (!libraryGone) return CHANGED;

  for (const name of item.keep) {
    const entry = manifest.skills[name]!;
    const dest = path.join(hub.skillsDir, name);
    const snapshot = librarySnapshotDir(hub, name);
    if ((await look(entry.source!)) !== "gone" || !(await hasLibrarySnapshot(hub, name))) return CHANGED;
    const linked = await readLinkTarget(dest);
    if (linked !== null && (await look(dest)) !== "gone") return `the hub's link for ${name} leads to a folder`;
    if (linked === null && (await pathExists(dest))) {
      // A run that stopped after the copy left exactly the snapshot; anything else is someone's work.
      if (!(await isDirectory(dest)) || (await hashSkillDir(dest)) !== (await hashSkillDir(snapshot))) {
        throw new Error(`${dest} already holds something else; move it away and run \`skillsym clean\` again`);
      }
    } else {
      await fs.mkdir(hub.tmpDir, { recursive: true });
      await fs.mkdir(hub.skillsDir, { recursive: true });
      await replaceHubLink(hub, name, snapshot);
    }
    entry.mode = "link";
    const state = await readState(hub.statePath);
    // Deliver before saving: if it fails, the next run finds the copy and does this again.
    await deliver(hub, profiles, name, entry.agents, manifest, state, reach);
    await writeState(hub.statePath, state);
    await writeManifest(hub.manifestPath, manifest);
    await removeLibrarySnapshot(hub, name);
  }

  for (const name of item.lose) {
    const source = manifest.skills[name]!.source!;
    const dest = path.join(hub.skillsDir, name);
    if ((await look(source)) !== "gone" || (await hasLibrarySnapshot(hub, name))) return CHANGED;
    if ((await readLinkTarget(dest)) !== null) {
      if ((await look(dest)) !== "gone") return `the hub's link for ${name} leads to a folder`;
    } else if (await pathExists(dest)) {
      throw new Error(`${dest} already holds something else; move it away and run \`skillsym clean\` again`);
    }
    await remove(name);
  }

  await forgetLibraryLocked(hub, await readManifest(hub.manifestPath), item.path);
  return undefined;
}

/**
 * Update the skills.json deliveries of the agents that had this skill. The usual delivery leaves out
 * a library skill that cannot be seen right now; one that was delivered and is only unreachable stays.
 */
async function deliver(
  hub: Hub,
  profiles: AgentProfile[],
  skill: string,
  agents: string[],
  manifest: Manifest,
  state: State,
  reach: ReachOptions | undefined,
): Promise<void> {
  for (const agent of profiles) {
    if (agentDelivery(agent) !== "skills-json" || !agent.skillsJsonPath) continue;
    const owned = findStateManifest(state, agent.id);
    if (!agents.includes(agent.id) && !owned?.skills.includes(skill)) continue;

    const check = folderChecker(reach);
    const away = new Set<string>();
    for (const [name, entry] of Object.entries(manifest.skills)) {
      if (entry.mode !== "source-link" || !entry.source || !entry.agents.includes(agent.id) || !owned?.skills.includes(name)) continue;
      if ((await check(entry.source)) === "unreachable") away.add(entry.source);
    }
    if (!away.size) {
      const applied = await applySkillsJsonDelivery(hub, agent, manifest, state, { forceOverwrite: true });
      if (!applied.ok) throw new Error(applied.reason);
      continue;
    }

    const desired = await computeSkillsJsonEntries(hub, manifest, agent.id, async (p) => (away.has(p) ? "present" : check(p)));
    const generatedPath = generatedManifestPath(hub, agent.id);
    const text = serializeSkillsJson(desired.entries);
    const target = await readTargetSkillsJson(agent.skillsJsonPath);
    const upserted = upsertInheritsRef(target.rawObj, agent.skillsJsonPath, generatedPath);
    await writeFileAtomic(generatedPath, text);
    if (!target.exists || upserted.changed) {
      await fs.mkdir(path.dirname(agent.skillsJsonPath), { recursive: true });
      await writeFileAtomic(agent.skillsJsonPath, JSON.stringify(upserted.obj, null, 2) + "\n");
    }
    state.manifests = [
      ...(state.manifests ?? []).filter((m) => m.agent !== agent.id),
      {
        agent: agent.id,
        skillsJsonPath: agent.skillsJsonPath,
        generatedPath,
        generatedHash: hashText(text),
        skills: desired.includedSkills,
        updatedAt: new Date().toISOString(),
      },
    ];
  }
}
