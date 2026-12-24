import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addLibrary,
  addSkill,
  applyClean,
  assignSkills,
  builtinAgents,
  generatedManifestPath,
  openHub,
  planClean,
  readManifest,
  scanStatus,
  writeManifest,
  type AgentProfile,
  type CleanItem,
  type Hub,
} from "../src/index.js";
import { createDirLink, readLinkTarget } from "../src/links.js";
import { makeSkill, makeTempDir, removeDir } from "./helpers.js";

let root: string;
let user: string;
let hub: Hub;
let profiles: AgentProfile[];

beforeEach(async () => {
  root = await makeTempDir("skillsym-clean-");
  user = path.join(root, "user");
  await fs.mkdir(user);
  hub = await openHub(path.join(root, "hub"));
  profiles = builtinAgents(user);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeDir(root);
});

/** Every file, folder and link under the hub and the home folder, with contents. Backups and the lock aside. */
async function tree(): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string) => {
    for (const name of (await fs.readdir(dir).catch(() => [])).sort()) {
      const p = path.join(dir, name);
      const stat = await fs.lstat(p);
      if (stat.isSymbolicLink()) out.push(`${p} -> ${await fs.readlink(p)}`);
      else if (stat.isDirectory()) {
        out.push(`${p}/`);
        await walk(p);
      } else out.push(`${p} = ${await fs.readFile(p, "utf8")}`);
    }
  };
  await walk(hub.home);
  await walk(user);
  return out;
}

const agentLink = (skill: string, agent = ".claude") => path.join(user, agent, "skills", skill);
const names = async () => Object.keys((await readManifest(hub.manifestPath)).skills).sort();
const libraries = async () => (await readManifest(hub.manifestPath)).libraries ?? [];
const gone = (p: string) => expect(fs.lstat(p)).rejects.toThrow();
const snapshot = (skill: string) => path.join(hub.home, "library-snapshots", skill);
const plan = () => planClean(hub, { profiles });
const apply = (items: CleanItem[], stamp = "stamp-1") => applyClean(hub, items, { stamp, profiles, lock: { timeoutMs: 500 } });
const outcomes = (r: Awaited<ReturnType<typeof apply>>) => r.results.map((x) => x.outcome);

async function stored(name: string, agents = ["claude"]) {
  await addSkill(hub, await makeSkill(path.join(root, "src"), name));
  if (agents.length) await assignSkills(hub, { skills: [name], agents, profiles });
}
const loseFolder = (name: string) => fs.rm(path.join(hub.skillsDir, name), { recursive: true, force: true });

/** A linked library; `lost` skills have their snapshot removed. */
async function library(folder: string, skills: string[], lost: string[] = [], agents = ["claude"]) {
  const lib = path.join(root, folder);
  await fs.mkdir(lib, { recursive: true });
  for (const s of skills) await makeSkill(lib, s);
  await addLibrary(hub, lib, { link: true });
  if (skills.length && agents.length) await assignSkills(hub, { skills, agents, profiles });
  for (const s of lost) await removeDir(snapshot(s));
  return lib;
}

async function emptyLibrary() {
  const lib = path.join(root, "empty-lib");
  const manifest = await readManifest(hub.manifestPath);
  manifest.libraries = [...(manifest.libraries ?? []), lib];
  await writeManifest(hub.manifestPath, manifest);
  return lib;
}

async function foreignLink(name: string, target = path.join(root, "nowhere", name), agent = ".claude") {
  const dir = path.join(user, agent, "skills");
  await fs.mkdir(dir, { recursive: true });
  await createDirLink(target, path.join(dir, name));
  return path.join(dir, name);
}

/** Everything under `share` fails like an offline network share, also through hub links. */
function offline(share: string, skills: string[]) {
  const dead = [share, ...skills.map((s) => path.join(hub.skillsDir, s))];
  for (const method of ["stat", "open", "readdir"] as const) {
    const real = fs[method] as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs, method).mockImplementation((async (p: unknown, ...rest: unknown[]) => {
      if (dead.some((d) => String(p) === d || String(p).startsWith(d + path.sep))) {
        throw Object.assign(new Error("UNKNOWN: unknown error"), { code: "UNKNOWN" });
      }
      return real(p, ...rest);
    }) as never);
  }
}

