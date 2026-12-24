import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDirLink } from "../../core/src/links.js";
import { makeSkill, makeTempDir, removeDir } from "../../core/test/helpers.js";
import { main, PromptCancelled, type Io } from "../dist/main.js";

const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const CTRL_C = "<ctrl-c>";

let root: string;
let home: string;
let user: string;
let out: string[];
let questions: string[];

beforeEach(async () => {
  root = await makeTempDir("skillsym-cln-");
  home = path.join(root, "hub");
  user = path.join(root, "user");
  await fs.mkdir(user);
});

afterEach(async () => {
  await removeDir(root);
});

function io(answers: string[] = [], interactive = true, during?: (question: string) => Promise<void>): Io {
  out = [];
  questions = [];
  return {
    stdout: (t) => out.push(t),
    stderr: (t) => out.push(t),
    env: { SKILLSYM_HOME: home, HOME: user, USERPROFILE: user },
    interactive,
    ask: async (question) => {
      questions.push(question);
      await during?.(question);
      const answer = answers.shift() ?? "";
      if (answer === CTRL_C) throw new PromptCancelled();
      return answer;
    },
  };
}
const text = () => out.join("\n");

const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { ...process.env, SKILLSYM_HOME: home, HOME: user, USERPROFILE: user } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};

/** Every file, folder and link under the hub and the home folder, with contents. */
async function tree(): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string) => {
    for (const name of (await fs.readdir(dir).catch(() => [])).sort()) {
      const p = path.join(dir, name);
      const stat = await fs.lstat(p);
      if (stat.isSymbolicLink()) found.push(`${p} -> ${await fs.readlink(p)}`);
      else if (stat.isDirectory()) {
        found.push(`${p}/`);
        await walk(p);
      } else found.push(`${p} = ${await fs.readFile(p, "utf8")}`);
    }
  };
  await walk(home);
  await walk(user);
  return found;
}

const theirs = () => path.join(user, ".claude", "skills", "theirs");

/** One ghost skill, one ghost library with a kept and a lost skill, one healthy skill. */
async function leftovers() {
  await main(["add", await makeSkill(path.join(root, "src"), "ghost"), "-a", "claude"], io());
  await main(["add", await makeSkill(path.join(root, "src"), "alive"), "-a", "claude"], io());
  const lib = path.join(root, "my-skills");
  await makeSkill(lib, "kept");
  await makeSkill(lib, "lost");
  await main(["add", lib, "--link", "-a", "claude"], io());
  await removeDir(path.join(home, "library-snapshots", "lost"));
  await removeDir(lib);
  await fs.rm(path.join(home, "skills", "ghost"), { recursive: true });
  return lib;
}

async function foreign() {
  await fs.mkdir(path.dirname(theirs()), { recursive: true });
  await createDirLink(path.join(root, "nowhere"), theirs());
}

describe("clean changes nothing without a yes", () => {
  beforeEach(async () => {
    await leftovers();
    await foreign();
  });

  it.each([
    ["--dry-run", ["clean", "--dry-run"], [], 0, 0],
    ["no", ["clean"], ["n"], 1, 1],
    ["Enter", ["clean"], [""], 1, 1],
    ["Ctrl+C at the first question", ["clean"], [CTRL_C], 1, 1],
    ["Ctrl+C at the second question", ["clean"], ["y", CTRL_C], 1, 2],
  ] as const)("%s", async (_, args, answers, code, asked) => {
    const before = await tree();
    expect(await main([...args], io([...answers]))).toBe(code);
    expect(questions).toHaveLength(asked);
    expect(await tree()).toEqual(before);
  });

  it.each([
    ["no terminal", ["clean"], false],
    ["--json", ["clean", "--json"], true],
  ] as const)("%s without -y or --dry-run is a usage error", async (_, args, interactive) => {
    const before = await tree();
    expect(await main([...args], io(["y", "y"], interactive))).toBe(2);
    expect(questions).toEqual([]);
    expect(await tree()).toEqual(before);
  });

  it("exits 2 and changes nothing when the backup cannot be written", async () => {
    await removeDir(path.join(home, "backups"));
    await fs.writeFile(path.join(home, "backups"), "in the way");
    const before = await tree();
    expect(await main(["clean"], io(["y", "y"]))).toBe(2);
    expect(await tree()).toEqual(before);
  });

  it("takes no names", async () => {
    expect(await main(["clean", "ghost", "-y"], io())).toBe(2);
    expect(await main(["clean", "-a", "claude", "-y"], io())).toBe(2);
  });
});

