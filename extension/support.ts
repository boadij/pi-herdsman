import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import os, { tmpdir } from "node:os";
import { mock, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Component, TUI } from "@earendil-works/pi-tui";
import {
  clampThinkingLevel,
  getCurrentSystemMessage,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import {
  Theme as PiTheme,
  resolveCliModel,
  type ExtensionContext,
  type SessionEntry,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import packageMetadata from "../package.json" with { type: "json" };
import type { RequestRecord, ResultRecord, ManagedAgentState } from "./mailbox.ts";
import { assignmentLockPath, waitForAssignmentLock } from "./lock.ts";
import { runtimeBuild, sameRuntimeBuild } from "./compatibility.ts";
import { herdsmanTempRoot } from "./storage.ts";

export const watchedMailboxDirectories = new Map<string, Set<Function>>();
export let failNextMailboxWatch = false;
export const MANAGED_AGENT_BOOTSTRAP_EVENT = "pi-herdsman:managed-agent-bootstrap";
export const projectContextCwds: string[] = [];
export const nativeSessions = new Map<
  string,
  {
    id: string;
    path: string;
    entries?: unknown[];
    contextEntries?: unknown[];
    cwd?: string;
    sessionDir?: string;
    sessionName?: string;
  }
>();
const fakeThemeColors = {
  accent: "",
  border: "",
  borderAccent: "",
  borderMuted: "",
  success: "",
  error: "",
  warning: "",
  muted: "",
  dim: "",
  text: "",
  thinkingText: "",
  scrollbarTrack: "",
  scrollbarThumb: "",
  selectedBg: "",
  searchMatchBg: "",
  searchMatchText: "",
  userMessageBg: "",
  userMessageText: "",
  customMessageBg: "",
  customMessageText: "",
  customMessageLabel: "",
  toolPendingBg: "",
  toolSuccessBg: "",
  toolErrorBg: "",
  toolTitle: "",
  toolOutput: "",
  mdHeading: "",
  mdLink: "",
  mdLinkUrl: "",
  mdCode: "",
  mdCodeBlock: "",
  mdCodeBlockBorder: "",
  mdQuote: "",
  mdQuoteBorder: "",
  mdHr: "",
  mdListBullet: "",
  toolDiffAdded: "",
  toolDiffRemoved: "",
  toolDiffContext: "",
  syntaxComment: "",
  syntaxKeyword: "",
  syntaxFunction: "",
  syntaxVariable: "",
  syntaxString: "",
  syntaxNumber: "",
  syntaxType: "",
  syntaxOperator: "",
  syntaxPunctuation: "",
  thinkingOff: "",
  thinkingMinimal: "",
  thinkingLow: "",
  thinkingMedium: "",
  thinkingHigh: "",
  thinkingXhigh: "",
  thinkingMax: "",
  bashMode: "",
};
const fakeTheme = new PiTheme(fakeThemeColors, fakeThemeColors, "truecolor");
const { SessionManager: nativeSessionManager, SettingsManager } =
  await import("@earendil-works/pi-coding-agent");
export let sessionOpenError: unknown;
export let failNextMailboxWrite = false;
export let failNextRequestRemoval = false;
export let failNextResultRemoval = false;
export let failProjectMessageRemoval = false;
let retirementFailure: "rename" | "sync" | undefined;
let failRetirementSync = false;
export let resultRemovalAttempts = 0;
export let agentDefinitionReadCount = 0;
export let configReadHook: (() => void) | undefined;
export let agentStateReadHook: ((path: string) => void) | undefined;
let statOwnerOverride: { path: string; uid: number } | undefined;
export let fileReadHook: ((path: unknown) => void) | undefined;

export function emitMailboxChange(directory: string, filename?: string): void {
  for (const listener of watchedMailboxDirectories.get(directory) ?? [])
    listener("rename", filename);
}

export function emitMailboxWatchError(
  directory: string,
  error = new Error("injected mailbox watcher failure"),
): void {
  for (const listener of watchedMailboxDirectories.get(directory) ?? [])
    (listener as { emitError?: (error: unknown) => void }).emitError?.(error);
}

export type WidgetComponent = {
  render(width: number): string[];
  invalidate(): void;
};
export type WidgetContent =
  | undefined
  | string[]
  | ((tui: { requestRender(): void }, theme: unknown) => WidgetComponent);

function assertWidgetContent(content: unknown): void {
  if (content === undefined) return;
  if (Array.isArray(content)) {
    assert.ok(content.every((line) => typeof line === "string"));
    return;
  }
  assert.equal(typeof content, "function", "invalid widget content");
  const component = (
    content as (tui: { requestRender(): void }, theme: unknown) => WidgetComponent
  )({ requestRender: () => undefined }, { fg: (_color: string, text: string) => text });
  assert.equal(typeof component?.render, "function");
  assert.equal(typeof component?.invalidate, "function");
  assert.ok(Array.isArray(component.render(80)));
  component.invalidate();
}
export const realFs = await import("node:fs");
const systemTmpDir = tmpdir();
export const testTmpRoot = realFs.mkdtempSync(join(systemTmpDir, "pi-herdsman-test-"));
export const PI_AGENT_ROOT = realFs.mkdtempSync(join(systemTmpDir, "pi-herdsman-pi-agent-"));
process.env.TMPDIR = testTmpRoot;
// Keep account-scoped Manager authority isolated in each test-file process.
const testAccount = os.userInfo();
mock.method(os, "userInfo", () => ({ ...testAccount, homedir: PI_AGENT_ROOT }));
const {
  Key: tuiKey,
  fuzzyFilter: tuiFuzzyFilter,
  matchesKey: tuiMatchesKey,
  visibleWidth: tuiVisibleWidth,
} = await import("@earendil-works/pi-tui");
export { tuiVisibleWidth };
process.env.PI_CODING_AGENT_DIR = PI_AGENT_ROOT;
const extensionsDir = join(PI_AGENT_ROOT, "extensions");
realFs.mkdirSync(extensionsDir);
realFs.writeFileSync(
  join(extensionsDir, "herdr-agent-state.ts"),
  "export default function () {}\n",
);
export const PI_AGENTS_DIR = join(PI_AGENT_ROOT, "agents");
realFs.mkdirSync(PI_AGENTS_DIR);
realFs.writeFileSync(
  join(PI_AGENTS_DIR, "agent.md"),
  "---\nname: agent\n---\nagent instructions\n",
);
const {
  ModelRegistry: NativeModelRegistry,
  ModelRuntime: NativeModelRuntime,
  buildContextEntries: nativeBuildContextEntries,
  buildSessionProjection: nativeBuildSessionProjection,
  CURRENT_SESSION_VERSION: nativeCurrentSessionVersion,
  ProjectTrustStore: NativeProjectTrustStore,
  parseFrontmatter: nativeParseFrontmatter,
  parseSessionEntries: nativeParseSessionEntries,
  truncateTail: nativeTruncateTail,
} = await import("@earendil-works/pi-coding-agent");
const fakeModelRuntime = await NativeModelRuntime.create({
  authPath: join(testTmpRoot, "fake-auth.json"),
  modelsPath: null,
  refreshOnCreate: false,
});
const fakeModelRegistry = new NativeModelRegistry(fakeModelRuntime);
process.on("exit", () => {
  realFs.rmSync(testTmpRoot, { recursive: true, force: true });
  realFs.rmSync(PI_AGENT_ROOT, { recursive: true, force: true });
});
mock.module("node:fs", {
  namedExports: {
    appendFileSync: realFs.appendFileSync,
    accessSync: realFs.accessSync,
    constants: realFs.constants,
    closeSync: realFs.closeSync,
    chmodSync: realFs.chmodSync,
    existsSync: (path: string) => {
      if (path === join(PI_AGENT_ROOT, "pi-herdsman", "config.json")) configReadHook?.();
      return realFs.existsSync(path);
    },
    fstatSync: realFs.fstatSync,
    fsyncSync: (fd: number) => {
      if (failRetirementSync) {
        failRetirementSync = false;
        throw new Error("injected retirement sync failure");
      }
      return realFs.fsyncSync(fd);
    },
    mkdirSync: realFs.mkdirSync,
    lstatSync: new Proxy(realFs.lstatSync, {
      apply(target, _thisArg, args) {
        const stat = Reflect.apply(target, realFs, args);
        if (stat && statOwnerOverride && args[0] === statOwnerOverride.path)
          stat.uid = statOwnerOverride.uid;
        return stat;
      },
    }),
    openSync: realFs.openSync,
    opendirSync: realFs.opendirSync,
    readlinkSync: realFs.readlinkSync,
    readFileSync: new Proxy(realFs.readFileSync, {
      apply(target, _thisArg, args) {
        fileReadHook?.(args[0]);
        if (args[0] === join(PI_AGENT_ROOT, "pi-herdsman", "config.json")) configReadHook?.();
        if (typeof args[0] === "string" && args[0].startsWith(`${PI_AGENTS_DIR}${sep}`))
          agentDefinitionReadCount++;
        const result = Reflect.apply(target, realFs, args);
        if (typeof args[0] === "string" && args[0].endsWith(`${sep}state.json`))
          agentStateReadHook?.(args[0]);
        return result;
      },
    }),
    readSync: new Proxy(realFs.readSync, {
      apply(target, _thisArg, args) {
        fileReadHook?.(args[0]);
        return Reflect.apply(target, realFs, args);
      },
    }),
    readdirSync: realFs.readdirSync,
    realpathSync: realFs.realpathSync,
    renameSync: (source: string, destination: string) => {
      if (destination.includes(`${sep}retirements${sep}`)) {
        if (retirementFailure === "rename") throw new Error("injected retirement rename failure");
        realFs.renameSync(source, destination);
        if (retirementFailure === "sync") failRetirementSync = true;
        return;
      }
      return realFs.renameSync(source, destination);
    },
    rmSync: (path: string, options?: any) => {
      if (failProjectMessageRemoval && String(path).includes(".messages"))
        throw new Error("injected project message removal failure");
      return realFs.rmSync(path, options);
    },
    rmdirSync: realFs.rmdirSync,
    statSync: realFs.statSync,
    unlinkSync: (path: string) => {
      const name = basename(path);
      if (failProjectMessageRemoval && path.includes(".messages") && name.endsWith(".json"))
        throw new Error("injected project message removal failure");
      if (failNextRequestRemoval && name.startsWith("request-")) {
        failNextRequestRemoval = false;
        throw new Error("injected request removal failure");
      }
      if (failNextResultRemoval && name.startsWith("result-")) {
        resultRemovalAttempts++;
        failNextResultRemoval = false;
        throw new Error("injected result removal failure");
      }
      if (name.startsWith("result-")) resultRemovalAttempts++;
      return realFs.unlinkSync(path);
    },
    writeFileSync: realFs.writeFileSync,
    writeSync: new Proxy(realFs.writeSync, {
      apply(target, _thisArg, args) {
        if (failNextMailboxWrite) {
          failNextMailboxWrite = false;
          throw new Error("injected mailbox state write failure");
        }
        return Reflect.apply(target, realFs, args);
      },
    }),
    watch: (directory: string, _options: unknown, listener: Function) => {
      if (failNextMailboxWatch) {
        failNextMailboxWatch = false;
        throw new Error("injected mailbox watcher creation failure");
      }
      const emitter = new EventEmitter();
      const callback = listener as Function & {
        emitError?: (error: unknown) => void;
      };
      callback.emitError = (error) => emitter.emit("error", error);
      const listeners = watchedMailboxDirectories.get(directory) ?? new Set();
      listeners.add(callback);
      watchedMailboxDirectories.set(directory, listeners);
      let closed = false;
      return Object.assign(emitter, {
        close() {
          if (closed) return;
          closed = true;
          listeners.delete(callback);
          if (!listeners.size) watchedMailboxDirectories.delete(directory);
        },
      });
    },
  },
});

export const {
  controlMarker,
  listAgentStates,
  readPendingAsk,
  readUnacknowledgedRequest,
  readRequest,
  readOwnerMessages,
  readResult,
  readAgentState,
  readAgentStartupOutcome,
  readAgentBootstrap,
  removeAgentBootstrap,
  writeAgentBootstrap,
  removeAsk,
  removeOwnerMessage,
  removeRequest,
  removeResult,
  MAILBOX_PROTOCOL_LIMIT_BYTES,
  resetAgentMailbox,
  agentMailboxPath,
  writeAsk,
  writeOwnerMessage,
  writeRequest: writeRequestRecord,
  writeResult: writeResultRecord,
  writeAgentState,
  writeAgentStartupOutcome,
} = await import("./mailbox.ts");

/** Test settlements copy the ownership scope from the persisted generation state. */
export function writeResult(path: string, result: ResultRecord): void {
  const state = readAgentState(path);
  writeResultRecord(path, {
    ...result,
    ...(result.rootSessionId === undefined && state?.rootSessionId
      ? { rootSessionId: state.rootSessionId }
      : {}),
  });
}

export function writeRequest(path: string, request: RequestRecord): void {
  writeRequestRecord(path, {
    ...request,
    build: request.build ?? HERDSMAN_BUILD,
  });
}

mock.module("@earendil-works/pi-coding-agent", {
  namedExports: {
    DynamicBorder: class {
      private readonly color: (text: string) => string;
      constructor(color = (text: string) => text) {
        this.color = color;
      }
      invalidate() {}
      render(width: number) {
        return [this.color("─".repeat(width))];
      }
    },
    resolveCliModel,
    DEFAULT_MAX_BYTES: 50 * 1024,
    DEFAULT_MAX_LINES: 2000,
    formatSize: (n: number) => `${n} B`,
    getMarkdownTheme: () => ({}),
    getSelectListTheme: () => ({
      selectedPrefix: (text: string) => text,
      selectedText: (text: string) => text,
      description: (text: string) => text,
      scrollInfo: (text: string) => text,
      noMatch: (text: string) => text,
    }),
    truncateHead: (text: string, options: { maxBytes?: number; maxLines?: number }) => {
      const lines = text.split("\n");
      const maxLines = options.maxLines ?? lines.length;
      const content = lines.slice(0, maxLines).join("\n");
      return {
        content,
        truncated: content !== text,
        totalLines: lines.length,
        outputLines: content ? content.split("\n").length : 0,
      };
    },
    truncateTail: nativeTruncateTail,
    truncateLine: (text: string) => ({ text, wasTruncated: false }),
    CONFIG_DIR_NAME: ".pi",
    buildContextEntries: nativeBuildContextEntries,
    buildSessionProjection: nativeBuildSessionProjection,
    CURRENT_SESSION_VERSION: nativeCurrentSessionVersion,
    getAgentDir: () => PI_AGENT_ROOT,
    ProjectTrustStore: NativeProjectTrustStore,
    SettingsManager,
    parseFrontmatter: nativeParseFrontmatter,
    parseSessionEntries: nativeParseSessionEntries,
    loadProjectContextFiles: ({ cwd }: { cwd: string }) => {
      projectContextCwds.push(cwd);
      return [];
    },
    SessionManager: {
      create: (...args: Parameters<typeof nativeSessionManager.create>) =>
        nativeSessionManager.create(...args),
      inMemory: (...args: any[]) => (nativeSessionManager as any).inMemory(...args),
      findById: (cwd: string, id: string, sessionDir?: string) =>
        [...nativeSessions.values()].find(
          (session) =>
            session.id === id &&
            session.cwd === cwd &&
            (session.sessionDir === undefined || session.sessionDir === sessionDir),
        )?.path ?? nativeSessionManager.findById(cwd, id, sessionDir),
      listAll: async () =>
        [...nativeSessions.values()].map((session) => ({
          id: session.id,
          cwd: session.cwd,
          path: session.path,
        })),
      open: (path: string) => {
        if (sessionOpenError !== undefined) throw sessionOpenError;
        const session = [...nativeSessions.values()].find(
          (item) =>
            item.path === path ||
            (realFs.existsSync(item.path) && realFs.realpathSync(item.path) === path),
        );
        if (!session && realFs.existsSync(path)) return nativeSessionManager.open(path);
        return {
          getSessionId: () => session?.id ?? DEFAULT_PI_SESSION_ID,
          getSessionFile: () => session?.path,
          getHeader: () => (session ? { cwd: session.cwd } : null),
          getCwd: () => resolve(session?.cwd || process.cwd()),
          getSessionName: () => session?.sessionName,
          getEntries: () =>
            session?.entries ?? [
              {
                type: "custom",
                customType: "pi-herdsman-agent-definition",
                data: {
                  sessionId: session?.id ?? DEFAULT_PI_SESSION_ID,
                  definition: "agent",
                  label: "agent",
                },
              },
            ],
          getBranch: () => session?.entries ?? [],
          appendCustomEntry: (customType: string, data: unknown) => {
            session?.entries?.push({ type: "custom", customType, data });
          },
          buildContextEntries: () =>
            session?.contextEntries ??
            session?.entries ?? [
              {
                type: "custom",
                customType: "pi-herdsman-agent-definition",
                data: {
                  sessionId: session?.id ?? DEFAULT_PI_SESSION_ID,
                  definition: "agent",
                  label: "agent",
                },
              },
            ],
        };
      },
    },
  },
});
mock.module("@earendil-works/pi-tui", {
  namedExports: {
    MouseRegion: class {
      private readonly child: any;
      private readonly onMouse: (event: any) => unknown;
      constructor(child: any, onMouse: (event: any) => unknown) {
        this.child = child;
        this.onMouse = onMouse;
      }
      render(width: number) {
        return this.child.render(width);
      }
      handleMouse(event: any) {
        return this.child.handleMouse?.(event) ?? this.onMouse(event);
      }
      invalidate() {
        this.child.invalidate();
      }
    },
    Container: class {
      children: any[] = [];
      addChild(child: any) {
        this.children.push(child);
      }
      clear() {
        this.children = [];
      }
      invalidate() {}
      render(width: number) {
        return this.children.flatMap((child) => child.render(width));
      }
    },
    Box: class {
      private readonly children: any[] = [];
      private readonly paddingX: number;
      private readonly paddingY: number;
      private readonly bgFn: (text: string) => string;
      constructor(paddingX = 0, paddingY = 0, bgFn: (text: string) => string = (text) => text) {
        this.paddingX = paddingX;
        this.paddingY = paddingY;
        this.bgFn = bgFn;
      }
      addChild(child: any) {
        this.children.push(child);
      }
      render(width: number) {
        const innerWidth = Math.max(0, width - this.paddingX * 2);
        const content = this.children.flatMap((child) => child.render(innerWidth));
        const blank = "".padEnd(Math.max(0, innerWidth));
        return [
          ...Array.from({ length: this.paddingY }, () => this.bgFn(blank.padEnd(width))),
          ...content.map((line: string) =>
            this.bgFn(`${"".padEnd(this.paddingX)}${line}${"".padEnd(this.paddingX)}`),
          ),
          ...Array.from({ length: this.paddingY }, () => this.bgFn(blank.padEnd(width))),
        ];
      }
    },
    Text: class {
      text: string;
      constructor(text: string) {
        this.text = text;
      }
      setText(text: string) {
        this.text = text;
      }
      render(_width: number) {
        return this.text.split("\n");
      }
    },
    Input: class {
      private value = "";
      focused = false;
      onSubmit?: (value: string) => void;
      onEscape?: () => void;
      getValue() {
        return this.value;
      }
      setValue(value: string) {
        this.value = value;
      }
      handleInput(data: string) {
        if (tuiMatchesKey(data, tuiKey.enter)) this.onSubmit?.(this.value);
        else if (tuiMatchesKey(data, tuiKey.escape)) this.onEscape?.();
        else if (data === "\u007f") this.value = this.value.slice(0, -1);
        else if (data.length === 1 && data >= " ") this.value += data;
      }
      invalidate() {}
      render(_width: number) {
        return [this.value];
      }
    },
    Markdown: class {
      private readonly text: string;
      constructor(text: string) {
        this.text = text;
      }
      invalidate() {}
      render(_width: number) {
        return this.text.split("\n");
      }
    },
    Spacer: class {
      private readonly height: number;
      constructor(height = 1) {
        this.height = height;
      }
      invalidate() {}
      render(_width: number) {
        return Array.from({ length: this.height }, () => "");
      }
    },
    SelectList: class {
      private index = 0;
      private readonly items: any[];
      onSelect?: (item: any) => void;
      onCancel?: () => void;
      onSelectionChange?: (item: any) => void;
      constructor(items: any[]) {
        this.items = items;
      }
      setSelectedIndex(index: number) {
        this.index = Math.max(0, Math.min(index, this.items.length - 1));
      }
      getSelectedItem() {
        return this.items[this.index] ?? null;
      }
      invalidate() {}
      render(_width: number) {
        return this.items.map(
          (item, index) =>
            `${index === this.index ? "→ " : "  "}${item.label}${
              item.description ? `  ${item.description}` : ""
            }`,
        );
      }
      handleInput(data: string) {
        if (tuiMatchesKey(data, tuiKey.enter)) this.onSelect?.(this.getSelectedItem());
        else if (tuiMatchesKey(data, tuiKey.escape)) this.onCancel?.();
        else if (tuiMatchesKey(data, tuiKey.down)) {
          this.index = Math.min(this.items.length - 1, this.index + 1);
          this.onSelectionChange?.(this.getSelectedItem());
        } else if (tuiMatchesKey(data, tuiKey.up)) {
          this.index = Math.max(0, this.index - 1);
          this.onSelectionChange?.(this.getSelectedItem());
        }
      }
    },
    fuzzyFilter: tuiFuzzyFilter,
    truncateToWidth: (text: string, width: number) => text.slice(0, width),
    Key: tuiKey,
    matchesKey: tuiMatchesKey,
    visibleWidth: tuiVisibleWidth,
  },
});
mock.module("@earendil-works/pi-ai", {
  namedExports: {
    clampThinkingLevel,
    getCurrentSystemMessage,
    contentText: (content: string | readonly { type: string; text: string }[], separator = "\n") =>
      typeof content === "string"
        ? content
        : content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join(separator),
    StringEnum: (values: readonly string[]) => ({
      type: "string",
      enum: [...values],
    }),
    getSupportedThinkingLevels: (model: { reasoning: boolean }) =>
      model.reasoning ? ["off", "minimal", "low", "medium", "high"] : ["off"],
  },
});
mock.module("typebox", {
  namedExports: {
    Type: {
      Object: (properties: Record<string, { "~optional"?: boolean }>, options: object = {}) => {
        const required = Object.keys(properties).filter((key) => !properties[key]?.["~optional"]);
        return {
          type: "object",
          ...(required.length ? { required } : {}),
          properties,
          ...options,
        };
      },
      Optional: (value: object) =>
        Object.defineProperty({ ...value }, "~optional", { value: true }),
      String: (options: object = {}) => ({ type: "string", ...options }),
      Boolean: (options: object = {}) => ({ type: "boolean", ...options }),
      Literal: (value: string) => ({ type: "string", const: value }),
      Union: (schemas: unknown[]) => ({ anyOf: schemas }),
      Number: (options: object = {}) => ({ type: "number", ...options }),
      Integer: (options: object = {}) => ({ type: "integer", ...options }),
      Array: (items: unknown, options: object = {}) => ({
        type: "array",
        items,
        ...options,
      }),
    },
  },
});

const { resolveAssignmentSession: resolveOwnedAssignmentSession, sessionAgentIdentity } =
  await import("./agent-controller.ts");
const { sessionContextRetired, registerManagedAgentContextHandlers } =
  await import("./managed-agent-runtime.ts");
const { default: registerExtension, registerExtensionForTest } = await import("./index.ts");
const { readEffectiveConfig } = await import("./config.ts");
export function resolveAssignmentSession(
  ctx: import("@earendil-works/pi-coding-agent").ExtensionContext,
  raw: string,
) {
  return resolveOwnedAssignmentSession(ctx, raw, {
    contextRetirementForSession: (context, manager) =>
      resolve(context.cwd) === resolve(manager.getCwd())
        ? readEffectiveConfig(context).contextRetirement
        : undefined,
    isContextRetired: (manager) =>
      sessionContextRetired(manager.getEntries(), manager.getSessionId()),
  });
}
export { sessionAgentIdentity };
export { registerExtension };
export { registerExtensionForTest };
export { sessionContextRetired };
export { registerManagedAgentContextHandlers };
export const HERDSMAN_EXTENSION_PATH = fileURLToPath(new URL("./index.ts", import.meta.url));
export const HERDSMAN_BUILD = runtimeBuild(packageMetadata.version, HERDSMAN_EXTENSION_PATH);
export const OTHER_HERDSMAN_BUILD = {
  ...HERDSMAN_BUILD,
  sha256:
    HERDSMAN_BUILD.sha256[0] === "0"
      ? `1${HERDSMAN_BUILD.sha256.slice(1)}`
      : `0${HERDSMAN_BUILD.sha256.slice(1)}`,
};
export const { herdrAgentAlias: runScopedHerdrAlias } = await import("./herdr.ts");
export const {
  StatusWidget,
  formatAgentDefinitions,
  buildStatusRows,
  truncateModelText,
  visibleWidth,
} = await import("./presentation.ts");
export const { agentDefinitionMetadata, discoverAgent, discoverAgentDefinitions } =
  await import("./agent-definitions.ts");

export type Context = {
  cwd: string;
  hasUI: boolean;
  mode: "tui" | "rpc";
  isProjectTrusted: () => boolean;
  isIdle: () => boolean;
  abort: () => void;
  getContextUsage: () => { tokens: number; contextWindow: number };
  sessionManager: {
    getSessionId: () => string;
    getSessionFile: () => string;
    getEntries: () => unknown[];
    getBranch: () => unknown[];
  };
  ui: {
    notify: () => void;
    select: () => Promise<string>;
    setWidget?: (key: string, content: WidgetContent) => void;
    custom?: (...args: unknown[]) => Promise<unknown>;
  };
};

export const WORKSPACE = `registered-test-workspace-${randomUUID()}`;
export const LEAD_SESSION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const NON_PI_AGENT = "legacy-root";
export const AGENT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const REQUEST_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
export const DEFAULT_PI_SESSION_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
export const PARENT_SESSION_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
export const CHILD_SESSION_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";

export type FixtureIdentity = {
  paneId: string;
  tabId: string;
  piSessionId: string;
  piSessionFile: string;
};

export const defaultFixtureIdentity: FixtureIdentity = {
  paneId: "registered-pane",
  tabId: "registered-tab",
  piSessionId: DEFAULT_PI_SESSION_ID,
  piSessionFile: "/tmp/registered-agent.jsonl",
};

export function recoveryIdentity(label: string): FixtureIdentity {
  return {
    paneId: `${label}-pane`,
    tabId: `${label}-tab`,
    piSessionId: DEFAULT_PI_SESSION_ID,
    piSessionFile: `/tmp/${label}-agent.jsonl`,
  };
}

export function herdrAlias(label: string): string {
  return runScopedHerdrAlias(WORKSPACE, label, AGENT_ID);
}
export function isPreservePaneStop(args: string[]): boolean {
  return (
    args[0] === "agent" &&
    args[1] === "send-keys" &&
    args.includes("ctrl+c") &&
    args.includes("ctrl+d")
  );
}
export function isPaneClose(args: string[]): boolean {
  return args[0] === "pane" && args[1] === "close";
}
export function isTabClose(args: string[]): boolean {
  return args[0] === "tab" && args[1] === "close";
}
export function isAgentList(args: string[]): boolean {
  return args[0] === "agent" && args[1] === "list";
}
export function isApiSnapshot(args: readonly string[]): boolean {
  return args[0] === "api" && args[1] === "snapshot";
}
export function isTabList(args: string[]): boolean {
  return args[0] === "tab" && args[1] === "list";
}
export function isPaneList(args: string[]): boolean {
  return args[0] === "pane" && args[1] === "list";
}
export function isHerdrList(args: string[]): boolean {
  return isAgentList(args) || isTabList(args) || isPaneList(args);
}
export function delegationLockPathForTest(workspaceId: string, parentSessionId: string): string {
  return join(
    herdsmanTempRoot(),
    "locks",
    "delegation-" +
      createHash("sha256")
        .update(workspaceId + "\0" + parentSessionId)
        .digest("hex"),
  );
}

export function assignmentLockPathForTest(mailbox: string): string {
  return assignmentLockPath(mailbox);
}

export function fakeContext(
  entries: unknown[] = [],
  branch: unknown[] = entries,
): ExtensionContext {
  return {
    cwd: "/tmp",
    hasUI: false,
    mode: "tui",
    modelRegistry: fakeModelRegistry,
    model: undefined,
    scopedModels: [],
    signal: undefined,
    abort: () => undefined,
    isProjectTrusted: () => true,
    isIdle: () => true,
    hasPendingMessages: () => false,
    shutdown: () => undefined,
    waitForIdle: async () => undefined,
    compact: () => undefined,
    getSystemPrompt: () => "",
    getContextUsage: () => ({ tokens: 2, contextWindow: 10, percent: null }),
    sessionManager: {
      getSessionId: () => LEAD_SESSION_ID,
      getSessionFile: () => "/tmp/root.jsonl",
      getSessionName: () => undefined,
      getHeader: () => null,
      getEntries: () => entries as SessionEntry[],
      getBranch: () => branch as SessionEntry[],
    } as unknown as ExtensionContext["sessionManager"],
    ui: {
      notify: () => undefined,
      select: async () => "tab",
      confirm: async () => true,
      input: async (): Promise<never> => {
        throw new Error("fakeContext: ui.input requires an explicit test override");
      },
      pasteToEditor: (): never => {
        throw new Error("fakeContext: ui.pasteToEditor requires an explicit test override");
      },
      setEditorText: (): never => {
        throw new Error("fakeContext: ui.setEditorText requires an explicit test override");
      },
      getEditorText: (): never => {
        throw new Error("fakeContext: ui.getEditorText requires an explicit test override");
      },
      editor: async (): Promise<never> => {
        throw new Error("fakeContext: ui.editor requires an explicit test override");
      },
      addAutocompleteProvider: (): never => {
        throw new Error(
          "fakeContext: ui.addAutocompleteProvider requires an explicit test override",
        );
      },
      setEditorComponent: () => undefined,
      getEditorComponent: (): never => {
        throw new Error("fakeContext: ui.getEditorComponent requires an explicit test override");
      },
      theme: fakeTheme,
      getAllThemes: (): never => {
        throw new Error("fakeContext: ui.getAllThemes requires an explicit test override");
      },
      getTheme: (): never => {
        throw new Error("fakeContext: ui.getTheme requires an explicit test override");
      },
      setTheme: (): never => {
        throw new Error("fakeContext: ui.setTheme requires an explicit test override");
      },
      getToolsExpanded: (): never => {
        throw new Error("fakeContext: ui.getToolsExpanded requires an explicit test override");
      },
      setToolsExpanded: () => undefined,
      onTerminalInput: (): never => {
        throw new Error("fakeContext: ui.onTerminalInput requires an explicit test override");
      },
      setStatus: () => undefined,
      setWorkingMessage: () => undefined,
      setWorkingVisible: () => undefined,
      setWorkingIndicator: () => undefined,
      setHiddenThinkingLabel: () => undefined,
      setWidget: (
        _key: string,
        content:
          | string[]
          | undefined
          | ((tui: TUI, theme: Theme) => Component & { dispose?(): void }),
      ) => assertWidgetContent(content),
      setFooter: () => undefined,
      setHeader: () => undefined,
      setTitle: () => undefined,
      custom: async (): Promise<never> => {
        throw new Error("fakeContext: ui.custom requires an explicit test override");
      },
    },
  } as ExtensionContext;
}
export function seedLeadRole(
  context: ReturnType<typeof fakeContext>,
  ordinaryExecution = true,
): void {
  const entries = context.sessionManager.getEntries() as any[];
  entries.push({
    type: "custom",
    customType: "pi-herdsman-role",
    data: {
      sessionId: context.sessionManager.getSessionId(),
      role: "lead",
      leadTools: ["read"],
    },
  });
  if (ordinaryExecution)
    entries.push({
      type: "custom",
      customType: "pi-herdsman-lead-execution",
      data: {
        sessionId: context.sessionManager.getSessionId(),
        mode: "orchestrate",
        leadTools: ["read"],
      },
    });
}

export function fakeAgentContext(
  entries: unknown[] = [],
  branch: unknown[] = entries,
): ExtensionContext {
  const context = fakeContext(entries, branch);
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    getSessionFile: () => "/tmp/registered-agent.jsonl",
  };
  return context;
}

export type ExecResult = {
  stdout: string;
  stderr: string;
  code: number;
  killed?: boolean;
};
export type ExecHandler = (
  command: string,
  args: string[],
  options?: { timeout?: number; signal?: AbortSignal },
) => ExecResult | Promise<ExecResult>;
type SyncExecHandler = (
  command: string,
  args: string[],
  options?: { timeout?: number; signal?: AbortSignal },
) => ExecResult;

const HERDR_STATUS_RESPONSE = JSON.stringify({
  client: { version: "0.9.1" },
  server: { running: true, compatible: true },
});
function herdrStatusResult(): ExecResult {
  return { stdout: HERDR_STATUS_RESPONSE, stderr: "", code: 0 };
}

export function nonGitWorkspaceResponse() {
  return {
    stdout: JSON.stringify({
      id: AGENT_ID,
      error: {
        code: "not_git_worktree",
        message: "Workspace is not a Git worktree",
      },
    }),
    stderr: "",
    code: 1,
  };
}

export function fakeChiefPi(options: Parameters<typeof fakePi>[0] = {}) {
  let fixture: ReturnType<typeof fakePi>;
  const initialTools = Array.isArray(options.activeTools) ? options.activeTools : [];
  fixture = fakePi({
    ...options,
    exec: async (command: string, args: string[], extra: any) => {
      const provided = await options.exec?.(command, args, extra);
      if (
        command === "herdr" &&
        args[0] === "worktree" &&
        args[1] === "list" &&
        (!provided || provided.stdout === "{}")
      )
        return nonGitWorkspaceResponse();
      if (
        provided &&
        !(
          command === "herdr" &&
          args[0] === "workspace" &&
          args[1] === "get" &&
          provided.stdout === "{}"
        )
      )
        return provided;
      return {
        stdout:
          command === "herdr" && args[0] === "workspace" && args[1] === "get"
            ? JSON.stringify({ id: AGENT_ID, result: { workspace: {} } })
            : command === "herdr" && isAgentList(args)
              ? JSON.stringify({ id: AGENT_ID, result: { agents: [] } })
              : command === "herdr" && isApiSnapshot(args)
                ? JSON.stringify({
                    id: AGENT_ID,
                    result: {
                      snapshot: { agents: [], panes: [], workspaces: [] },
                    },
                  })
                : "{}",
        stderr: "",
        code: 0,
      };
    },
    allTools: () =>
      [
        ...new Set([
          ...initialTools,
          ...(Array.isArray(options.allTools)
            ? options.allTools.map((tool: any) => tool.name)
            : []),
          "read",
          "bash",
          "ls",
          "find",
          "grep",
          "foreign_tool",
          "list_agents",
          "delegate_agent",
          "resume_agent",
          "steer_agent",
          "interrupt_agent",
          "reply_agent",
          "stop_agent",
          "inspect_agent",
          "read_agent_transcript",
          "message_manager",
          "list_peers",
          "message_peer",
          "list_staff",
          "inspect_staff",
          "read_staff_transcript",
          "message_staff",
          ...fixture.tools.map((tool) => tool.name),
        ]),
      ].map((name) => ({ name })),
  });
  return fixture;
}

export function fakePi(
  options: {
    exec?: ExecHandler;
    sendMessage?: (message: unknown) => void | Promise<void>;
    sendUserMessage?: (content: unknown, options?: unknown) => void;
    entries?: unknown[];
    activeTools?: string[] | (() => string[]);
    autoActivateRegisteredTools?: boolean;
    persistMessages?: boolean;
    sessionName?: string;
    thinkingLevel?: string;
    status?: ExecResult;
    allTools?: unknown[] | (() => unknown[]);
    flagValues?: ReadonlyMap<string, string | boolean>;
  } = {},
) {
  type StoredEventHandler = (event?: unknown, ctx?: ExtensionContext) => unknown;
  const events = new Map<string, StoredEventHandler[]>();
  const eventListeners = new Map<string, ((event: unknown) => unknown)[]>();
  const commands: string[] = [];
  const commandOptions = new Map<string, any>();
  const flagValues = new Map(options.flagValues);
  const entryRenderers: { customType: string; renderer: unknown }[] = [];
  const messageRenderers: { customType: string; renderer: unknown }[] = [];
  const tools: any[] = [];
  const calls: string[][] = [];
  const callResults: { args: string[]; succeeded: boolean; code?: number }[] = [];
  const execOptions: { timeout?: number; signal?: AbortSignal }[] = [];
  const entries = options.entries ?? [];
  let sessionName = options.sessionName;
  if (sessionName !== undefined)
    entries.push({ type: "session_info", id: randomUUID(), name: sessionName });
  const sent: unknown[] = [];
  const sentMessageCalls: { message: unknown; options?: unknown }[] = [];
  const sentUsers: unknown[] = [];
  const sentUserCalls: { content: unknown; options?: unknown }[] = [];
  let activeTools: string[] | undefined =
    typeof options.activeTools === "function" ? undefined : [...(options.activeTools ?? [])];
  const pi = {
    events: {
      on(name: string, handler: (event: unknown) => unknown) {
        eventListeners.set(name, [...(eventListeners.get(name) ?? []), handler]);
      },
      emit(name: string, event: any) {
        for (const handler of eventListeners.get(name) ?? []) handler(event);
      },
    },
    on(name: string, handler: StoredEventHandler) {
      events.set(name, [...(events.get(name) ?? []), handler]);
    },
    registerFlag(name: string, flag: { default?: string | boolean }) {
      if (!flagValues.has(name) && flag.default !== undefined) flagValues.set(name, flag.default);
    },
    getFlag(name: string) {
      return flagValues.get(name);
    },
    registerCommand(name: string, options: any) {
      commands.push(name);
      commandOptions.set(name, options);
    },
    registerTool(tool: unknown) {
      tools.push(tool);
      if (options.autoActivateRegisteredTools && (tool as any)?.name) {
        activeTools = [...new Set([...this.getActiveTools(), (tool as any).name])];
      }
    },
    registerMessageRenderer(customType: string, renderer: unknown) {
      messageRenderers.push({ customType, renderer });
    },
    registerEntryRenderer(customType: string, renderer: unknown) {
      entryRenderers.push({ customType, renderer });
    },
    getActiveTools() {
      return activeTools ? [...activeTools] : (options.activeTools as () => string[])();
    },
    setActiveTools(next: string[]) {
      activeTools = [...next];
    },
    getAllTools() {
      return typeof options.allTools === "function" ? options.allTools() : (options.allTools ?? []);
    },
    getSessionName() {
      return sessionName?.trim() || undefined;
    },
    setSessionName(name: string) {
      sessionName = name;
      entries.push({ type: "session_info", id: randomUUID(), name });
    },
    getThinkingLevel() {
      return options.thinkingLevel ?? "medium";
    },
    async exec(
      command: string,
      args: string[],
      execOptionsValue: { timeout?: number; signal?: AbortSignal } = {},
    ) {
      calls.push(args);
      execOptions.push(execOptionsValue);
      if (command === "herdr" && args[0] === "status" && args[1] === "--json") {
        const result = options.status ?? herdrStatusResult();
        callResults.push({ args, succeeded: true, code: result.code });
        return result;
      }
      try {
        const result = await (options.exec?.(command, args, execOptionsValue) ?? {
          stdout:
            command === "herdr" && isAgentList(args)
              ? JSON.stringify({ id: AGENT_ID, result: { agents: [] } })
              : command === "herdr" && isApiSnapshot(args)
                ? JSON.stringify({
                    id: AGENT_ID,
                    result: {
                      snapshot: { agents: [], panes: [], workspaces: [] },
                    },
                  })
                : "{}",
          stderr: "",
          code: 0,
        });
        // Generic executors model a non-project workspace unless they supply topology.
        if (
          command === "herdr" &&
          args[0] === "worktree" &&
          args[1] === "list" &&
          result.stdout === "{}"
        )
          result.stdout = JSON.stringify({
            id: AGENT_ID,
            error: {
              code: "not_git_worktree",
              message: "Fixture is outside a Git worktree",
            },
          });
        callResults.push({
          args,
          succeeded: result.code === 0,
          code: result.code,
        });
        return result;
      } catch (error) {
        callResults.push({ args, succeeded: false });
        throw error;
      }
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(message: unknown, sendOptions?: unknown) {
      sent.push(message);
      sentMessageCalls.push({ message, options: sendOptions });
      if (options.persistMessages) entries.push(message);
      return options.sendMessage?.(message);
    },
    sendUserMessage(content: unknown, sendOptions?: unknown) {
      sentUsers.push(content);
      sentUserCalls.push({ content, options: sendOptions });
      options.sendUserMessage?.(content, sendOptions);
    },
  };
  return {
    pi,
    events,
    commands,
    commandOptions,
    flagValues,
    entryRenderers,
    messageRenderers,
    tools,
    calls,
    callResults,
    execOptions,
    entries,
    sent,
    sentMessageCalls,
    sentUsers,
    sentUserCalls,
  };
}

export function invokeEventHandlers(
  pi: ReturnType<typeof fakePi>,
  name: string,
): (event?: unknown, ctx?: ExtensionContext) => Promise<unknown> {
  return async (event, ctx) => {
    let result: unknown;
    for (const handler of pi.events.get(name) ?? []) {
      const proposal = await handler(event, ctx);
      if (proposal !== undefined) result = proposal;
    }
    return result;
  };
}

export async function invokeChiefPrompt(
  pi: ReturnType<typeof fakePi>,
  event: unknown,
  ctx: ExtensionContext,
): Promise<string> {
  await invokeEventHandlers(pi, "before_agent_start")(event, ctx);
  const projection = (await invokeEventHandlers(pi, "context_with_system")(
    {
      type: "context_with_system",
      messages: [{ role: "system", content: "base", timestamp: 1 }],
    },
    ctx,
  )) as { messages?: Parameters<typeof getCurrentSystemPrompt>[0] } | undefined;
  assert.ok(projection?.messages);
  return getCurrentSystemPrompt(projection.messages);
}

export function stopSummary(pi: ReturnType<typeof fakePi>): string {
  const message = [...pi.sentMessageCalls]
    .reverse()
    .find((candidate: any) => candidate?.message?.customType === "pi-herdsman-stop-summary")
    ?.message as { details?: { summary?: unknown } } | undefined;
  return typeof message?.details?.summary === "string" ? message.details.summary : "";
}

export function setLeadEnvironment(): void {
  clearTestMailboxes();
  for (const entry of realFs.readdirSync(PI_AGENTS_DIR))
    if (entry.endsWith(".md")) realFs.rmSync(join(PI_AGENTS_DIR, entry));
  realFs.writeFileSync(
    join(PI_AGENTS_DIR, "agent.md"),
    "---\nname: agent\n---\nagent instructions\n",
  );
  realFs.writeFileSync(join(PI_AGENTS_DIR, "child.md"), "---\nname: child\n---\nchild\n");
  process.env.HERDR_ENV = "1";
  process.env.HERDR_WORKSPACE_ID = WORKSPACE;
  for (const key of [
    "PI_HERDSMAN_MAILBOX",
    "PI_HERDSMAN_RUN_ID",
    "PI_HERDSMAN_OWNER_SESSION_ID",
    "PI_HERDSMAN_ROOT_SESSION_ID",
    "PI_HERDSMAN_OWNER_DISPLAY",
    "PI_HERDSMAN_LABEL",
    "PI_HERDSMAN_WORKSPACE_ID",
    "PI_HERDSMAN_AGENT_DEFINITION",
    "PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS",
    "PI_HERDSMAN_DEPTH",
    "HERDR_PANE_ID",
  ])
    delete process.env[key];
  process.env.HERDR_SOCKET_PATH = join(testTmpRoot, `herdr-${randomUUID()}.sock`);
}

export function setAgentEnvironment(
  label = "registered-agent",
  allowedAgentDefinitions?: string[],
): string {
  clearTestMailboxes();
  for (const entry of realFs.readdirSync(PI_AGENTS_DIR))
    if (entry.endsWith(".md")) realFs.rmSync(join(PI_AGENTS_DIR, entry));
  realFs.writeFileSync(
    join(PI_AGENTS_DIR, "agent.md"),
    "---\nname: agent\n---\nagent instructions\n",
  );
  realFs.writeFileSync(join(PI_AGENTS_DIR, "child.md"), "---\nname: child\n---\nchild\n");
  const workspace = WORKSPACE;
  const mailbox = agentMailboxPath(workspace, label);
  process.env.HERDR_ENV = "1";
  process.env.HERDR_WORKSPACE_ID = workspace;
  if (!process.env.HERDR_SOCKET_PATH)
    process.env.HERDR_SOCKET_PATH = join(testTmpRoot, `herdr-${randomUUID()}.sock`);
  process.env.PI_HERDSMAN_MAILBOX = mailbox;
  process.env.PI_HERDSMAN_RUN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  process.env.PI_HERDSMAN_OWNER_SESSION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  process.env.PI_HERDSMAN_ROOT_SESSION_ID = LEAD_SESSION_ID;
  process.env.PI_HERDSMAN_OWNER_DISPLAY = "lead";
  process.env.PI_HERDSMAN_LABEL = label;
  process.env.PI_HERDSMAN_WORKSPACE_ID = workspace;
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "agent";
  delete process.env.PI_HERDSMAN_DEPTH;
  process.env.HERDR_PANE_ID = "registered-pane";
  if (allowedAgentDefinitions === undefined)
    delete process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS;
  else process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS = JSON.stringify(allowedAgentDefinitions);
  resetAgentMailbox(mailbox);
  return mailbox;
}

function clearTestMailboxes(): void {
  // Environment lifetime is not fixture lifetime: consumers are stopped by
  // their owning fixture/executor, never here, because tests legitimately
  // retain executors across environment resets.
  for (const { path, state } of listAgentStates())
    if (state.workspaceId === WORKSPACE) realFs.rmSync(path, { recursive: true, force: true });
}

export function managedState(
  label: string,
  activeRequestId?: string,
  identity: FixtureIdentity = defaultFixtureIdentity,
): ManagedAgentState {
  return {
    version: 5,
    build: HERDSMAN_BUILD,
    runId: AGENT_ID,
    ownerSessionId: LEAD_SESSION_ID,
    workspaceId: WORKSPACE,
    agentLabel: label,
    paneId: identity.paneId,
    piSessionId: identity.piSessionId,
    rootSessionId: LEAD_SESSION_ID,
    piSessionFile: identity.piSessionFile,
    cwd: "/tmp",
    ...(activeRequestId ? { activeRequestId } : {}),
    updatedAt: Date.now(),
  };
}

export function resultEntryDetails(state: ManagedAgentState, requestId: string) {
  return {
    runId: state.runId,
    requestId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    cwd: state.cwd,
    piSessionId: state.piSessionId,
    ...(state.piSessionFile !== undefined ? { piSessionFile: state.piSessionFile } : {}),
  };
}

export function listResponse(
  label: string,
  status: "idle" | "working" | "done" = "idle",
  sessionId: string | null = DEFAULT_PI_SESSION_ID,
  identity: FixtureIdentity = defaultFixtureIdentity,
  useAgentStatus = false,
  agentStatus: unknown = status,
  runId = AGENT_ID,
): string {
  const agent = {
    name: runScopedHerdrAlias(WORKSPACE, label, runId),
    agent_status: useAgentStatus ? agentStatus : status,
    ...(useAgentStatus ? { interactive_ready: agentStatus === "done" } : {}),
    cwd: "/tmp",
    workspace_id: WORKSPACE,
    pane_id: identity.paneId,
    tab_id: identity.tabId,
    tab_label: "agents",
    ...(sessionId
      ? {
          agent_session: {
            source: "herdr:pi",
            agent: "pi",
            kind: "id",
            value: sessionId,
          },
          session_path: identity.piSessionFile,
        }
      : {}),
  };
  return JSON.stringify({
    action: "list",
    workspace_id: WORKSPACE,
    tab: "",
    tabs: [],
    agents: [agent],
    available_panes: [],
    agent_definitions: [],
  });
}

export function requestRecordBytes(agentLabel: string, paneId: string, text: string): number {
  return Buffer.byteLength(
    JSON.stringify({
      version: 5,
      build: HERDSMAN_BUILD,
      runId: AGENT_ID,
      requestId: REQUEST_ID,
      ownerSessionId: LEAD_SESSION_ID,
      workspaceId: WORKSPACE,
      agentLabel,
      paneId,
      kind: "task",
      text,
      createdAt: 1_700_000_000_000,
    }),
    "utf8",
  );
}

export function leadExec(
  label: string,
  status: "idle" | "working" | "done",
  session: string,
  listSession: string | null = DEFAULT_PI_SESSION_ID,
  identity: FixtureIdentity = defaultFixtureIdentity,
  useAgentStatus = false,
  agentStatus: unknown = status,
): SyncExecHandler {
  // Pure inventory handler: constructing it starts no mailbox receiver.
  // Scenarios that submit requests start an explicit owned responder via
  // an explicit operation-owned response instead of acquiring work as an exec side effect.
  const handler: SyncExecHandler = (command, args) => {
    if (command === "herdr" && args[0] === "status" && args[1] === "--json")
      return herdrStatusResult();
    if (command === "herdr" && args[0] === "agent" && args[1] === "list")
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: JSON.parse(
            listResponse(label, status, listSession, identity, useAgentStatus, agentStatus),
          ),
        }),
        stderr: "",
        code: 0,
      };
    if (command === "herdr" && isApiSnapshot(args))
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            snapshot: {
              workspaces: [],
              agents: JSON.parse(
                listResponse(label, status, listSession, identity, useAgentStatus, agentStatus),
              ).agents,
              panes: [
                {
                  pane_id: identity.paneId,
                  workspace_id: WORKSPACE,
                  cwd: "/tmp",
                  agent: label,
                  agent_status: useAgentStatus ? agentStatus : status,
                  agent_session: listSession
                    ? {
                        source: "herdr:pi",
                        agent: "pi",
                        kind: "id",
                        value: listSession,
                      }
                    : undefined,
                },
              ],
            },
          },
        }),
        stderr: "",
        code: 0,
      };
    if (command === "herdr" && isPaneList(args))
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            panes: [
              {
                pane_id: identity.paneId,
                workspace_id: WORKSPACE,
                cwd: "/tmp",
                agent: label,
                agent_status: useAgentStatus ? agentStatus : status,
              },
            ],
          },
        }),
        stderr: "",
        code: 0,
      };
    if (command === "herdr" && args[0] === "--version")
      return { stdout: "0.8.0", stderr: "", code: 0 };
    if (command === "herdr" && args[0] === "agent" && args[1] === "get")
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            agent: {
              name: herdrAlias(label),
              pane_id: identity.paneId,
              workspace_id: WORKSPACE,
              cwd: "/tmp",
              agent_session: {
                source: "herdr:pi",
                agent: "pi",
                kind: "id",
                value: session,
              },
              ...(useAgentStatus
                ? {
                    agent_status: agentStatus,
                    interactive_ready: agentStatus === "done",
                  }
                : {}),
            },
          },
        }),
        stderr: "",
        code: 0,
      };
    return { stdout: "{}", stderr: "", code: 0 };
  };
  return handler;
}

