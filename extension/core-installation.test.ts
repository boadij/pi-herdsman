import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, parse } from "node:path";
import test from "node:test";
import packageMetadata from "../package.json" with { type: "json" };
import {
  coreInstallation,
  resolveTrustedCoreInstallations,
  resolveTrustedCorePi,
  verifyCoreImageSelection,
} from "./core-installation.ts";

const record = "/usr/local/share/pi-herdsman/image-contract.json";
const absent = Object.assign(new Error("not found"), { code: "ENOENT" });

test("resolves native Pi and Core only from trusted pinned installations", (t) => {
  const { root } = parse(process.cwd());
  const options = { home: join(root, "home-link"), uid: 1000, piVersion: "1.9.0" };
  const home = join(root, "home", "user");
  const pi = join(home, ".local/share/pi/versions/1.9.0/pi");
  const core = join(home, ".local/share/herdr-core/0.1.23/herdr-core");
  let piTarget = pi;
  let alias: "directory" | "dangling" | undefined;
  let untrusted: { path: string; mode?: number; uid?: number; notFile?: boolean } | undefined;
  const lookup = t.mock.method(fs, "realpathSync", (path: string) => {
    switch (path) {
      case options.home:
        return home;
      case join(home, ".local/share/pi/current/pi"):
        return piTarget;
      case join(home, ".local/share/herdr-core/current/Contents/MacOS/herdr-core"):
      case join(home, ".local/bin/herdr-core"):
        return core;
      default:
        throw new Error("Unexpected path: " + path);
    }
  });
  t.mock.method(fs, "lstatSync", (path: string) => {
    if (path === record || path === "/usr/local/share/pi-herdsman") throw absent;
    const file = path === piTarget || path === core;
    const symlink = alias !== undefined && path === "/usr/local/share";
    const stat = path === untrusted?.path ? untrusted : undefined;
    return {
      uid: stat?.uid ?? (path === root ? 0 : options.uid),
      mode: stat?.mode ?? 0o755,
      isFile: () => file && !stat?.notFile,
      isDirectory: () => !file && !symlink,
      isSymbolicLink: () => symlink,
    };
  });
  t.mock.method(fs, "statSync", (path: string, options: { throwIfNoEntry: boolean }) => {
    assert.equal(path, "/usr/local/share");
    if (alias === "directory") return { isDirectory: () => true };
    if (options?.throwIfNoEntry !== false) throw absent;
    return undefined;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  for (const [platform, expectedCore] of [
    ["darwin", join(home, ".local/share/herdr-core/current/Contents/MacOS/herdr-core")],
    ["linux", join(home, ".local/bin/herdr-core")],
  ] as const) {
    lookup.mock.resetCalls();
    assert.deepEqual(resolveTrustedCoreInstallations({ ...options, platform }), { pi, core });
    assert.equal(lookup.mock.calls.at(-1)?.arguments[0], expectedCore);
  }

  const resolve = () => resolveTrustedCoreInstallations({ ...options, platform: "linux" });
  alias = "directory";
  assert.deepEqual(resolve(), { pi, core });
  alias = "dangling";
  assert.throws(resolve, /invalid image contract directory/);
  alias = undefined;
  for (untrusted of [
    { path: pi, mode: 0o644 },
    { path: core, mode: 0o4755 },
    { path: core, mode: 0o2755 },
    { path: core, mode: 0o775 },
    { path: core, uid: 1001 },
    { path: core, notFile: true },
  ])
    assert.throws(resolve, /untrusted installed executable/);
  for (untrusted of [
    { path: home, mode: 0o777 },
    { path: join(root, "home"), uid: 1001 },
  ])
    assert.throws(resolve, /untrusted executable directory/);
  untrusted = undefined;
  piTarget = join(home, ".local/share/pi/install/releases/1.9.0/node_modules/.bin/pi");
  lookup.mock.resetCalls();
  assert.throws(resolve, /not the supported native Pi release/);
  assert.equal(lookup.mock.calls.length, 2, "wrong Pi must be refused before Core lookup");
  assert.throws(
    () => resolveTrustedCoreInstallations({ ...options, platform: "win32" }),
    /unsupported native Pi installation platform/,
  );
});

test("image admission binds only the trusted image or exact updater selection and actual version", (t) => {
  const { pi: piVersion, herdrCore } = packageMetadata.piHerdsman.runtime;
  const home = join("/home", "user");
  const options = { home, uid: 1000, platform: "linux", piVersion } as const;
  const root = join(home, ".local/share/pi-herdsman/pi");
  const current = join(root, "current");
  const target = "releases/" + piVersion + "-aB012Z";
  const selected = join(root, target, "pi");
  const bundled = "/opt/pi/pi";
  const core = "/opt/herdr-core/herdr-core";
  const pins = { schemaVersion: 1, piVersion, coreVersion: herdrCore.version };
  let contract = JSON.stringify(pins);
  let link: string | undefined;
  let actual = piVersion;
  let redirect: string | undefined;
  let denied: string | undefined;
  let unsafe: { path: string; uid?: number; mode?: number; symlink?: boolean } | undefined;
  t.mock.method(fs, "lstatSync", (path: string) => {
    if (path === denied) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    if (path === current && link === undefined) throw absent;
    const override = path === unsafe?.path ? unsafe : undefined;
    const file = [record, core, bundled, selected].includes(path);
    const symlink = override?.symlink ?? path === current;
    return {
      uid: override?.uid ?? (path.startsWith(home) ? options.uid : 0),
      mode: override?.mode ?? (symlink ? 0o777 : file ? 0o555 : 0o755),
      isFile: () => file && !symlink,
      isDirectory: () => !file && !symlink,
      isSymbolicLink: () => symlink,
    };
  });
  t.mock.method(fs, "realpathSync", (path: string) => {
    if (path === join(root, "releases", piVersion + "-broken", "pi")) throw absent;
    return path === redirect ? "/other/pi" : path;
  });
  t.mock.method(fs, "readFileSync", (path: string) => {
    assert.equal(path, record);
    return contract;
  });
  t.mock.method(fs, "readlinkSync", (path: string) => {
    assert.equal(path, current);
    return link;
  });
  const probes: string[] = [];
  t.mock.method(childProcess, "spawnSync", (file: string, args: string[]) => {
    assert.deepEqual(args, ["--version"]);
    probes.push(file);
    return { status: 0, stdout: actual + "\n" };
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const resolve = () => resolveTrustedCoreInstallations(options);
  for (denied of [record, current]) assert.throws(resolve, { code: "EACCES" });
  denied = undefined;
  redirect = record;
  assert.throws(resolve, /untrusted image contract/);
  redirect = undefined;
  for (contract of [
    "{",
    JSON.stringify({ ...pins, coreVersion: "0.0.1" }),
    JSON.stringify({ ...pins, piVersion: "0.0.1" }),
  ])
    assert.throws(resolve, /image/);
  contract = JSON.stringify(pins);
  for (unsafe of [
    { path: record, symlink: true },
    { path: record, uid: options.uid },
    { path: "/usr/local/share", mode: 0o775 },
    { path: bundled, uid: options.uid },
    { path: root, symlink: true },
  ])
    assert.throws(resolve, /untrusted/);
  unsafe = undefined;
  assert.deepEqual(probes, []);
  assert.deepEqual(resolve(), { pi: bundled, core });
  assert.deepEqual(probes, [bundled]);
  unsafe = { path: core, uid: options.uid };
  assert.throws(resolve, /untrusted/);
  unsafe = undefined;
  probes.length = 0;

  for (link of ["../" + target, "/" + target, target + "/child", "releases/0.0.1-aB012Z"])
    assert.throws(resolve, /select Pi/);
  link = "releases/" + piVersion + "-broken";
  assert.throws(resolve, { code: "ENOENT" });
  link = target;
  unsafe = { path: current, symlink: false };
  assert.throws(resolve, /invalid Pi selection/);
  unsafe = { path: selected, mode: 0o775 };
  assert.throws(resolve, /untrusted/);
  unsafe = undefined;
  redirect = selected;
  assert.throws(resolve, /redirected/);
  redirect = undefined;
  const installation = coreInstallation(options);
  assert.throws(() => resolveTrustedCorePi(installation, bundled), /running Pi does not match/);
  assert.throws(
    () => verifyCoreImageSelection(installation, { pi: bundled, core }),
    /installation changed/,
  );
  assert.deepEqual(probes, [], "never execute an untrusted or mismatched selection");
  actual = "0.0.1";
  assert.throws(resolve, /cannot verify selected Pi version/);
  actual = piVersion;
  assert.deepEqual(resolve(), { pi: selected, core });
  assert.deepEqual(probes, [selected, selected]);
});
