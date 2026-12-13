import assert from "node:assert/strict";
import * as realChildProcess from "node:child_process";
import { fstatSync, mkdtempSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

let sample: string | undefined;
let resultFd: number | undefined;
mock.module("./herdr-core-process.ts", {
  namedExports: { trustedHelper: () => "/trusted/helper" },
});
let traceFd: number | undefined;
const diagnostic = "fatal: detected dubious ownership in repository at '/repo'";
mock.module("node:child_process", {
  namedExports: {
    ...realChildProcess,
    spawn(helper: string, args: string[], options: { stdio: [string, number, string] }) {
      assert.equal(helper, "/trusted/helper");
      assert.deepEqual(args, ["sample-discovery"]);
      resultFd = options.stdio[1];
      if (sample) writeSync(resultFd, sample);
      return { on: () => undefined };
    },
    execFileSync(
      _git: string,
      _args: string[],
      options: { env: NodeJS.ProcessEnv; stdio: (string | number)[] },
    ) {
      if (sample !== undefined) {
        const fd = options.stdio[3];
        if (typeof fd === "number") {
          assert.equal(options.env.GIT_TRACE2_EVENT, process.env.GIT_TRACE2_EVENT);
          assert.equal(fstatSync(fd).nlink, 0);
          traceFd = fd;
          assert.equal(fstatSync(fd).ino, fstatSync(resultFd!).ino);
          assert.throws(() => writeSync(fd, "G"));
        }
        throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
      }
      const error = new Error("git failed") as Error & {
        status: number;
        stderr: Buffer;
      };
      error.status = 128;
      error.stderr = Buffer.from(`${diagnostic}\n`);
      throw error;
    },
  },
});

const { RepositoryDiscoveryError } = await import("./git.ts");
const { discoverAgentDefinitions } = await import("./agent-definitions.ts");

test("definition Git timeout evidence is private and scoped to the failing invocation", () => {
  try {
    for (const [traceGit, records, reason] of [
      [true, "L", "git-timeout-sample-launcher"],
      [true, "G", "git-timeout-sample-git"],
      [true, "", "git-timeout-sample-unknown"],
      [true, "GSECRET", "git-timeout-sample-unknown"],
      [true, "X", "git-timeout-sample-unknown"],
      [false, "G", "git-timeout"],
    ] as const) {
      sample = records;
      traceFd = undefined;
      resultFd = undefined;
      assert.throws(
        () => discoverAgentDefinitions({ projectRoot: process.cwd(), traceGit }),
        (error: unknown) =>
          error instanceof RepositoryDiscoveryError &&
          error.reason === reason &&
          !String(error).includes("SECRET"),
      );
      for (const fd of [traceFd, resultFd]) {
        if (traceGit) assert.throws(() => fstatSync(fd!), { code: "EBADF" });
        else assert.equal(fd, undefined);
      }
    }
  } finally {
    sample = undefined;
  }
});

test("private definition discovery reports unexpected Git status-128 failures", () => {
  const project = mkdtempSync(join(tmpdir(), "pi-herdsman-git-error-"));
  try {
    assert.throws(
      () => discoverAgentDefinitions({ projectRoot: project }),
      (error: unknown) => error instanceof Error && error.message.includes(diagnostic),
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
