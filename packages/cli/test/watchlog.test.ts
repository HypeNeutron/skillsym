import { spawnSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addSkill, assignSkills, builtinAgents, openHub, readWatchStatus, removeSkills, writeWatchState, type Hub, type WatchState } from "@skillsym/core";
import { makeSkill, makeTempDir, removeDir } from "../../core/test/helpers.js";
import { main, type Io } from "../dist/main.js";

let root: string;
let hub: Hub;
let out: string[];

beforeEach(async () => {
  root = await makeTempDir("skillsym-watchlog-");
  await fs.mkdir(path.join(root, "user"), { recursive: true });
  hub = await openHub(path.join(root, "hub"));
  out = [];
});
afterEach(async () => {
  await removeDir(root);
});

const io = (interactive?: boolean): Io => ({
  stdout: (l) => void out.push(l),
  stderr: () => {},
  env: { SKILLSYM_HOME: hub.home, HOME: path.join(root, "user"), USERPROFILE: path.join(root, "user") },
  ...(interactive === undefined ? {} : { interactive }),
});

type Fn = (...a: unknown[]) => void;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end && !(await check())) await wait(25);
  expect(await check()).toBe(true);
}

/** Run `skillsym watch <args>` in this process until `during` is done, then stop it with SIGINT. */
async function watchWhile(args: string[], during: () => Promise<void>, interactive?: boolean): Promise<void> {
  // Record the SIGINT handler THIS watch adds, so the stop is exact even if other code adds listeners.
  const added: Fn[] = [];
  const realOn = process.on; // the original function, restored as-is
  (process as unknown as { on: unknown }).on = (event: string | symbol, fn: Fn) => {
    if (event === "SIGINT") added.push(fn);
    return realOn.call(process, event as never, fn as never);
  };
  let done: Promise<number> | undefined;
  try {
    done = main(["watch", "--interval", "0", ...args], io(interactive));
    await until(() => added.length > 0 && out.some((l) => /watching \d+ folders?/.test(l)));
    (process as unknown as { on: unknown }).on = realOn;
    await during();
  } finally {
    // Whatever failed above, never leave the watch running: stop it with its own handler.
    (process as unknown as { on: unknown }).on = realOn;
    for (const stop of added) stop();
  }
  expect(process.on).toBe(realOn);
  expect(added).toHaveLength(1);
  expect(await done).toBe(0);
}

