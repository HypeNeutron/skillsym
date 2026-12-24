import { promises as fs } from "node:fs";
import path from "node:path";
import { agentDelivery, builtinAgents, resolveAgents, type AgentProfile, type DeliveryMode } from "./agents.js";
import { copyToBackup, moveAside } from "./backup.js";
import { readConfig } from "./config.js";
import { isFile } from "./fsutil.js";
import { hashSkillDir } from "./hash.js";
import type { Hub } from "./hub.js";
import { createDirLink, readLinkTarget, removeDirLink } from "./links.js";
import { withLock, type LockOptions } from "./lock.js";
import { readManifest, writeManifest, type Manifest } from "./manifest.js";
import { folderChecker } from "./reach.js";
import { applySkillsJsonDelivery, generatedManifestPath } from "./skills-json.js";
import { expandSkillNames, listUnregisteredSkills, registerHubSkillLocked, type UnregisteredSkill } from "./skills.js";
import { readState, samePath, writeState, type State } from "./state.js";
import { refreshLibrarySnapshots } from "./snapshots.js";
import { filterStatus, scanStatus, type StatusEntry } from "./status.js";

export type SyncActionType =
  /** Assigned but never linked: create the link. */
  | "link"
  /** Our link points at a hub location that no longer exists: point it at the hub skill. */
  | "relink"
  /** Our link was replaced by an identical copy: back the copy up, then restore the link. */
  | "replace-identical"
  /** Our link is no longer assigned: remove the link. */
  | "unlink-orphan"
  /** Our link duplicates a skill the agent already loads from another folder: remove the link. */
  | "unlink-duplicate"
  /** A recorded link is no longer ours on disk (gone or replaced): forget it, touch nothing. */
  | "forget"
  /** A correct link to the hub that state.json does not know about: record it. */
  | "record"
  /** Write or update the agent's generated skills.json manifest + inherits ref. */
  | "update-manifest"
  /** Remove the inherits ref and generated skills.json file when no skills remain assigned. */
  | "unlink-manifest";

export interface SyncAction {
  type: SyncActionType;
  skill: string;
  agents: string[];
  path: string;
}

export type SyncConflictType =
  /** Our link was deleted; it may have been deliberate (e.g. another tool's remove). */
  | "missing-owned"
  /** Our link was replaced by different content. */
  | "replaced-different"
  /** An assigned path holds something skillsym never created. */
  | "blocked"
  /** The skill's folder is gone from the hub, so there is nothing to link to. */
  | "hub-skill-missing"
  /** The library folder a --link skill points to is gone (moved or deleted). */
  | "source-missing";

export interface SyncConflict {
  type: SyncConflictType;
  skill: string;
  agents: string[];
  path: string;
  message: string;
  /** Delivery mode for this conflict (omitted or "link" for directory links). */
  delivery?: DeliveryMode;
  /** For "hub-skill-missing": the library that still has the skill, so only the hub's link to it is broken. */
  library?: string;
}

export interface SyncPlan {
  actions: SyncAction[];
  /** Decisions sync will not make on its own; nothing at these paths is changed. */
  conflicts: SyncConflict[];
  /** Skills on a drive or share that is not there: not known to be deleted, so nothing is done or asked. */
  unreachable: { skill: string; agents: string[]; path: string }[];
  /** New hub skills sync registers (or, in a plan, would register) and assigns to these agents. */
  registrations: { skill: string; agents: string[] }[];
  /** Hub folders left unregistered: no agents were given for them, or their SKILL.md name differs from the folder. */
  unregistered: UnregisteredSkill[];
}

export interface SyncActionResult extends SyncAction {
  ok: boolean;
  /** Where a replaced copy was moved to, for "replace-identical". */
  backup?: string;
  error?: string;
}

export interface SyncResult extends SyncPlan {
  results: SyncActionResult[];
  /** Skills whose library snapshot could not be updated. */
  snapshotFailed: string[];
}

export interface SyncOptions {
  profiles?: AgentProfile[];
  /** Only these skills (names or patterns). */
  skills?: string[];
  /** Only these agents. */
  agents?: string[];
  /**
   * Agents for each new hub skill (ids or "*"), by skill name; skills not listed use config.json's
   * newSkills.agents. With neither, a new skill stays unregistered and is only reported.
   */
  newSkillAgents?: Record<string, string[]>;
  lock?: LockOptions;
}

