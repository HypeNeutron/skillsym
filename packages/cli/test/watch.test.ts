import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SkillsymError, addLibrary, addSkill, assignSkills, builtinAgents, openHub, readLinkTarget, removeDirLink, removeSkills, type Hub } from "@skillsym/core";
import { createDirLink } from "../../core/src/links.js";
import { makeSkill, makeTempDir, removeDir } from "../../core/test/helpers.js";
import { main, makeWatchRun, type Io } from "../dist/main.js";
import {
  SETTLE_MS,
  fsWatcher,
  resolveWatchTargets,
  startWatching,
  type WatchEvent,
  type WatchProblem,
  type WatchRun,
  type WatchSpec,
  type WatchTargets,
} from "../dist/watch.js";

const hubSpec: WatchSpec = { dir: "/hub/skills", recursive: true };
const claudeSpec: WatchSpec = { dir: "/home/.claude/skills", recursive: false };
const codexSpec: WatchSpec = { dir: "/home/.agents/skills", recursive: false };
const INTERVAL_MS = 600_000;

const quiet: WatchRun = { fixed: [], problems: [] };
const ghost = (agent = "antigravity"): WatchProblem => ({
  skill: "hillclimb",
  agent,
  kind: "hub-skill-missing",
  message: "hub folder deleted; restore it or run `skillsym clean`",
});

/** Timers and watchers the test drives by hand: nothing here waits for real time. */
function harness(
  run: () => Promise<WatchRun>,
  options: { intervalSec?: number; specs?: WatchSpec[]; agents?: string[] } = {},
) {
  const events: string[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const watchers = new Map<string, { emit: () => void; closed: boolean; failed: boolean }>();
  const key = (s: WatchSpec) => `${s.dir}|${s.recursive}|${s.file ?? ""}`;
  let nextId = 1;
  let specs = options.specs ?? [hubSpec, claudeSpec];
  const agents = options.agents ?? ["claude"];
  let concurrent = 0;
  let maxConcurrent = 0;
  const watching = startWatching({
    targets: async (): Promise<WatchTargets> => ({ specs, agents }),
    watch: (spec, onEvent) => {
      const w = { emit: onEvent, closed: false, failed: false };
      watchers.set(key(spec), w);
      return {
        close: () => void (w.closed = true),
        get failed() {
          return w.failed;
        },
      };
    },
    run: async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      try {
        return await run();
      } finally {
        concurrent--;
      }
    },
    sink: (e: WatchEvent) => events.push(`${e.kind}: ${e.text}`),
    setTimer: (fn, ms) => (timers.set(nextId, { fn, ms }), nextId++),
    clearTimer: (h) => void timers.delete(h as number),
    ...(options.intervalSec !== undefined ? { intervalSec: options.intervalSec } : {}),
  });
  const flush = async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  };
  /** Fire the timers with this delay (the settle timer by default) and let the run they start finish. */
  const fire = async (ms: number = SETTLE_MS) => {
    for (const [id, t] of [...timers]) {
      if (t.ms !== ms) continue;
      timers.delete(id);
      t.fn();
    }
    await flush();
  };
  const emit = (spec: WatchSpec = hubSpec) => watchers.get(key(spec))!.emit();
  const msOf = () => [...timers.values()].map((t) => t.ms).sort((a, b) => a - b);
  return {
    watching,
    events,
    timers,
    watchers,
    emit,
    fire,
    flush,
    msOf,
    maxConcurrent: () => maxConcurrent,
    setSpecs: (s: WatchSpec[]) => void (specs = s),
    key,
  };
}

