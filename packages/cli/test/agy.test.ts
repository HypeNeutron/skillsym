import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
});