/** Which unregistered hub folders sync registers, for which agents. Read-only. */
async function planRegistrations(hub: Hub, options: SyncOptions, profiles: AgentProfile[]): Promise<Pick<SyncPlan, "registrations" | "unregistered">> {
  const manifest = await readManifest(hub.manifestPath);
  let found = await listUnregisteredSkills(hub, manifest);
  if (options.skills?.length) {
    const wanted = new Set(expandSkillNames(options.skills, [...Object.keys(manifest.skills), ...found.map((u) => u.name)]));
    found = found.filter((u) => wanted.has(u.name));
  }
  const fallback = (await readConfig(hub.configPath)).newSkills?.agents;
  const only = options.agents?.length ? (await resolveAgents(options.agents, profiles)).map((a) => a.id) : undefined;
  const registrations: SyncPlan["registrations"] = [];
  const unregistered: UnregisteredSkill[] = [];
  for (const u of found) {
    const requested = options.newSkillAgents?.[u.name] ?? fallback;
    let ids = !u.reason && requested ? (await resolveAgents(requested, profiles)).map((a) => a.id) : [];
    if (only) ids = ids.filter((id) => only.includes(id));
    if (ids.length) registrations.push({ skill: u.name, agents: ids });
    else unregistered.push(u);
  }
  return { registrations, unregistered };
}

/** Work out what sync would do. Read-only. */
export async function planSync(hub: Hub, options: SyncOptions = {}): Promise<SyncPlan> {
  const profiles = options.profiles ?? builtinAgents();
  const report = await scanStatus(hub, { profiles });
  const { entries } = await filterStatus(hub, report, {
    profiles,
    ...(options.skills ? { skills: options.skills } : {}),
    ...(options.agents ? { agents: options.agents } : {}),
  });
  const state = await readState(hub.statePath);
  const manifest = await readManifest(hub.manifestPath);
  const unreachable = entries.filter((e) => e.unreachable).map(({ skill, agents, path }) => ({ skill, agents, path }));
  const plan: SyncPlan = { actions: [], conflicts: [], unreachable, ...(await planRegistrations(hub, options, profiles)) };
  const linkEntries = entries.filter((e) => e.delivery !== "skills-json" && !e.unreachable);
  const jsonEntries = entries.filter((e) => e.delivery === "skills-json" && !e.unreachable);
  const check = folderChecker();
  for (const e of linkEntries) await planEntry(hub, state, e, plan, check);
  planSkillsJsonEntries(profiles, manifest, jsonEntries, plan);
  return plan;
}

/** Plan and apply under the hub lock, so the plan cannot go stale before it runs. */
export async function sync(hub: Hub, options: SyncOptions = {}): Promise<SyncResult> {
  return withLock(
    hub.lockPath,
    async () => {
      const profiles = options.profiles ?? builtinAgents();
      // Register first and record the assignment in the manifest: planning then sees them as
      // assigned but not linked, and links them like any other skill.
      const { registrations } = await planRegistrations(hub, options, profiles);
      for (const r of registrations) {
        await registerHubSkillLocked(hub, r.skill, { profiles });
        const m = await readManifest(hub.manifestPath);
        m.skills[r.skill]!.agents = [...r.agents].sort();
        await writeManifest(hub.manifestPath, m);
      }
      const plan = { ...(await planSync(hub, options)), registrations };
      const state = await readState(hub.statePath);
      const manifest = await readManifest(hub.manifestPath);
      const results: SyncActionResult[] = [];
      for (const action of plan.actions) results.push(await apply(hub, state, manifest, profiles, action));
      // Nothing to do means nothing is written, not even an identical state file.
      if (plan.actions.length) await writeState(hub.statePath, state);
      return { ...plan, results, snapshotFailed: await refreshLibrarySnapshots(hub) };
    },
    options.lock,
  );
}

