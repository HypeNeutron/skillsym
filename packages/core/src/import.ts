import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { agentDelivery, builtinAgents, planLinkGroups, resolveAgents, type AgentProfile } from "./agents.js";
import { backupStamp, moveToBackup } from "./backup.js";
import { SkillsymError } from "./errors.js";
import { isDirectory, isFile, renameWithRetry } from "./fsutil.js";
import { hashSkillDir, hasUtf8Bom } from "./hash.js";
import type { Hub } from "./hub.js";
import { createDirLink, readLinkTarget } from "./links.js";
import { withLock, type LockOptions } from "./lock.js";
import { readManifest, writeManifest } from "./manifest.js";
import { folderChecker, notConnected } from "./reach.js";
import { discoverSkillOrigin, discoverSkillUpstreams, type GitRunner } from "./remote.js";
import { expandSkillNames, isValidSkillName } from "./skills.js";
import { applySkillsJsonDelivery } from "./skills-json.js";
import { readState, samePath, writeState } from "./state.js";
import { scanStatus } from "./status.js";
import { recordStateLink } from "./sync.js";

export interface ImportSource {
  /** The skill folder inside an agent's skills folder. */
  path: string;
  /** Agents whose skills folder holds it. */
  agents: string[];
  hash: string;
  /** SKILL.md starts with a UTF-8 BOM (Codex will not load it). */
  bom: boolean;
}

export type ImportItemType =
  /** New to the hub; every copy found is identical. */
  | "import"
  /** Already in the hub with identical content; the copies are replaced by links. */
  | "link-existing"
  /** Copies differ from each other or from the hub; needs a decision (see `import` conflicts). */
  | "conflict"
  /** Cannot be imported (invalid name, or another tool's link). */
  | "skip";

export interface ImportItem {
  name: string;
  type: ImportItemType;
  sources: ImportSource[];
  reason?: string;
}

export interface ImportPlan {
  items: ImportItem[];
}

export interface ImportItemResult extends ImportItem {
  ok: boolean;
  /** Where each original folder was moved before being replaced by a link. */
  backups: string[];
  /** Link paths created. */
  linked: string[];
  error?: string;
}

export interface ImportResult {
  items: ImportItemResult[];
}

export interface ImportOptions {
  profiles?: AgentProfile[];
  /** Only these skills ("*" = all). */
  skills?: string[];
  /** Only copies found in these agents' folders. Other agents' copies are not compared or touched. */
  agents?: string[];
  git?: GitRunner;
  lock?: LockOptions;
}

/**
 * Find skill folders in agents' skills folders that skillsym does not manage yet, and decide what
 * import would do with each. Read-only.
 */
