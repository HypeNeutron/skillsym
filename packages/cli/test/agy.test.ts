import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main, type Io } from "../dist/main.js";
import { makeSkill, makeTempDir, removeDir } from "../../core/test/helpers.js";

const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));
let root: string;
let home: string;
let userHome: string;

beforeEach(async () => {
  root = await makeTempDir("skillsym-agy-");
  home = path.join(root, "hub");
  userHome = path.join(root, "user");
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

describe("-a agy", () => {
  it("assign writes the canonical id; status, list and remove accept the alias", async () => {
    expect(run(["add", await makeSkill(path.join(root, "src"), "x")]).code).toBe(0);
    expect(run(["assign", "x", "-a", "agy"]).code).toBe(0);
    const manifest = JSON.parse(await fs.readFile(path.join(home, "manifest.json"), "utf8"));
    expect(manifest.skills.x.agents).toEqual(["antigravity"]);
    expect(run(["check", "-a", "agy", "--json"]).stdout).toContain("antigravity");
    const list = JSON.parse(run(["list", "-a", "agy", "--json"]).stdout);
    expect(list.skills.map((s: { name: string }) => s.name)).toEqual(["x"]);
    expect(run(["remove", "x", "-a", "agy", "--yes"]).code).toBe(0);
    const after = JSON.parse(await fs.readFile(path.join(home, "manifest.json"), "utf8"));
    expect(after.skills.x.agents).toEqual([]);
  });

  it("an unknown agent says how agy maps", () => {
    const r = run(["assign", "x", "-a", "nope"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("agy = antigravity");
  });

  it("sync -a agy -y repairs a skill assigned to antigravity but never delivered, keeping the canonical id", async () => {
    expect(run(["add", await makeSkill(path.join(root, "src"), "x")]).code).toBe(0);
    const mp = path.join(home, "manifest.json");
    const edited = JSON.parse(await fs.readFile(mp, "utf8"));
    edited.skills.x.agents = ["antigravity"];
    await fs.writeFile(mp, JSON.stringify(edited));
    const gen = path.join(home, "antigravity-skills.json");
    expect(JSON.parse(run(["check", "--json"]).stdout).entries.find((e: { skill: string }) => e.skill === "x").status).toBe("missing");
    expect(run(["sync", "-a", "agy", "-y"]).code).toBe(0);
    expect(await fs.readFile(gen, "utf8")).toContain('"x"');
    expect(JSON.parse(await fs.readFile(mp, "utf8")).skills.x.agents).toEqual(["antigravity"]);
    expect(run(["check"]).code).toBe(0);
  });

  it("watch -a agy registers a new hub skill with the canonical id", async () => {
    await makeSkill(path.join(home, "skills"), "fresh");
    const out: string[] = [];
    const io: Io = {
      stdout: (t) => out.push(t),
      stderr: (t) => out.push(t),
      env: { SKILLSYM_HOME: home, HOME: userHome, USERPROFILE: userHome },
      interactive: false,
    };
    const listeners = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const before = listeners();
    const done = main(["watch", "-a", "agy"], io);
    for (let i = 0; i < 100 && !out.some((l) => l.includes("fixed") && l.includes("fresh -> antigravity")); i++) await new Promise((r) => setTimeout(r, 100));
    process.emit("SIGINT");
    expect(await done).toBe(0);
    // Stopping on one signal must not leave the other listener behind (it would end a later in-process watch).
    expect(listeners()).toEqual(before);
    expect(out.find((l) => l.includes("fixed"))).toMatch(/^\d\d:\d\d:\d\d  fixed {6}fresh -> antigravity: new skill registered and linked$/);
    const manifest = JSON.parse(await fs.readFile(path.join(home, "manifest.json"), "utf8"));
    expect(manifest.skills.fresh.agents).toEqual(["antigravity"]);
  });
});
