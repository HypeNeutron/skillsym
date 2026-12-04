import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeSkill, makeTempDir, removeDir } from "../../core/test/helpers.js";
import { main, openerCommand, parseEditorCommand, launchEditor, type Io } from "../dist/main.js";

const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));

let root: string;
let home: string;
let userHome: string;

beforeEach(async () => {
  root = await makeTempDir("skillsym-open-");
  home = path.join(root, "hub");
  userHome = path.join(root, "user");
  await fs.mkdir(userHome, { recursive: true });
  const src = path.join(root, "src");
  expect(run(["add", await makeSkill(src, "web-tools"), "-a", "claude,cursor"]).code).toBe(0);
  expect(run(["add", await makeSkill(src, "ag-skill"), "-a", "antigravity"]).code).toBe(0);
});

afterEach(async () => {
  await removeDir(root);
});

const env = () => ({ ...process.env, SKILLSYM_HOME: home, HOME: userHome, USERPROFILE: userHome });

function run(args: string[]) {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: env() });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

const claudeDir = () => path.join(userHome, ".claude", "skills");
const agDir = () => path.join(userHome, ".gemini", "config");

describe("open: hub and agent folders", () => {
  it("open prints the hub skills folder", () => {
    const r = run(["open"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(path.join(home, "skills"));
    expect(JSON.parse(run(["open", "--json"]).stdout)).toEqual({ path: path.join(home, "skills") });
  });

  it("open <skill> still prints the skill's hub folder", () => {
    expect(run(["open", "web-tools"]).stdout).toBe(path.join(home, "skills", "web-tools"));
  });

  it("open -a claude prints the agent's skills folder", () => {
    const r = run(["open", "-a", "claude"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(claudeDir());
    expect(JSON.parse(run(["open", "-a", "claude", "--json"]).stdout)).toEqual({ agent: "claude", path: claudeDir() });
  });

  it("open <skill> -a claude prints the entry to select", () => {
    const r = run(["open", "web-tools", "-a", "claude"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(path.join(claudeDir(), "web-tools"));
    expect(JSON.parse(run(["open", "web-tools", "-a", "claude", "--json"]).stdout)).toEqual({
      skill: "web-tools",
      agent: "claude",
      path: path.join(claudeDir(), "web-tools"),
    });
  });

  it("open -a agy prints the skills.json folder and file", () => {
    const r = run(["open", "-a", "agy"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(agDir());
    expect(r.stdout).toContain(path.join(agDir(), "skills.json"));
    const j = JSON.parse(run(["open", "-a", "agy", "--json"]).stdout);
    expect(j).toEqual({ agent: "antigravity", path: agDir(), file: path.join(agDir(), "skills.json") });
  });

  it("open -a with several agents or * is a usage error (exit 2)", () => {
    for (const a of ["claude,codex", "*"]) {
      const r = run(["open", "-a", a]);
      expect(r.code, a).toBe(2);
      expect(r.stderr).toContain("one agent");
    }
  });

  it("open <skill> -a <agent> that only reads it through another agent names that folder", () => {
    const r = run(["open", "web-tools", "-a", "cursor"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("not linked into cursor");
    expect(r.stderr).toContain(claudeDir());
  });

  it("open <skill> -a <agent> for a skill not assigned there says so", () => {
    const r = run(["open", "ag-skill", "-a", "claude"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("not linked into claude");
  });

  it("never launches an editor or file manager without a terminal or with --json", async () => {
    const marker = path.join(root, "opened.txt");
    const script = path.join(root, "editor.cjs");
    await fs.writeFile(script, `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`);
    const io = (interactive: boolean): Io => ({
      stdout: () => {},
      stderr: () => {},
      env: { SKILLSYM_HOME: home, HOME: userHome, USERPROFILE: userHome, VISUAL: `"${process.execPath}" "${script}"` },
      interactive,
    });
    for (const args of [["open"], ["open", "-a", "claude"], ["open", "web-tools", "-a", "claude"], ["config", "open"]]) {
      expect(await main(args, io(false)), args.join(" ")).toBe(0);
      expect(await main([...args, "--json"], io(true)), args.join(" ")).toBe(0);
    }
    await new Promise((r) => setTimeout(r, 1500));
    await expect(fs.stat(marker)).rejects.toThrow();
  });
});

describe("config open", () => {
  it("prints the config path without a terminal, and --json gives { path }", () => {
    const file = path.join(home, "config.json");
    expect(run(["config", "open"]).stdout).toBe(file);
    expect(JSON.parse(run(["config", "open", "--json"]).stdout)).toEqual({ path: file });
  });

  it("creates the starter file if it is missing, without touching an existing one", async () => {
    const file = path.join(home, "config.json");
    await fs.rm(file);
    expect(run(["config", "open"]).code).toBe(0);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({ agents: [] });
    await fs.writeFile(file, '{"version":1,"agents":[],"x":1}\n');
    run(["config", "open"]);
    expect(await fs.readFile(file, "utf8")).toContain('"x":1');
  });

  it("config output mentions config open", () => {
    expect(run(["config"]).stdout).toContain("config open");
  });
});

describe("hint footer", () => {
  const hint = "Open a folder: skillsym open [<skill>] [-a <agent>]";
  it("ends list and status text output, not --json", () => {
    for (const cmd of ["list", "status"]) {
      expect(run([cmd]).stdout.trimEnd().endsWith(hint), cmd).toBe(true);
      expect(run([cmd, "--json"]).stdout).not.toContain("Open a folder");
    }
  });
});

describe("openerCommand: no shell, path stays one argument", () => {
  const tricky = "C:\\Users\\a b\\hub & calc ^ | x\\config.json";
  it("windows uses explorer with plain arguments, never cmd", () => {
    expect(openerCommand("win32", "file", tricky)).toEqual({ cmd: "explorer.exe", args: [tricky] });
    expect(openerCommand("win32", "folder", tricky)).toEqual({ cmd: "explorer.exe", args: [tricky] });
    expect(openerCommand("win32", "select", tricky)).toEqual({ cmd: "explorer.exe", args: [`/select,${tricky}`] });
  });
  it("macOS and Linux keep the path as one argument", () => {
    expect(openerCommand("darwin", "file", "/a b/&c")).toEqual({ cmd: "open", args: ["/a b/&c"] });
    expect(openerCommand("darwin", "select", "/a b/&c")).toEqual({ cmd: "open", args: ["-R", "/a b/&c"] });
    expect(openerCommand("linux", "select", "/a b/&c/x")).toEqual({ cmd: "xdg-open", args: ["/a b/&c"] });
    expect(openerCommand("linux", "file", "/a b/&c")).toEqual({ cmd: "xdg-open", args: ["/a b/&c"] });
  });
});

describe("open <skill> -a <agent> names where the skill is linked", () => {
  it("lists the agents it is linked into", () => {
    const r = run(["open", "ag-skill", "-a", "claude"]);
    expect(r.stderr).toContain("it is linked into antigravity");
    expect(r.stderr).toContain("skillsym open ag-skill -a antigravity");
  });
  it("says so when it is assigned to no agent", async () => {
    expect(run(["add", await makeSkill(path.join(root, "src"), "loose")]).code).toBe(0);
    expect(run(["open", "loose", "-a", "claude"]).stderr).toContain("assigned to no agent");
  });
});

describe("editor launch: no shell", () => {
  it("parseEditorCommand splits words and keeps quoted ones whole", () => {
    expect(parseEditorCommand("vim")).toEqual(["vim"]);
    expect(parseEditorCommand("code --wait")).toEqual(["code", "--wait"]);
    expect(parseEditorCommand('"C:\\Program Files\\x\\ed.exe" -w')).toEqual(["C:\\Program Files\\x\\ed.exe", "-w"]);
    expect(parseEditorCommand("  a   'b c'  ")).toEqual(["a", "b c"]);
    expect(parseEditorCommand("   ")).toEqual([]);
  });

  const nasty = ["/tmp/$(touch pwned) `id` %PATH% & a b/x", 'C:\\a b\\%PATH% & "q"'];
  for (const target of nasty) {
    it(`keeps ${target} as one literal argument with shell off`, () => {
      const calls: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = [];
      const ok = launchEditor("code --wait", target, "linux", (cmd, args, opts) => void calls.push({ cmd, args, opts }));
      expect(ok).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.cmd).toBe("code");
      expect(calls[0]!.args).toEqual(["--wait", target]);
      expect(calls[0]!.opts.shell).toBeFalsy();
    });
  }

  it("a .cmd or .bat editor on Windows is not spawned; the caller falls back to explorer", () => {
    for (const ed of ["code.cmd", '"C:\\Program Files\\Microsoft VS Code\\bin\\code.CMD" -w', "ed.bat"]) {
      const calls: unknown[] = [];
      expect(launchEditor(ed, "C:\\x", "win32", () => void calls.push(1)), ed).toBe(false);
      expect(calls).toHaveLength(0);
    }
    expect(openerCommand("win32", "folder", "C:\\x")).toEqual({ cmd: "explorer.exe", args: ["C:\\x"] });
  });

  it("an empty editor value launches nothing", () => {
    expect(launchEditor("", "/x", "linux", () => { throw new Error("no"); })).toBe(false);
  });

  it("does not set windowsHide on Linux and keeps shell off", () => {
    const calls: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = [];
    expect(launchEditor("code --wait", "/tmp/x", "linux", (cmd, args, opts) => void calls.push({ cmd, args, opts }))).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.opts.shell).toBe(false);
    expect(calls[0]!.opts.windowsHide).toBeUndefined();
    expect(calls[0]!.opts).toEqual({ detached: true, stdio: "ignore", shell: false });
  });
});

describe("Windows editor is resolved on PATH before launching", () => {
  const files = new Set([path.win32.join("C:/bin", "code.cmd"), path.win32.join("C:/bin", "code"), path.win32.join("C:/bin", "notepad.exe")]);
  const lookup = { env: { PATH: "C:/nope;C:/bin", PATHEXT: ".COM;.EXE;.BAT;.CMD" }, exists: (p: string) => [...files].some((f) => f.toLowerCase() === p.toLowerCase()) };
  const start = (calls: { cmd: string; args: string[]; shell: unknown }[]) => (cmd: string, args: string[], opts: { shell: false }) => void calls.push({ cmd, args, shell: opts.shell });

  it("EDITOR=code resolves to code.cmd: not spawned, so the caller falls back to explorer", () => {
    const calls: { cmd: string; args: string[]; shell: unknown }[] = [];
    expect(launchEditor("code --wait", "C:/x", "win32", start(calls), lookup)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("EDITOR=notepad spawns the resolved full path with the target last and no shell", () => {
    const calls: { cmd: string; args: string[]; shell: unknown }[] = [];
    expect(launchEditor("notepad -x", "C:/a b/&c", "win32", start(calls), lookup)).toBe(true);
    expect(calls).toEqual([{ cmd: path.win32.join("C:/bin", "notepad.EXE"), args: ["-x", "C:/a b/&c"], shell: false }]);
  });

  it("EDITOR=notepad does not set windowsHide so GUI editors open visibly on Windows", () => {
    const calls: Record<string, unknown>[] = [];
    const ok = launchEditor("notepad -x", "C:/a b/&c", "win32", (_cmd, _args, opts) => void calls.push(opts as unknown as Record<string, unknown>), lookup);
    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.shell).toBe(false);
    expect(calls[0]!.windowsHide).toBeUndefined();
    expect(calls[0]).toEqual({ detached: true, stdio: "ignore", shell: false });
  });

  it("an editor that is not on PATH launches nothing", () => {
    const calls: { cmd: string; args: string[]; shell: unknown }[] = [];
    expect(launchEditor("ghost-editor", "C:/x", "win32", start(calls), lookup)).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("openerSpawnOptions: visible window with no shell", () => {
  it("does not set windowsHide and keeps shell off, detached, and stdio ignored", async () => {
    const mod = (await import("../dist/main.js")) as Record<string, unknown>;
    expect(typeof mod.openerSpawnOptions).toBe("function");
    const opts = (mod.openerSpawnOptions as () => Record<string, unknown>)();
    expect(opts.windowsHide).toBeUndefined();
    expect(opts).toEqual({ detached: true, stdio: "ignore", shell: false });
  });
});
