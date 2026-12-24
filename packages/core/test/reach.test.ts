import { describe, expect, it } from "vitest";
import { folderChecker, type ReachOptions } from "../src/index.js";

const fail = (code: string) => Object.assign(new Error(code), { code });

/** A fake disk: folders (and their device), paths that fail with a code; anything else is not found. */
function disk(dirs: Record<string, number>, errors: Record<string, string> = {}) {
  const calls: string[] = [];
  const stat: NonNullable<ReachOptions["stat"]> = async (p) => {
    calls.push(p);
    const failing = Object.keys(errors).find((e) => p === e || p.startsWith(e.endsWith("\\") || e.endsWith("/") ? e : `${e}/`));
    if (failing) throw fail(errors[failing]!);
    if (p in dirs) return { isDirectory: () => true, dev: dirs[p]! };
    throw fail("ENOENT");
  };
  return { stat, calls };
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