export async function planImport(hub: Hub, options: ImportOptions = {}): Promise<ImportPlan> {
  const profiles = options.profiles ?? builtinAgents();
  const report = await scanStatus(hub, { profiles });
  const manifest = await readManifest(hub.manifestPath);
  const chosen = options.agents?.length ? (await resolveAgents(options.agents, profiles)).map((a) => a.id) : undefined;

  const byName = new Map<string, ImportSource[]>();
  const items: ImportItem[] = [];
  // Real skill folders sitting at a path the manifest assigns (status "blocked") are candidates too:
  // that is what an interrupted import leaves behind, and what status tells the user to import.
  const candidates = [
    ...report.unmanaged,
    ...(await Promise.all(
      report.entries
        .filter((e) => e.status === "blocked" && e.linkTarget === undefined)
        .map(async (e) => ((await isDirectory(e.path)) && (await isFile(path.join(e.path, "SKILL.md"))) ? { name: e.skill, path: e.path, agents: e.agents, isLink: false } : null)),
    )).filter((c): c is NonNullable<typeof c> => c !== null),
  ];
  // Folders that another tool's links point at (e.g. the copies `npx skills` keeps in
  // ~/.agents/skills and links into ~/.claude/skills) belong to that tool: moving them would break it.
  const foreignTargets: string[] = [];
  for (const u of candidates) {
    if (!u.isLink) continue;
    const target = await readLinkTarget(u.path);
    if (target) foreignTargets.push(target);
  }
  for (const e of report.entries) if (!e.owned && e.linkTarget) foreignTargets.push(e.linkTarget);

  // Patterns match only what could be imported from the chosen agents.
  const importable = candidates.filter((u) => !chosen || u.agents.some((a) => chosen.includes(a))).map((u) => u.name);
  const wanted = options.skills?.length ? new Set(expandSkillNames(options.skills, importable)) : undefined;

  for (const u of candidates) {
    if (wanted && !wanted.has(u.name)) continue;
    const agents = chosen ? u.agents.filter((a) => chosen.includes(a)) : u.agents;
    if (!agents.length) continue;
    if (u.isLink) {
      items.push({
        name: u.name,
        type: "skip",
        sources: [],
        reason: `${u.path} is a link created by another tool; skillsym leaves it alone`,
      });
      continue;
    }
    if (foreignTargets.some((t) => samePath(t, u.path))) {
      items.push({
        name: u.name,
        type: "skip",
        sources: [],
        reason: `${u.path} is used by another tool (its links point here); skillsym leaves it alone`,
      });
      continue;
    }
    const skillMd = await fs.readFile(path.join(u.path, "SKILL.md"));
    const source: ImportSource = { path: u.path, agents, hash: await hashSkillDir(u.path), bom: hasUtf8Bom(skillMd) };
    byName.set(u.name, [...(byName.get(u.name) ?? []), source]);
  }

  const check = folderChecker();
  for (const [name, sources] of [...byName].sort(([a], [b]) => a.localeCompare(b))) {
    if (!isValidSkillName(name)) {
      items.push({ name, type: "skip", sources, reason: `"${name}" is not a valid skill name; rename the folder first` });
      continue;
    }
    const hashes = new Set(sources.map((s) => s.hash));
    const hubDir = path.join(hub.skillsDir, name);
    const stored = manifest.skills[name] ? await check(hubDir) : "gone";
    if (stored === "unreachable") {
      items.push({ name, type: "skip", sources, reason: notConnected(hubDir) });
      continue;
    }
    const inHub = stored === "present";
    if (inHub) hashes.add(await hashSkillDir(hubDir));
    if (hashes.size > 1) {
      items.push({
        name,
        type: "conflict",
        sources,
        reason: inHub ? "differs from the hub's version" : "the copies in different agents differ",
      });
    } else {
      items.push({ name, type: inHub ? "link-existing" : "import", sources });
    }
  }
  items.sort((a, b) => a.name.localeCompare(b.name));
  for (const name of wanted ?? []) {
    if (!items.some((item) => item.name === name)) {
      const where = chosen ? `${chosen.join(", ")}'s folder` : "any agent's folder";
      throw new SkillsymError("NOTHING_TO_IMPORT", `No skill named "${name}" to import from ${where}. \`skillsym status\` lists what can be imported.`, { skill: name });
    }
  }
  return { items };
}

/**
 * Bring unmanaged skills into the hub: copy into the hub, back up each original folder, and put a
 * link in its place. Conflicts and skips are reported and left untouched. Each skill is recorded in
 * the manifest and state as soon as it is done, so an interrupted import can simply be run again.
 */
export async function importSkills(hub: Hub, options: ImportOptions = {}): Promise<ImportResult> {
  const profiles = options.profiles ?? builtinAgents();
  return withLock(
    hub.lockPath,
    async () => {
      const plan = await planImport(hub, { ...options, profiles });
      const results: ImportItemResult[] = [];
      const stamp = backupStamp();
      for (const item of plan.items) {
        const result: ImportItemResult = { ...item, ok: true, backups: [], linked: [] };
        results.push(result);
        if (item.type !== "import" && item.type !== "link-existing") continue;
        try {
          await importOne(hub, profiles, item, result, stamp, options.git);
        } catch (err) {
          result.ok = false;
          result.error = (err as Error).message;
        }
      }
      return { items: results };
    },
    options.lock,
  );
}

async function importOne(
  hub: Hub,
  profiles: AgentProfile[],
  item: ImportItem,
  result: ImportItemResult,
  stamp: string,
  git?: GitRunner,
): Promise<void> {
  if (item.type === "import") await placeInHub(hub, item.name, item.sources[0]!.path, { profiles, git });
  await assignInManifest(hub, item.name, item.sources.flatMap((s) => s.agents));
  await replaceWithLinks(hub, profiles, item.name, item.sources, result, stamp);
}