async function planEntry(hub: Hub, state: State, e: StatusEntry, plan: SyncPlan, check: ReturnType<typeof folderChecker>): Promise<void> {
  const base = { skill: e.skill, agents: e.agents, path: e.path };
  const target = path.join(hub.skillsDir, e.skill);
  const conflict = (type: SyncConflictType, message: string) => plan.conflicts.push({ type, ...base, message });

  if (e.status === "missing" || e.status === "dangling") {
    const stored = await check(target);
    if (stored === "unreachable") return void plan.unreachable.push(base);
    if (stored === "gone" && e.library) {
      const what = e.hubLinkMissing ? "missing; run" : "broken; move it away, then run";
      const message = `the hub's link to the library is ${what} \`skillsym add "${e.library}" --link\``;
      return void plan.conflicts.push({ type: "hub-skill-missing", ...base, message, library: e.library });
    }
    if (stored === "gone") return void conflict("hub-skill-missing", `the hub has no folder for "${e.skill}"`);
  }

  switch (e.status) {
    case "covered":
      return;
    case "source-missing":
      return void conflict(
        "source-missing",
        "the library folder this skill is linked from is gone; if you moved the library, run `skillsym add <new library path> --link`",
      );
    case "duplicate":
      return void plan.actions.push({ type: "unlink-duplicate", ...base });
    case "synced":
      if (!e.owned) plan.actions.push({ type: "record", ...base });
      return;
    case "missing":
      if (e.owned) return void conflict("missing-owned", "skillsym's link was removed; restore it or drop the assignment");
      return void plan.actions.push({ type: "link", ...base });
    case "dangling":
      return void plan.actions.push({ type: "relink", ...base });
    case "replaced":
      if (e.sameContent) return void plan.actions.push({ type: "replace-identical", ...base });
      return void conflict("replaced-different", "skillsym's link was replaced by different content");
    case "blocked":
      return void conflict("blocked", "occupied by something skillsym did not create; use `skillsym import`");
    case "orphaned": {
      // Only remove it if it is still our link (pointing where we created it, or at the hub skill);
      // otherwise someone else owns that path now, so just stop tracking it.
      const recorded = state.links.find((l) => samePath(l.path, e.path));
      const onDisk = await readLinkTarget(e.path);
      const ours = onDisk !== null && (samePath(onDisk, target) || (recorded !== undefined && samePath(onDisk, recorded.target)));
      return void plan.actions.push({ type: ours ? "unlink-orphan" : "forget", ...base });
    }
  }
}

function planSkillsJsonEntries(profiles: AgentProfile[], manifest: Manifest, entries: StatusEntry[], plan: SyncPlan): void {
  const byAgent = new Map<AgentProfile, StatusEntry[]>();
  for (const e of entries) {
    const agent = profiles.find(
      (p) =>
        agentDelivery(p) === "skills-json" &&
        p.skillsJsonPath !== undefined &&
        (samePath(p.skillsJsonPath, e.path) || e.path.toLowerCase().startsWith(`${p.skillsJsonPath.toLowerCase()}#`)),
    );
    if (!agent) continue;
    byAgent.set(agent, [...(byAgent.get(agent) ?? []), e]);
  }

  for (const [agent, group] of byAgent) {
    const skillsJsonPath = agent.skillsJsonPath!;
    for (const sm of group.filter((e) => e.status === "source-missing")) {
      plan.conflicts.push({
        type: "source-missing",
        skill: sm.skill,
        agents: [agent.id],
        path: sm.path,
        message: "the library folder this skill is linked from is gone; if you moved the library, run `skillsym add <new library path> --link`",
        delivery: "skills-json",
      });
    }

    // Same report as folder agents: the manifest names a skill whose hub folder is gone.
    for (const g of group.filter((e) => e.status === "dangling" && e.hubMissing)) {
      plan.conflicts.push({
        type: "hub-skill-missing",
        skill: g.skill,
        agents: [agent.id],
        path: g.path,
        message: `the hub has no folder for "${g.skill}"`,
        delivery: "skills-json",
      });
    }

    const blocked = group.filter((e) => e.status === "blocked");
    if (blocked.length) {
      plan.conflicts.push({
        type: "blocked",
        skill: blocked.map((e) => e.skill).join(", "),
        agents: [agent.id],
        path: skillsJsonPath,
        message: `${skillsJsonPath} is not valid JSON; fix it manually before skillsym updates inherits`,
        delivery: "skills-json",
      });
      continue;
    }

    const replaced = group.filter((e) => e.status === "replaced");
    if (replaced.length) {
      if (replaced.every((e) => e.sameContent)) {
        plan.actions.push({
          type: "update-manifest",
          skill: replaced.map((e) => e.skill).join(", "),
          agents: [agent.id],
          path: skillsJsonPath,
        });
      } else {
        plan.conflicts.push({
          type: "replaced-different",
          skill: replaced.map((e) => e.skill).join(", "),
          agents: [agent.id],
          path: skillsJsonPath,
          message: "skillsym's generated skills-json manifest was modified outside skillsym",
          delivery: "skills-json",
        });
      }
      continue;
    }

    const missingOwned = group.filter((e) => e.status === "missing" && e.owned);
    if (missingOwned.length) {
      plan.conflicts.push({
        type: "missing-owned",
        skill: missingOwned.map((e) => e.skill).join(", "),
        agents: [agent.id],
        path: skillsJsonPath,
        message: "skillsym's inherits entry or generated manifest was removed; restore it or drop the assignment",
        delivery: "skills-json",
      });
      continue;
    }

    const needsSync = group.filter((e) => (e.status === "missing" && !e.owned) || e.status === "orphaned");
    if (!needsSync.length) continue;

    const assignedLeft = Object.keys(manifest.skills).some((name) => manifest.skills[name]!.agents.includes(agent.id));
    plan.actions.push({
      type: assignedLeft ? "update-manifest" : "unlink-manifest",
      skill: needsSync.map((e) => e.skill).join(", "),
      agents: [agent.id],
      path: skillsJsonPath,
    });
  }
}