describe("watch output lines", () => {
  it("says what it watches and how often it does a full check, then runs once", async () => {
    let runs = 0;
    const h = harness(async () => (runs++, quiet), { specs: [hubSpec, claudeSpec, codexSpec], agents: ["claude", "codex"] });
    await h.watching.started;
    expect(runs).toBe(1);
    expect(h.events).toEqual(["watching: 3 folders (hub + claude, codex) · full check every 10 min"]);
    h.watching.close();
  });

  it("says `1 folder`, not `1 folders`", async () => {
    const h = harness(async () => quiet, { specs: [hubSpec], agents: [] });
    await h.watching.started;
    expect(h.events[0]).toMatch(/^watching: 1 folder \(hub\)/);
    h.watching.close();
  });

  it("names the full-check interval in seconds when it is not whole minutes, and says when it is off", async () => {
    const a = harness(async () => quiet, { intervalSec: 90 });
    await a.watching.started;
    expect(a.events[0]).toContain("full check every 90 s");
    a.watching.close();
    const b = harness(async () => quiet, { intervalSec: 0 });
    await b.watching.started;
    expect(b.events[0]).toContain("no full check");
    b.watching.close();
  });

  it("prints a `fixed` line per repair", async () => {
    const h = harness(async () => ({ fixed: [{ skill: "web-tools", agent: "claude", what: "link was deleted, re-linked" }], problems: [] }));
    await h.watching.started;
    expect(h.events.slice(1)).toEqual(["fixed: web-tools -> claude: link was deleted, re-linked"]);
    h.watching.close();
  });

  it("a problem prints `needs you` once across runs, and `resolved` once when it goes", async () => {
    let problems: WatchProblem[] = [ghost()];
    const h = harness(async () => ({ fixed: [], problems }));
    await h.watching.started;
    for (let i = 0; i < 3; i++) {
      h.emit();
      await h.fire();
    }
    expect(h.events.slice(1)).toEqual(["needs you: hillclimb -> antigravity: hub folder deleted; restore it or run `skillsym clean`"]);
    problems = [];
    h.emit();
    await h.fire();
    h.emit();
    await h.fire();
    expect(h.events.slice(2)).toEqual(["resolved: hillclimb -> antigravity"]);
    // Coming back is news again.
    problems = [ghost()];
    h.emit();
    await h.fire();
    expect(h.events.filter((e) => e.startsWith("needs you")).length).toBe(2);
    h.watching.close();
  });

  it("the same skill on two agents is two problems, resolved separately", async () => {
    let problems = [ghost("claude"), ghost("antigravity")];
    const h = harness(async () => ({ fixed: [], problems }));
    await h.watching.started;
    expect(h.events.filter((e) => e.startsWith("needs you"))).toHaveLength(2);
    problems = [ghost("claude")];
    h.emit();
    await h.fire();
    expect(h.events.at(-1)).toBe("resolved: hillclimb -> antigravity");
    h.watching.close();
  });

  it("a failed run keeps the open problems: nothing is `resolved` because of a crash", async () => {
    let calls = 0;
    const h = harness(async () => {
      if (calls++ === 1) throw new Error("boom");
      return { fixed: [], problems: [ghost()] };
    });
    await h.watching.started;
    h.emit();
    await h.fire();
    h.emit();
    await h.fire();
    expect(h.events.filter((e) => e.startsWith("resolved"))).toEqual([]);
    expect(h.events.filter((e) => e.startsWith("needs you"))).toHaveLength(1);
    expect(h.events).toContain("note: watch: boom");
    h.watching.close();
  });
});