function sameManagedAgentIdentity(left: ManagedAgentState, right: ManagedAgentState): boolean {
  return (
    left.runId === right.runId &&
    left.ownerSessionId === right.ownerSessionId &&
    left.workspaceId === right.workspaceId &&
    left.agentLabel === right.agentLabel &&
    left.paneId === right.paneId &&
    left.piSessionId === right.piSessionId &&
    left.rootSessionId === right.rootSessionId &&
    left.piSessionFile === right.piSessionFile &&
    left.cwd === right.cwd
  );
}

export interface MailboxGeneration {
  readonly mailbox: string;
  readonly label: string;
  state: ManagedAgentState;
  retired: boolean;
  retireListeners?: Set<() => void>;
  readonly seq: number;
}

let generationSequence = 0;

export function createMailboxGeneration(state: ManagedAgentState): MailboxGeneration {
  return {
    mailbox: agentMailboxPath(state.workspaceId, state.agentLabel),
    label: state.agentLabel,
    state: { ...state },
    retired: false,
    seq: ++generationSequence,
  };
}

export function retireMailboxGeneration(generation: MailboxGeneration): void {
  if (generation.retired) return;
  generation.retired = true;
  const listeners = generation.retireListeners;
  generation.retireListeners = undefined;
  listeners?.forEach((listener) => listener());
}