describe("what clean removes", () => {
  it("a ghost skill leaves the manifest and every agent, skills.json agents too", async () => {
    await stored("ghost", ["claude", "antigravity"]);
    await stored("alive", ["claude", "antigravity"]);
    await loseFolder("ghost");

    const found = await plan();
    expect(found.items).toEqual([{ kind: "skill", name: "ghost", agents: ["antigravity", "claude"] }]);
    expect(outcomes(await apply(found.items))).toEqual(["cleaned"]);

    expect(await names()).toEqual(["alive"]);
    await gone(agentLink("ghost"));
    const json = await fs.readFile(generatedManifestPath(hub, "antigravity"), "utf8");
    expect(json).not.toContain("ghost");
    expect(json).toContain("alive");
    expect((await scanStatus(hub, { profiles })).clean).toBe(true);
  });

  it("a ghost library's skill becomes a real copy that opens through the agent's link", async () => {
    const lib = await library("my-skills", ["coding"], [], ["claude", "antigravity"]);
    await removeDir(lib);

    const found = await plan();
    expect(found.items).toEqual([{ kind: "library", path: lib, keep: ["coding"], lose: [] }]);
    expect(outcomes(await apply(found.items))).toEqual(["cleaned"]);

    expect(await readLinkTarget(path.join(hub.skillsDir, "coding"))).toBeNull();
    expect(await fs.readFile(path.join(agentLink("coding"), "SKILL.md"), "utf8")).toContain("name: coding");
    expect((await readManifest(hub.manifestPath)).skills.coding!.mode).toBe("link");
    expect(await libraries()).toEqual([]);
    await gone(snapshot("coding"));
    expect(await fs.readFile(generatedManifestPath(hub, "antigravity"), "utf8")).toContain("hub/skills");
    expect((await scanStatus(hub, { profiles })).clean).toBe(true);
  });

  it("keeps the recoverable skill, removes the lost one and forgets the library", async () => {
    const lib = await library("my-skills", ["kept", "lost"], ["lost"]);
    await removeDir(lib);

    const found = await plan();
    expect(found.items).toEqual([{ kind: "library", path: lib, keep: ["kept"], lose: ["lost"] }]);
    expect(outcomes(await apply(found.items))).toEqual(["cleaned"]);

    expect(await names()).toEqual(["kept"]);
    expect(await fs.readFile(path.join(agentLink("kept"), "SKILL.md"), "utf8")).toContain("name: kept");
    await gone(agentLink("lost"));
    await gone(path.join(hub.skillsDir, "lost"));
    const manifest = await readManifest(hub.manifestPath);
    expect(manifest.libraries ?? []).toEqual([]);
    expect(manifest.skippedLibrarySkills ?? []).toEqual([]);
  });

  it("forgets a ghost library with no skills", async () => {
    const lib = await emptyLibrary();
    const found = await plan();
    expect(found.items).toEqual([{ kind: "library", path: lib, keep: [], lose: [] }]);
    await apply(found.items);
    expect(await libraries()).toEqual([]);
  });

  it("assigns a skill of nested libraries to one of them", async () => {
    const lib = await library("outer", ["one"]);
    const manifest = await readManifest(hub.manifestPath);
    manifest.libraries = [...manifest.libraries!, path.join(lib, "inner")];
    manifest.skills.one!.source = path.join(lib, "inner", "one");
    await writeManifest(hub.manifestPath, manifest);
    await removeDir(lib);

    expect(outcomes(await apply((await plan()).items))).toEqual(["cleaned", "cleaned"]);
    expect(await libraries()).toEqual([]);
  });

  it("finds a broken link another tool made, and deletes only the link", async () => {
    const link = await foreignLink("theirs");
    const found = await plan();
    expect(found.items).toEqual([{ kind: "foreign-link", path: link, target: path.join(root, "nowhere", "theirs"), agents: ["claude"] }]);
    expect(outcomes(await apply(found.items))).toEqual(["cleaned"]);
    await gone(link);
  });

  it("offers no link that works, points to a file, is recorded, reserved or hidden", async () => {
    await stored("mine");
    await foreignLink("works", await makeSkill(path.join(root, "else"), "works"));
    const file = path.join(root, "a-file");
    await fs.writeFile(file, "x");
    const toFile = path.join(user, ".claude", "skills", "to-file");
    await fs.symlink(file, toFile, "file").catch(() => fs.symlink(file, toFile, "junction"));
    await foreignLink(".hidden");
    await foreignLink("synced");
    expect((await plan()).items).toEqual([]);
  });

  it("does not call skillsym's own link foreign when an agent folder is a link to another", async () => {
    await stored("mine");
    await fs.mkdir(path.join(user, ".cursor"), { recursive: true });
    await createDirLink(path.join(user, ".claude", "skills"), path.join(user, ".cursor", "skills"));
    await stored("other", []);
    await loseFolder("mine");
    await loseFolder("other");
    await stored("alive", []);
    expect((await plan()).items.map((i) => i.kind)).toEqual(["skill", "skill"]);
  });

  it("finds a foreign link in a folder agents only read", async () => {
    const link = await foreignLink("old", undefined, ".codex");
    expect((await plan()).items.map((i) => i.kind === "foreign-link" && i.path)).toEqual([link]);
  });
});