describe("watch state machine", () => {
  it("idle -> settling: a burst of events is one timer and one run after the settle time", async () => {
    let runs = 0;
    const h = harness(async () => (runs++, quiet));
    await h.watching.started;
    for (let i = 0; i < 10; i++) h.emit();
    expect(h.msOf().filter((ms) => ms === SETTLE_MS)).toEqual([SETTLE_MS]);
    expect(runs).toBe(1);
    await h.fire();
    expect(runs).toBe(2);
    h.watching.close();
  });

  it("settling: another event restarts the timer instead of adding one", async () => {
    const h = harness(async () => quiet);
    await h.watching.started;
    h.emit();
    const first = [...h.timers.keys()];
    h.emit();
    expect(h.msOf().filter((ms) => ms === SETTLE_MS)).toHaveLength(1);
    expect([...h.timers.keys()]).not.toEqual(first);
    h.watching.close();
  });

  it("events from any watched folder trigger a run", async () => {
    let runs = 0;
    const h = harness(async () => (runs++, quiet));
    await h.watching.started;
    h.emit(claudeSpec);
    await h.fire();
    expect(runs).toBe(2);
    h.watching.close();
  });

  it("invariant: one run at a time, and events during a run queue exactly one follow-up", async () => {
    let release!: () => void;
    let runs = 0;
    const h = harness(async () => {
      runs++;
      if (runs === 1) await new Promise<void>((r) => (release = r));
      return quiet;
    });
    await h.flush();
    expect(runs).toBe(1);
    for (let i = 0; i < 20; i++) h.emit(i % 2 ? hubSpec : claudeSpec);
    // Nothing starts while the first run is going: no settle timer, no second run.
    expect(h.msOf().filter((ms) => ms === SETTLE_MS)).toEqual([]);
    await h.fire();
    expect(runs).toBe(1);
    release();
    await h.watching.started;
    await h.flush();
    // One follow-up is waiting out the settle time, not running yet.
    expect(runs).toBe(1);
    expect(h.msOf().filter((ms) => ms === SETTLE_MS)).toEqual([SETTLE_MS]);
    await h.fire();
    expect(runs).toBe(2);
    await h.fire();
    expect(runs).toBe(2);
    expect(h.maxConcurrent()).toBe(1);
    h.watching.close();
  });

  it("invariant: a repair causes at most one extra run, and that run changes nothing", async () => {
    let runs = 0;
    const h = harness(async () => {
      runs++;
      if (runs !== 1) return quiet;
      // The run's own write is seen by the watcher while it is still running.
      h.emit(claudeSpec);
      h.emit(claudeSpec);
      return { fixed: [{ skill: "web-tools", agent: "claude", what: "re-linked" }], problems: [] };
    });
    await h.watching.started;
    await h.flush();
    await h.fire();
    expect(runs).toBe(2);
    // The extra run saw nothing to do, so nothing is left to trigger another.
    expect(h.msOf().filter((ms) => ms === SETTLE_MS)).toEqual([]);
    await h.fire();
    expect(runs).toBe(2);
    expect(h.events.filter((e) => e.startsWith("fixed"))).toHaveLength(1);
    h.watching.close();
  });

  it("invariant: a held lock retries after the settle time, never back-to-back", async () => {
    let calls = 0;
    const h = harness(async () => {
      calls++;
      if (calls <= 3) throw new SkillsymError("LOCK_TIMEOUT", "busy");
      return { fixed: [{ skill: "foo", agent: "claude", what: "linked" }], problems: [] };
    });
    await h.watching.started;
    await h.flush();
    // Only a timer can start the next attempt.
    expect(calls).toBe(1);
    expect(h.msOf().filter((ms) => ms === SETTLE_MS)).toEqual([SETTLE_MS]);
    await h.flush();
    expect(calls).toBe(1);
    await h.fire();
    expect(calls).toBe(2);
    expect(h.msOf().filter((ms) => ms === SETTLE_MS)).toEqual([SETTLE_MS]);
    await h.fire();
    await h.fire();
    expect(calls).toBe(4);
    // Said once while it lasted, then the repair.
    expect(h.events.filter((e) => e.includes("busy"))).toHaveLength(1);
    expect(h.events.at(-1)).toBe("fixed: foo -> claude: linked");
    expect(h.msOf().filter((ms) => ms === SETTLE_MS)).toEqual([]);
    h.watching.close();
  });

  it("other errors are printed and watching goes on", async () => {
    let calls = 0;
    const h = harness(async () => {
      if (calls++ === 0) throw new Error("boom");
      return quiet;
    });
    await h.watching.started;
    expect(h.events).toContain("note: watch: boom");
    h.emit();
    await h.fire();
    expect(calls).toBe(2);
    h.watching.close();
  });

  it("interval: a timer fires full checks, re-arms itself, and is off with 0", async () => {
    let runs = 0;
    const h = harness(async () => (runs++, quiet));
    await h.watching.started;
    expect(h.msOf()).toEqual([INTERVAL_MS]);
    await h.fire(INTERVAL_MS);
    expect(runs).toBe(2);
    expect(h.msOf()).toEqual([INTERVAL_MS]);
    await h.fire(INTERVAL_MS);
    expect(runs).toBe(3);
    h.watching.close();

    let offRuns = 0;
    const off = harness(async () => (offRuns++, quiet), { intervalSec: 0 });
    await off.watching.started;
    expect(off.timers.size).toBe(0);
    off.watching.close();
  });

  it("interval tick while a run is going starts no second run", async () => {
    let release!: () => void;
    let runs = 0;
    const h = harness(async () => {
      runs++;
      if (runs === 1) await new Promise<void>((r) => (release = r));
      return quiet;
    });
    await h.flush();
    await h.fire(INTERVAL_MS);
    expect(runs).toBe(1);
    release();
    await h.watching.started;
    expect(h.maxConcurrent()).toBe(1);
    h.watching.close();
  });

  it("an interval check also cancels a pending settle timer: one run, not two", async () => {
    let runs = 0;
    const h = harness(async () => (runs++, quiet));
    await h.watching.started;
    h.emit();
    await h.fire(INTERVAL_MS);
    expect(runs).toBe(2);
    expect(h.msOf().filter((ms) => ms === SETTLE_MS)).toEqual([]);
    h.watching.close();
  });

  it("re-resolves the watched set after every run: new folders are watched, gone ones closed", async () => {
    const h = harness(async () => quiet, { specs: [hubSpec, claudeSpec] });
    await h.watching.started;
    expect(h.watchers.get(h.key(codexSpec))).toBeUndefined();
    h.setSpecs([hubSpec, codexSpec]);
    h.emit();
    await h.fire();
    expect(h.watchers.get(h.key(codexSpec))?.closed).toBe(false);
    expect(h.watchers.get(h.key(claudeSpec))?.closed).toBe(true);
    expect(h.watchers.get(h.key(hubSpec))?.closed).toBe(false);
    h.watching.close();
  });

  it("a watcher that failed is replaced at the next re-resolve", async () => {
    const h = harness(async () => quiet);
    await h.watching.started;
    const before = h.watchers.get(h.key(claudeSpec))!;
    before.failed = true;
    h.emit();
    await h.fire();
    expect(before.closed).toBe(true);
    expect(h.watchers.get(h.key(claudeSpec))).not.toBe(before);
    expect(h.watchers.get(h.key(claudeSpec))?.closed).toBe(false);
    h.watching.close();
  });

  it("invariant: after close there is no watcher, no timer, and a late event or run starts nothing", async () => {
    let release!: () => void;
    let runs = 0;
    const h = harness(async () => {
      runs++;
      if (runs === 2) await new Promise<void>((r) => (release = r));
      return quiet;
    });
    await h.watching.started;
    h.emit();
    await h.fire();
    // Run 2 is in flight; an event queues a follow-up; then stop.
    h.emit();
    h.watching.close();
    release();
    await h.flush();
    expect([...h.watchers.values()].every((w) => w.closed)).toBe(true);
    expect(h.timers.size).toBe(0);
    h.emit();
    await h.flush();
    expect(h.timers.size).toBe(0);
    expect(runs).toBe(2);
  });
});

