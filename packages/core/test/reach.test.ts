import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { folderChecker, type ReachOptions } from "../src/index.js";
import { makeTempDir, removeDir } from "./helpers.js";

const fail = (code: string) => Object.assign(new Error(code), { code });

/** A fake disk: folders (and their device), paths that fail with a code; anything else is not found. */
function disk(dirs: Record<string, number>, errors: Record<string, string> = {}, links: Record<string, string> = {}) {
  const calls: string[] = [];
  const stat: NonNullable<ReachOptions["stat"]> = async (p) => {
    calls.push(p);
    const failing = Object.keys(errors).find((e) => p === e || p.startsWith(e.endsWith("\\") || e.endsWith("/") ? e : `${e}/`));
    if (failing) throw fail(errors[failing]!);
    if (p in dirs) return { isDirectory: () => true, dev: dirs[p]! };
    throw fail("ENOENT");
  };
  const readLink = async (p: string) => links[p] ?? null;
  return { stat, readLink, calls };
}

describe("folderChecker on Windows", () => {
  it("present, gone on a drive that is there, unreachable on one that is not", async () => {
    const check = folderChecker({ platform: "win32", ...disk({ "C:\\": 1, "C:\\lib": 1 }) });
    expect(await check("C:\\lib")).toBe("present");
    expect(await check("C:\\lib\\coding")).toBe("gone");
    expect(await check("Q:\\lib\\coding")).toBe("unreachable");
  });

  it("an offline share is waited for once, not once per skill", async () => {
    const fake = disk({ "C:\\": 1 }, { "\\\\nas\\skills\\": "UNKNOWN" });
    const check = folderChecker({ platform: "win32", ...fake });
    expect(await check("\\\\nas\\skills\\lib\\a")).toBe("unreachable");
    const before = fake.calls.length;
    expect(await check("\\\\NAS\\skills\\lib\\b")).toBe("unreachable");
    expect(await check("\\\\nas\\skills\\lib")).toBe("unreachable");
    expect(fake.calls.length).toBe(before);
  });

  it("links into one offline share are waited for once", async () => {
    const links = { "C:\\hub\\a": "\\\\nas\\skills\\a", "C:\\hub\\b": "\\\\nas\\skills\\b" };
    const errors = { "C:\\hub\\a": "UNKNOWN", "C:\\hub\\b": "UNKNOWN", "\\\\nas\\skills\\": "UNKNOWN" };
    const fake = disk({ "C:\\": 1, "C:\\hub": 1 }, errors, links);
    const check = folderChecker({ platform: "win32", ...fake });
    expect(await check("C:\\hub\\a")).toBe("unreachable");
    const before = fake.calls.length;
    expect(await check("C:\\hub\\b")).toBe("unreachable");
    expect(fake.calls.length).toBe(before);
  });

  it("one folder that cannot be read does not hide its drive", async () => {
    const check = folderChecker({ platform: "win32", ...disk({ "C:\\": 1, "C:\\ok": 1 }, { "C:\\locked": "EACCES" }) });
    expect(await check("C:\\locked")).toBe("unreachable");
    expect(await check("C:\\ok")).toBe("present");
  });
});

describe("folderChecker on macOS and Linux", () => {
  const linux = (dirs: Record<string, number>, errors: Record<string, string> = {}) => folderChecker({ platform: "linux", ...disk({ "/": 1, ...dirs }, errors) });

  it("a mount folder left behind on the same device is unreachable", async () => {
    for (const base of ["/Volumes", "/media", "/run/media", "/mnt"]) {
      const check = linux({ [base]: 1, [`${base}/usb`]: 1 });
      expect(await check(`${base}/usb/lib`), base).toBe("unreachable");
    }
  });

  it("gone when a disk is mounted there, unreachable when the mount folder is not there", async () => {
    expect(await linux({ "/mnt": 1, "/mnt/usb": 2 })("/mnt/usb/lib/coding")).toBe("gone");
    expect(await linux({ "/media": 1, "/media/me": 1, "/media/me/usb": 2 })("/media/me/usb/lib")).toBe("gone");
    expect(await linux({ "/media": 1 })("/media/me/usb/lib")).toBe("unreachable");
    expect(await linux({})("/Volumes/usb/lib")).toBe("unreachable");
  });

  it("elsewhere a missing folder is gone; other errors are unreachable", async () => {
    expect(await linux({ "/home": 1 })("/home/me/lib")).toBe("gone");
    expect(await linux({}, { "/home/me/lib": "EHOSTDOWN" })("/home/me/lib")).toBe("unreachable");
  });
});