export interface CapturedPublication {
  mailbox: string;
  request: RequestRecord;
  generation?: MailboxGeneration;
}

export interface PublicationExpectation {
  mailbox?: string;
  kind?: RequestRecord["kind"];
  generation?: MailboxGeneration;
  generationCreatedAfter?: number;
  count?: number;
}

interface ArmedExpectation {
  expectation: PublicationExpectation;
  remaining: number;
  matched: number;
  unexpected: Error[];
}

export interface PublicationCapture {
  hook: (mailbox: string, request: RequestRecord) => undefined;
  next: (signal?: AbortSignal) => Promise<CapturedPublication>;
  take: () => CapturedPublication | undefined;
  arm: (expectation?: PublicationExpectation) => {
    disarm: () => Error[];
    readonly unexpected: readonly Error[];
    readonly matched: number;
  };
  readonly pending: readonly CapturedPublication[];
}

export function publicationCapture(
  options: { generationForMailbox?: (mailbox: string) => MailboxGeneration | undefined } = {},
): PublicationCapture {
  const generationAware = options.generationForMailbox !== undefined;
  const queue: CapturedPublication[] = [];
  const waiters: Array<(captured: CapturedPublication) => void> = [];
  let armed: ArmedExpectation | undefined;
  const deliver = (captured: CapturedPublication) => {
    const waiter = waiters.shift();
    if (waiter) waiter(captured);
    else queue.push(captured);
  };
  return {
    hook: (mailbox, request) => {
      let generation: MailboxGeneration | undefined;
      try {
        generation = options.generationForMailbox?.(mailbox);
      } catch {
        generation = undefined;
      }
      const captured: CapturedPublication = { mailbox, request, generation };
      if (armed) {
        const exp = armed.expectation;
        const matches =
          armed.remaining > 0 &&
          (exp.mailbox === undefined || exp.mailbox === mailbox) &&
          (exp.kind === undefined || exp.kind === request.kind) &&
          (exp.generation !== undefined
            ? exp.generation === generation
            : exp.generationCreatedAfter !== undefined
              ? generation !== undefined && generation.seq > exp.generationCreatedAfter
              : !generationAware || generation !== undefined);
        if (matches) {
          armed.remaining--;
          armed.matched++;
          deliver(captured);
        } else {
          armed.unexpected.push(
            new Error(
              `Unexpected publication ${request.requestId} (${request.kind}) to ${mailbox} during armed operation`,
            ),
          );
          // Wake the owner immediately (outside the hook) so it can
          // abort and join without waiting for settlement or timers.
          // The drive loop observes armed.unexpected and never responds.
          deliver(captured);
        }
      } else {
        deliver(captured);
      }
      return undefined;
    },
    next: (signal) => {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise<CapturedPublication>((resolve, reject) => {
        const waiter = (captured: CapturedPublication) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(captured);
        };
        const onAbort = () => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(signal?.reason ?? new Error("publication wait aborted"));
        };
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        waiters.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    take: () => queue.shift(),
    arm: (expectation = {}) => {
      queue.length = 0;
      const state: ArmedExpectation = {
        expectation,
        remaining: expectation.count ?? 1,
        matched: 0,
        unexpected: [],
      };
      armed = state;
      return {
        disarm: () => {
          if (armed === state) armed = undefined;
          return state.unexpected;
        },
        get unexpected() {
          return state.unexpected;
        },
        get matched() {
          return state.matched;
        },
      };
    },
    get pending() {
      return queue;
    },
  };
}

export type PublicationTransition = (state: ManagedAgentState, request: RequestRecord) => void;

export async function respondToPublished(
  captured: CapturedPublication,
  generation: MailboxGeneration,
  transition: PublicationTransition,
  options: {
    kind?: RequestRecord["kind"];
    timeoutMs?: number;
    signal?: AbortSignal;
    gate?: Promise<unknown>;
  } = {},
): Promise<void> {
  if (generation.retired)
    throw new Error(`Cannot respond through retired generation for ${generation.label}`);
  if (captured.generation && captured.generation !== generation)
    throw new Error(
      `Captured publication generation differs from responding generation for ${generation.label}`,
    );
  if (captured.mailbox !== generation.mailbox)
    throw new Error(`Published mailbox ${captured.mailbox} does not match generation mailbox`);
  if (options.kind && captured.request.kind !== options.kind)
    throw new Error(
      `Published request kind ${captured.request.kind} does not match expected ${options.kind}`,
    );
  if (options.gate) {
    if (options.signal) {
      const signal = options.signal;
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([
          options.gate,
          new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    } else {
      await options.gate;
    }
    if (generation.retired)
      throw new Error(`Generation for ${generation.label} retired before response`);
  }
  // Native bounded wait linked to the caller signal, the response
  // budget, and generation retirement: settlement or retirement
  // cancels acquisition promptly instead of polling to acquisition.
  const retirement = new AbortController();
  const onRetire = () => retirement.abort(new Error(`Generation for ${generation.label} retired`));
  (generation.retireListeners ??= new Set()).add(onRetire);
  let release: (() => void) | undefined;
  try {
    const signals: AbortSignal[] = [
      AbortSignal.timeout(options.timeoutMs ?? 5_000),
      retirement.signal,
    ];
    if (options.signal) signals.push(options.signal);
    release = await waitForAssignmentLock(
      generation.mailbox,
      signals.length === 1 ? signals[0] : AbortSignal.any(signals),
    );
  } catch (cause) {
    if (generation.retired)
      throw new Error(`Generation for ${generation.label} retired before response`, { cause });
    throw new Error(`Timed out waiting for assignment lock for ${generation.label}`, {
      cause,
    });
  } finally {
    generation.retireListeners?.delete(onRetire);
  }
  if (!release) throw new Error(`Timed out waiting for assignment lock for ${generation.label}`);
  try {
    if (generation.retired)
      throw new Error(`Generation for ${generation.label} retired before response`);
    if (options.signal?.aborted)
      throw new Error(`Response cancelled for ${generation.label}`, {
        cause: options.signal.reason,
      });
    const state = readAgentState(generation.mailbox);
    if (!state) throw new Error(`No mailbox state for generation ${generation.label}`);
    if (!sameManagedAgentIdentity(state, generation.state))
      throw new Error(`Mailbox state identity changed for generation ${generation.label}`);
    const requestBuild = captured.request.build;
    const stateBuild = state.build;
    const generationBuild = generation.state.build;
    if (
      !requestBuild ||
      !generationBuild ||
      !sameRuntimeBuild(requestBuild, generationBuild) ||
      !stateBuild ||
      !sameRuntimeBuild(stateBuild, generationBuild)
    )
      throw new Error(`Request or state build is incompatible with generation ${generation.label}`);
    const pending = readUnacknowledgedRequest(generation.mailbox, state);
    if (!pending || pending.requestId !== captured.request.requestId)
      throw new Error(`Captured request is no longer pending for ${generation.label}`);
    if (JSON.stringify(pending) !== JSON.stringify(captured.request))
      throw new Error(`Pending request differs from captured publication for ${generation.label}`);
    const transitionResult = transition(state, pending) as unknown;
    if (transitionResult && typeof (transitionResult as { then?: unknown }).then === "function") {
      (transitionResult as Promise<unknown>).catch(() => {});
      throw new Error("Publication transition must be synchronous");
    }
  } finally {
    release();
  }
}

export function acceptPublicationTransition(
  state: ManagedAgentState,
  request: RequestRecord,
): void {
  writeAgentState(agentMailboxPath(state.workspaceId, state.agentLabel), {
    ...state,
    ...(request.kind === "task"
      ? { activeRequestId: request.requestId, completedRequestId: undefined }
      : {}),
    lastAck: {
      requestId: request.requestId,
      accepted: true,
      acknowledgedAt: Date.now(),
    },
    updatedAt: Date.now(),
  });
}

export async function driveGenerationResponses(
  operationFactory: (signal: AbortSignal) => Promise<any>,
  capture: PublicationCapture,
  transition: PublicationTransition = acceptPublicationTransition,
  options: { expect?: PublicationExpectation; freshLaunch?: boolean } = {},
): Promise<any> {
  return driveResponses(
    operationFactory,
    capture,
    async (cap, signal) => {
      const generation = cap.generation;
      if (!generation) throw new Error(`No generation bound at publication for ${cap.mailbox}`);
      await respondToPublished(cap, generation, transition, { signal });
    },
    options,
  );
}

export async function driveResponses(
  operationFactory: (signal: AbortSignal) => Promise<any>,
  capture: PublicationCapture,
  respond: (captured: CapturedPublication, signal: AbortSignal) => Promise<void>,
  options: { expect?: PublicationExpectation; freshLaunch?: boolean } = {},
): Promise<any> {
  const armed = capture.arm({
    ...options.expect,
    ...(options.freshLaunch ? { generationCreatedAfter: generationSequence } : {}),
  });
  const controller = new AbortController();
  let settled = false;
  let failed = false;
  let result: any;
  let error: unknown;
  let operation: Promise<any>;
  try {
    operation = operationFactory(controller.signal);
  } catch (factoryError) {
    armed.disarm();
    throw factoryError;
  }
  const done = operation.then(
    (value) => {
      settled = true;
      result = value;
      // Settlement cancels any in-flight response (lock wait / gate)
      // so a late write cannot land after the operation ended.
      controller.abort();
    },
    (cause: unknown) => {
      settled = true;
      failed = true;
      error = cause;
      controller.abort();
    },
  );
  let respondError: unknown;
  try {
    while (!settled) {
      let captured: CapturedPublication | undefined;
      try {
        captured = await Promise.race([
          capture.next(controller.signal),
          done.then(() => undefined),
        ]);
      } catch (waitError) {
        if (settled) break;
        throw waitError;
      }
      if (captured) {
        if (settled || armed.unexpected.length > 0) break;
        try {
          await respond(captured, controller.signal);
        } catch (cause) {
          respondError = cause;
          controller.abort();
          break;
        }
        continue;
      }
      if (settled) break;
    }
  } finally {
    controller.abort();
  }
  await done;
  const unexpected = armed.disarm();
  const errors: unknown[] = [];
  if (respondError !== undefined) errors.push(respondError);
  if (failed) errors.push(error);
  errors.push(...unexpected);
  const operationRejected =
    result?.details?.ok === false || (result as { ok?: unknown } | undefined)?.ok === false;
  if (armed.matched === 0 && !failed && !operationRejected && respondError === undefined)
    errors.push(new Error("Expected publication was not captured during the operation"));
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(
      errors,
      `Operation-owned response failed: ${errors.map((e) => String(e)).join("; ")}`,
    );
  return result;
}

export function agentFromState(
  state: ManagedAgentState,
  status: "idle" | "working" | "blocked" | "done" = "idle",
): Record<string, unknown> {
  const alias = runScopedHerdrAlias(state.workspaceId, state.agentLabel, state.runId);
  return {
    name: alias,
    agent_status: status,
    cwd: state.cwd,
    workspace_id: state.workspaceId,
    pane_id: state.paneId,
    tab_id: `${state.agentLabel}-tab`,
    tab_label: "agents",
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: state.piSessionId,
    },
  };
}

export function agentControllerExecutor(
  parent: ManagedAgentState,
  children: ManagedAgentState[] = [],
): SyncExecHandler {
  const handler: SyncExecHandler = (command, args) => {
    if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
    if (args[0] === "status" && args[1] === "--json") return herdrStatusResult();
    if (args[0] === "--version") return { stdout: "0.8.0", stderr: "", code: 0 };
    if (isAgentList(args))
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            agents: [parent, ...children].map((state) =>
              agentFromState(state, state.activeRequestId ? "working" : "idle"),
            ),
          },
        }),
        stderr: "",
        code: 0,
      };
    if (isApiSnapshot(args))
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            snapshot: {
              workspaces: [],
              agents: [parent, ...children].map((state) =>
                agentFromState(state, state.activeRequestId ? "working" : "idle"),
              ),
              panes: [parent, ...children].map((state) => ({
                pane_id: state.paneId,
                workspace_id: state.workspaceId,
                cwd: state.cwd,
                agent: state.agentLabel,
                agent_status: state.activeRequestId ? "working" : "idle",
                agent_session: {
                  source: "herdr:pi",
                  agent: "pi",
                  kind: "id",
                  value: state.piSessionId,
                },
              })),
            },
          },
        }),
        stderr: "",
        code: 0,
      };
    if (isPaneList(args))
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            panes: [parent, ...children].map((state) => ({
              pane_id: state.paneId,
              workspace_id: state.workspaceId,
              cwd: state.cwd,
              agent: state.agentLabel,
              agent_status: state.activeRequestId ? "working" : "idle",
            })),
          },
        }),
        stderr: "",
        code: 0,
      };
    if (args[0] === "agent" && args[1] === "get") {
      const requested = args[2];
      const state =
        requested === runScopedHerdrAlias(parent.workspaceId, parent.agentLabel, parent.runId)
          ? parent
          : children.find(
              (candidate) =>
                candidate.paneId === requested ||
                runScopedHerdrAlias(
                  candidate.workspaceId,
                  candidate.agentLabel,
                  candidate.runId,
                ) === requested,
            );
      if (state)
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              agent: agentFromState(state, state.activeRequestId ? "working" : "idle"),
            },
          }),
          stderr: "",
          code: 0,
        };
    }
    return { stdout: "{}", stderr: "", code: 0 };
  };
  return handler;
}