describe("a ghost whose hub entry is a dangling link", () => {
  /** A stored skill kept elsewhere through a link, and then deleted there. */
  async function dangling() {
    await stored("ghost");
    await stored("alive", []);
    const dest = path.join(hub.skillsDir, "ghost");
    const elsewhere = path.join(root, "elsewhere", "ghost");
    await fs.mkdir(path.dirname(elsewhere), { recursive: true });
    await fs.rename(dest, elsewhere);
    await createDirLink(elsewhere, dest);
    await removeDir(elsewhere);
    return { dest, elsewhere };
  }

  it("leaves no link behind, and the backup lists it", async () => {
    const { dest, elsewhere } = await dangling();
    const result = await apply((await plan()).items);
    expect(outcomes(result)).toEqual(["cleaned"]);
    await gone(dest);
    const links = JSON.parse(await fs.readFile(path.join(result.backup!, "links.json"), "utf8"));
    expect(links).toContainEqual({ path: dest, target: elsewhere });
  });

  it("never touches a real folder that took its place", async () => {
    const { dest } = await dangling();
    const items = (await plan()).items;
    await fs.unlink(dest).catch(() => fs.rmdir(dest));
    await makeSkill(hub.skillsDir, "ghost");
    expect(outcomes(await apply(items))).toEqual(["skipped"]);
    expect(await fs.readdir(dest)).toContain("SKILL.md");
  });
});

