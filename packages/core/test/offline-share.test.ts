import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addLibrary, assignSkills, builtinAgents, openHub, scanStatus, type AgentProfile, type Hub } from "../src/index.js";
import { makeSkill, makeTempDir, removeDir } from "./helpers.js";

let root: string;
let lib: string;
let hub: Hub;
let profiles: AgentProfile[];

beforeEach(async () => {
  root = await makeTempDir();
  lib = path.join(root, "share", "my-skills");
  await fs.mkdir(path.join(root, "user"));
  hub = await openHub(path.join(root, "hub"));
  profiles = builtinAgents(path.join(root, "user"));
  await makeSkill(lib, "coding");
  await makeSkill(lib, "idle");
  await addLibrary(hub, lib, { link: true });
  await assignSkills(hub, { skills: ["coding"], agents: ["claude", "antigravity"], profiles });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeDir(root);
});

/** Make the library's share offline: reading it, directly or through the hub's links, fails with UNKNOWN. */
function goOffline() {
  const dead = [path.join(root, "share"), path.join(hub.skillsDir, "coding"), path.join(hub.skillsDir, "idle")];
  for (const method of ["stat", "open", "readdir"] as const) {
    const real = fs[method] as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs, method).mockImplementation((async (p: unknown, ...rest: unknown[]) => {
      // lstat is not faked: the hub's link itself is on the local disk.
      if (dead.some((d) => String(p) === d || String(p).startsWith(d + path.sep))) {
        throw Object.assign(new Error("UNKNOWN: unknown error"), { code: "UNKNOWN" });
      }
      return real(p, ...rest);
    }) as never);
  }
}

describe("a library on an offline share", () => {
  it("is reported as not available, and the report stays clean", async () => {
    goOffline();
    const report = await scanStatus(hub, { profiles });

    expect(report.clean).toBe(true);
    expect(report.ghosts).toEqual([]);
    expect(report.libraries.unreachableLibraries).toEqual([lib]);
    expect(report.libraries.missingLibraries).toEqual([lib]);
    expect(report.libraries.missing.map((m) => [m.skill, m.unreachable])).toEqual([
      ["coding", true],
      ["idle", true],
    ]);
    expect(report.entries.map((e) => [e.agents.join(), e.status, e.unreachable])).toEqual([
      ["claude", "source-missing", true],
      ["antigravity", "source-missing", true],
    ]);
  });
});
