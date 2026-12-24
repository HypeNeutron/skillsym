import { spawnSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeSkill, makeTempDir, removeDir } from "../../core/test/helpers.js";

const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));

let root: string;
let home: string;
let userHome: string;
let lib: string;

beforeEach(async () => {
  root = await makeTempDir("skillsym-gs2-");
  home = path.join(root, "hub");
  userHome = path.join(root, "user");
  lib = path.join(root, "my-lib");
  await fs.mkdir(userHome, { recursive: true });
});

afterEach(async () => {
  await removeDir(root);
});

function run(args: string[]) {
  const env = { ...process.env, SKILLSYM_HOME: home, HOME: userHome, USERPROFILE: userHome };
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

const ok = (args: string[]) => {
  const r = run(args);
  expect(r.code, `${args.join(" ")}\n${r.stdout}\n${r.stderr}`).toBe(0);
  return r;
};
const json = (args: string[]) => JSON.parse(run([...args, "--json"]).stdout);
const hubSkill = (name: string) => path.join(home, "skills", name);
const manifestPath = () => path.join(home, "manifest.json");
const readManifest = async () => JSON.parse(await fs.readFile(manifestPath(), "utf8"));
const rmHubSkill = (name: string) => fs.rm(hubSkill(name), { recursive: true, force: true });

async function removeLink(p: string) {
  try {
    await fs.unlink(p);
  } catch {
    await fs.rmdir(p);
  }
}

/** A folder on a drive that is not there: a free drive letter on Windows, a mount that does not exist elsewhere. */
function absentDrive(): string {
  if (process.platform !== "win32") return `${process.platform === "darwin" ? "/Volumes" : "/mnt"}/skillsym-absent-${process.pid}-${Date.now()}`;
  const letter = [..."ZYXWVUTSRQPONMLKJIHGFE"].find((l) => !existsSync(`${l}:\\`));
  if (!letter) throw new Error("no free drive letter");
  return `${letter}:\\skillsym-absent`;
}

/** Link a library, then make it look like its drive was unplugged: the manifest and the hub link point there. */
async function unplug(agents: string) {
  await makeSkill(lib, "coding");
  ok(["add", lib, "--link", "-a", agents]);
  const away = path.join(absentDrive(), "my-lib");
  const manifest = await readManifest();
  manifest.libraries = [away];
  manifest.skills.coding.source = path.join(away, "coding");
  await fs.writeFile(manifestPath(), JSON.stringify(manifest));
  await removeLink(hubSkill("coding"));
  await fs.symlink(path.join(away, "coding"), hubSkill("coding"), process.platform === "win32" ? "junction" : "dir");
  return away;
}

/** An empty library that was linked and then deleted, as `remove` of its last skill would not leave it. */
async function ghostLibrary() {
  await makeSkill(lib, "coding");
  ok(["add", lib, "--link"]);
  const manifest = await readManifest();
  delete manifest.skills.coding;
  await fs.writeFile(manifestPath(), JSON.stringify(manifest));
  await removeLink(hubSkill("coding"));
  await fs.rm(lib, { recursive: true, force: true });
}

const addSkill = async (name: string, agents?: string) =>
  ok(["add", await makeSkill(path.join(root, "src"), name), ...(agents ? ["-a", agents] : [])]);

describe("ghost library", () => {
  it("fails check and recommends clean, not sync", async () => {
    await ghostLibrary();
    const r = run(["check"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(`library not found: ${lib}`);
    expect(r.stdout).toContain("skillsym clean");
    expect(r.stdout).not.toContain("skillsym sync");
    expect(json(["check"]).clean).toBe(false);
  });

  it("counts only in an unfiltered check", async () => {
    await ghostLibrary();
    await addSkill("alive", "claude");
    ok(["check", "alive"]);
    ok(["check", "-a", "claude"]);
  });

  it("with skills still fails check", async () => {
    await makeSkill(lib, "coding");
    ok(["add", lib, "--link", "-a", "claude"]);
    await fs.rm(lib, { recursive: true, force: true });
    expect(run(["check"]).code).toBe(1);
    expect(run(["check", "coding"]).code).toBe(1);
    expect(json(["check"]).libraries.unreachableLibraries).toEqual([]);
  });
});

describe("ghost skill", () => {
  it("no agent uses fails check and is listed under GHOST", async () => {
    await addSkill("lonely");
    await rmHubSkill("lonely");
    const r = run(["check"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("GHOST (1)");
    expect(r.stdout).toContain("lonely");
    expect(r.stdout).toContain("the skill's hub folder was deleted; restore it, or run `skillsym clean`");
    expect(r.stdout).toContain("1 ghost. Drift found.");
  });

  it("is narrowed by the filters", async () => {
    await addSkill("lonely");
    await addSkill("used", "claude");
    await addSkill("alive", "claude");
    await rmHubSkill("lonely");
    await rmHubSkill("used");

    expect(json(["check"]).ghosts).toEqual([
      { name: "lonely", agents: [] },
      { name: "used", agents: ["claude"] },
    ]);
    expect(json(["check", "lonely"]).ghosts.map((g: { name: string }) => g.name)).toEqual(["lonely"]);
    expect(run(["check", "lonely"]).code).toBe(1);
    ok(["check", "alive"]);
    expect(json(["check", "-a", "claude"]).ghosts.map((g: { name: string }) => g.name)).toEqual(["used"]);
    ok(["check", "-a", "codex"]);
    expect(json(["check", "--only", "dangling"]).ghosts).toHaveLength(2);
    expect(run(["check", "--only", "dangling"]).stdout).toContain("GHOST (1)");
    expect(json(["check", "--only", "replaced"])).toMatchObject({ ghosts: [], clean: true });
    ok(["check", "--only", "replaced"]);
  });

  it("an assigned one is shown once, as DANGLING", async () => {
    await addSkill("used", "claude");
    await rmHubSkill("used");
    const out = run(["status"]).stdout;
    expect(out).toContain("DANGLING (1)");
    expect(out).not.toContain("GHOST");
  });

  it("whose agent link is gone too is not told that sync will link it", async () => {
    await addSkill("used", "claude");
    await rmHubSkill("used");
    await removeLink(path.join(userHome, ".claude", "skills", "used"));
    const out = run(["status"]).stdout;
    expect(out).toContain("GHOST (1)");
    expect(out).not.toContain("will link it");
    const only = run(["status", "--only", "missing"]).stdout;
    expect(only).toContain("skillsym clean");
    expect(only).not.toContain("skillsym sync");
  });

  it("is never a skill stored in the hub whose source is gone", async () => {
    await addSkill("copied", "claude");
    await fs.rm(path.join(root, "src"), { recursive: true, force: true });
    const manifest = await readManifest();
    manifest.skills.copied.source = path.join(root, "src", "copied");
    await fs.writeFile(manifestPath(), JSON.stringify(manifest));
    expect(json(["check"])).toMatchObject({ ghosts: [], clean: true });
    ok(["check"]);
  });
});

describe("a library on a drive that is not there", () => {
  for (const agent of ["claude", "antigravity"]) {
    it(`is reported as not available and passes check (${agent})`, async () => {
      const away = await unplug(agent);
      for (const args of [["check"], ["check", "coding"], ["check", "-a", agent], ["status"], ["status", "--all"]]) {
        const out = ok(args).stdout;
        expect(out, args.join(" ")).toContain("NOT AVAILABLE (1)");
        expect(out).toContain("reconnect");
        expect(out).not.toContain("skillsym clean");
        expect(out).not.toContain("skillsym remove");
        expect(out).not.toContain("is gone");
        expect(out).not.toContain("NOT FOUND");
        expect(out).not.toContain("Drift found");
      }
      expect(ok(["check"]).stdout).toContain(`library not available: ${away}`);
      const report = json(["check"]);
      expect(report.clean).toBe(true);
      expect(report.libraries.missingLibraries).toEqual([away]);
      expect(report.libraries.unreachableLibraries).toEqual([away]);
      expect(report.libraries.missing).toMatchObject([{ skill: "coding", unreachable: true }]);
      expect(report.entries).toMatchObject([{ skill: "coding", status: "source-missing", unreachable: true }]);
    });
  }

  it("with no agent using the skills is not a crash either", async () => {
    await unplug("claude");
    ok(["remove", "coding", "-a", "claude", "--yes"]);
    const out = ok(["status"]).stdout;
    expect(out).toContain("NOT AVAILABLE (1)");
  });
});

describe("the other commands, with a library on a drive that is not there", () => {
  it("sync has nothing to ask, says so, and exits 0", async () => {
    await unplug("claude,antigravity");
    for (const args of [["sync"], ["sync", "-y"], ["sync", "--dry-run"]]) {
      const out = ok(args).stdout;
      expect(out, args.join(" ")).toContain("NOT AVAILABLE  coding -> claude");
      expect(out).toContain("NOT AVAILABLE  coding -> antigravity");
      expect(out).toContain("reconnect");
      expect(out).not.toMatch(/CONFLICT|gone|deleted|Already in sync/);
    }
    expect(json(["sync"])).toMatchObject({ conflicts: [], unreachable: [{ skill: "coding" }, { skill: "coding" }] });
  });

  it("list, lib, open and add say not available", async () => {
    const away = await unplug("claude");
    const listed = ok(["list"]).stdout;
    expect(listed).toContain("(not available)");
    expect(listed).not.toContain("(missing)");
    expect(json(["list"]).skills[0]).toMatchObject({ name: "coding", unreachable: true });
    expect(ok(["lib"]).stdout).toContain("not available");
    expect(ok(["lib"]).stdout).not.toContain("NOT FOUND");
    for (const args of [["open", "coding"], ["lib", "open", "my-lib"], ["add", away, "--link"], ["add", away, "--link", "--dry-run"], ["add", path.join(away, "coding")]]) {
      const r = run(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stderr, args.join(" ")).toContain("not connected");
      expect(r.stderr).not.toContain("skillsym remove");
    }
  });

  it("update says not available, and exits 0", async () => {
    await unplug("claude");
    for (const args of [["update"], ["update", "--dry-run"], ["update", "coding"]]) {
      const out = ok(args).stdout;
      expect(out, args.join(" ")).toContain("NOT AVAILABLE  coding");
      expect(out).toContain("reconnect");
      expect(out).not.toMatch(/Everything tracked|none are linked/);
    }
  });

  it("eject does not say it is done, or that the hub can be deleted", async () => {
    await unplug("claude");
    for (const args of [["eject", "-y"], ["eject", "coding", "-y"]]) {
      const r = run(args);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.stdout).toContain("not available");
      expect(r.stdout).toContain("Reconnect");
      expect(r.stdout).not.toMatch(/Done|delete it|missing/);
    }
  });

  it("lib unlink does not say the library is gone", async () => {
    await unplug("claude");
    const snapshot = path.join(home, "library-snapshots", "coding");
    await fs.rename(snapshot, `${snapshot}-aside`);
    const lost = run(["lib", "unlink", "my-lib"]);
    expect(lost.code).toBe(1);
    expect(lost.stdout).toContain("Reconnect");
    expect(lost.stdout).not.toMatch(/no library|Restore the library/);

    await fs.rename(`${snapshot}-aside`, snapshot);
    const kept = ok(["lib", "unlink", "my-lib"]).stdout;
    expect(kept).toContain("not connected");
    expect(kept).not.toContain("gone");
  });
});

describe("a library skill whose hub link is missing", () => {
  it("is repaired by add --link, which check then confirms", async () => {
    await makeSkill(lib, "coding");
    ok(["add", lib, "--link", "-a", "claude"]);
    await removeLink(hubSkill("coding"));
    expect(run(["check"]).code).toBe(1);

    const added = ok(["add", lib, "--link"]);
    expect(added.stdout).toContain("Restored the hub link");
    expect(await fs.readFile(path.join(userHome, ".claude", "skills", "coding", "SKILL.md"), "utf8")).toContain("coding");
    ok(["check"]);
  });

  it("is told apart from a deleted hub folder", async () => {
    await makeSkill(lib, "coding");
    ok(["add", lib, "--link", "-a", "claude"]);
    await removeLink(hubSkill("coding"));
    const out = run(["status"]).stdout;
    expect(out).toContain("the hub's link to the library is missing");
    expect(out).toContain(`skillsym add "${lib}" --link`);
    expect(out).not.toContain("folder was deleted");
  });

  it("leaves anything else at the hub path alone", async () => {
    await makeSkill(lib, "coding");
    ok(["add", lib, "--link"]);
    await removeLink(hubSkill("coding"));
    await fs.mkdir(hubSkill("coding"));
    await fs.writeFile(path.join(hubSkill("coding"), "mine.txt"), "keep");
    expect(ok(["add", lib, "--link"]).stdout).toContain("Already linked");
    expect(await fs.readFile(path.join(hubSkill("coding"), "mine.txt"), "utf8")).toBe("keep");
  });
});

describe("a hub skill whose folder is a link to a drive that is away", () => {
  for (const agent of ["claude", "antigravity"]) {
    it(`is not a ghost, and reads as not available (${agent})`, async () => {
      await addSkill("moved", agent);
      await rmHubSkill("moved");
      await fs.symlink(path.join(absentDrive(), "moved"), hubSkill("moved"), process.platform === "win32" ? "junction" : "dir");

      for (const args of [["check"], ["check", "moved"], ["check", "-a", agent], ["status"]]) {
        const out = ok(args).stdout;
        expect(out, args.join(" ")).toContain("NOT AVAILABLE (1)");
        expect(out).toContain("reconnect");
        expect(out).not.toContain("skillsym clean");
        expect(out).not.toContain("GHOST");
      }
      const report = json(["check"]);
      expect(report).toMatchObject({ clean: true, ghosts: [] });
      expect(report.entries).toMatchObject([{ skill: "moved", unreachable: true }]);
    });
  }
});

describe("a hub skill no agent uses, whose folder is a link to a drive that is away", () => {
  beforeEach(async () => {
    await addSkill("moved");
    await addSkill("alive", "claude");
    await rmHubSkill("moved");
    await fs.symlink(path.join(absentDrive(), "moved"), hubSkill("moved"), process.platform === "win32" ? "junction" : "dir");
  });

  it("is listed as not available, and check passes", async () => {
    for (const args of [["status"], ["check"], ["check", "moved"], ["check", "--only", "dangling"]]) {
      const out = ok(args).stdout;
      expect(out, args.join(" ")).toContain("NOT AVAILABLE (1)");
      expect(out).toContain(`moved -> (unassigned)  (${hubSkill("moved")})`);
      expect(out).toContain("1 not available");
      expect(out).not.toMatch(/GHOST|skillsym clean|Nothing matches|Drift/);
    }
    expect(json(["check"])).toMatchObject({ clean: true, ghosts: [], unreachable: [{ name: "moved", agents: [] }] });
  });

  it("is narrowed by the filters", async () => {
    expect(json(["check", "alive"]).unreachable).toEqual([]);
    expect(json(["check", "-a", "claude"]).unreachable).toEqual([]);
    expect(json(["check", "--only", "replaced"]).unreachable).toEqual([]);
    expect(ok(["check", "alive"]).stdout).not.toContain("NOT AVAILABLE");
  });
});

it("status does not crash on an unassigned hub skill that cannot be read", async () => {
  ok(["add", await makeSkill(path.join(root, "src"), "odd")]);
  await rmHubSkill("odd");
  // A link to itself fails with an error other than "not found", as a share that is offline does.
  await fs.symlink(hubSkill("odd"), hubSkill("odd"), process.platform === "win32" ? "junction" : "dir");
  expect(ok(["status"]).stdout).toContain("No skills assigned yet");
  ok(["check"]);
});
