import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addLibrary,
  addRemoteSkills,
  addRemoteUpstreams,
  addSkill,
  assignSkills,
  builtinAgents,
  continueImport,
  eject,
  findLibrary,
  generatedManifestPath,
  importSkills,
  importVersions,
  listLibraries,
  listSkills,
  openHub,
  parseRemoteTarget,
  planImport,
  planLibraryAdd,
  planUpdate,
  readManifest,
  removeSkills,
  resolveImportConflicts,
  resolveUpdateConflicts,
  runGit,
  scanStatus,
  sync,
  unlinkLibrary,
  updateSkills,
  writeManifest,
  type AgentProfile,
  type Hub,
} from "../src/index.js";
import { replaceHubVersion } from "../src/hub-version.js";
import { createDirLink, readLinkTarget, removeDirLink } from "../src/links.js";
import { librarySnapshotDir } from "../src/snapshots.js";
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
  for (const method of ["stat", "open", "readdir", "readFile", "realpath", "cp"] as const) {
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
    await moveFar();
  }

  async function moveFar() {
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

  /** A repository with the skills "far" and "near", both in the hub; "far" is stored on the share. */
  async function fromRepo() {
    const repo = path.join(root, "upstream");
    for (const name of ["far", "near"]) await makeSkill(repo, name, { "a.md": "one\n" });
    await runGit(["init", "-b", "main"], repo);
    const commit = async () => {
      await runGit(["add", "."], repo);
      await runGit(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-m", "next"], repo);
    };
    await commit();
    const target = (await parseRemoteTarget(pathToFileURL(repo).toString(), root))!;
    await addRemoteSkills(hub, target, { profiles });
    await moveFar();
    for (const name of ["far", "near"]) await fs.writeFile(path.join(repo, name, "a.md"), "two\n");
    await commit();
    return target;
  }

  it("update leaves skills that are away alone, and updates the others", async () => {
    await fromRepo();
    await goAway();
    const target = await readLinkTarget(hubFolder("far"));
    const before = (await readManifest(hub.manifestPath)).skills;
    const expected = [
      ["coding", "unreachable"],
      ["far", "unreachable"],
      ["idle", "unreachable"],
      ["near", "updated"],
    ];

    expect((await planUpdate(hub, { profiles })).items.map((i) => [i.skill, i.status])).toEqual(expected);
    const { items } = await updateSkills(hub, { profiles });

    expect(items.map((i) => [i.skill, i.status])).toEqual(expected);
    expect(items[1]!.reason).toContain("not connected");
    expect(await readLinkTarget(hubFolder("far"))).toBe(target);
    expect(await fs.readFile(path.join(hubFolder("near"), "a.md"), "utf8")).toBe("two\n");
    const after = (await readManifest(hub.manifestPath)).skills;
    expect([after.far, after.coding, after.idle]).toEqual([before.far, before.coding, before.idle]);
  });

  it("update does not overwrite a skill that went away while it asked", async () => {
    await fromRepo();
    await goAway();
    const target = await readLinkTarget(hubFolder("far"));
    const [result] = await resolveUpdateConflicts(hub, [{ skill: "far", choice: "overwrite" }], { profiles });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("not connected") });
    expect(await readLinkTarget(hubFolder("far"))).toBe(target);
  });

  it("update says so when only the folder a skill was copied from is away", async () => {
    await addSkill(hub, await makeSkill(share(), "copied"));
    await goAway();
    const { items } = await updateSkills(hub, { skills: ["copied"], profiles });
    expect(items).toMatchObject([{ skill: "copied", status: "local-only", reason: expect.stringContaining("not connected") }]);
  });

  it("update still checks the watched upstreams of a skill that is away", async () => {
    await storedFar();
    const repo = path.join(root, "watched");
    await makeSkill(repo, "part");
    await runGit(["init", "-b", "main"], repo);
    await runGit(["add", "."], repo);
    await runGit(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-m", "one"], repo);
    await addRemoteUpstreams(hub, (await parseRemoteTarget(pathToFileURL(repo).toString(), root))!, "far");
    await goAway();
    expect((await updateSkills(hub, { skills: ["far"], profiles })).items).toMatchObject([{ skill: "far", status: "up-to-date" }]);
  });

  it("import leaves an agent's copy alone while the hub's version is away", async () => {
    await storedFar();
    await makeSkill(path.dirname(agentLink("x")), "far", { "a.md": "agent\n" });
    await goAway();
    const before = await files();
    const target = await readLinkTarget(hubFolder("far"));

    const { items } = await importSkills(hub, { profiles });

    expect(items).toMatchObject([{ name: "far", type: "skip", reason: expect.stringContaining("not connected") }]);
    const [decided] = await resolveImportConflicts(hub, [{ name: "far", choice: "keep-both" }], { profiles });
    expect(decided).toMatchObject({ ok: false, error: expect.stringContaining("not connected") });
    expect(await files()).toEqual(before);
    expect(await readLinkTarget(hubFolder("far"))).toBe(target);
    expect(await fs.readFile(path.join(agentLink("far"), "a.md"), "utf8")).toBe("agent\n");
  });

  it("import does not go on without the hub's version when it goes away halfway", async () => {
    await storedFar();
    await makeSkill(path.dirname(agentLink("x")), "far", { "a.md": "agent\n" });
    const [item] = (await planImport(hub, { profiles })).items;
    expect(item!.type).toBe("conflict");
    expect(await resolveImportConflicts(hub, [{ name: "far", choice: "merge" }], { profiles })).toMatchObject([{ ok: true, conflictedFiles: [] }]);
    await goAway();
    const target = await readLinkTarget(hubFolder("far"));

    await expect(importVersions(hub, item!)).rejects.toMatchObject({ code: "FOLDER_NOT_AVAILABLE" });
    await expect(continueImport(hub, { profiles })).rejects.toMatchObject({ code: "FOLDER_NOT_AVAILABLE" });

    expect(existsSync(hub.pendingImportPath)).toBe(true);
    expect(await readLinkTarget(hubFolder("far"))).toBe(target);
  });

  it("a new version of a library's skill does not take the place of the hub's link", async () => {
    await goAway();
    const target = await readLinkTarget(hubFolder("coding"));
    await expect(replaceHubVersion(hub, "coding", await makeSkill(path.join(root, "src"), "coding"))).rejects.toMatchObject({ code: "FOLDER_NOT_AVAILABLE" });
    expect(await readLinkTarget(hubFolder("coding"))).toBe(target);
  });

  it("eject keeps the links, the assignments and the hub's copies", async () => {
    await storedFar(["claude", "antigravity"]);
    await goAway();
    const before = await fs.readFile(hub.manifestPath, "utf8");
    const outcomes = [
      ["coding", "unreachable"],
      ["coding", "unreachable"],
      ["far", "unreachable"],
      ["far", "unreachable"],
    ];

    for (const skills of [undefined, ["coding", "far"]]) {
      for (const dryRun of [true, false]) {
        const report = await eject(hub, { profiles, dryRun, ...(skills ? { skills } : {}) });
        expect(report.results.map((r) => [r.skill, r.outcome]).sort()).toEqual(outcomes);
        expect(report.leftHub).toEqual([]);
      }
    }

    expect(await fs.readFile(hub.manifestPath, "utf8")).toBe(before);
    for (const skill of ["coding", "far"]) {
      expect(await delivered()).toContain(skill);
      expect(await readLinkTarget(agentLink(skill))).toBe(hubFolder(skill));
      expect(await readLinkTarget(hubFolder(skill))).not.toBeNull();
    }
    expect(existsSync(librarySnapshotDir(hub, "coding"))).toBe(true);
  });

  it("eject of a skill whose link is already gone moves its hub link to backups", async () => {
    await storedFar(["claude"]);
    await removeDirLink(agentLink("far"));
    await goAway();
    const target = await readLinkTarget(hubFolder("far"));
    const { leftHub } = await eject(hub, { skills: ["far"], profiles });
    expect(await readLinkTarget(leftHub[0]!.backup!)).toBe(target);
    expect(await readLinkTarget(hubFolder("far"))).toBeNull();
  });

  it("lib unlink uses the snapshots, and says the library is only away", async () => {
    await goAway();
    const result = await unlinkLibrary(hub, await findLibrary(hub, awayLib), { profiles });
    expect(result.skills).toEqual([
      { skill: "coding", outcome: "from-snapshot", unreachable: true },
      { skill: "idle", outcome: "from-snapshot", unreachable: true },
    ]);
    expect(await readLinkTarget(hubFolder("coding"))).toBeNull();
  });

  it("lib unlink without a snapshot keeps the link and the library", async () => {
    await removeDir(librarySnapshotDir(hub, "coding"));
    await goAway();
    const target = await readLinkTarget(hubFolder("coding"));
    const result = await unlinkLibrary(hub, await findLibrary(hub, awayLib), { profiles });
    expect(result.skills[0]).toEqual({ skill: "coding", outcome: "lost", unreachable: true });
    expect(result.forgotten).toBe(false);
    expect(await readLinkTarget(hubFolder("coding"))).toBe(target);
    expect((await readManifest(hub.manifestPath)).libraries).toEqual([awayLib]);
  });

  it("assign of a hub skill that is away leaves no link behind", async () => {
    await storedFar();
    await goAway();
    const before = await files();
    const { results } = await assignSkills(hub, { skills: ["far"], agents: ["claude"], profiles });
    expect(results).toMatchObject([{ outcome: "failed", reason: expect.stringContaining("not connected") }]);
    expect(await readLinkTarget(agentLink("far"))).toBeNull();
    expect(await files()).toEqual(before);
  });

  it("assign does not call a library's skill linked when skills.json cannot take it", async () => {
    await goAway();
    const before = await fs.readFile(hub.manifestPath, "utf8");
    const { results } = await assignSkills(hub, { skills: ["coding", "idle"], agents: ["antigravity"], profiles });
    expect(results).toMatchObject([
      { skill: "coding", outcome: "already-linked" },
      { skill: "idle", outcome: "failed", reason: expect.stringContaining("not connected") },
    ]);
    expect(await fs.readFile(hub.manifestPath, "utf8")).toBe(before);
    expect(await delivered()).toContain("coding");
  });
});

it("assign of a skill whose hub folder was deleted leaves no link behind", async () => {
  await addSkill(hub, await makeSkill(path.join(root, "src"), "local"));
  await removeDir(hubFolder("local"));
  const { results } = await assignSkills(hub, { skills: ["local"], agents: ["claude"], profiles });
  expect(results).toMatchObject([{ outcome: "failed" }]);
  expect(await readLinkTarget(agentLink("local"))).toBeNull();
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
