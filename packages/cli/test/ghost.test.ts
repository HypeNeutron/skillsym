import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeSkill, makeTempDir, removeDir } from "../../core/test/helpers.js";
import { main, type Io } from "../dist/main.js";

const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));

let root: string;
let home: string;
let userHome: string;

beforeEach(async () => {
  root = await makeTempDir("skillsym-gst-");
  home = path.join(root, "hub");
  userHome = path.join(root, "user");
  await fs.mkdir(userHome, { recursive: true });
  expect(run(["add", await makeSkill(path.join(root, "src"), "ghost"), "-a", "antigravity"]).code).toBe(0);
  expect(run(["add", await makeSkill(path.join(root, "src"), "alive"), "-a", "antigravity"]).code).toBe(0);
  await fs.rm(path.join(home, "skills", "ghost"), { recursive: true, force: true });
});

afterEach(async () => {
  await removeDir(root);
});

const env = () => ({ ...process.env, SKILLSYM_HOME: home, HOME: userHome, USERPROFILE: userHome });

function run(args: string[]) {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: env() });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

describe("ghost skills in the CLI", () => {
  it("check exits 1 for a ghost assigned to antigravity", () => {
    const r = run(["check", "--json"]);
    expect(r.code).toBe(1);
    const entry = JSON.parse(r.stdout).entries.find((e: { skill: string }) => e.skill === "ghost");
    expect(entry.status).toBe("dangling");
  });

  it("status tells to restore or remove a ghost, not that sync will re-link it", () => {
    const out = run(["status"]).stdout;
    expect(out).toContain("hub folder was deleted");
    expect(out).toContain("skillsym remove <skill>");
    expect(out).not.toContain("will re-link it");
  });

  it("list marks (missing) in text and missing: true in --json; present skills unchanged", () => {
    const text = run(["list"]).stdout.split("\n");
    expect(text.find((l) => l.startsWith("ghost"))).toContain("(missing)");
    expect(text.find((l) => l.startsWith("alive"))).not.toContain("(missing)");
    const json = JSON.parse(run(["list", "--json"]).stdout).skills;
    expect(json.find((s: { name: string }) => s.name === "ghost").missing).toBe(true);
    expect(json.find((s: { name: string }) => s.name === "alive")).not.toHaveProperty("missing");
  });

  it("open exits 2 with the restore-or-remove message", () => {
    const r = run(["open", "ghost"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(
      `skill "ghost" is registered but its folder ${path.join(home, "skills", "ghost")} is missing. Restore it, or run: skillsym remove ghost`,
    );
  });

  it("open never launches the editor or file manager for a ghost", async () => {
    const marker = path.join(root, "opened.txt");
    const script = path.join(root, "editor.cjs");
    await fs.writeFile(script, `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`);
    const out: string[] = [];
    const io: Io = {
      stdout: (t) => out.push(t),
      stderr: (t) => out.push(t),
      env: { SKILLSYM_HOME: home, HOME: userHome, USERPROFILE: userHome, VISUAL: `"${process.execPath}" "${script}"` },
      interactive: true,
    };
    expect(await main(["open", "ghost"], io)).toBe(2);
    await new Promise((r) => setTimeout(r, 1500));
    await expect(fs.stat(marker)).rejects.toThrow();
  });

  it("remove exits 0, cleans manifest and antigravity-skills.json, writes no backup", async () => {
    const r = run(["remove", "ghost", "--yes"]);
    expect(r.code).toBe(0);
    const manifest = JSON.parse(await fs.readFile(path.join(home, "manifest.json"), "utf8"));
    expect(Object.keys(manifest.skills)).toEqual(["alive"]);
    const gen = await fs.readFile(path.join(home, "antigravity-skills.json"), "utf8");
    expect(gen).not.toContain("ghost");
    expect(gen).toContain("alive");
    expect(await fs.readdir(path.join(home, "backups"))).toEqual([]);
  });
});
