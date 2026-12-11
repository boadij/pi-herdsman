import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, parse } from "node:path";
import test from "node:test";
import { resolveTrustedCoreInstallations } from "./core-installation.ts";

test("resolves native Pi and Core only from trusted pinned installations", (t) => {
  const { root } = parse(process.cwd());
  const options = { home: join(root, "home-link"), uid: 1000, piVersion: "1.9.0" };
  const home = join(root, "home", "user");
  const pi = join(home, ".local/share/pi/versions/1.9.0/pi");
  const core = join(home, ".local/share/herdr-core/0.1.23/herdr-core");
  let piTarget = pi;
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
    const file = path === piTarget || path === core;
    const stat = path === untrusted?.path ? untrusted : undefined;
    return {
      uid: stat?.uid ?? (path === root ? 0 : options.uid),
      mode: stat?.mode ?? 0o755,
      isFile: () => file && !stat?.notFile,
      isDirectory: () => !file,
    };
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
