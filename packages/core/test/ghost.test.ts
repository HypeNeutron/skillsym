import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addSkill,
  assignSkills,
  builtinAgents,
  generatedManifestPath,
  listSkills,
  openHub,
  readManifest,
  removeDirLink,
  removeSkills,
  planSync,
  scanStatus,
  sync,
  type AgentProfile,
  type Hub,
} from "../src/index.js";
import { listDir, makeSkill, makeTempDir, removeDir } from "./helpers.js";

let root: string;
let userHome: string;
let hub: Hub;
let profiles: AgentProfile[];

beforeEach(async () => {
  root = await makeTempDir();
  userHome = path.join(root, "user");
  await fs.mkdir(userHome);
  hub = await openHub(path.join(root, "hub"));
  profiles = builtinAgents(userHome);
  await addSkill(hub, await makeSkill(path.join(root, "src"), "ghost"));
  await addSkill(hub, await makeSkill(path.join(root, "src"), "alive"));
  await assignSkills(hub, { skills: ["ghost", "alive"], agents: ["antigravity", "claude"], profiles });
  // The hub folder is deleted outside skillsym.
  await fs.rm(path.join(hub.skillsDir, "ghost"), { recursive: true, force: true });
});

afterEach(async () => {
  await removeDir(root);
});

const statusOf = async (skill: string, agent: string) => {
  const report = await scanStatus(hub, { profiles });
  return { report, entry: report.entries.find((e) => e.skill === skill && e.agents.includes(agent)) };
};

describe("ghost skills (manifest entry, hub folder deleted)", () => {
  it("skills-json agent: status is dangling and the report is not clean", async () => {
    const { report, entry } = await statusOf("ghost", "antigravity");
    expect(entry?.status).toBe("dangling");
    expect(report.clean).toBe(false);
    expect((await statusOf("alive", "antigravity")).entry?.status).toBe("synced");
  });

  it("folder-link agent (claude) is still dangling", async () => {
    expect((await statusOf("ghost", "claude")).entry?.status).toBe("dangling");
  });

  it("marks dangling entries whose hub folder is gone with hubMissing, for both delivery kinds", async () => {
    expect((await statusOf("ghost", "antigravity")).entry?.hubMissing).toBe(true);
    expect((await statusOf("ghost", "claude")).entry?.hubMissing).toBe(true);
    expect((await statusOf("alive", "claude")).entry?.hubMissing).toBeUndefined();
  });

  it("listSkills flags missing: true only for the ghost", async () => {
    const skills = await listSkills(hub);
    expect(skills.find((s) => s.name === "ghost")?.missing).toBe(true);
    expect(skills.find((s) => s.name === "alive")).not.toHaveProperty("missing");
  });

  it("remove drops the ghost from the manifest and antigravity-skills.json, with no backup", async () => {
    const result = await removeSkills(hub, { skills: ["ghost"], profiles });
    expect(result.removedSkills.map((r) => r.skill)).toEqual(["ghost"]);
    expect(result.removedSkills[0]).not.toHaveProperty("backup");
    expect(Object.keys((await readManifest(hub.manifestPath)).skills)).toEqual(["alive"]);
    const gen = JSON.parse(await fs.readFile(generatedManifestPath(hub, "antigravity"), "utf8"));
    expect(JSON.stringify(gen)).not.toContain("ghost");
    expect(JSON.stringify(gen)).toContain("alive");
    expect(await listDir(hub.backupsDir)).toEqual([]);
  });

  it("planSync reports the skills-json ghost like the folder agent, and writes nothing", async () => {
    const plan = await planSync(hub, { profiles });
    const ghosts = plan.conflicts.filter((c) => c.skill === "ghost");
    expect(ghosts.map((c) => c.type)).toEqual(["hub-skill-missing", "hub-skill-missing"]);
    expect(ghosts.flatMap((c) => c.agents).sort()).toEqual(["antigravity", "claude"]);
    expect(ghosts.find((c) => c.agents.includes("antigravity"))?.message).toBe('the hub has no folder for "ghost"');
    expect(plan.conflicts.some((c) => c.skill === "alive")).toBe(false);
  });

  it("sync leaves antigravity-skills.json untouched for the ghost and keeps the present skill", async () => {
    const genPath = generatedManifestPath(hub, "antigravity");
    const before = await fs.readFile(genPath, "utf8");
    const result = await sync(hub, { profiles });
    expect(result.conflicts.filter((c) => c.skill === "ghost" && c.agents.includes("antigravity"))).toHaveLength(1);
    expect(result.actions.filter((a) => a.agents.includes("antigravity"))).toEqual([]);
    expect(await fs.readFile(genPath, "utf8")).toBe(before);
    expect(JSON.stringify(JSON.parse(before))).toContain("alive");
  });

  it("planSync classifies a ghost whose owned claude link was also removed as hub-skill-missing (not missing-owned)", async () => {
    await removeDirLink(path.join(userHome, ".claude", "skills", "ghost"));
    const plan = await planSync(hub, { profiles });
    const claudeConflicts = plan.conflicts.filter((c) => c.skill === "ghost" && c.agents.includes("claude"));
    expect(claudeConflicts).toHaveLength(1);
    expect(claudeConflicts[0]!.type).toBe("hub-skill-missing");
  });
});