describe("watch with a real hub", () => {
  let root: string;
  let userHome: string;
  let hub: Hub;

  beforeEach(async () => {
    root = await makeTempDir("skillsym-watch-");
    userHome = path.join(root, "user");
    await fs.mkdir(path.join(userHome, ".claude"), { recursive: true });
    hub = await openHub(path.join(root, "hub"));
    await addSkill(hub, await makeSkill(path.join(root, "src"), "foo"));
    await assignSkills(hub, { skills: ["foo"], agents: ["claude"], profiles: builtinAgents(userHome) });
  });

  afterEach(async () => {
    await removeDir(root);
  });

  const linkPath = () => path.join(userHome, ".claude", "skills", "foo");

  it("targets: hub recursive, each installed agent folder that exists, skills-json parent folders with the file name", async () => {
    await fs.mkdir(path.join(userHome, ".gemini", "config"), { recursive: true });
    const t = await resolveWatchTargets(hub, builtinAgents(userHome));
    expect(t.specs).toContainEqual({ dir: hub.skillsDir, recursive: true });
    expect(t.specs).toContainEqual({ dir: path.join(userHome, ".claude", "skills"), recursive: false });
    expect(t.specs).toContainEqual({ dir: path.dirname(hub.skillsDir), recursive: false, file: "antigravity-skills.json" });
    expect(t.agents).toContain("claude");
    expect(t.specs.filter((s) => s.dir === path.join(userHome, ".cursor", "skills"))).toEqual([]);
  });

  it("targets: the hub's generated skills-json file is watched even when that agent is not installed", async () => {
    // No ~/.gemini: antigravity is not installed, but <hub>/antigravity-skills.json is still a watch target.
    const t = await resolveWatchTargets(hub, builtinAgents(userHome));
    expect(t.agents).not.toContain("antigravity");
    expect(t.specs).toContainEqual({ dir: path.dirname(hub.skillsDir), recursive: false, file: "antigravity-skills.json" });
    // -a still limits it.
    const onlyClaude = await resolveWatchTargets(hub, builtinAgents(userHome), ["claude"]);
    expect(onlyClaude.specs.filter((s) => s.file === "antigravity-skills.json")).toEqual([]);
  });

  it("deleting an agent's link: one run restores it and prints one `fixed` line", async () => {
    const events: WatchEvent[] = [];
    const profiles = builtinAgents(userHome);
    const watching = startWatching({
      targets: () => resolveWatchTargets(hub, profiles),
      watch: (spec, onEvent) => fsWatcher(spec, onEvent, () => {}),
      run: makeWatchRun(hub, { agents: [], reportOnly: false, homedir: userHome }),
      sink: (e) => events.push(e),
      settleMs: 150,
      intervalSec: 0,
    });
    try {
      await watching.started;
      expect(await readLinkTarget(linkPath())).toBe(path.join(hub.skillsDir, "foo"));
      await removeDirLink(linkPath());
      expect(await readLinkTarget(linkPath())).toBeNull();
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && (await readLinkTarget(linkPath())) === null) await new Promise((r) => setTimeout(r, 50));
      expect(await readLinkTarget(linkPath())).toBe(path.join(hub.skillsDir, "foo"));
      // Let the extra run over our own write finish: it must say nothing.
      await new Promise((r) => setTimeout(r, 600));
    } finally {
      watching.close();
    }
    const lines = events.map((e) => `${e.kind}: ${e.text}`);
    console.log(lines.join("\n"));
    expect(lines[0]).toMatch(/^watching: \d+ folders? \(hub \+ claude/);
    expect(lines.filter((l) => l.startsWith("fixed"))).toEqual(["fixed: foo -> claude: link was deleted, re-linked (to stop using foo in claude: skillsym remove foo -a claude)"]);
    expect(lines.filter((l) => l.startsWith("needs you"))).toEqual([]);
  }, 30_000);

  it("--report-only: a deleted link is reported and nothing on disk changes", async () => {
    await removeDirLink(linkPath());
    const before = await fs.readFile(hub.statePath, "utf8");
    const run = makeWatchRun(hub, { agents: [], reportOnly: true, homedir: userHome });
    const result = await run();
    expect(result.fixed).toEqual([]);
    expect(result.problems).toMatchObject([{ skill: "foo", agent: "claude", kind: "missing-owned" }]);
    expect(await readLinkTarget(linkPath())).toBeNull();
    expect(await fs.readFile(hub.statePath, "utf8")).toBe(before);
  });

  it("ghost: reported with the clean advice, run after run, and never removed", async () => {
    await fs.rm(path.join(hub.skillsDir, "foo"), { recursive: true, force: true });
    const saved = () => Promise.all([hub.manifestPath, hub.statePath].map((f) => fs.readFile(f, "utf8")));
    const before = await saved();
    const run = makeWatchRun(hub, { agents: [], reportOnly: false, homedir: userHome });
    const first = await run();
    expect(first.problems).toMatchObject([{ skill: "foo", agent: "claude", kind: "hub-skill-missing" }]);
    expect(first.problems[0]!.message).toContain("skillsym clean");
    expect(first.problems[0]!.message).not.toContain("skillsym remove");
    const second = await run();
    expect(second.problems).toHaveLength(1);
    expect(await saved()).toEqual(before);
    expect(await readLinkTarget(linkPath())).toBe(path.join(hub.skillsDir, "foo"));
  });

  it("a library skill whose hub link is missing or broken gets the add advice, as clean leaves it alone", async () => {
    const lib = path.join(root, "my-lib");
    await makeSkill(lib, "coding");
    await addLibrary(hub, lib, { link: true });
    await assignSkills(hub, { skills: ["coding"], agents: ["claude"], profiles: builtinAgents(userHome) });
    const hubLink = path.join(hub.skillsDir, "coding");
    const problem = async () => {
      const { problems } = await makeWatchRun(hub, { agents: [], reportOnly: false, homedir: userHome })();
      expect(problems).toMatchObject([{ skill: "coding", agent: "claude", kind: "hub-skill-missing" }]);
      expect(problems[0]!.message).toContain(`skillsym add "${lib}" --link`);
      expect(problems[0]!.message).not.toContain("skillsym clean");
      return problems[0]!.message;
    };
    await removeDirLink(hubLink);
    expect(await problem()).toContain("link to the library is missing");
    await createDirLink(path.join(root, "nowhere"), hubLink);
    expect(await problem()).toContain("move it away");
  });

  it("a hub folder on a drive that is not there is no problem, and nothing changes", async () => {
    const free = [..."ZYXWVUTSRQPONMLKJIHGFE"].find((l) => !existsSync(`${l}:\\`));
    const drive = process.platform === "win32" ? `${free}:\\` : process.platform === "darwin" ? "/Volumes" : "/mnt";
    await fs.rm(path.join(hub.skillsDir, "foo"), { recursive: true, force: true });
    await createDirLink(path.join(drive, "skillsym-absent", "foo"), path.join(hub.skillsDir, "foo"));
    const before = await fs.readFile(hub.statePath, "utf8");
    for (const reportOnly of [false, true]) {
      expect(await makeWatchRun(hub, { agents: [], reportOnly, homedir: userHome })()).toEqual({ fixed: [], problems: [] });
    }
    expect(await fs.readFile(hub.statePath, "utf8")).toBe(before);
    expect(await readLinkTarget(linkPath())).toBe(path.join(hub.skillsDir, "foo"));
  });

  it("ghost with deleted owned link reports hub-skill-missing and does not create a dangling link", async () => {
    await fs.rm(path.join(hub.skillsDir, "foo"), { recursive: true, force: true });
    await removeDirLink(linkPath());
    const run = makeWatchRun(hub, { agents: [], reportOnly: false, homedir: userHome });
    const result = await run();
    expect(result.fixed).toEqual([]);
    expect(result.problems).toMatchObject([{ skill: "foo", agent: "claude", kind: "hub-skill-missing" }]);
    expect(await readLinkTarget(linkPath())).toBeNull();
  });

  it("skills-json restore hint lists multiple skills separated by spaces, not commas", async () => {
    const geminiConfig = path.join(userHome, ".gemini", "config");
    await fs.mkdir(geminiConfig, { recursive: true });
    await addSkill(hub, await makeSkill(path.join(root, "src"), "zoo"));
    await assignSkills(hub, { skills: ["foo", "zoo"], agents: ["antigravity"], profiles: builtinAgents(userHome) });
    const skillsJsonPath = path.join(geminiConfig, "skills.json");
    await fs.writeFile(skillsJsonPath, "{}", "utf8");
    const run = makeWatchRun(hub, { agents: [], reportOnly: false, homedir: userHome });
    const result = await run();
    expect(result.problems).toEqual([]);
    expect(result.fixed).toHaveLength(1);
    expect(result.fixed[0]!.agent).toBe("antigravity");
    expect(result.fixed[0]!.what).toContain("skillsym remove foo zoo -a antigravity");
  });

  it("deleting a covering agent link restores it without link+unlink churn on the covered agent", async () => {
    await fs.mkdir(path.join(userHome, ".cursor"), { recursive: true });
    await assignSkills(hub, { skills: ["foo"], agents: ["claude", "cursor"], profiles: builtinAgents(userHome) });
    const cursorLink = path.join(userHome, ".cursor", "skills", "foo");
    expect(await readLinkTarget(cursorLink)).toBeNull();

    await removeDirLink(linkPath());
    const run = makeWatchRun(hub, { agents: [], reportOnly: false, homedir: userHome });
    const first = await run();
    expect(first.problems).toEqual([]);
    expect(first.fixed).toHaveLength(1);
    expect(first.fixed[0]!.agent).toBe("claude");
    expect(first.fixed[0]!.what).toContain("link was deleted, re-linked");
    expect(await readLinkTarget(linkPath())).toBe(path.join(hub.skillsDir, "foo"));
    expect(await readLinkTarget(cursorLink)).toBeNull();

    const second = await run();
    expect(second).toEqual({ fixed: [], problems: [] });
  });
});

