import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addLibrary, openHub } from "@skillsym/core";
import { makeSkill, makeTempDir, removeDir } from "../../core/test/helpers.js";
import { main, type Io } from "../dist/main.js";

/** The same folder through this computer's own network share. */
const onShare = (p: string) => `\\\\localhost\\${p[0]}$${p.slice(2)}`;
// Windows only, and only where the account may use the built-in drive share.
const noShare = process.platform !== "win32" || !existsSync(onShare(os.tmpdir()));

let root: string;
let home: string;
let userHome: string;
let share: string;
let out: string[];

beforeEach(async () => {
  root = await makeTempDir("skillsym-net-");
  home = path.join(root, "hub");
  userHome = path.join(root, "user");
  await makeSkill(path.join(root, "my-lib"), "coding");
  share = onShare(path.join(root, "my-lib"));
});

afterEach(async () => {
  // fs.rm retries for minutes on a link to a \\server path, which Windows lists but says is missing.
  await fs.rmdir(hubLink()).catch(() => {});
  await removeDir(root);
});

const run = (...args: string[]) => {
  out = [];
  const io: Io = { stdout: (t) => out.push(t), stderr: (t) => out.push(t), env: { SKILLSYM_HOME: home, HOME: userHome, USERPROFILE: userHome } };
  return main(args, io);
};
const text = () => out.join("\n");
const hubLink = () => path.join(home, "skills", "coding");
const agentLink = () => path.join(userHome, ".claude", "skills", "coding");

describe.skipIf(noShare)("a library on a network share, which Windows links cannot lead to", () => {
  for (const args of [[], ["-a", "claude"], ["-a", "claude,antigravity"], ["-a", "agy"], ["-a", "claude", "--dry-run"]]) {
    it(`add --link ${args.join(" ")} stops before it registers anything`, async () => {
      expect(await run("add", share, "--link", ...args)).toBe(2);
      expect(text()).toContain("network share");
      expect(text()).toContain(`skillsym add "${share}"`);
      expect(text()).not.toContain("not connected");
      expect(await run("lib", "--json")).toBe(0);
      expect(text()).not.toContain("my-lib");
      expect(await fs.readdir(path.join(home, "skills")).catch(() => [])).toEqual([]);
    });
  }

  it("has its own error code", async () => {
    expect(await run("add", share, "--link", "--json")).toBe(2);
    expect(JSON.parse(text()).error.code).toBe("LIBRARY_ON_NETWORK");
  });

  it("can still be copied", async () => {
    expect(await run("add", share, "-a", "claude")).toBe(0);
    expect(await fs.readFile(path.join(agentLink(), "SKILL.md"), "utf8")).toContain("name: coding");
  });

  describe("linked by an earlier version", () => {
    beforeEach(async () => {
      expect(await run("list")).toBe(0);
      await addLibrary(await openHub(home), share, { link: true });
      expect(await run("assign", "coding", "-a", "agy")).toBe(0);
      expect(await fs.readdir(path.join(home, "skills"))).toEqual(["coding"]);
    });

    it("assigning it to an agent that needs links says why not", async () => {
      expect(await run("assign", "coding", "-a", "claude")).toBe(2);
      expect(text()).toContain("network share");
      expect(text()).not.toContain("not connected");
      await expect(fs.lstat(agentLink())).rejects.toThrow();
      expect(await run("check")).toBe(0);
    });

    it("lib unlink turns it into a copy that links can lead to", async () => {
      expect(await run("lib", "unlink", "my-lib", "-y")).toBe(0);
      expect((await fs.lstat(hubLink())).isDirectory()).toBe(true);
      expect(await run("assign", "coding", "-a", "claude")).toBe(0);
      expect(await fs.readFile(path.join(agentLink(), "SKILL.md"), "utf8")).toContain("name: coding");
    });

    for (const args of [["lib", "rm", "my-lib", "-y"], ["remove", "coding", "-y"]]) {
      it(`${args.join(" ")} leaves no link in the hub and keeps the library`, async () => {
        expect(await run(...args)).toBe(0);
        expect(await fs.readdir(path.join(home, "skills"))).toEqual([]);
        expect(await fs.readdir(path.join(root, "my-lib", "coding"))).toEqual(["SKILL.md"]);
      });
    }
  });
});
