import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addRemoteSkills,
  builtinAgents,
  openHub,
  parseRemoteTarget,
  planUpdate,
  runGit,
  updateSkills,
  type AgentProfile,
  type Hub,
  type ProgressEvent,
} from "../src/index.js";
import { makeTempDir, removeDir } from "./helpers.js";

let root: string;
let hub: Hub;
let profiles: AgentProfile[];

beforeEach(async () => {
  root = await makeTempDir("skillsym-progress-");
  hub = await openHub(path.join(root, "hub"));
  profiles = builtinAgents(path.join(root, "user"));
});

afterEach(async () => {
  await removeDir(root);
});

async function initRepo(dir: string, skills: string[]): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await runGit(["init", "-b", "main"], dir);
  await runGit(["config", "user.email", "t@example.com"], dir);
  await runGit(["config", "user.name", "t"], dir);
  for (const name of skills) {
    await fs.mkdir(path.join(dir, "skills", name), { recursive: true });
    await fs.writeFile(path.join(dir, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: x\n---\nv1\n`);
  }
  await runGit(["add", "-A"], dir);
  await runGit(["commit", "-m", "init"], dir);
}

/** Event types in order, with the fetch source; timings dropped so the comparison is stable. */
const shape = (events: ProgressEvent[]) =>
  events.map((e) => (e.type === "check-start" ? `${e.type}:${e.skills}` : `${e.type}:${e.source}${e.type === "fetch-done" ? `:${e.ok}` : ""}`));

describe("progress events", () => {
  it("add <repo> reports fetching the repository", async () => {
    const repo = path.join(root, "upstream");
    await initRepo(repo, ["alpha"]);
    const target = (await parseRemoteTarget(pathToFileURL(repo).toString(), root))!;
    const events: ProgressEvent[] = [];
    await addRemoteSkills(hub, target, { profiles, onProgress: (e) => events.push(e) });
    expect(shape(events)).toEqual([`fetch-start:${target.label}`, `fetch-done:${target.label}:true`]);
    const done = events[1] as Extract<ProgressEvent, { type: "fetch-done" }>;
    expect(done.ms).toBeGreaterThanOrEqual(0);
  });

  it("update reports how many skills it checks and fetches each source once", async () => {
    const repo = path.join(root, "upstream");
    await initRepo(repo, ["alpha", "beta"]);
    const target = (await parseRemoteTarget(pathToFileURL(repo).toString(), root))!;
    await addRemoteSkills(hub, target, { profiles });

    const planned: ProgressEvent[] = [];
    await planUpdate(hub, { profiles, onProgress: (e) => planned.push(e) });
    expect(shape(planned)).toEqual(["check-start:2", `fetch-start:${target.label}`, `fetch-done:${target.label}:true`]);

    const applied: ProgressEvent[] = [];
    await updateSkills(hub, { profiles, onProgress: (e) => applied.push(e) });
    expect(shape(applied)).toEqual(["check-start:2", `fetch-start:${target.label}`, `fetch-done:${target.label}:true`]);
  });

  it("update without fetching reports no fetch", async () => {
    const repo = path.join(root, "upstream");
    await initRepo(repo, ["alpha"]);
    const target = (await parseRemoteTarget(pathToFileURL(repo).toString(), root))!;
    await addRemoteSkills(hub, target, { profiles });
    const events: ProgressEvent[] = [];
    await planUpdate(hub, { profiles, fetch: false, onProgress: (e) => events.push(e) });
    expect(shape(events)).toEqual(["check-start:1"]);
  });

  it("reports a failed fetch before the error surfaces", async () => {
    const repo = path.join(root, "upstream");
    await initRepo(repo, ["alpha"]);
    const target = (await parseRemoteTarget(pathToFileURL(repo).toString(), root))!;
    await addRemoteSkills(hub, target, { profiles });
    await fs.rm(repo, { recursive: true, force: true }); // upstream gone: fetch fails
    const events: ProgressEvent[] = [];
    await planUpdate(hub, { profiles, onProgress: (e) => events.push(e) }).catch(() => undefined);
    expect(shape(events)).toEqual(["check-start:1", `fetch-start:${target.label}`, `fetch-done:${target.label}:false`]);
  });
});