describe("watch resolved, end to end", () => {
  it("a ghost prints one `needs you` line, and one `resolved` line once it is removed", async () => {
    const root = await makeTempDir("skillsym-watch-");
    try {
      const userHome = path.join(root, "user");
      await fs.mkdir(path.join(userHome, ".claude"), { recursive: true });
      const hub = await openHub(path.join(root, "hub"));
      await addSkill(hub, await makeSkill(path.join(root, "src"), "foo"));
      await assignSkills(hub, { skills: ["foo"], agents: ["claude"], profiles: builtinAgents(userHome) });
      await fs.rm(path.join(hub.skillsDir, "foo"), { recursive: true, force: true });
      const events: WatchEvent[] = [];
      const profiles = builtinAgents(userHome);
      const watching = startWatching({
        targets: () => resolveWatchTargets(hub, profiles),
        watch: (spec, onEvent) => fsWatcher(spec, onEvent, () => {}),
        run: makeWatchRun(hub, { agents: [], reportOnly: false, homedir: userHome }),
        sink: (e) => events.push(e),
        settleMs: 100,
        intervalSec: 1,
      });
      try {
        await watching.started;
        // Two more full checks over the same ghost: still one line.
        await new Promise((r) => setTimeout(r, 2300));
        expect(events.filter((e) => e.kind === "needs you")).toHaveLength(1);
        await removeSkills(hub, { skills: ["foo"], profiles });
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline && !events.some((e) => e.kind === "resolved")) await new Promise((r) => setTimeout(r, 100));
        // Let a later full check run: the resolved line must not repeat.
        await new Promise((r) => setTimeout(r, 2300));
      } finally {
        watching.close();
      }
      const lines = events.map((e) => `${e.kind}: ${e.text}`);
      expect(lines.filter((l) => l.startsWith("needs you"))).toHaveLength(1);
      expect(lines.filter((l) => l.startsWith("needs you"))[0]).toContain("foo -> claude");
      expect(lines.filter((l) => l.startsWith("resolved"))).toEqual(["resolved: foo -> claude"]);
      expect(lines.findIndex((l) => l.startsWith("resolved"))).toBeGreaterThan(lines.findIndex((l) => l.startsWith("needs you")));
    } finally {
      await removeDir(root);
    }
  }, 30_000);
});

