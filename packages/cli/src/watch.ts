import { watch as fsWatch, existsSync, statSync } from "node:fs";
import path from "node:path";
import { SkillsymError, agentDelivery, generatedManifestPath, isAgentInstalled, type AgentProfile, type Hub } from "@skillsym/core";

/** How long the watched folders must be quiet before watch acts. */
export const SETTLE_MS = 2000;
/** Seconds between full checks unless --interval says otherwise. */
export const DEFAULT_INTERVAL_SEC = 600;

/** One repair a run made. `agent` may list several agents that share a folder. */
export interface WatchFix {
  skill: string;
  agent: string;
  what: string;
}

/** Something a run could not or may not fix. Identity is skill + agent + kind. `agent` is "" when there is none. */
export interface WatchProblem {
  skill: string;
  agent: string;
  kind: string;
  message: string;
}

/** What one run left to say: repairs made, and every problem still open after it. */
export interface WatchRun {
  fixed: WatchFix[];
  problems: WatchProblem[];
}

/** One thing watch tells the user. Terminal and log sinks format it their own way. */
export interface WatchEvent {
  kind: "watching" | "fixed" | "needs you" | "resolved" | "note";
  text: string;
}

/** A folder to watch; with `file`, only changes to that file name count. */
export interface WatchSpec {
  dir: string;
  recursive: boolean;
  file?: string;
}

export interface WatchTargets {
  specs: WatchSpec[];
  /** Ids of the agents whose folders are watched, for the start line. */
  agents: string[];
}

export interface WatcherHandle {
  close: () => void;
  /** True once the underlying watcher broke; it is then replaced at the next re-resolve. */
  failed?: boolean;
}

/** Everything watch needs from the outside, so tests can drive it with fake events and timers. */
export interface WatchDeps {
  /** What to watch now. Asked again after every run, so folders that appear later get watched. */
  targets: () => Promise<WatchTargets>;
  /** Watch one folder; call `onEvent` for every change. */
  watch: (spec: WatchSpec, onEvent: () => void) => WatcherHandle;
  /** Sync (or plan) once, never asking. */
  run: () => Promise<WatchRun>;
  /** The single place output goes; a log sink is added by wrapping this. */
  sink: (event: WatchEvent) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  settleMs?: number;
  /** Seconds between full checks; 0 = none. */
  intervalSec?: number;
}

export interface Watching {
  /** Resolves when the start-up run has finished. */
  started: Promise<void>;
  /** Stops watching; resolves once a run that was still going has finished, so nothing changes after it. */
  close: () => Promise<void>;
}

const specKey = (s: WatchSpec) => `${s.dir}|${s.recursive}|${s.file ?? ""}`;
const problemKey = (p: WatchProblem) => `${p.skill}|${p.agent}|${p.kind}`;
const subject = (x: { skill: string; agent: string }) => (x.agent ? `${x.skill} -> ${x.agent}` : x.skill);

function intervalText(sec: number): string {
  if (sec <= 0) return "no full check";
  return `full check every ${sec % 60 === 0 ? `${sec / 60} min` : `${sec} s`}`;
}

/** `HH:MM:SS  kind  text`, the terminal form of an event. */
export function formatWatchEvent(e: WatchEvent, now: Date = new Date()): string {
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  if (e.kind === "note") return `${time}  ${e.text}`;
  return `${time}  ${e.kind === "watching" ? "watching " : e.kind.padEnd(11)}${e.text}`;
}

/**
 * States: idle -> settling -> running -> idle, and stopped. See the transition table in the spec.
 * A run at start, after the settle time, and every `intervalSec`; events during a run queue at most one
 * follow-up, which waits out the settle time like any other event.
 */