describe("what clean must not do", () => {
  it("refuses when two or more stored skills are all ghosts", async () => {
    await stored("one");
    await stored("two");
    const before = await plan();
    await loseFolder("one");
    await loseFolder("two");
    const state = await tree();
    await expect(plan()).rejects.toMatchObject({ code: "HUB_LOOKS_EMPTY" });
    await expect(apply([...before.items, { kind: "skill", name: "one", agents: ["claude"] }])).rejects.toMatchObject({ code: "HUB_LOOKS_EMPTY" });
    expect(await tree()).toEqual(state);
  });

  it("refuses when the hub's skills folder is not there and a stored skill is a ghost", async () => {
    await stored("one");
    await removeDir(hub.skillsDir);
    await expect(plan()).rejects.toMatchObject({ code: "HUB_LOOKS_EMPTY" });
  });

  it("cleans a single ghost skill, and library skills do not count", async () => {
    await stored("one");
    await library("my-skills", ["coding"]);
    await loseFolder("one");
    expect((await plan()).items.map((i) => i.kind)).toEqual(["skill"]);
  });

  it("leaves an unreachable library, its skills and a link into it alone", async () => {
    const share = path.join(root, "share");
    await library("share/my-skills", ["coding"]);
    const link = await foreignLink("remote", path.join(share, "remote"));
    offline(share, ["coding"]);
    const found = await plan();
    expect(found.items).toEqual([]);
    expect(found.unreachable).toEqual([
      { kind: "library", path: path.join(share, "my-skills") },
      { kind: "foreign-link", path: link },
    ]);
  });

  it("leaves a hub skill whose folder is on an offline share alone", async () => {
    const share = path.join(root, "share");
    await stored("far", []);
    await removeDir(path.join(hub.skillsDir, "far"));
    await createDirLink(path.join(share, "far"), path.join(hub.skillsDir, "far"));
    offline(share, ["far"]);
    const found = await plan();
    expect(found.items).toEqual([]);
    expect(found.unreachable).toEqual([{ kind: "skill", path: path.join(hub.skillsDir, "far") }]);
  });

  it("skips what became unreachable after the list was shown", async () => {
    const share = path.join(root, "share");
    const lib = await library("share/my-skills", ["coding"]);
    const link = await foreignLink("remote", path.join(share, "remote"));
    await removeDir(lib);
    const items = (await plan()).items;
    const state = await tree();
    offline(share, ["coding"]);
    const result = await apply(items);
    vi.restoreAllMocks();
    expect(outcomes(result)).toEqual(["skipped", "skipped"]);
    expect(await tree()).toEqual(state);
    expect(await readLinkTarget(link)).not.toBeNull();
  });

  it("keeps an unreachable library's skills in skills.json while cleaning a ghost", async () => {
    const share = path.join(root, "share");
    await library("share/my-skills", ["coding"], [], ["antigravity"]);
    await stored("ghost", ["antigravity"]);
    await stored("alive", []);
    await loseFolder("ghost");
    offline(share, ["coding"]);

    expect(outcomes(await apply((await plan()).items))).toEqual(["cleaned"]);
    const json = await fs.readFile(generatedManifestPath(hub, "antigravity"), "utf8");
    expect(json).toContain("coding");
    expect(json).not.toContain("ghost");
  });

  it("never touches a library skill whose files exist, even without its hub link", async () => {
    await library("my-skills", ["coding"]);
    await removeDir(snapshot("coding"));
    await fs.rm(path.join(hub.skillsDir, "coding"), { recursive: false, force: true }).catch(() => fs.rmdir(path.join(hub.skillsDir, "coding")));
    expect((await plan()).items).toEqual([]);
  });

  it("keeps the snapshot of a ghost skill that happens to have one", async () => {
    await stored("ghost");
    await makeSkill(path.join(hub.home, "library-snapshots"), "ghost");
    await loseFolder("ghost");
    await apply((await plan()).items);
    expect(await fs.readdir(snapshot("ghost"))).toContain("SKILL.md");
  });

  it("changes nothing when the backup cannot be written", async () => {
    await stored("ghost");
    await foreignLink("theirs");
    await loseFolder("ghost");
    await removeDir(hub.backupsDir);
    await fs.writeFile(hub.backupsDir, "in the way");
    const items = (await plan()).items;
    const state = await tree();
    await expect(apply(items)).rejects.toThrow();
    expect(await tree()).toEqual(state);
  });
});