describe("watch command line", () => {
  function io(root: string, out: string[] = [], signal?: AbortSignal): Io {
    const userHome = path.join(root, "user");
    return {
      stdout: (l) => void out.push(l),
      stderr: () => {},
      env: { SKILLSYM_HOME: path.join(root, "hub"), HOME: userHome, USERPROFILE: userHome },
      ...(signal ? { signal } : {}),
    };
  }

  it.each([["--dry-run"], ["-y"], ["--json"]])("refuses %s", async (flag) => {
    const root = await makeTempDir("skillsym-watch-");
    try {
      expect(await main(["watch", flag], io(root))).toBe(2);
    } finally {
      await removeDir(root);
    }
  });

  it.each([["--interval", "abc"], ["--interval", "-5"]])("refuses %s %s", async (flag, value) => {
    const root = await makeTempDir("skillsym-watch-");
    try {
      expect(await main(["watch", flag, value], io(root))).toBe(2);
    } finally {
      await removeDir(root);
    }
  });

  it("invariant: stopping with a signal leaves no SIGINT/SIGTERM listener behind", async () => {
    const root = await makeTempDir("skillsym-watch-");
    const out: string[] = [];
    // Record what THIS watch adds, so listeners other code puts on process cannot make the check flaky.
    type Fn = (...a: unknown[]) => void;
    const added: { SIGINT: Fn[]; SIGTERM: Fn[] } = { SIGINT: [], SIGTERM: [] };
    const realOn = process.on; // the original function, restored as-is
    const spy = (event: string | symbol, fn: Fn) => {
      if (event === "SIGINT" || event === "SIGTERM") added[event].push(fn);
      return realOn.call(process, event as never, fn as never);
    };
    (process as unknown as { on: unknown }).on = spy;
    // Safety net only: if anything below fails before the SIGINT handler runs, abort so the watch never keeps running.
    const safety = new AbortController();
    try {
      const done = main(["watch", "--interval", "0"], io(root, out, safety.signal));
      // Wait for the listeners AND the start line: under a loaded full run the first run can still be going
      // when the listeners are in place, and stopping then (correctly) prints nothing.
      const started = () => /watching \d+ folders? \(hub/.test(out.join("\n"));
      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline && !(added.SIGINT.length && added.SIGTERM.length && started())) await new Promise((r) => setTimeout(r, 25));
      (process as unknown as { on: unknown }).on = realOn;
      expect(added.SIGINT).toHaveLength(1);
      expect(added.SIGTERM).toHaveLength(1);
      expect(process.listeners("SIGINT")).toContain(added.SIGINT[0]);
      added.SIGINT[0]!();
      expect(await done).toBe(0);
      for (const fn of added.SIGINT) expect(process.listeners("SIGINT")).not.toContain(fn);
      for (const fn of added.SIGTERM) expect(process.listeners("SIGTERM")).not.toContain(fn);
      expect(out.join("\n")).toMatch(/watching \d+ folders? \(hub/);
    } finally {
      (process as unknown as { on: unknown }).on = realOn;
      safety.abort();
      await removeDir(root);
      expect(process.on).toBe(realOn);
    }
  }, 40_000);

  it("io.signal stops watch like Ctrl+C, and an already aborted signal stops it at once; no listener is left", async () => {
    const root = await makeTempDir("skillsym-watch-");
    const out: string[] = [];
    const counts = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const before = counts();
    try {
      const ctl = new AbortController();
      const done = main(["watch", "--interval", "0"], io(root, out, ctl.signal));
      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline && !/watching \d+ folders? \(hub/.test(out.join("\n"))) await new Promise((r) => setTimeout(r, 25));
      ctl.abort();
      expect(await done).toBe(0);
      expect(counts()).toEqual(before);

      const pre = new AbortController();
      pre.abort();
      expect(await main(["watch", "--interval", "0"], io(root, [], pre.signal))).toBe(0);
      expect(counts()).toEqual(before);
    } finally {
      await removeDir(root);
    }
  }, 40_000);
});
