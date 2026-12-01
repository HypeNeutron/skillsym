import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reclaimStale, withLock } from "../src/lock.js";

let dir: string;
let lockPath: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "skillsym-lock-"));
  lockPath = path.join(dir, ".lock");
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** A pid that belonged to a process which has exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => child.on("exit", r));
  return child.pid!;
}

describe("hub lock", () => {
  it("reclaimStale leaves a live lock that replaced the stale one", async () => {
    // The stale holder released and another process locked in between: that live lock must survive.
    const stale = JSON.stringify({ pid: await deadPid(), createdAt: "then", token: "old" });
    const live = JSON.stringify({ pid: process.pid, createdAt: "now", token: "new" });
    await fs.writeFile(lockPath, live);
    await reclaimStale(lockPath, { raw: stale });
    expect(await fs.readFile(lockPath, "utf8")).toBe(live);
    expect(await fs.readdir(dir)).toEqual([".lock"]);
  });

  it("reclaimStale does nothing while another process is reclaiming, and clears a guard left by a crash", async () => {
    const stale = JSON.stringify({ pid: await deadPid(), createdAt: "then", token: "old" });
    await fs.writeFile(lockPath, stale);
    await fs.writeFile(`${lockPath}.reclaim`, "123");
    await reclaimStale(lockPath, { raw: stale });
    expect((await fs.readdir(dir)).sort()).toEqual([".lock", ".lock.reclaim"]);

    const old = new Date(Date.now() - 60_000);
    await fs.utimes(`${lockPath}.reclaim`, old, old);
    await reclaimStale(lockPath, { raw: stale }); // clears the old guard
    await reclaimStale(lockPath, { raw: stale }); // now reclaims
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("reclaimStale removes the lock it judged stale", async () => {
    const stale = JSON.stringify({ pid: await deadPid(), createdAt: "then", token: "old" });
    await fs.writeFile(lockPath, stale);
    await reclaimStale(lockPath, { raw: stale });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("takes over a lock left by a dead process", async () => {
    await fs.writeFile(lockPath, JSON.stringify({ pid: await deadPid(), createdAt: "then" }));
    expect(await withLock(lockPath, async () => "ran", { timeoutMs: 2000, retryMs: 5 })).toBe("ran");
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("does not delete a lock that is no longer its own when releasing", async () => {
    const other = JSON.stringify({ pid: process.pid, createdAt: "now", token: "someone-else" });
    await withLock(lockPath, async () => {
      await fs.writeFile(lockPath, other);
    });
    expect(await fs.readFile(lockPath, "utf8")).toBe(other);
  });

  it("serializes many short-lived processes without losing an update", async () => {
    // Processes that exit right after releasing used to let a waiter judge the next holder's fresh
    // lock "stale" (old pid read, then dead) and delete it, so two processes wrote at once.
    const lockJs = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/lock.js")).href;
    const worker = path.join(dir, "worker.mjs");
    await fs.writeFile(
      worker,
      `import { promises as fs } from "node:fs";
const { withLock } = await import(${JSON.stringify(lockJs)});
const [dir] = process.argv.slice(2);
await withLock(dir + "/.lock", async () => {
  const f = dir + "/counter.txt";
  const n = Number(await fs.readFile(f, "utf8").catch(() => "0"));
  await new Promise((r) => setTimeout(r, 2));
  await fs.writeFile(f, String(n + 1));
}, { timeoutMs: 60000, retryMs: 1 });
`,
    );
    const procs = 16;
    for (let round = 0; round < 6; round++) {
      const roundDir = path.join(dir, `r${round}`);
      await fs.mkdir(roundDir);
      const codes = await Promise.all(
        Array.from({ length: procs }, () => new Promise<number | null>((res) => spawn(process.execPath, [worker, roundDir]).on("exit", res))),
      );
      expect(codes).toEqual(Array(procs).fill(0));
      expect(Number(await fs.readFile(path.join(roundDir, "counter.txt"), "utf8"))).toBe(procs);
    }
  }, 120_000);
});
