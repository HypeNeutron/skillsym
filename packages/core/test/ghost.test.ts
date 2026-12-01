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
  removeSkills,
  scanStatus,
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
});
