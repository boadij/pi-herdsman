import assert from "node:assert/strict";
import * as realChildProcess from "node:child_process";
import { fstatSync, mkdtempSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

let events: string[] | undefined;
let traceFd: number | undefined;
const diagnostic = "fatal: detected dubious ownership in repository at '/repo'";
mock.module("node:child_process", {
  namedExports: {
    ...realChildProcess,
    execFileSync(
      _git: string,
      _args: string[],
      options: { env: NodeJS.ProcessEnv; stdio: (string | number)[] },
    ) {
      if (events) {
        const fd = options.stdio[3];
        if (typeof fd === "number") {
          assert.equal(options.env.GIT_TRACE2_EVENT, "3");
          assert.equal(fstatSync(fd).nlink, 0);
          traceFd = fd;
          for (const event of events)
            writeSync(fd, JSON.stringify({ event, sid: "private", argv: ["SECRET"] }) + "\n");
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
      [true, ["start", "exit"], "git-timeout-trace-exit"],
      [true, ["start"], "git-timeout-trace-start"],
      [true, [], "git-timeout-trace-unobserved"],
      [false, ["start"], "git-timeout"],
    ] as const) {
      events = [...records];
      traceFd = undefined;
      assert.throws(
        () => discoverAgentDefinitions({ projectRoot: process.cwd(), traceGit }),
        (error: unknown) =>
          error instanceof RepositoryDiscoveryError &&
          error.reason === reason &&
          !String(error).includes("SECRET"),
      );
      if (traceGit) assert.throws(() => fstatSync(traceFd!), { code: "EBADF" });
      else assert.equal(traceFd, undefined);
    }
  } finally {
    events = undefined;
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