describe("order and recovery", () => {
  it("backs up the manifest, the state and the links as they were", async () => {
    await stored("ghost");
    const link = await foreignLink("theirs");
    await loseFolder("ghost");
    const manifest = await fs.readFile(hub.manifestPath, "utf8");
    const state = await fs.readFile(hub.statePath, "utf8");

    const { backup } = await apply((await plan()).items, "stamp-7");
    expect(backup).toBe(path.join(hub.backupsDir, "stamp-7", "clean"));
    expect(await fs.readFile(path.join(backup!, "manifest.json"), "utf8")).toBe(manifest);
    expect(await fs.readFile(path.join(backup!, "state.json"), "utf8")).toBe(state);
    const links = JSON.parse(await fs.readFile(path.join(backup!, "links.json"), "utf8"));
    expect(links).toEqual([
      { path: agentLink("ghost"), target: path.join(hub.skillsDir, "ghost") },
      { path: link, target: path.join(root, "nowhere", "theirs") },
    ]);
  });

  it("lists the links of a library with a kept and a lost skill", async () => {
    const lib = await library("my-skills", ["kept", "lost"], ["lost"]);
    await removeDir(lib);
    const { backup } = await apply((await plan()).items);
    const links = JSON.parse(await fs.readFile(path.join(backup!, "links.json"), "utf8"));
    expect(links).toEqual(
      ["kept", "lost"].flatMap((name) => [
        { path: agentLink(name), target: path.join(hub.skillsDir, name) },
        { path: path.join(hub.skillsDir, name), target: path.join(lib, name) },
      ]),
    );
  });

  it("skips a ghost that came back, and writes no backup for nothing", async () => {
    await stored("ghost");
    await loseFolder("ghost");
    const items = (await plan()).items;
    await makeSkill(hub.skillsDir, "ghost");
    const state = await tree();
    const result = await apply(items);
    expect(outcomes(result)).toEqual(["skipped"]);
    expect(result.backup).toBeUndefined();
    expect(await tree()).toEqual(state);
  });

  it("skips a library where a skill would now be lost without having been named", async () => {
    const lib = await library("my-skills", ["coding", "other"]);
    await removeDir(lib);
    const items = (await plan()).items;
    await removeDir(snapshot("coding"));
    const state = await tree();
    const result = await apply(items);
    expect(outcomes(result)).toEqual(["skipped"]);
    expect(await tree()).toEqual(state);
  });

  it("skips a foreign link that now points elsewhere", async () => {
    const link = await foreignLink("theirs");
    const items = (await plan()).items;
    await fs.unlink(link).catch(() => fs.rmdir(link));
    await createDirLink(path.join(root, "nowhere", "else"), link);
    expect(outcomes(await apply(items))).toEqual(["skipped"]);
    expect(await readLinkTarget(link)).toBe(path.join(root, "nowhere", "else"));
  });

  it("goes on after a failing item; a second run finishes and a third finds nothing", async () => {
    const lib = await library("my-skills", ["coding", "lost"], ["lost"]);
    await stored("ghost");
    await stored("alive", []);
    await loseFolder("ghost");
    await removeDir(lib);
    // Someone else's folder where the hub link was: never overwritten.
    const dest = path.join(hub.skillsDir, "coding");
    await fs.unlink(dest).catch(() => fs.rmdir(dest));
    await makeSkill(hub.skillsDir, "coding", { "mine.md": "new work\n" });
    const items = (await plan()).items;

    const first = await apply(items);
    expect(first.results.map((r) => [r.item.kind, r.outcome])).toEqual([["skill", "cleaned"], ["library", "failed"]]);
    expect(await names()).toEqual(["alive", "coding", "lost"]);
    expect(await fs.readFile(path.join(dest, "mine.md"), "utf8")).toBe("new work\n");
    expect(await libraries()).toEqual([lib]);

    await removeDir(dest);
    expect(outcomes(await apply((await plan()).items, "stamp-2"))).toEqual(["cleaned"]);
    expect((await plan()).items).toEqual([]);
  });

  it("finishes after a skills.json that could not be written", async () => {
    const lib = await library("my-skills", ["coding"], [], ["antigravity"]);
    await removeDir(lib);
    const config = profiles.find((p) => p.id === "antigravity")!.skillsJsonPath!;
    const good = await fs.readFile(config, "utf8");
    const items = (await plan()).items;
    await fs.writeFile(config, "{ broken");

    expect(outcomes(await apply(items))).toEqual(["failed"]);
    expect((await readManifest(hub.manifestPath)).skills.coding!.mode).toBe("source-link");

    await fs.writeFile(config, good);
    expect(outcomes(await apply((await plan()).items, "stamp-2"))).toEqual(["cleaned"]);
    expect(await fs.readFile(generatedManifestPath(hub, "antigravity"), "utf8")).toContain("hub/skills");
    expect((await scanStatus(hub, { profiles })).clean).toBe(true);
  });

  it("takes the hub lock once for the whole pass", async () => {
    const lib = await library("my-skills", ["coding", "lost"], ["lost"]);
    await removeDir(lib);
    await stored("ghost");
    await stored("alive", []);
    await loseFolder("ghost");
    await foreignLink("theirs");
    const items = (await plan()).items;
    const write = vi.spyOn(fs, "writeFile");

    expect(outcomes(await apply(items))).toEqual(["cleaned", "cleaned", "cleaned"]);
    expect(write.mock.calls.filter(([p]) => p === hub.lockPath)).toHaveLength(1);
  });
});

