import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addLibrary,
  addRemoteSkills,
  addSkill,
  assignSkills,
  builtinAgents,
  generatedManifestPath,
  listLibraries,
  listSkills,
  openHub,
  parseRemoteTarget,
  planLibraryAdd,
  readManifest,
  removeSkills,
  runGit,
  scanStatus,
  sync,
  writeManifest,
  type AgentProfile,
  type Hub,
} from "../src/index.js";
import { createDirLink, readLinkTarget, removeDirLink } from "../src/links.js";
import { makeSkill, makeTempDir, removeDir } from "./helpers.js";

let root: string;
let lib: string;
let hub: Hub;
let profiles: AgentProfile[];

beforeEach(async () => {
  root = await makeTempDir("skillsym-away-");
  lib = path.join(root, "share", "my-skills");
  await fs.mkdir(path.join(root, "user"));
  hub = await openHub(path.join(root, "hub"));
  profiles = builtinAgents(path.join(root, "user"));
  await makeSkill(lib, "coding");
  await makeSkill(lib, "idle");
  await addLibrary(hub, lib, { link: true });
  await assignSkills(hub, { skills: ["coding"], agents: ["claude", "antigravity"], profiles });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeDir(root);
});

const share = () => path.join(root, "share");
const within = (dir: string, p: string) => p === dir || p.startsWith(dir + path.sep);
const agentLink = (skill: string) => path.join(root, "user", ".claude", "skills", skill);
const hubFolder = (skill: string) => path.join(hub.skillsDir, skill);
const delivered = () => fs.readFile(generatedManifestPath(hub, "antigravity"), "utf8");
const files = () => Promise.all([hub.manifestPath, hub.statePath, generatedManifestPath(hub, "antigravity")].map((f) => fs.readFile(f, "utf8")));

/** Make the share offline: reading it, directly or through a link, fails with UNKNOWN. */
async function goOffline() {
  const dead = [share()];
  for (const dir of [hub.skillsDir, path.dirname(agentLink("x"))]) {
    for (const name of await fs.readdir(dir)) {
      const target = await readLinkTarget(path.join(dir, name));
      if (target !== null && dead.some((d) => within(d, target))) dead.push(path.join(dir, name));
    }
  }
  for (const method of ["stat", "open", "readdir"] as const) {
    const real = fs[method] as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs, method).mockImplementation((async (p: unknown, ...rest: unknown[]) => {
      // lstat is not faked: the links themselves are on the local disk.
      if (dead.some((d) => within(d, String(p)))) throw Object.assign(new Error("UNKNOWN: unknown error"), { code: "UNKNOWN" });
      return real(p, ...rest);
    }) as never);
  }
}

/** A folder on a drive that is not there: a free drive letter on Windows, a mount that does not exist elsewhere. */
function absentDrive(): string {
  if (process.platform !== "win32") return `${process.platform === "darwin" ? "/Volumes" : "/mnt"}/skillsym-absent-${process.pid}`;
  const letter = [..."ZYXWVUTSRQPONMLKJIHGFE"].find((l) => !existsSync(`${l}:\\`));
  if (!letter) throw new Error("no free drive letter");
  return `${letter}:\\skillsym-absent`;
}

/** The two ways a folder can be away: reading it fails with an odd error, or says "not found". */
const OFFLINE = "share that is offline";
const ABSENT = "drive that is not there";