describe("watch log", () => {
  it("without a terminal, watch appends ISO-timestamped lines to <hub>/watch.log; the terminal lines are unchanged", async () => {
    await watchWhile([], async () => {});
    const log = await fs.readFile(path.join(hub.home, "watch.log"), "utf8");
    expect(log.trimEnd().split("\n")[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z {2}watching {2}\d+ folders? \(hub/);
    expect(out.find((l) => l.includes("watching"))).toMatch(/^\d\d:\d\d:\d\d {2}watching \d+ folders?/);
  }, 40_000);

  it("--log - turns the log off", async () => {
    await watchWhile(["--log", "-"], async () => {});
    expect(existsSync(path.join(hub.home, "watch.log"))).toBe(false);
  }, 40_000);

  it("--log <file> chooses the file, with or without a terminal; a terminal alone logs nothing", async () => {
    const file = path.join(root, "mine", "w.log");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await watchWhile(["--log", file], async () => {}, true);
    expect(await fs.readFile(file, "utf8")).toContain("  watching  ");
    expect(existsSync(path.join(hub.home, "watch.log"))).toBe(false);
    out = [];
    await watchWhile([], async () => {}, true);
    expect(existsSync(path.join(hub.home, "watch.log"))).toBe(false);
  }, 60_000);

  it("a log past 1 MB is renamed to watch.log.1 (one old file kept) and a new one starts", async () => {
    const log = path.join(hub.home, "watch.log");
    await fs.writeFile(log, "x".repeat(1_100_000));
    await fs.writeFile(`${log}.1`, "older");
    await watchWhile([], async () => {});
    expect((await fs.stat(`${log}.1`)).size).toBe(1_100_000);
    const fresh = await fs.readFile(log, "utf8");
    expect(fresh.length).toBeLessThan(10_000);
    expect(fresh).toContain("  watching  ");
  }, 40_000);
});

describe("watch.json", () => {
  it("exists while watch runs, holds pid, interval and log, and is gone after stop", async () => {
    const file = path.join(hub.home, "watch.json");
    await watchWhile([], async () => {
      await until(() => existsSync(file));
      const state = JSON.parse(await fs.readFile(file, "utf8"));
      expect(state).toMatchObject({ pid: process.pid, intervalSec: 0, log: path.join(hub.home, "watch.log"), open: [] });
      expect(Date.parse(state.startedAt)).not.toBeNaN();
      expect(Date.parse(state.lastCheckAt)).not.toBeNaN();
      expect((await fs.readdir(hub.home)).filter((f) => /^\.watch\.json\..*\.tmp$/.test(f))).toEqual([]);
    });
    expect(existsSync(file)).toBe(false);
  }, 40_000);

  it("lists an open problem with when it started, and drops it once it is resolved", async () => {
    // A registered skill whose hub folder was deleted is a ghost: it stays open until `remove`.
    const profiles = builtinAgents(path.join(root, "user"));
    await addSkill(hub, await makeSkill(path.join(root, "src"), "foo"));
    await assignSkills(hub, { skills: ["foo"], agents: ["claude"], profiles });
    await fs.rm(path.join(hub.skillsDir, "foo"), { recursive: true, force: true });
    const file = path.join(hub.home, "watch.json");
    const read = async () => JSON.parse(await fs.readFile(file, "utf8"));
    await watchWhile(["--interval", "1"], async () => {
      await until(async () => existsSync(file) && (await read()).open.length === 1);
      const open = (await read()).open[0];
      expect(open).toMatchObject({ skill: "foo", agent: "claude", kind: "hub-skill-missing" });
      expect(Date.parse(open.since)).not.toBeNaN();
      await removeSkills(hub, { skills: ["foo"], profiles });
      await until(async () => (await read()).open.length === 0);
    });
  }, 60_000);
});

describe("the status line", () => {
  const base = (over: Partial<WatchState> = {}): WatchState => ({
    pid: process.pid,
    startedAt: new Date(2026, 11, 2, 9, 12).toISOString(),
    lastCheckAt: new Date(Date.now() - 2 * 60_000).toISOString(),
    intervalSec: 600,
    log: path.join(hub.home, "watch.log"),
    open: [],
    ...over,
  });
  const problem = { skill: "a", agent: "claude", kind: "hub-skill-missing", message: "m", since: new Date().toISOString() };
  const statusOut = async (...args: string[]) => {
    out = [];
    const code = await main(["status", ...args], io());
    return { code, text: out.join("\n") };
  };

  it("a live pid: running since HH:MM, last check, needs-you count and the log path", async () => {
    await writeWatchState(hub, base({ open: [problem] }));
    const first = (await statusOut()).text.split("\n")[0]!;
    console.log(first);
    expect(first).toBe(`watch: running since 09:12 · last check 2 min ago · 1 needs you (see ${path.join(hub.home, "watch.log")})`);
  });

  it("leaves out the needs-you part when there is none, and the log when logging is off", async () => {
    await writeWatchState(hub, base({ log: null }));
    expect((await statusOut()).text.split("\n")[0]).toBe("watch: running since 09:12 · last check 2 min ago");
    await writeWatchState(hub, base({ open: [problem, problem] }));
    expect((await statusOut()).text.split("\n")[0]).toContain("· 2 needs you (see ");
    await writeWatchState(hub, base({ log: null, open: [problem] }));
    expect((await statusOut()).text.split("\n")[0]).toBe("watch: running since 09:12 · last check 2 min ago · 1 needs you");
  });

  it("a dead pid: not running, and how long ago", async () => {
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    await writeWatchState(hub, base({ pid: Number(dead.stdout), lastCheckAt: new Date(Date.now() - 3 * 3_600_000).toISOString() }));
    expect((await readWatchStatus(hub))!.running).toBe(false);
    const first = (await statusOut()).text.split("\n")[0]!;
    console.log(first);
    expect(first).toBe("watch: not running (last check 3 h ago)");
  });

  it("no file: no line", async () => {
    expect((await statusOut()).text).not.toContain("watch:");
  });

  it("the line is the first line and the open-hint footer stays last", async () => {
    await writeWatchState(hub, base());
    const lines = (await statusOut()).text.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^watch: running/);
    expect(lines.at(-1)).toMatch(/skillsym open/);
  });

  it("status --json has `watch`; without the file there is no key", async () => {
    await writeWatchState(hub, base({ open: [problem] }));
    const json = JSON.parse((await statusOut("--json")).text);
    expect(json.watch).toMatchObject({ running: true, pid: process.pid, intervalSec: 600, open: [{ skill: "a" }] });
    await fs.rm(path.join(hub.home, "watch.json"));
    expect("watch" in JSON.parse((await statusOut("--json")).text)).toBe(false);
  });

  it("check's exit code is the same with and without the line", async () => {
    const without = await main(["check"], io());
    await writeWatchState(hub, base({ open: [problem] }));
    expect(await main(["check"], io())).toBe(without);
  });
});