describe("a change after the re-check, right before cleaning", () => {
  /** The backup is written after the plan is checked again and before the first item is cleaned. */
  function duringBackup(change: () => Promise<unknown>) {
    const real = fs.copyFile;
    vi.spyOn(fs, "copyFile").mockImplementationOnce(async (...args) => {
      await change();
      return real(...args);
    });
  }

  it("skips a foreign link that was pointed elsewhere", async () => {
    const link = await foreignLink("theirs");
    const items = (await plan()).items;
    const target = await makeSkill(path.join(root, "else"), "theirs");
    duringBackup(async () => {
      await fs.unlink(link).catch(() => fs.rmdir(link));
      await createDirLink(target, link);
    });
    expect(outcomes(await apply(items))).toEqual(["skipped"]);
    expect(await readLinkTarget(link)).toBe(target);
  });

  it("skips a ghost skill whose folder came back", async () => {
    await stored("ghost");
    await loseFolder("ghost");
    const items = (await plan()).items;
    duringBackup(() => makeSkill(hub.skillsDir, "ghost"));
    expect(outcomes(await apply(items))).toEqual(["skipped"]);
    expect(await names()).toEqual(["ghost"]);
    expect(await fs.readFile(path.join(agentLink("ghost"), "SKILL.md"), "utf8")).toContain("name: ghost");
  });

  it("skips a library whose folder came back", async () => {
    const lib = await emptyLibrary();
    const items = (await plan()).items;
    duringBackup(() => fs.mkdir(lib));
    expect(outcomes(await apply(items))).toEqual(["skipped"]);
    expect(await libraries()).toEqual([lib]);
  });

  it("does not remove a skill that has a snapshot after all", async () => {
    const lib = await library("my-skills", ["lost"], ["lost"]);
    await removeDir(lib);
    const items = (await plan()).items;
    duringBackup(() => makeSkill(path.dirname(snapshot("lost")), "lost"));
    expect(outcomes(await apply(items))).toEqual(["skipped"]);
    expect(await names()).toEqual(["lost"]);
  });

  it("does not forget a lost skill that has a real folder in the hub", async () => {
    const lib = await library("my-skills", ["lost"], ["lost"]);
    await removeDir(lib);
    const dest = path.join(hub.skillsDir, "lost");
    await fs.unlink(dest).catch(() => fs.rmdir(dest));
    await makeSkill(hub.skillsDir, "lost", { "mine.md": "new work\n" });
    expect(outcomes(await apply((await plan()).items))).toEqual(["failed"]);
    expect(await names()).toEqual(["lost"]);
    expect(await fs.readFile(path.join(dest, "mine.md"), "utf8")).toBe("new work\n");
  });
});

describe("status and foreign links", () => {
  it("does not crash on a foreign link into an offline share", async () => {
    const share = path.join(root, "share");
    const link = await foreignLink("remote", path.join(share, "remote"));
    offline(link, []);
    await expect(scanStatus(hub, { profiles })).resolves.toMatchObject({ unmanaged: [] });
  });
});