export function startWatching(deps: WatchDeps): Watching {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  const settleMs = deps.settleMs ?? SETTLE_MS;
  const intervalSec = deps.intervalSec ?? DEFAULT_INTERVAL_SEC;
  let state: "idle" | "settling" | "running" | "stopped" = "idle";
  let followUp = false;
  let settleTimer: unknown;
  let intervalTimer: unknown;
  let running: Promise<void> | undefined;
  let announced = false;
  let busyShown = false;
  let lastError: string | undefined;
  const handles = new Map<string, WatcherHandle>();
  const open = new Map<string, WatchProblem>();

  const say = (kind: WatchEvent["kind"], text: string) => deps.sink({ kind, text });

  function armSettle(): void {
    if (settleTimer !== undefined) clearTimer(settleTimer);
    state = "settling";
    settleTimer = setTimer(() => {
      settleTimer = undefined;
      void startRun();
    }, settleMs);
  }

  function armInterval(): void {
    if (intervalSec <= 0 || state === "stopped") return;
    intervalTimer = setTimer(() => {
      intervalTimer = undefined;
      armInterval();
      void startRun();
    }, intervalSec * 1000);
  }

  function onEvent(): void {
    if (state === "stopped") return;
    if (state === "running") followUp = true;
    else armSettle();
  }

  /** Match the watchers to what should be watched now. */
  async function reconcile(): Promise<WatchTargets> {
    const targets = await deps.targets();
    if (state === "stopped") return targets;
    const want = new Map(targets.specs.map((s) => [specKey(s), s]));
    for (const [key, h] of [...handles]) {
      if (!want.has(key) || h.failed) {
        h.close();
        handles.delete(key);
      }
    }
    for (const [key, spec] of want) {
      if (handles.has(key)) continue;
      try {
        handles.set(key, deps.watch(spec, onEvent));
      } catch {
        // A folder that cannot be watched now is tried again after the next run.
      }
    }
    return targets;
  }

  function report(result: WatchRun): void {
    for (const f of result.fixed) say("fixed", `${subject(f)}: ${f.what}`);
    const now = new Map(result.problems.map((p) => [problemKey(p), p]));
    for (const [key, p] of now) if (!open.has(key)) say("needs you", `${subject(p)}: ${p.message}`);
    for (const [key, p] of open) if (!now.has(key)) say("resolved", subject(p));
    open.clear();
    for (const [key, p] of now) open.set(key, p);
  }

  /** One run. Returns true when the hub was busy. */
  async function once(): Promise<boolean> {
    try {
      if (!announced) {
        announced = true;
        try {
          const t = await reconcile();
          const folders = t.specs.filter((s) => !s.file).length;
          say("watching", `${folders} folder${folders === 1 ? "" : "s"} (hub${t.agents.length ? ` + ${t.agents.join(", ")}` : ""}) · ${intervalText(intervalSec)}`);
        } catch (err) {
          say("note", `watch: ${(err as Error).message}`);
        }
      }
      const result = await deps.run();
      busyShown = false;
      lastError = undefined;
      if (state !== "stopped") report(result);
    } catch (err) {
      if (err instanceof SkillsymError && err.code === "LOCK_TIMEOUT") {
        if (!busyShown) say("note", "hub is busy (another skillsym command is running); will retry shortly");
        busyShown = true;
        return true;
      }
      const message = `watch: ${(err as Error).message}`;
      if (message !== lastError) say("note", message);
      lastError = message;
    }
    try {
      await reconcile();
    } catch {
      // Keep the watchers we have; the next run asks again.
    }
    return false;
  }

  function startRun(): Promise<void> {
    if (state === "stopped" || state === "running") return running ?? Promise.resolve();
    if (settleTimer !== undefined) clearTimer(settleTimer);
    settleTimer = undefined;
    state = "running";
    followUp = false;
    running = once()
      .then((busy) => {
        if (state === "stopped") return;
        if (busy || followUp) armSettle();
        else state = "idle";
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  }

  armInterval();
  const started = startRun();
  return {
    started,
    close: () => {
      state = "stopped";
      if (settleTimer !== undefined) clearTimer(settleTimer);
      if (intervalTimer !== undefined) clearTimer(intervalTimer);
      settleTimer = undefined;
      intervalTimer = undefined;
      for (const h of handles.values()) h.close();
      handles.clear();
      return running ?? Promise.resolve();
    },
  };
}

/** Real folder watcher. Recursive only where asked; `file` limits events to that name. */
export function fsWatcher(spec: WatchSpec, onEvent: () => void, onError: (err: Error) => void): WatcherHandle {
  const handle: WatcherHandle = { close: () => {}, failed: false };
  const w = fsWatch(spec.dir, { recursive: spec.recursive }, (_event, name) => {
    if (spec.file && name && String(name) !== spec.file) return;
    onEvent();
  });
  handle.close = () => w.close();
  w.on("error", (err) => {
    handle.failed = true;
    onError(err);
    // The folder may be gone: run once so the watched set is looked at again.
    onEvent();
  });
  return handle;
}

/**
 * The hub's skills folder (recursive), the top level of every installed agent's skills folder that exists,
 * and the parent folder of each skills-json file, limited to that file name.
 */
export async function resolveWatchTargets(hub: Hub, profiles: AgentProfile[], only?: string[]): Promise<WatchTargets> {
  const specs: WatchSpec[] = [{ dir: hub.skillsDir, recursive: true }];
  const agents: string[] = [];
  const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();
  const addFile = (file: string) => {
    if (isDir(path.dirname(file))) specs.push({ dir: path.dirname(file), recursive: false, file: path.basename(file) });
  };
  for (const p of profiles) {
    if (only?.length && !only.includes(p.id)) continue;
    // The hub's generated skills-json file is skillsym's own, so it is watched whether or not the agent is installed.
    if (agentDelivery(p) === "skills-json") addFile(generatedManifestPath(hub, p.id));
    if (!(await isAgentInstalled(p))) continue;
    agents.push(p.id);
    if (isDir(p.skillsDir) && !specs.some((s) => s.dir === p.skillsDir && !s.file)) specs.push({ dir: p.skillsDir, recursive: false });
    if (agentDelivery(p) === "skills-json" && p.skillsJsonPath) addFile(p.skillsJsonPath);
  }
  return { specs, agents };
}