describe("clean with only links other tools made", () => {
  beforeEach(foreign);

  it.each([
    ["no", ["clean"], ["n"], 0],
    ["Enter", ["clean"], [""], 0],
    ["Ctrl+C", ["clean"], [CTRL_C], 1],
    ["-y", ["clean", "-y"], [], 0],
  ] as const)("changes nothing on %s", async (_, args, answers, code) => {
    const before = await tree();
    expect(await main([...args], io([...answers]))).toBe(code);
    expect(await tree()).toEqual(before);
    await expect(fs.stat(path.join(home, "backups"))).rejects.toThrow();
  });
});

describe("clean keeps a path with spaces on one line", () => {
  it("in the list, the question and the last line", async () => {
    root = path.join(root, "John Doe and a long folder name", "with more words in it");
    home = path.join(root, "the hub");
    user = path.join(root, "user");
    await fs.mkdir(user, { recursive: true });
    const lib = await leftovers();
    expect(await main(["clean"], io(["y"]))).toBe(0);
    expect(text()).toContain(lib);
    expect(questions[0]).toContain(path.join(home, "backups"));
    expect(out.at(-1)).toContain(path.join(home, "backups"));
    expect(questions[0]).toContain("Clean these 2?");
  });

  it("asks about one item in the singular", async () => {
    await main(["add", await makeSkill(path.join(root, "src"), "one")], io());
    await removeDir(path.join(home, "skills", "one"));
    await fs.mkdir(path.join(home, "skills"), { recursive: true });
    expect(await main(["clean"], io(["n"]))).toBe(1);
    expect(questions[0]).toContain("Clean this one?");
  });
});

describe("clean refuses when every stored skill is a ghost", () => {
  it.each([[["-y"]], [["--dry-run"]], [[]]])("with %s", async (flags) => {
    await main(["add", await makeSkill(path.join(root, "src"), "one")], io());
    await main(["add", await makeSkill(path.join(root, "src"), "two")], io());
    await removeDir(path.join(home, "skills"));
    const before = await tree();
    expect(await main(["clean", ...flags], io(["y"]))).toBe(2);
    expect(questions).toEqual([]);
    expect(text()).toContain("skillsym remove");
    expect(await tree()).toEqual(before);
    expect(await main(["clean", "--dry-run", "--json"], io())).toBe(2);
    expect(JSON.parse(out[0]!).error.code).toBe("HUB_LOOKS_EMPTY");
  });
});