describe("folderChecker through links", () => {
  it.skipIf(process.platform !== "win32")("on a real disk: a link to a drive that is away is unreachable, not gone", async () => {
    const letter = [..."ZYXWVUTSRQPONMLKJIHGFE"].find((l) => !existsSync(`${l}:\\`))!;
    const root = await makeTempDir();
    try {
      const at = (name: string) => path.join(root, name);
      await fs.symlink(`${letter}:\\skills`, at("lib"), "junction");
      await fs.symlink(at("lib"), at("chain"), "junction");
      await fs.symlink(at("deleted"), at("dead"), "junction");
      const check = folderChecker();
      expect(await check(at("lib"))).toBe("unreachable");
      expect(await check(path.join(at("lib"), "a"))).toBe("unreachable");
      expect(await check(path.join(at("chain"), "a"))).toBe("unreachable");
      expect(await check(path.join(at("dead"), "a"))).toBe("gone");
    } finally {
      await removeDir(root);
    }
  });

  for (const platform of ["darwin", "linux"] as const) {
    it(`follows links to where they lead (${platform})`, async () => {
      const links = {
        "/home/me/lib": "/Volumes/X/skills",
        "/home/me/usb": "/mnt/x",
        "/home/me/chain": "lib",
        "/home/me/dead": "/home/me/deleted",
        "/home/me/a": "b",
        "/home/me/b": "a",
        "/home/me/here": "/srv/real/deep",
        // Counted from where `here` really is, not from /home/me/here.
        "/srv/real/deep/out": "../../../mnt/x",
      };
      const check = folderChecker({ platform, ...disk({ "/": 1, "/Volumes": 1, "/mnt": 1, "/mnt/x": 1, "/home/me": 1, "/srv/real/deep": 1 }, {}, links) });
      for (const p of ["lib", "lib/s", "usb/s", "chain/s", "a", "a/s", "here/out/s"]) {
        expect(await check(`/home/me/${p}`), p).toBe("unreachable");
      }
      expect(await check("/home/me/dead/s")).toBe("gone");
    });
  }

  it("a mount base that is itself a link still counts as one", async () => {
    // Fedora Atomic and others: /mnt -> /var/mnt.
    const check = folderChecker({ platform: "linux", ...disk({ "/": 1, "/mnt": 1, "/var/mnt": 1 }, {}, { "/mnt": "/var/mnt" }) });
    expect(await check("/mnt/usb/lib")).toBe("unreachable");
    expect(await check("/var/mnt/usb/lib")).toBe("unreachable");
  });

  it("a link that cannot be read is unreachable", async () => {
    const readLink = async () => {
      throw fail("EACCES");
    };
    const check = folderChecker({ platform: "linux", stat: disk({ "/": 1 }).stat, readLink });
    expect(await check("/home/me/lib")).toBe("unreachable");
  });

  it("stops looking for the mount at the root", async () => {
    const calls: string[] = [];
    // /mnt answers once and then is gone too, as a share dropping mid-scan would. The cap ends the test instead of hanging it.
    let answered = false;
    const stat: NonNullable<ReachOptions["stat"]> = async (p) => {
      calls.push(p);
      if (calls.length > 1000) throw fail("EIO");
      if (p === "/mnt" && !answered) {
        answered = true;
        return { isDirectory: () => true, dev: 1 };
      }
      throw fail("ENOENT");
    };
    const check = folderChecker({ platform: "linux", stat, readLink: async () => null });
    expect(await check("/mnt/x/lib")).toBe("unreachable");
    expect(calls.length).toBeLessThan(20);
  });
});
