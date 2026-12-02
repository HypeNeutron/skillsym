import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGit } from "@skillsym/core";
import { makeTempDir, removeDir } from "../../core/test/helpers.js";
// The built CLI module, driven in-process so stdout and stderr can be told apart.
import { main, type Io } from "../dist/main.js";

let root: string;
let repoUrl: string;
let stdout: string[];
let stderr: string[];

beforeEach(async () => {
  root = await makeTempDir("skillsym-cli-progress-");
  const repo = path.join(root, "upstream");
  await fs.mkdir(path.join(repo, "skills", "alpha"), { recursive: true });
  await fs.writeFile(path.join(repo, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: x\n---\nv1\n");
  await runGit(["init", "-b", "main"], repo);
  await runGit(["config", "user.email", "t@example.com"], repo);
  await runGit(["config", "user.name", "t"], repo);
  await runGit(["add", "-A"], repo);
  await runGit(["commit", "-m", "init"], repo);
  repoUrl = pathToFileURL(repo).toString();
});

afterEach(async () => {
  await removeDir(root);
});

function io(interactive: boolean): Io {
  stdout = [];
  stderr = [];
  const userHome = path.join(root, "user");
  return {
    stdout: (t) => stdout.push(t),
    stderr: (t) => stderr.push(t),
    env: { SKILLSYM_HOME: path.join(root, "hub"), HOME: userHome, USERPROFILE: userHome },
    interactive,
    ask: async () => "",
  };
}

describe("progress output", () => {
  it("add <repo> and update show fetching on stderr at a terminal", async () => {
    expect(await main(["add", repoUrl], io(true))).toBe(0);
    expect(stderr.some((l) => /^ {2}fetching .+ …$/.test(l))).toBe(true);
    expect(stderr.some((l) => /^ {2}fetched .+ \(\d+\.\ds\)$/.test(l))).toBe(true);

    expect(await main(["update"], io(true))).toBe(0);
    expect(stderr[0]).toBe("Checking 1 skill…");
    expect(stderr.filter((l) => l.includes("fetching")).length).toBe(1);
  });

  it("prints nothing extra when piped or with --json, and stdout is the same either way", async () => {
    await main(["add", repoUrl], io(false));
    expect(stderr).toEqual([]);

    await main(["update"], io(false));
    const piped = stdout.join("\n");
    expect(stderr).toEqual([]);

    await main(["update"], io(true));
    expect(stdout.join("\n")).toBe(piped);

    await main(["update", "--json"], io(true));
    expect(stderr).toEqual([]);
    expect(() => JSON.parse(stdout.join(""))).not.toThrow();
  });
});
