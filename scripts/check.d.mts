import type { StdioOptions } from "node:child_process";

export const CHECK_TIMEOUT_MS: 360_000;

type ActiveProcessCleanup =
  | {
      forceSent: boolean;
      runnerGone: boolean;
      treeGone: undefined;
      cleanupError: string | undefined;
      termSent?: never;
      killSent?: never;
    }
  | {
      termSent: boolean;
      killSent: boolean;
      treeGone: boolean;
      cleanupError: string | undefined;
      forceSent?: never;
      runnerGone?: never;
    };

type SuccessfulTimeoutCleanup =
  | {
      forceSent: boolean;
      runnerGone: true;
      treeGone: undefined;
      cleanupError: undefined;
      termSent?: never;
      killSent?: never;
    }
  | {
      termSent: boolean;
      killSent: boolean;
      treeGone: true;
      cleanupError: undefined;
      forceSent?: never;
      runnerGone?: never;
    };

type NoCleanup = {
  forceSent?: never;
  runnerGone?: never;
  termSent?: never;
  killSent?: never;
  treeGone?: never;
  cleanupError?: never;
};

type NoProcessCleanup =
  | {
      forceSent: false;
      treeGone: true;
      cleanupError: undefined;
      runnerGone?: never;
      termSent?: never;
      killSent?: never;
    }
  | {
      termSent: false;
      killSent: false;
      treeGone: true;
      cleanupError: undefined;
      forceSent?: never;
      runnerGone?: never;
    };

type CloseResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

type RunnerResult =
  | ({
      ok: true;
      kind?: never;
      label: string;
      pid: number;
      close: CloseResult;
      timedOut?: never;
      diagnostic?: never;
    } & NoCleanup)
  | ({
      ok: false;
      kind: "suite-timeout";
      label: string;
      diagnostic: string;
      pid?: never;
      close?: never;
      timedOut?: never;
    } & NoCleanup)
  | ({
      ok: false;
      kind: "suite-timeout";
      label: string;
      pid: number;
      timedOut: true;
      close: CloseResult;
      diagnostic: string;
    } & SuccessfulTimeoutCleanup)
  | ({
      ok: false;
      kind: "suite-timeout-cleanup-failed";
      label: string;
      pid: number;
      timedOut: true;
      close: CloseResult | undefined;
      diagnostic: string;
    } & ActiveProcessCleanup)
  | ({
      ok: false;
      kind: "spawn-failed";
      label: string;
      close: CloseResult | undefined;
      diagnostic: string;
      timedOut?: never;
    } & ((ActiveProcessCleanup & { pid: number }) | (NoProcessCleanup & { pid?: never })))
  | {
      ok: false;
      kind: "leaked-process-tree";
      label: string;
      pid: number;
      close: CloseResult;
      diagnostic: string;
      timedOut?: never;
      forceSent?: never;
      runnerGone?: never;
      treeGone: true;
      cleanupError: string | undefined;
      termSent: boolean;
      killSent: boolean;
    }
  | {
      ok: false;
      kind: "leaked-process-tree-cleanup-failed";
      label: string;
      pid: number;
      close: CloseResult;
      diagnostic: string;
      timedOut?: never;
      forceSent?: never;
      runnerGone?: never;
      treeGone: false;
      cleanupError: string | undefined;
      termSent: boolean;
      killSent: boolean;
    }
  | ({
      ok: false;
      kind: "test-runner-failed";
      label: string;
      pid: number;
      close: CloseResult;
      diagnostic: string;
      timedOut?: never;
    } & NoCleanup);

export function runTestRunner(
  args: readonly string[],
  deadline: number | Promise<number>,
  label?: string,
  stdio?: StdioOptions,
): Promise<RunnerResult>;

export function runCheck(
  args?: readonly string[],
): Promise<RunnerResult | { ok: false; kind: "usage"; diagnostic: string }>;