describe("clean", () => {
  it("warns about an open merge, and a refused run does not create the skills folder", async () => {
    await main(["add", await makeSkill(path.join(root, "src"), "one")], io());
    await removeDir(path.join(home, "skills"));
    await fs.writeFile(path.join(home, "import-pending.json"), JSON.stringify({ skill: "one", mergeDir: "somewhere" }));
    expect(await main(["clean", "-y"], io())).toBe(2);
    expect(text()).toContain('a merge of "one" is still open');
    await expect(fs.stat(path.join(home, "skills"))).rejects.toThrow();
  });

  it("lists with reasons, asks both questions, cleans, and then has nothing to do", async () => {
    const lib = await leftovers();
    await foreign();

    expect(await main(["clean"], io(["y", "y"]))).toBe(0);
    const shown = text();
    expect(shown).toContain("Leftovers found:");
    expect(shown).toMatch(/skill {4}ghost +its folder in the hub is gone; used by claude/);
    expect(shown.replace(/\s+/g, " ")).toContain(`folder not found: ${lib}`);
    expect(shown).toContain("1 skill stays as a real copy: kept");
    expect(shown).toMatch(/1 skill has no copy and will be removed: lost/);
    expect(shown).toContain("1 broken link was not made by skillsym:");
    expect(questions[0]).toContain("Clean these 2?");
    expect(questions[0]!.replace(/\s+/g, " ")).toContain(path.join(home, "backups"));
    expect(questions[1]).toContain("Delete this link?");

    await expect(fs.lstat(theirs())).rejects.toThrow();
    expect(await fs.readFile(path.join(user, ".claude", "skills", "kept", "SKILL.md"), "utf8")).toContain("name: kept");
    const after = await tree();
    expect(await main(["clean"], io())).toBe(0);
    expect(text()).toBe("Nothing to clean.");
    expect(await tree()).toEqual(after);
    expect(await main(["check"], io())).toBe(0);
  });

  it("leaves the foreign link on no, and with -y, with exit code 0", async () => {
    await leftovers();
    await foreign();
    expect(await main(["clean"], io(["y", "n"]))).toBe(0);
    expect((await fs.lstat(theirs())).isSymbolicLink()).toBe(true);
    expect(await main(["clean", "-y"], io())).toBe(0);
    expect(text()).toContain("1 broken link was not made by skillsym:");
    expect(questions).toEqual([]);
    expect((await fs.lstat(theirs())).isSymbolicLink()).toBe(true);
  });

  it("asks only the second question when there are only foreign links", async () => {
    await foreign();
    expect(await main(["clean"], io(["y"]))).toBe(0);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain("Delete this link?");
    await expect(fs.lstat(theirs())).rejects.toThrow();
  });

  it("exits 1 when an item changed after the list was shown", async () => {
    await leftovers();
    const back = () => makeSkill(path.join(home, "skills"), "ghost").then(() => {});
    expect(await main(["clean"], io(["y"], true, back))).toBe(1);
    expect(text()).toContain("changed after the list was shown");
    expect(await fs.readFile(path.join(home, "skills", "ghost", "SKILL.md"), "utf8")).toContain("name: ghost");
  });

  it("exits 2 when an item fails, and still cleans the others", async () => {
    await leftovers();
    const block = async () => {
      await fs.rm(path.join(home, "skills", "kept"), { recursive: false }).catch(() => fs.rmdir(path.join(home, "skills", "kept")));
      await makeSkill(path.join(home, "skills"), "kept", { "mine.md": "new\n" });
    };
    expect(await main(["clean"], io(["y"], true, block))).toBe(2);
    expect(text()).toContain("already holds something else");
    expect(text()).toMatch(/Cleaned:\n {2}skill {4}ghost/);
  });

  it("speaks JSON", async () => {
    await leftovers();
    await foreign();
    const dry = run("clean", "--dry-run", "--json");
    expect(dry.code).toBe(0);
    expect(Object.keys(JSON.parse(dry.stdout))).toEqual(["dryRun", "items", "unreachable"]);

    const real = run("clean", "-y", "--json");
    expect(real.code).toBe(0);
    const report = JSON.parse(real.stdout);
    expect(report.backup).toContain(path.join(home, "backups"));
    expect(report.results.map((r: { outcome: string; item: { kind: string } }) => [r.item.kind, r.outcome])).toEqual([
      ["skill", "cleaned"],
      ["library", "cleaned"],
      ["foreign-link", "left"],
    ]);
  });

  it("says Nothing to clean and creates no hub", async () => {
    const r = run("clean", "-dr");
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("Nothing to clean.");
    await expect(fs.stat(home)).rejects.toThrow();
  });
});