/** Copy `from` into the hub as `skill` (staged, then renamed) and add a manifest entry if missing. */
export async function placeInHub(
  hub: Hub,
  skill: string,
  from: string,
  options: { profiles?: AgentProfile[]; git?: GitRunner } = {},
): Promise<void> {
  const dest = path.join(hub.skillsDir, skill);
  const staging = path.join(hub.tmpDir, `${skill}.${randomBytes(6).toString("hex")}`);
  await fs.cp(from, staging, { recursive: true, errorOnExist: true });
  await renameWithRetry(staging, dest);
  const discoveredRemote = await discoverSkillOrigin(skill, dest, { sourceDir: from, hub, profiles: options.profiles, git: options.git });
  const discoveredUpstreams =
    discoveredRemote ? [] : await discoverSkillUpstreams(skill, dest, { hub, profiles: options.profiles, git: options.git });
  const manifest = await readManifest(hub.manifestPath);
  const existing = manifest.skills[skill];
  if (!existing) {
    manifest.skills[skill] = {
      agents: [],
      mode: "link",
      scope: "user",
      source: from,
      sourceHash: await hashSkillDir(dest),
      ...(discoveredRemote ? { remote: discoveredRemote } : {}),
      ...(discoveredUpstreams.length ? { upstreams: discoveredUpstreams } : {}),
    };
  } else {
    if (!existing.remote && discoveredRemote) existing.remote = discoveredRemote;
    if (!existing.upstreams?.length && discoveredUpstreams.length) existing.upstreams = discoveredUpstreams;
  }
  await writeManifest(hub.manifestPath, manifest);
}

export async function assignInManifest(hub: Hub, skill: string, agents: string[]): Promise<void> {
  const manifest = await readManifest(hub.manifestPath);
  const entry = (manifest.skills[skill] ??= { agents: [], mode: "link", scope: "user" });
  entry.agents = [...new Set([...entry.agents, ...agents])].sort();
  await writeManifest(hub.manifestPath, manifest);
}

/**
 * For each source folder (an agent's copy), back it up and put a link to hub skill `skill` in its
 * folder, named `skill`. Agents that already see the skill through another linked folder get no
 * link. State is written after every link, so an interruption loses nothing.
 */
export async function replaceWithLinks(
  hub: Hub,
  profiles: AgentProfile[],
  skill: string,
  sources: { path: string; agents: string[] }[],
  result: { backups: string[]; linked: string[] },
  stamp?: string,
): Promise<void> {
  const target = path.join(hub.skillsDir, skill);
  const manifest = await readManifest(hub.manifestPath);
  const state = await readState(hub.statePath);
  const assigned = profiles.filter((p) => manifest.skills[skill]?.agents.includes(p.id));
  const healthy: string[] = [];
  const moved = new Set<string>();
  const mainDirs = profiles.map((p) => p.skillsDir);
  for (const group of planLinkGroups(assigned)) {
    const linkPath = path.join(group.dir, skill);
    // This folder's own copy, plus copies in a folder no agent links into that this group's agents
    // also read (~/.codex/skills): those are replaced by the link in the agent's main folder.
    const here = sources.filter((s) => {
      if (moved.has(s.path)) return false;
      const dir = path.dirname(s.path);
      if (samePath(dir, group.dir)) return true;
      if (mainDirs.some((m) => samePath(m, dir))) return false;
      return assigned.some((p) => samePath(p.skillsDir, group.dir) && p.alsoReads.some((d) => samePath(d, dir)));
    });
    if (!here.length) {
      const onDisk = await readLinkTarget(linkPath);
      if (onDisk && samePath(onDisk, target)) healthy.push(group.dir);
      continue;
    }
    for (const source of here) {
      moved.add(source.path);
      result.backups.push(await moveToBackup(hub, source.path, `import-${source.agents.join("+")}`, path.basename(source.path), stamp));
    }
    const onDisk = await readLinkTarget(linkPath);
    if (onDisk && samePath(onDisk, target)) {
      healthy.push(group.dir);
      continue;
    }
    if (group.coveredBy && healthy.some((d) => samePath(d, group.coveredBy!.dir))) continue;
    // The folder may not exist yet when the copy came from one the agent only also reads.
    await fs.mkdir(group.dir, { recursive: true });
    await recordStateLink(state, linkPath, skill, target, await createDirLink(target, linkPath));
    await writeState(hub.statePath, state);
    result.linked.push(linkPath);
    healthy.push(group.dir);
  }

  for (const agent of assigned.filter((p) => agentDelivery(p) === "skills-json")) {
    for (const source of sources) {
      if (moved.has(source.path)) continue;
      if (!samePath(path.dirname(source.path), agent.skillsDir)) continue;
      moved.add(source.path);
      result.backups.push(await moveToBackup(hub, source.path, `import-${source.agents.join("+")}`, path.basename(source.path), stamp));
    }
    const applied = await applySkillsJsonDelivery(hub, agent, manifest, state);
    if (!applied.ok) throw new Error(applied.reason);
    await writeState(hub.statePath, state);
    if (agent.skillsJsonPath) result.linked.push(agent.skillsJsonPath);
  }
}