export function delegatedLifecycleExecutor(
  t: TestContext,
  parent: ManagedAgentState,
  initialChildren: ManagedAgentState[] = [],
  testCwd = "/tmp",
  callerPane?: { paneId: string; tabId: string },
): {
  exec: SyncExecHandler;
  live: Map<string, ManagedAgentState>;
  closeOrder: string[];
  environmentCommands: string[];
  paneEnvironment: Record<string, string>;
  createdTabs: () => number;
  tabForPane: (paneId: string) => string | undefined;
  generationForLabel: (label: string) => MailboxGeneration | undefined;
  generationForMailbox: (mailbox: string) => MailboxGeneration | undefined;
  retireGenerationForPane: (paneId: string) => void;
} {
  void t;
  const generations = new Set<MailboxGeneration>();
  for (const seeded of [parent, ...initialChildren])
    generations.add(createMailboxGeneration(seeded));
  const retireByPane = (paneId: string): void => {
    for (const generation of generations)
      if (generation.state.paneId === paneId) retireMailboxGeneration(generation);
  };
  const live = new Map([parent, ...initialChildren].map((state) => [state.agentLabel, state]));
  const slots = ["delegated-slot-1", "delegated-slot-2", "delegated-slot-3"];
  const childSessionIds = [
    CHILD_SESSION_ID,
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
  ];
  const closeOrder: string[] = [];
  const environmentCommands: string[] = [];
  const closedPanes = new Set<string>();
  const paneEnvironment: Record<string, string> = {};
  const tabByPane = new Map(
    [parent, ...initialChildren].map((state) => [state.paneId, "delegated-tab"]),
  );
  const tabLabels = new Map([["delegated-tab", "agents"]]);
  if (callerPane) {
    tabByPane.set(callerPane.paneId, callerPane.tabId);
    tabLabels.set(callerPane.tabId, "lead");
  }
  let createdTabs = 0;
  let createdChildren = 0;
  const currentStateForPane = (paneId: string): ManagedAgentState | undefined =>
    [...live.values()].find((state) => state.paneId === paneId);
  const agentForState = (state: ManagedAgentState): Record<string, unknown> => ({
    ...agentFromState(state, state.activeRequestId ? "working" : "idle"),
    tab_id: tabByPane.get(state.paneId),
    tab_label: tabLabels.get(tabByPane.get(state.paneId) ?? ""),
  });
  const panes = (): Record<string, unknown>[] => [
    ...(callerPane
      ? [
          {
            pane_id: callerPane.paneId,
            tab_id: callerPane.tabId,
            workspace_id: WORKSPACE,
            cwd: testCwd,
            foreground_cwd: testCwd,
            agent: "pi",
            agent_status: "idle",
          },
        ]
      : []),
    ...[...live.values()].map((state) => ({
      pane_id: state.paneId,
      terminal_id: `terminal-${state.paneId}`,
      tab_id: tabByPane.get(state.paneId),
      workspace_id: WORKSPACE,
      cwd: state.cwd,
      foreground_cwd: state.cwd,
      agent: state.agentLabel,
      agent_status: state.activeRequestId ? "working" : "idle",
    })),
    ...slots
      .filter((paneId) => !closedPanes.has(paneId) && !currentStateForPane(paneId))
      .map((paneId) => ({
        pane_id: paneId,
        terminal_id: `terminal-${paneId}`,
        tab_id: tabByPane.get(paneId) ?? "delegated-tab",
        workspace_id: WORKSPACE,
        cwd: testCwd,
        foreground_cwd: testCwd,
        agent_status: "unknown",
      })),
  ];
  return {
    live,
    closeOrder,
    environmentCommands,
    paneEnvironment,
    createdTabs: () => createdTabs,
    tabForPane: (paneId) => tabByPane.get(paneId),
    generationForLabel: (label) =>
      [...generations].reverse().find((g) => !g.retired && g.label === label),
    generationForMailbox: (mailbox) =>
      [...generations].reverse().find((g) => !g.retired && g.mailbox === mailbox),
    retireGenerationForPane: retireByPane,
    exec: (command, args) => {
      if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
      if (args[0] === "--version") return { stdout: "0.8.0", stderr: "", code: 0 };
      if (isAgentList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: { agents: [...live.values()].map(agentForState) },
          }),
          stderr: "",
          code: 0,
        };
      if (isApiSnapshot(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: {
                workspaces: [],
                agents: [...live.values()].map(agentForState),
                panes: panes(),
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "agent" && args[1] === "get") {
        const requested = args[2];
        const state =
          currentStateForPane(requested) ??
          [...live.values()].find(
            (candidate) =>
              runScopedHerdrAlias(candidate.workspaceId, candidate.agentLabel, candidate.runId) ===
              requested,
          );
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: { agent: state ? agentForState(state) : null },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (isTabList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              tabs: [...tabLabels].map(([tab_id, label]) => ({
                tab_id,
                label,
                workspace_id: WORKSPACE,
              })),
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "tab" && args[1] === "create") {
        for (let i = 0; i < args.length - 1; i++) {
          if (args[i] !== "--env") continue;
          const assignment = args[i + 1]!;
          const separator = assignment.indexOf("=");
          if (separator > 0) {
            environmentCommands.push(assignment);
            paneEnvironment[assignment.slice(0, separator)] = assignment.slice(separator + 1);
          }
        }
        const createdTabId = `delegated-tab-${++createdTabs}`;
        const rootPane = slots.find(
          (paneId) => !closedPanes.has(paneId) && !currentStateForPane(paneId),
        );
        if (!rootPane) return { stdout: "{}", stderr: "no pane", code: 1 };
        tabLabels.set(createdTabId, "agents");
        tabByPane.set(rootPane, createdTabId);
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              tab: { tab_id: createdTabId },
              root_pane: {
                pane_id: rootPane,
                terminal_id: `terminal-${rootPane}`,
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (isPaneList(args))
        return {
          stdout: JSON.stringify({ id: AGENT_ID, result: { panes: panes() } }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && args[1] === "get") {
        const state = currentStateForPane(args[2]!);
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              pane: state
                ? {
                    pane_id: state.paneId,
                    terminal_id: `terminal-${state.paneId}`,
                    tab_id: tabByPane.get(state.paneId),
                    workspace_id: WORKSPACE,
                    cwd: state.cwd,
                    agent_session: {
                      source: "herdr:pi",
                      agent: "pi",
                      kind: "id",
                      value: state.piSessionId,
                    },
                  }
                : undefined,
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "pane" && args[1] === "process-info")
        return (() => {
          return {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                process_info: currentStateForPane(args.at(-1)!)
                  ? {
                      pane_id: args.at(-1),
                      shell_pid: 123,
                      foreground_process_group_id: 456,
                      foreground_processes: [{ pid: 456, argv0: "/usr/bin/pi" }],
                    }
                  : {
                      pane_id: args.at(-1),
                      shell_pid: 123,
                      foreground_process_group_id: 123,
                      foreground_processes: [{ pid: 123, argv0: "/bin/zsh" }],
                    },
              },
            }),
            stderr: "",
            code: 0,
          };
        })();
      if (args[0] === "pane" && args[1] === "layout")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              layout: {
                workspace_id: WORKSPACE,
                tab_id: tabByPane.get(args.at(-1) ?? "") ?? "delegated-tab",
                panes: panes().map((pane, index) => ({
                  pane_id: pane.pane_id,
                  rect: { width: 100 - index, height: 40 },
                })),
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && args[1] === "run") {
        const commandText = args.at(-1) ?? "";
        environmentCommands.push(commandText);
        for (const match of commandText.matchAll(/([A-Z][A-Z0-9_]*)='([^']*)'/g))
          paneEnvironment[match[1]] = match[2];
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (args[0] === "pane" && args[1] === "wait-output")
        return { stdout: "{}", stderr: "", code: 0 };
      if (args[0] === "pane" && args[1] === "split") {
        for (let i = 0; i < args.length - 1; i++) {
          if (args[i] !== "--env") continue;
          const assignment = args[i + 1]!;
          const separator = assignment.indexOf("=");
          if (separator > 0) {
            environmentCommands.push(assignment);
            paneEnvironment[assignment.slice(0, separator)] = assignment.slice(separator + 1);
          }
        }
        const paneId = slots.find(
          (candidate) => !closedPanes.has(candidate) && !currentStateForPane(candidate),
        );
        if (!paneId) return { stdout: "{}", stderr: "no pane", code: 1 };
        const anchor = args[args.indexOf("--pane") + 1];
        tabByPane.set(paneId, tabByPane.get(anchor ?? "") ?? "delegated-tab");
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              pane: { pane_id: paneId, terminal_id: `terminal-${paneId}` },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "agent" && args[1] === "start") {
        const label = paneEnvironment.PI_HERDSMAN_LABEL;
        const runId = paneEnvironment.PI_HERDSMAN_RUN_ID;
        const ownerSessionId = paneEnvironment.PI_HERDSMAN_OWNER_SESSION_ID;
        const workspaceId = paneEnvironment.PI_HERDSMAN_WORKSPACE_ID;
        const paneId = args[args.indexOf("--pane") + 1];
        const tabForPane = tabByPane.get(paneId) ?? "delegated-tab";
        const state: ManagedAgentState = {
          version: 5,
          build: HERDSMAN_BUILD,
          runId,
          ownerSessionId,
          workspaceId,
          rootSessionId: paneEnvironment.PI_HERDSMAN_ROOT_SESSION_ID,
          agentLabel: label,
          paneId,
          piSessionId: childSessionIds[createdChildren++],
          piSessionFile: resolve(tmpdir(), `${label}.jsonl`),
          cwd: testCwd,
          updatedAt: Date.now(),
        };
        live.set(label, state);
        tabByPane.set(paneId, tabForPane);
        writeAgentState(agentMailboxPath(workspaceId, label), state);
        writeAgentStartupOutcome(agentMailboxPath(workspaceId, label), {
          version: 5,
          build: HERDSMAN_BUILD,
          runId,
          ownerSessionId,
          workspaceId,
          agentLabel: label,
          paneId,
          status: "ready",
        });
        for (const existing of generations)
          if (existing.state.paneId === state.paneId || existing.label === state.agentLabel)
            retireMailboxGeneration(existing);
        generations.add(createMailboxGeneration(state));
        const agent = agentForState(state);
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              agent,
              tab_id: tabForPane,
              tab_label: tabLabels.get(tabForPane),
              pane_id: paneId,
              cwd: testCwd,
              herdr_agent: agent.name,
              created_tab: false,
              created_pane: true,
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "pane" && args[1] === "close") {
        // Retire the captured generation by pane even when the live entry
        // was already removed (e.g. a wrapper deleted it on send-keys):
        // pane close is this agent's owner-finish event, independent of
        // live-map bookkeeping. Never retire a replacement by label.
        retireByPane(args[2]!);
        const state = currentStateForPane(args[2]!);
        if (!state) return { stdout: "{}", stderr: "missing pane", code: 1 };
        live.delete(state.agentLabel);
        closedPanes.add(state.paneId);
        closeOrder.push(state.agentLabel);
        return { stdout: "{}", stderr: "", code: 0 };
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  };
}

export function cascadeExecutor(
  states: ManagedAgentState[],
  options: {
    failCloseLabel?: string;
    mismatchSessionLabel?: string;
    paneOnly?: string[];
    omitAgentLabels?: string[];
    omitPaneLabels?: string[];
  } = {},
): {
  exec: SyncExecHandler;
  closeOrder: string[];
  live: Map<string, ManagedAgentState>;
} {
  const live = new Map(states.map((state) => [state.agentLabel, state]));
  const paneOnly = new Set(options.paneOnly ?? []);
  const omitAgentLabels = new Set(options.omitAgentLabels ?? []);
  const omitPaneLabels = new Set(options.omitPaneLabels ?? []);
  const closeOrder: string[] = [];
  const paneFor = (paneId: string) => [...live.values()].find((state) => state.paneId === paneId);
  return {
    closeOrder,
    live,
    exec: (command, args) => {
      if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
      if (args[0] === "status" && args[1] === "--json") return herdrStatusResult();
      if (args[0] === "--version") return { stdout: "0.8.0", stderr: "", code: 0 };
      if (isAgentList(args)) {
        const agents = [...live.values()]
          .filter((state) => !omitAgentLabels.has(state.agentLabel))
          .map((state) => {
            const agent = agentFromState(state);
            if (state.agentLabel === options.mismatchSessionLabel)
              agent.agent_session = {
                source: "herdr:pi",
                agent: "pi",
                kind: "id",
                value: "22222222-2222-4222-8222-222222222222",
              };
            return agent;
          });
        return {
          stdout: JSON.stringify({ id: AGENT_ID, result: { agents } }),
          stderr: "",
          code: 0,
        };
      }
      if (isPaneList(args)) {
        const panes = [
          ...[...live.values()]
            .filter((state) => !omitPaneLabels.has(state.agentLabel))
            .map((state) => ({
              pane_id: state.paneId,
              tab_id: `${state.agentLabel}-tab`,
              workspace_id: state.workspaceId,
              cwd: state.cwd,
              foreground_cwd: state.cwd,
              agent_status: "unknown",
              agent_session: {
                source: "herdr:pi",
                agent: "pi",
                kind: "id",
                value: state.piSessionId,
              },
            })),
          ...[...paneOnly].map((paneId) => ({
            pane_id: paneId,
            workspace_id: WORKSPACE,
            cwd: "/tmp",
          })),
        ];
        return {
          stdout: JSON.stringify({ id: AGENT_ID, result: { panes } }),
          stderr: "",
          code: 0,
        };
      }
      if (isApiSnapshot(args)) {
        const agents = [...live.values()]
          .filter((state) => !omitAgentLabels.has(state.agentLabel))
          .map((state) => {
            const agent = agentFromState(state);
            if (state.agentLabel === options.mismatchSessionLabel)
              agent.agent_session = {
                source: "herdr:pi",
                agent: "pi",
                kind: "id",
                value: "22222222-2222-4222-8222-222222222222",
              };
            return agent;
          });
        const panes = [
          ...[...live.values()]
            .filter((state) => !omitPaneLabels.has(state.agentLabel))
            .map((state) => ({
              pane_id: state.paneId,
              tab_id: `${state.agentLabel}-tab`,
              workspace_id: state.workspaceId,
              cwd: state.cwd,
              foreground_cwd: state.cwd,
              agent_status: "unknown",
              agent_session: {
                source: "herdr:pi",
                agent: "pi",
                kind: "id",
                value: state.piSessionId,
              },
            })),
          ...[...paneOnly].map((paneId) => ({
            pane_id: paneId,
            workspace_id: WORKSPACE,
            cwd: "/tmp",
          })),
        ];
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: { snapshot: { agents, panes, workspaces: [] } },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "agent" && args[1] === "get") {
        const requested = args[2];
        const state =
          [...live.values()].find(
            (candidate) =>
              candidate.paneId === requested ||
              runScopedHerdrAlias(candidate.workspaceId, candidate.agentLabel, candidate.runId) ===
                requested,
          ) ?? undefined;
        if (!state)
          return {
            stdout: JSON.stringify({ id: AGENT_ID, result: { agent: null } }),
            stderr: "",
            code: 0,
          };
        const agent = agentFromState(state);
        if (state.agentLabel === options.mismatchSessionLabel)
          agent.agent_session = {
            source: "herdr:pi",
            agent: "pi",
            kind: "id",
            value: "22222222-2222-4222-8222-222222222222",
          };
        return {
          stdout: JSON.stringify({ id: AGENT_ID, result: { agent } }),
          stderr: "",
          code: 0,
        };
      }
      if (isTabList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              tabs: [...live.values()].map((state) => ({
                tab_id: `${state.agentLabel}-tab`,
                workspace_id: state.workspaceId,
              })),
            },
          }),
          stderr: "",
          code: 0,
        };
      if (isPaneList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              panes: [
                ...[...live.values()]
                  .filter((state) => !omitPaneLabels.has(state.agentLabel))
                  .map((state) => ({
                    pane_id: state.paneId,
                    tab_id: `${state.agentLabel}-tab`,
                    workspace_id: state.workspaceId,
                    cwd: state.cwd,
                    foreground_cwd: state.cwd,
                    agent_status: "unknown",
                  })),
                ...[...paneOnly].map((paneId) => ({
                  pane_id: paneId,
                  workspace_id: WORKSPACE,
                  cwd: "/tmp",
                })),
              ],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && args[1] === "get") {
        const state = paneFor(args[2]!);
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              pane: state
                ? {
                    pane_id: state.paneId,
                    terminal_id: `${state.paneId}-terminal`,
                    tab_id: `${state.agentLabel}-tab`,
                    workspace_id: state.workspaceId,
                    cwd: state.cwd,
                    agent_session: {
                      source: "herdr:pi",
                      agent: "pi",
                      kind: "id",
                      value: state.piSessionId,
                    },
                  }
                : undefined,
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "pane" && args[1] === "process-info")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              process_info: {
                pane_id: args.at(-1),
                shell_pid: 123,
                foreground_process_group_id: 123,
                foreground_processes: [{ pid: 123, argv0: "/bin/zsh" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && args[1] === "close") {
        const state = paneFor(args[2]!);
        if (!state) return { stdout: "{}", stderr: "pane not found", code: 1 };
        if (state.agentLabel === options.failCloseLabel)
          return { stdout: "{}", stderr: "close failed", code: 1 };
        live.delete(state.agentLabel);
        closeOrder.push(state.agentLabel);
        return { stdout: "{}", stderr: "", code: 0 };
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  };
}

export function testGate<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

export function afterTestCleanup(t: TestContext, ...steps: (() => unknown)[]): void {
  t.after(async () => {
    const errors: unknown[] = [];
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
        t.diagnostic(`Fixture cleanup failed: ${String(error)}`);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
  });
}

export function createStagedAssignmentFixture(
  t: TestContext,
  label: string,
  completeOnAcceptance = false,
  mismatchResultIdentity = false,
) {
  setLeadEnvironment();
  const startupMailbox = agentMailboxPath(WORKSPACE, label);
  const initialStatus = testGate<ExecResult>();
  const start = testGate<void>();
  const preSubmitValidation = testGate<void>();
  const initialStatusReached = testGate();
  const startReached = testGate();
  const preSubmitValidationReached = testGate();
  const requestReached = testGate();
  let holdInitialStatus = true;
  let holdStart = true;
  let holdPreSubmitValidation = true;
  let started = false;
  let paneClosed = false;
  let requestId: string | undefined;
  let acceptedRequestIdWritten: string | undefined;
  let workingObservations = 0;
  let unknownObservations = 0;
  let renderRequests = 0;
  let observedLifecycle: "idle" | "working" | "unknown" | undefined;
  let observedSessionId: string | undefined;
  let interactiveReady: boolean | undefined;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    testCwd: "/tmp",
    testRunId: AGENT_ID,
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  let acknowledgePromise: Promise<void> | undefined;
  const acknowledgeController = new AbortController();
  const operationController = new AbortController();
  let operationPromise: Promise<unknown> | undefined;
  let operationRejection: unknown;
  let acknowledgeRejection: unknown;
  let acknowledgeRejectedDuringDisposal = false;
  let acknowledgeGeneration: MailboxGeneration | undefined;
  let disposalGeneration: MailboxGeneration | undefined;
  let fixtureClosed = false;
  const ackAbortReason = new Error("staged acknowledgement cancelled by fixture owner");
  const operationAbortReason = new Error("staged operation cancelled by fixture owner");
  const chainContains = (error: unknown, sentinel: unknown): boolean => {
    let current: any = error;
    while (current) {
      if (current === sentinel) return true;
      current = current.cause;
    }
    return false;
  };
  const chainMatches = (error: unknown, pattern: RegExp): boolean => {
    let current: any = error;
    while (current) {
      if (pattern.test(String(current?.message ?? current))) return true;
      current = current?.cause;
    }
    return false;
  };

  const pi = fakePi({
    persistMessages: true,
    exec: async (command, args, options) => {
      if (command === "herdr" && isAgentList(args)) {
        const state = readAgentState(startupMailbox);
        const agents =
          state && !paneClosed
            ? [
                {
                  ...JSON.parse(listResponse(label)).agents[0],
                  agent_status: observedLifecycle ?? (state.activeRequestId ? "working" : "idle"),
                  name: runScopedHerdrAlias(WORKSPACE, label, state.runId),
                  pane_id: "startup-pane",
                  workspace_id: WORKSPACE,
                  cwd: "/tmp",
                  agent_session: {
                    source: "herdr:pi",
                    agent: "pi",
                    kind: "id",
                    value: observedSessionId ?? state.piSessionId,
                  },
                },
              ]
            : [];
        if (agents.some((agent: any) => agent.agent_status === "working")) workingObservations++;
        return {
          stdout: JSON.stringify({ id: 1, result: { agents } }),
          stderr: "",
          code: 0,
        };
      }
      if (command === "herdr" && isApiSnapshot(args)) {
        if (holdInitialStatus) {
          holdInitialStatus = false;
          initialStatusReached.resolve();
          return initialStatus.promise;
        }
        if (!started)
          return {
            stdout: JSON.stringify({
              id: 1,
              result: { snapshot: { agents: [], panes: [], workspaces: [] } },
            }),
            stderr: "",
            code: 0,
          };
        const result = await startup.exec(command, args, options);
        const payload = JSON.parse(result.stdout);
        const agents = payload.result?.snapshot?.agents ?? [];
        for (const agent of agents) {
          if (observedLifecycle) agent.agent_status = observedLifecycle;
          if (interactiveReady !== undefined) agent.interactive_ready = interactiveReady;
          if (observedSessionId && agent.agent_session)
            agent.agent_session.value = observedSessionId;
        }
        if (agents.some((agent: any) => agent.agent_status === "working")) workingObservations++;
        if (agents.some((agent: any) => agent.agent_status === "unknown")) unknownObservations++;
        return { ...result, stdout: JSON.stringify(payload) };
      }
      if (command === "herdr" && args[0] === "agent" && args[1] === "get") {
        if (holdPreSubmitValidation && args[2] === "startup-pane") {
          holdPreSubmitValidation = false;
          preSubmitValidationReached.resolve();
          await preSubmitValidation.promise;
        }
        return startup.exec(command, args, options);
      }
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") {
        if (holdStart) {
          holdStart = false;
          startReached.resolve();
          await start.promise;
        }
        // Teardown started while this launch was gated: inhibit the late
        // launch instead of starting the agent after the drain snapshot.
        if (fixtureClosed) return { stdout: "{}", stderr: "", code: 0 };
        const result = await startup.exec(command, args, options);
        const state = readAgentState(startup.mailbox);
        assert.ok(state, "staged startup must create mailbox state");
        writeAgentState(startup.mailbox, {
          ...state,
          updatedAt: Date.now(),
        });
        started = true;
        return result;
      }
      if (command === "herdr" && isPaneClose(args)) {
        paneClosed = true;
        started = false;
        startup.retireGeneration();
      }
      if (command === "herdr" && isPaneList(args) && paneClosed)
        return {
          stdout: JSON.stringify({ id: 1, result: { panes: [] } }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args, options);
    },
  });
  const context = fakeContext(pi.entries) as any;
  context.mode = "tui";
  context.hasUI = true;
  let widget: InstanceType<typeof StatusWidget> | undefined;
  context.ui = {
    setWidget: (_key: string, content: unknown) => {
      assertWidgetContent(content);
      if (typeof content === "function")
        widget = content(
          { requestRender: () => renderRequests++ },
          {
            fg: (_color: string, text: string) => text,
            bold: (text: string) => text,
          },
        );
    },
  };

  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: (mailboxPath, request) => {
      capture.hook(mailboxPath, request);
      requestId = request.requestId;
      requestReached.resolve();
    },
  });
  let shutdownPromise: Promise<void> | undefined;
  const shutdownFixture = (): Promise<void> => {
    if (!shutdownPromise) {
      fixtureClosed = true;
      const generationAtDisposal = startup.generation();
      disposalGeneration = generationAtDisposal?.retired ? undefined : generationAtDisposal;
      startup.retireGeneration();
      acknowledgeController.abort(ackAbortReason);
      operationController.abort(operationAbortReason);
      shutdownPromise = (async (): Promise<void> => {
        // One ordered finalizer: release every gate BEFORE any await so a
        // gated callback can never deadlock teardown, then settle drains,
        // then reset even when a drain or shutdown step fails.
        initialStatus.resolve({
          stdout: JSON.stringify({
            id: 1,
            result: { snapshot: { agents: [], panes: [], workspaces: [] } },
          }),
          stderr: "",
          code: 0,
        });
        start.resolve();
        preSubmitValidation.resolve();
        const failures: unknown[] = [];
        const shutdownWork: Promise<unknown>[] = [sessionStart];
        for (const handler of pi.events.get("session_shutdown") ?? []) {
          try {
            const result = (handler as () => unknown)();
            if (result && typeof (result as { then?: unknown }).then === "function")
              shutdownWork.push(result as Promise<unknown>);
          } catch (error) {
            failures.push(error);
          }
        }
        if (acknowledgePromise) shutdownWork.push(acknowledgePromise);
        if (operationPromise) shutdownWork.push(operationPromise);
        const settled = await Promise.allSettled(shutdownWork);
        for (const [index, result] of settled.entries()) {
          if (result.status !== "rejected") continue;
          // Suppress only rejections attributable to the owner's own
          // disposal cancellation. A tracked-operation rejection that
          // was recorded before disposal aborted its signal is a real
          // failure and is retained alongside distinct cleanup errors;
          // an acknowledgement rejected because disposal aborted or
          // retired it is self-generated and suppressed, while a
          // genuine pre-disposal ack failure is retained.
          if (shutdownWork[index] === operationPromise) {
            if (operationRejection !== undefined) failures.push(operationRejection);
            continue;
          }
          if (shutdownWork[index] === acknowledgePromise) {
            if (!acknowledgeRejectedDuringDisposal)
              failures.push(acknowledgeRejection ?? result.reason);
            continue;
          }
          failures.push(result.reason);
        }
        try {
          resetAgentMailbox(startup.mailbox);
        } catch (error) {
          failures.push(error);
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(failures, "Staged fixture shutdown failed");
      })();
    }
    return shutdownPromise;
  };
  let shutdownSurfaced = false;
  t.after(async () => {
    if (!shutdownSurfaced) await shutdownFixture();
  });
  const sessionStart = Promise.resolve(pi.events.get("session_start")![0](undefined, context));
  const emptyStatus = (): ExecResult => ({
    stdout: JSON.stringify({
      id: 1,
      result: { snapshot: { agents: [], panes: [], workspaces: [] } },
    }),
    stderr: "",
    code: 0,
  });
  return {
    pi,
    context,
    startup,
    sessionStart,
    initialStatusReached: initialStatusReached.promise,
    startReached: startReached.promise,
    preSubmitValidationReached: preSubmitValidationReached.promise,
    requestReached: requestReached.promise,
    mailbox: startup.mailbox,
    get widgetValue(): InstanceType<typeof StatusWidget> {
      assert.ok(widget, "staged fixture did not create a status widget");
      return widget;
    },
    get requestId(): string {
      assert.ok(requestId, "staged fixture did not observe a request");
      return requestId;
    },
    get requestObserved(): boolean {
      return requestId !== undefined;
    },
    get acceptedRequestIdWritten(): string {
      assert.ok(acceptedRequestIdWritten, "staged fixture did not write an accepted request");
      return acceptedRequestIdWritten;
    },
    get workingObservations(): number {
      return workingObservations;
    },
    get unknownObservations(): number {
      return unknownObservations;
    },
    get renderRequests(): number {
      return renderRequests;
    },
    releaseInitialStatus: () =>
      initialStatus.resolve(
        readAgentState(startupMailbox) ? startup.exec("herdr", ["api", "snapshot"]) : emptyStatus(),
      ),
    releaseStart: () => start.resolve(),
    releasePreSubmitValidation: () => preSubmitValidation.resolve(),
    releaseAcknowledgement: (): Promise<void> => {
      acknowledgePromise ??= (async (): Promise<void> => {
        const captured = capture.take() ?? (await capture.next(acknowledgeController.signal));
        const generation = captured.generation;
        if (!generation) throw new Error("staged fixture publication has no bound generation");
        acknowledgeGeneration = generation;
        await respondToPublished(
          captured,
          generation,
          (state, request) => {
            const acceptedState = {
              ...state,
              ...(request.kind === "task"
                ? { activeRequestId: request.requestId, completedRequestId: undefined }
                : {}),
              lastAck: {
                requestId: request.requestId,
                accepted: true,
                acknowledgedAt: Date.now(),
              },
              updatedAt: Date.now(),
            };
            writeAgentState(startupMailbox, acceptedState);
            acceptedRequestIdWritten = acceptedState.activeRequestId;
            assert.ok(acceptedRequestIdWritten, "staged request must retain mailbox state");
            if (!completeOnAcceptance)
              writeAgentState(startupMailbox, {
                ...acceptedState,
                activeRequestId: undefined,
                completedRequestId: undefined,
                updatedAt: Date.now(),
              });
            if (completeOnAcceptance) {
              writeResult(startupMailbox, {
                version: 5,
                runId: acceptedState.runId,
                requestId: mismatchResultIdentity ? randomUUID() : request.requestId,
                ownerSessionId: acceptedState.ownerSessionId,
                workspaceId: acceptedState.workspaceId,
                agentLabel: acceptedState.agentLabel,
                paneId: acceptedState.paneId,
                status: "completed",
                text: "completed during the initial result check",
                completedAt: Date.now(),
              });
            }
          },
          {
            kind: "task",
            signal: AbortSignal.any([acknowledgeController.signal, operationController.signal]),
          },
        );
      })();
      acknowledgePromise.then(undefined, (error) => {
        acknowledgeRejection = error;
        // Suppress only owner-attributable cancellation: the fixture's
        // own abort sentinels in the cause chain, or retirement of the
        // generation that disposal itself retired. Independent write,
        // retirement, and operation failures keep their identity here
        // regardless of when this handler happens to run.
        if (
          chainContains(error, ackAbortReason) ||
          chainContains(error, operationAbortReason) ||
          (acknowledgeGeneration !== undefined &&
            acknowledgeGeneration === disposalGeneration &&
            chainMatches(error, /retired before response|retired generation/))
        )
          acknowledgeRejectedDuringDisposal = true;
      });
      // Justified guard: callers may ignore releaseAcknowledgement();
      // genuine failures are still joined and reported at shutdown.
      acknowledgePromise.catch(() => {});
      return acknowledgePromise;
    },
    async list() {
      return pi.tools[0].execute("id", { action: "list" }, undefined, undefined, context);
    },
    observe(lifecycle?: "idle" | "working" | "unknown", sessionId?: string, ready?: boolean) {
      observedLifecycle = lifecycle;
      observedSessionId = sessionId;
      interactiveReady = ready;
    },
    markWorking(requestId: string) {
      const state = readAgentState(startup.mailbox);
      assert.ok(state);
      writeAgentState(startup.mailbox, {
        ...state,
        activeRequestId: requestId,
        completedRequestId: undefined,
        updatedAt: Date.now(),
      });
    },
    markCompleted(requestId: string) {
      const state = readAgentState(startup.mailbox);
      assert.ok(state);
      writeAgentState(startup.mailbox, {
        ...state,
        activeRequestId: undefined,
        completedRequestId: requestId,
        updatedAt: Date.now(),
      });
    },
    signal: operationController.signal,
    abortOperation(): void {
      operationController.abort(operationAbortReason);
    },
    trackOperation(promise: Promise<unknown>): Promise<unknown> {
      operationPromise = promise;
      operationRejection = undefined;
      promise.then(
        () => {
          // Operation settled: any still-pending acknowledgement loses
          // its owner and is invalidated (ack wait / lock wait abort).
          acknowledgeController.abort(ackAbortReason);
        },
        (error) => {
          acknowledgeController.abort(ackAbortReason);
          if (!chainContains(error, operationAbortReason)) operationRejection = error;
        },
      );
      return promise;
    },
    async shutdown() {
      // Await in-flight processing before resetting (inside the finalizer).
      shutdownSurfaced = true;
      await shutdownFixture();
    },
  };
}

export function writeMetadataTask(
  mailbox: string,
  text: string,
  requestId = REQUEST_ID,
): RequestRecord {
  const state = readAgentState(mailbox)!;
  const request: RequestRecord = {
    version: 5,
    build: HERDSMAN_BUILD,
    runId: state.runId,
    requestId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task",
    text,
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  return request;
}

export interface StartupExecutorOptions {
  onGet?: (count: number) => void;
  reportNullSession?: boolean;
  onStart?: (args: string[]) => void;
  testCwd?: string;
  testRunId?: string;
  includeResult?: boolean;
  closePaneOnClose?: boolean;
  countStartup?: boolean;
  sessionFile?: string;
  sessionObservationId?: string;
  testPaneId?: string;
}

export function startupExecutor(
  t: TestContext,
  label: string,
  sessionForGet: (count: number) => string | null,
  options: StartupExecutorOptions = {},
): {
  exec: (
    command: string,
    args: string[],
    options?: { timeout?: number; signal?: AbortSignal },
  ) => ExecResult;
  mailbox: string;
  getCount: () => number;
  generation: () => MailboxGeneration | undefined;
  retireGeneration: () => void;
  registerLaunch: (state: ManagedAgentState) => MailboxGeneration;
} {
  void t;
  const {
    onGet,
    reportNullSession = false,
    onStart,
    testCwd = "/tmp",
    testRunId = AGENT_ID,
    closePaneOnClose = false,
    countStartup = false,
    sessionFile = "/tmp/registered-agent.jsonl",
    sessionObservationId,
    testPaneId = "startup-pane",
  } = options;
  const mailbox = agentMailboxPath(WORKSPACE, label);
  let getCount = 0;
  let startupSessionIdentity = sessionObservationId ?? DEFAULT_PI_SESSION_ID;
  const sessionObservation = () =>
    sessionObservationId ??
    (countStartup ? sessionForGet(getCount) : null) ??
    startupSessionIdentity;
  let runId = testRunId;
  let ownerSessionId = testRunId ? LEAD_SESSION_ID : "";
  let activePaneId = testPaneId;
  const paneEnvironment: Record<string, string> = {};
  let stopped = false;
  let tabClosed = false;
  let paneClosed = false;
  const emptyList = () => {
    const value = JSON.parse(listResponse(label));
    value.agents = [];
    return JSON.stringify({ id: AGENT_ID, result: value });
  };
  let currentGeneration: MailboxGeneration | undefined;
  const retireGeneration = (): void => {
    if (currentGeneration) retireMailboxGeneration(currentGeneration);
    currentGeneration = undefined;
  };
  return {
    mailbox,
    getCount: () => getCount,
    generation: () => currentGeneration,
    retireGeneration,
    registerLaunch: (state) => {
      retireGeneration();
      currentGeneration = createMailboxGeneration(state);
      return currentGeneration;
    },
    exec: (command, args) => {
      if (command === "herdr" && args[0] === "status" && args[1] === "--json")
        return herdrStatusResult();
      if (command === "herdr" && args[0] === "--version")
        return { stdout: "0.8.0", stderr: "", code: 0 };
      if (command === "herdr" && args[0] === "agent" && args[1] === "get") {
        if (countStartup && args[2] !== activePaneId) getCount++;
        if (args[2] !== activePaneId)
          return {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                agent: {
                  name: args[2],
                  pane_id: activePaneId,
                  tab_id: "startup-tab",
                  workspace_id: WORKSPACE,
                  cwd: testCwd,
                  agent_session: {
                    source: "herdr:pi",
                    agent: "pi",
                    kind: "id",
                    value: sessionObservation(),
                  },
                },
              },
            }),
            stderr: "",
            code: 0,
          };
        getCount++;
        onGet?.(getCount);
        const session = sessionObservationId ?? sessionForGet(getCount);
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              agent: {
                name: runScopedHerdrAlias(WORKSPACE, label, runId || AGENT_ID),
                pane_id: activePaneId,
                tab_id: "startup-tab",
                workspace_id: WORKSPACE,
                cwd: testCwd,
                ...(session
                  ? {
                      agent_session: {
                        source: "herdr:pi",
                        agent: "pi",
                        kind: "id",
                        value: session,
                      },
                    }
                  : reportNullSession
                    ? { agent_session: null }
                    : {}),
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
      if (args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            error: {
              code: "not_git_worktree",
              message: "Workspace is not a Git worktree",
            },
          }),
          stderr: "",
          code: 1,
        };
      if (isApiSnapshot(args)) {
        const state = readAgentState(mailbox);
        const agents =
          state && runId && !stopped
            ? [
                {
                  ...JSON.parse(listResponse(label, state.activeRequestId ? "working" : "idle"))
                    .agents[0],
                  name: runScopedHerdrAlias(WORKSPACE, label, state.runId),
                  pane_id: activePaneId,
                  workspace_id: WORKSPACE,
                  cwd: testCwd,
                  agent_session: {
                    source: "herdr:pi",
                    agent: "pi",
                    kind: "id",
                    value: sessionObservation(),
                  },
                },
              ]
            : [];
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: {
                workspaces: [],
                agents,
                panes:
                  closePaneOnClose && (paneClosed || tabClosed)
                    ? []
                    : [
                        {
                          pane_id: activePaneId,
                          workspace_id: WORKSPACE,
                          cwd: testCwd,
                          agent_session: agents[0]?.agent_session,
                        },
                      ],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (isTabList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              tabs:
                closePaneOnClose && tabClosed
                  ? []
                  : [
                      {
                        tab_id: "startup-tab",
                        label: "agents",
                        workspace_id: WORKSPACE,
                      },
                    ],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "tab" && args[1] === "create")
        return (() => {
          const restartAfterClose = closePaneOnClose && (paneClosed || tabClosed);
          if (restartAfterClose) {
            stopped = false;
            paneClosed = false;
            tabClosed = false;
          }
          for (let i = 0; i < args.length - 1; i++) {
            if (args[i] !== "--env") continue;
            const assignment = args[i + 1]!;
            const separator = assignment.indexOf("=");
            if (separator <= 0) continue;
            const key = assignment.slice(0, separator);
            const value = assignment.slice(separator + 1);
            paneEnvironment[key] = value;
            if (key === "PI_HERDSMAN_RUN_ID") runId = value;
            if (key === "PI_HERDSMAN_OWNER_SESSION_ID") ownerSessionId = value;
          }
          return {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                tab: { tab_id: "startup-tab" },
                root_pane: {
                  pane_id: activePaneId,
                  terminal_id: "startup-terminal",
                },
              },
            }),
            stderr: "",
            code: 0,
          };
        })();
      if (isPaneList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              panes:
                closePaneOnClose && (paneClosed || tabClosed)
                  ? []
                  : [
                      {
                        pane_id: activePaneId,
                        tab_id: "startup-tab",
                        workspace_id: WORKSPACE,
                        terminal_id: "startup-terminal",
                        cwd: testCwd,
                        foreground_cwd: testCwd,
                        ...(runId && !stopped && readAgentState(mailbox)
                          ? {
                              agent: label,
                              agent_status: "idle",
                            }
                          : { agent_status: "unknown" }),
                      },
                    ],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && args[1] === "process-info")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              process_info: {
                pane_id: activePaneId,
                shell_pid: 123,
                foreground_process_group_id: 123,
                foreground_processes: [{ pid: 123, argv0: "/bin/zsh" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && args[1] === "layout")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              layout: {
                workspace_id: WORKSPACE,
                tab_id: "registered-tab",
                panes: [{ pane_id: activePaneId, rect: { width: 100, height: 40 } }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && args[1] === "split") {
        for (let i = 0; i < args.length - 1; i++) {
          if (args[i] !== "--env") continue;
          const assignment = args[i + 1]!;
          const separator = assignment.indexOf("=");
          if (separator <= 0) continue;
          const key = assignment.slice(0, separator);
          const value = assignment.slice(separator + 1);
          if (key === "PI_HERDSMAN_RUN_ID") runId = value;
          if (key === "PI_HERDSMAN_OWNER_SESSION_ID") ownerSessionId = value;
        }
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: { pane: { pane_id: activePaneId } },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "pane" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              pane: {
                pane_id: activePaneId,
                tab_id: "startup-tab",
                workspace_id: WORKSPACE,
                terminal_id: "startup-terminal",
                cwd: testCwd,
                agent_session: {
                  source: "herdr:pi",
                  agent: "pi",
                  kind: "id",
                  value: sessionObservation(),
                },
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && args[1] === "layout")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              panes: [{ pane_id: activePaneId, rect: { width: 1, height: 1 } }],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && args[1] === "split") {
        for (let i = 0; i < args.length - 1; i++) {
          if (args[i] !== "--env") continue;
          const assignment = args[i + 1]!;
          const separator = assignment.indexOf("=");
          if (separator > 0)
            paneEnvironment[assignment.slice(0, separator)] = assignment.slice(separator + 1);
          if (assignment.startsWith("PI_HERDSMAN_RUN_ID=")) runId = assignment.slice(19);
          if (assignment.startsWith("PI_HERDSMAN_OWNER_SESSION_ID="))
            ownerSessionId = assignment.slice(29);
        }
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              pane: {
                pane_id: activePaneId,
                terminal_id: "startup-terminal",
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "pane" && (args[1] === "run" || args[1] === "wait-output")) {
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (isAgentList(args))
        return {
          stdout:
            runId && !stopped && readAgentState(mailbox)
              ? (() => {
                  const state = readAgentState(mailbox)!;
                  const value = JSON.parse(
                    listResponse(label, state.activeRequestId ? "working" : "idle"),
                  );
                  const alias = runScopedHerdrAlias(WORKSPACE, label, state.runId);
                  value.agents[0].herdr_agent = alias;
                  value.agents[0].name = alias;
                  value.agents[0].pane_id = activePaneId;
                  value.agents[0].tab_id = "startup-tab";
                  value.agents[0].cwd = testCwd;
                  value.agents[0].terminal_id = "startup-terminal";
                  if (reportNullSession) value.agents[0].agent_session = null;
                  return JSON.stringify({ id: AGENT_ID, result: value });
                })()
              : emptyList(),
          stderr: "",
          code: 0,
        };
      if (isPaneClose(args)) {
        if (closePaneOnClose) {
          retireGeneration();
          stopped = true;
          paneClosed = true;
        }
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (isTabClose(args)) {
        if (closePaneOnClose) {
          retireGeneration();
          stopped = true;
          tabClosed = true;
        }
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (isPreservePaneStop(args)) {
        retireGeneration();
        stopped = true;
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (args[0] !== "agent" || args[1] !== "start") return { stdout: "{}", stderr: "", code: 0 };
      retireGeneration();
      onStart?.(args);
      const sessionIdIndex = args.indexOf("--session-id");
      if (sessionIdIndex >= 0 && args[sessionIdIndex + 1])
        startupSessionIdentity = args[sessionIdIndex + 1]!;
      const startedAgent = {
        name: args[2],
        pane_id: activePaneId,
        tab_id: "startup-tab",
        workspace_id: WORKSPACE,
        cwd: testCwd,
        agent_session: {
          source: "herdr:pi",
          agent: "pi",
          kind: "id",
          value: startupSessionIdentity,
        },
      };
      const launchedState: ManagedAgentState = {
        version: 5,
        build: HERDSMAN_BUILD,
        runId,
        ownerSessionId,
        workspaceId: WORKSPACE,
        rootSessionId: paneEnvironment.PI_HERDSMAN_ROOT_SESSION_ID,
        agentLabel: label,
        paneId: activePaneId,
        piSessionId: startupSessionIdentity,
        piSessionFile: sessionFile,
        agentDefinition: "agent",
        cwd: testCwd,
        updatedAt: Date.now(),
      };
      writeAgentState(mailbox, launchedState);
      currentGeneration = createMailboxGeneration(launchedState);
      writeAgentStartupOutcome(mailbox, {
        version: 5,
        build: HERDSMAN_BUILD,
        runId,
        ownerSessionId,
        workspaceId: WORKSPACE,
        agentLabel: label,
        paneId: activePaneId,
        status: "ready",
      });
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            tab_id: "startup-tab",
            tab_label: "agents",
            pane_id: activePaneId,
            cwd: testCwd,
            herdr_agent: runScopedHerdrAlias(WORKSPACE, label, runId || AGENT_ID),
            created_tab: false,
            created_pane: true,
            agent: startedAgent,
            runtime_identity: {
              herdr_agent: runScopedHerdrAlias(WORKSPACE, label, runId || AGENT_ID),
              herdr_kind: "pi",
              agent_definition: null,
              model: null,
              thinking: null,
              cwd: testCwd,
              resumed: false,
              session_id: startupSessionIdentity,
              session_name: null,
            },
          },
        }),
        stderr: "",
        code: 0,
      };
    },
  };
}

export function promptLaunchContents(args: string[]): string[] {
  const contents: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--system-prompt" || args[index] === "--append-system-prompt") {
      const input = args[index + 1]!;
      if (input.startsWith("<active_agent ")) continue;
      contents.push(readFileSync(input, "utf8"));
    }
  }
  return contents;
}

export function promptLaunchPaths(args: string[]): string[] {
  const paths: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--system-prompt" || args[index] === "--append-system-prompt")
      paths.push(args[index + 1]!);
  }
  return paths;
}

export function writePromptDefinition(path: string, name: string, promptPath: string): void {
  realFs.writeFileSync(path, `---\nname: ${name}\n---\ndefinition body\n@${promptPath}\n`);
}

export default {
  get sessionOpenError() {
    return sessionOpenError;
  },
  set sessionOpenError(value: unknown) {
    sessionOpenError = value;
  },
  get failNextMailboxWrite() {
    return failNextMailboxWrite;
  },
  set failNextMailboxWrite(value: boolean) {
    failNextMailboxWrite = value;
  },
  get failNextMailboxWatch() {
    return failNextMailboxWatch;
  },
  set failNextMailboxWatch(value: boolean) {
    failNextMailboxWatch = value;
  },
  get failNextRequestRemoval() {
    return failNextRequestRemoval;
  },
  set failNextRequestRemoval(value: boolean) {
    failNextRequestRemoval = value;
  },
  get failNextResultRemoval() {
    return failNextResultRemoval;
  },
  set failNextResultRemoval(value: boolean) {
    failNextResultRemoval = value;
  },
  set retirementFailure(value: "rename" | "sync" | undefined) {
    retirementFailure = value;
    failRetirementSync = false;
  },
  get failProjectMessageRemoval() {
    return failProjectMessageRemoval;
  },
  set failProjectMessageRemoval(value: boolean) {
    failProjectMessageRemoval = value;
  },
  get resultRemovalAttempts() {
    return resultRemovalAttempts;
  },
  set resultRemovalAttempts(value: number) {
    resultRemovalAttempts = value;
  },
  get agentDefinitionReadCount() {
    return agentDefinitionReadCount;
  },
  set agentDefinitionReadCount(value: number) {
    agentDefinitionReadCount = value;
  },
  get configReadHook() {
    return configReadHook;
  },
  set configReadHook(value: typeof configReadHook) {
    configReadHook = value;
  },
  get agentStateReadHook() {
    return agentStateReadHook;
  },
  set agentStateReadHook(value: typeof agentStateReadHook) {
    agentStateReadHook = value;
  },
  set statOwnerOverride(value: typeof statOwnerOverride) {
    statOwnerOverride = value;
  },
  get fileReadHook() {
    return fileReadHook;
  },
  set fileReadHook(value: typeof fileReadHook) {
    fileReadHook = value;
  },
};

// Durable ownership records for an Agent at `depth`: depth - 1 ancestors, each
// owning the next, the first owned by the root controller. Returns the session
// ID of the Agent's direct owner (the root's for depth 1) and a cleanup.
export function seedAncestors(depth: number): {
  owner: string;
  cleanup(): void;
  /** Deletes the direct owner's record, leaving a hole in the chain. */
  dropOwner(): void;
} {
  const mailboxes: string[] = [];
  let owner = LEAD_SESSION_ID;
  for (let level = 1; level < depth; level++) {
    const label = `ancestor-${level}-${randomUUID().slice(0, 6)}`;
    const mailbox = agentMailboxPath(WORKSPACE, label);
    const sessionId = randomUUID();
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, {
      ...managedState(label),
      ownerSessionId: owner,
      paneId: `ancestor-pane-${level}`,
      piSessionId: sessionId,
      piSessionFile: `/tmp/ancestor-${level}.jsonl`,
    });
    mailboxes.push(mailbox);
    owner = sessionId;
  }
  return {
    owner,
    cleanup: () => mailboxes.forEach((mailbox) => resetAgentMailbox(mailbox)),
    dropOwner: () => {
      const last = mailboxes.at(-1);
      if (last) resetAgentMailbox(last);
    },
  };
}