describe.each([OFFLINE, ABSENT])("with skills on a %s", (kind) => {
  /** Where the library is once it is away. */
  let awayLib: string;

  /** A skill stored in the hub, whose hub folder is a link into the share. */
  async function storedFar(agents: string[] = []) {
    await addSkill(hub, await makeSkill(path.join(root, "src"), "far"));
    if (agents.length) await assignSkills(hub, { skills: ["far"], agents, profiles });
    await fs.rename(hubFolder("far"), path.join(share(), "far"));
    await createDirLink(path.join(share(), "far"), hubFolder("far"));
  }

  async function goAway() {
    awayLib = lib;
    if (kind === OFFLINE) return goOffline();
    // Everything that leads into the share now leads to the missing drive.
    const move = (p: string) => (within(share(), p) ? path.join(absentDrive(), path.relative(share(), p)) : p);
    awayLib = move(lib);
    const manifest = await readManifest(hub.manifestPath);
    manifest.libraries = manifest.libraries!.map(move);
    for (const entry of Object.values(manifest.skills)) if (entry.source) entry.source = move(entry.source);
    await writeManifest(hub.manifestPath, manifest);
    for (const dir of [hub.skillsDir, path.dirname(agentLink("x"))]) {
      for (const name of await fs.readdir(dir)) {
        const target = await readLinkTarget(path.join(dir, name));
        if (target === null || !within(share(), target)) continue;
        await removeDirLink(path.join(dir, name));
        await createDirLink(move(target), path.join(dir, name));
      }
    }
    await removeDir(share());
  }

  it("sync asks about nothing and changes nothing", async () => {
    await storedFar(["claude", "antigravity"]);
    await goAway();
    const before = await files();

    const result = await sync(hub, { profiles });

    expect(result.conflicts).toEqual([]);
    expect(result.actions).toEqual([]);
    expect(result.unreachable.map((u) => `${u.skill} ${u.agents}`).sort()).toEqual(["coding antigravity", "coding claude", "far antigravity", "far claude"]);
    expect(await files()).toEqual(before);
  });

  it("sync does not ask about a deleted link while the skill cannot be seen", async () => {
    await storedFar(["claude"]);
    await removeDirLink(agentLink("far"));
    await goAway();
    const result = await sync(hub, { profiles });
    expect(result.conflicts).toEqual([]);
    expect(result.unreachable.map((u) => u.skill)).toContain("far");
  });

  it("sync keeps the library's skills in skills.json when it adds another", async () => {
    await addSkill(hub, await makeSkill(path.join(root, "src"), "local"));
    const manifest = await readManifest(hub.manifestPath);
    manifest.skills.local!.agents = ["antigravity"];
    await writeManifest(hub.manifestPath, manifest);
    await goAway();

    const result = await sync(hub, { profiles });

    expect(result.results).toMatchObject([{ type: "update-manifest", ok: true }]);
    expect(await delivered()).toContain("local");
    expect(await delivered()).toContain("coding");
  });

  it("remove keeps the library's other skills in skills.json, and takes out the one named", async () => {
    await addSkill(hub, await makeSkill(path.join(root, "src"), "local"));
    await assignSkills(hub, { skills: ["local", "idle"], agents: ["antigravity"], profiles });
    await goAway();

    await removeSkills(hub, { skills: ["local"], profiles });
    expect(await delivered()).not.toContain("local");
    expect(await delivered()).toContain("coding");

    await removeSkills(hub, { skills: ["coding"], profiles });
    expect(await delivered()).not.toContain("coding");
    expect(await delivered()).toContain("idle");
  });

  it("remove of a hub skill that is away moves its hub link to backups", async () => {
    await storedFar(["claude"]);
    await goAway();
    const target = await readLinkTarget(hubFolder("far"));

    const result = await removeSkills(hub, { skills: ["far"], profiles });

    expect(await readLinkTarget(hubFolder("far"))).toBeNull();
    expect(await readLinkTarget(result.removedSkills[0]!.backup!)).toBe(target);
    expect((await readManifest(hub.manifestPath)).skills.far).toBeUndefined();
    expect(await fs.readFile(hub.statePath, "utf8")).not.toContain('"far"');
  });

  it("add of another library keeps the one that is away, also when no skill uses it", async () => {
    await fs.mkdir(path.join(share(), "empty"));
    const manifest = await readManifest(hub.manifestPath);
    manifest.libraries!.push(path.join(share(), "empty"));
    await writeManifest(hub.manifestPath, manifest);
    await goAway();
    const other = path.join(root, "other");
    await makeSkill(other, "writing");

    const result = await addLibrary(hub, other, { link: true, profiles });

    expect(result.items.map((i) => i.type)).toEqual(["add"]);
    expect(result.snapshotFailed).toEqual([]);
    expect((await readManifest(hub.manifestPath)).libraries).toEqual([awayLib, path.join(path.dirname(awayLib), "empty"), other]);
  });

  it("add of a library with another skill of the same name does not take its place", async () => {
    await goAway();
    const other = path.join(root, "other");
    await makeSkill(other, "coding", { "a.md": "another skill\n" });

    const [item] = (await addLibrary(hub, other, { link: true, profiles })).items;

    expect(item).toMatchObject({ name: "coding", type: "skip" });
    expect(item!.reason).toContain("not connected");
    expect((await readManifest(hub.manifestPath)).skills.coding!.source).toBe(path.join(awayLib, "coding"));
  });

  it("add re-points a skill to the same content elsewhere, such as a drive with a new letter", async () => {
    await goAway();
    const moved = path.join(root, "moved");
    await makeSkill(moved, "coding");
    expect((await addLibrary(hub, moved, { link: true, profiles })).items).toMatchObject([{ name: "coding", type: "repoint" }]);
    expect(await delivered()).toContain("moved");
  });

  it("add says a path is not available, not that it is no folder", async () => {
    await goAway();
    const expected = { code: "FOLDER_NOT_AVAILABLE", message: expect.stringContaining("not connected") };
    await expect(addSkill(hub, path.join(awayLib, "coding"))).rejects.toMatchObject(expected);
    await expect(planLibraryAdd(hub, awayLib, { link: true })).rejects.toMatchObject(expected);
  });

  it("add from a repository does not replace a hub skill that is away", async () => {
    await storedFar();
    const repo = path.join(root, "upstream");
    await makeSkill(repo, "far", { "a.md": "upstream\n" });
    await runGit(["init", "-b", "main"], repo);
    await runGit(["add", "."], repo);
    await runGit(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-m", "one"], repo);
    await goAway();
    const target = await readLinkTarget(hubFolder("far"));

    const [item] = (await addRemoteSkills(hub, (await parseRemoteTarget(pathToFileURL(repo).toString(), root))!, { profiles })).items;

    expect(item).toMatchObject({ name: "far", type: "skip", reason: expect.stringContaining("not connected") });
    expect(await readLinkTarget(hubFolder("far"))).toBe(target);
  });

  it("list and lib tell it apart from missing", async () => {
    await storedFar();
    await goAway();
    expect((await listSkills(hub)).map((s) => [s.name, s.missing, s.unreachable])).toEqual([
      ["coding", undefined, true],
      ["far", undefined, true],
      ["idle", undefined, true],
    ]);
    expect(await listLibraries(hub)).toMatchObject([{ path: awayLib, found: false, unreachable: true }]);
  });

  it("status reports a hub skill no agent uses, and stays clean", async () => {
    await storedFar();
    await goAway();
    const report = await scanStatus(hub, { profiles });
    expect(report.unreachable).toEqual([{ name: "far", agents: [] }]);
    expect(report.ghosts).toEqual([]);
    expect(report.clean).toBe(true);
  });

  it("links skillsym does not know, in the hub or an agent's folder, do not stop sync", async () => {
    const strange = path.join(share(), "strange");
    await createDirLink(strange, hubFolder("strange"));
    await addSkill(hub, await makeSkill(path.join(root, "src"), "local"));
    await assignSkills(hub, { skills: ["local"], agents: ["claude"], profiles });
    await removeDirLink(agentLink("local"));
    await createDirLink(strange, agentLink("local"));
    await goAway();
    const result = await sync(hub, { profiles });
    expect(result.unregistered).toEqual([]);
    expect(result.conflicts).toMatchObject([{ type: "replaced-different", skill: "local" }]);
  });
});

it("a library that was really deleted still leaves skills.json", async () => {
  await addSkill(hub, await makeSkill(path.join(root, "src"), "local"));
  await addSkill(hub, await makeSkill(path.join(root, "src"), "other"));
  await assignSkills(hub, { skills: ["local", "other"], agents: ["antigravity"], profiles });
  await removeDir(share());
  await removeSkills(hub, { skills: ["local"], profiles });
  expect(await delivered()).toContain("other");
  expect(await delivered()).not.toContain("coding");
});