async function apply(hub: Hub, state: State, manifest: Manifest, profiles: AgentProfile[], action: SyncAction): Promise<SyncActionResult> {
  const target = path.join(hub.skillsDir, action.skill);
  try {
    switch (action.type) {
      case "link":
        await fs.mkdir(path.dirname(action.path), { recursive: true });
        await recordLink(state, action, target, await createDirLink(target, action.path));
        return { ...action, ok: true };
      case "relink":
        await removeDirLink(action.path);
        await recordLink(state, action, target, await createDirLink(target, action.path));
        return { ...action, ok: true };
      case "replace-identical": {
        const backup = await moveAside(hub, action.path, action.agents.join("+"), action.skill);
        await recordLink(state, action, target, await createDirLink(target, action.path));
        return { ...action, ok: true, ...(backup ? { backup } : {}) };
      }
      case "unlink-orphan":
      case "unlink-duplicate":
        await removeDirLink(action.path);
        forget(state, action.path);
        return { ...action, ok: true };
      case "forget":
        forget(state, action.path);
        return { ...action, ok: true };
      case "record":
        await recordLink(state, action, target, process.platform === "win32" ? "junction" : "symlink");
        return { ...action, ok: true };
      case "update-manifest":
      case "unlink-manifest": {
        const agent = profiles.find((p) => p.id === action.agents[0]);
        if (!agent) return { ...action, ok: false, error: `Unknown agent "${action.agents[0]}"` };
        const genPath = generatedManifestPath(hub, agent.id);
        let backup: string | undefined;
        // If generated file existed without matching state (e.g. identical manual copy), back it up first.
        const owned = (state.manifests ?? []).find((m) => m.agent === agent.id);
        if (action.type === "update-manifest" && !owned && (await isFile(genPath))) {
          backup = await copyToBackup(hub, genPath, agent.id, path.basename(genPath));
        }
        const applied = await applySkillsJsonDelivery(hub, agent, manifest, state, { forceOverwrite: true });
        if (!applied.ok) return { ...action, ok: false, error: applied.reason };
        return { ...action, ok: true, ...(backup ? { backup } : {}) };
      }
    }
  } catch (err) {
    return { ...action, ok: false, error: (err as Error).message };
  }
}

async function recordLink(state: State, action: SyncAction, target: string, kind: "junction" | "symlink"): Promise<void> {
  await recordStateLink(state, action.path, action.skill, target, kind);
}

/** Replace any record at `p` with a fresh one for a link we just created. */
export async function recordStateLink(state: State, p: string, skill: string, target: string, kind: "junction" | "symlink"): Promise<void> {
  forget(state, p);
  state.links.push({ path: p, target, skill, kind, hash: await hashSkillDir(target), createdAt: new Date().toISOString() });
}

export function forget(state: State, p: string): void {
  state.links = state.links.filter((l) => !samePath(l.path, p));
}
