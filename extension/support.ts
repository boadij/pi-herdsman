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
import { assignmentLockPath } from "./lock.ts";
import { runtimeBuild } from "./compatibility.ts";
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
  // startLeadResponder instead of acquiring work as an exec side effect.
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

export function startLeadResponder(
  t: TestContext,
  label: string,
  onRequest?: (mailbox: string, marker: string) => void,
  options: { mode?: ReceiverMode } = {},
): () => Promise<void> | undefined {
  const mailbox = agentMailboxPath(WORKSPACE, label);
  // Default accepting responders accept only for the bound generation.
  // Marker callbacks that write acknowledgements run in writer mode
  // (generation-bound, state-aware ack checks); pass mode "observe" only
  // for explicitly non-writing observation callbacks.
  const existing = safeReadAgentState(mailbox);
  const stop = consumeMailboxRequest(
    mailbox,
    (request, guard) => {
      if (!guard()) return;
      if (onRequest) onRequest(mailbox, controlMarker(request.requestId));
      else if (guard()) acceptMailboxRequest(mailbox, request);
    },
    undefined,
    {
      mode: onRequest ? (options.mode ?? "writer") : "accepting",
      expected: existing ? receiverIdentity(existing) : undefined,
    },
  );
  t.after(() => stop());
  return stop;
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
  t: TestContext,
  parent: ManagedAgentState,
  children: ManagedAgentState[] = [],
  options: { acceptRequests?: boolean | string[] } = {},
): SyncExecHandler & { stopMailboxConsumer: () => Promise<void> } {
  // Inventory is passive by default: no responders are started unless the
  // fixture opts in to accepting for exact labels (or all, with true).
  const accepting =
    options.acceptRequests === true
      ? [parent, ...children]
      : Array.isArray(options.acceptRequests)
        ? [parent, ...children].filter((state) =>
            (options.acceptRequests as string[]).includes(state.agentLabel),
          )
        : [];
  const stopConsumers = accepting.map((child) =>
    consumeMailboxRequest(
      agentMailboxPath(child.workspaceId, child.agentLabel),
      (request, guard) => {
        if (guard())
          acceptMailboxRequest(agentMailboxPath(child.workspaceId, child.agentLabel), request);
      },
      undefined,
      { expected: receiverIdentity(child) },
    ),
  );
  t.after(() => Promise.all(stopConsumers.map((stop) => stop())).then(() => undefined));
  const stopMailboxConsumer = async (): Promise<void> => {
    await Promise.all(stopConsumers.map((stop) => stop()));
  };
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
  return Object.assign(handler, { stopMailboxConsumer });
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
  stopMailboxConsumers: () => Promise<void>;
} {
  type OwnedGeneration = {
    paneId: string;
    mailbox: string;
    runId: string;
    agentLabel: string;
    stop: () => Promise<void> | undefined;
  };
  const generations = new Set<OwnedGeneration>();
  const outstandingDrains: Promise<void>[] = [];
  const retireGeneration = (generation: OwnedGeneration): void => {
    generations.delete(generation);
    const drain = generation.stop();
    if (drain) outstandingDrains.push(drain);
  };
  t.after(async () => {
    for (const generation of generations) retireGeneration(generation);
    await Promise.all(outstandingDrains);
  });
  const retireByPane = (paneId: string): void => {
    for (const generation of generations)
      if (generation.paneId === paneId) retireGeneration(generation);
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
    async stopMailboxConsumers() {
      for (const generation of generations) retireGeneration(generation);
      await Promise.all(outstandingDrains);
    },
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
        const mailboxPath = agentMailboxPath(workspaceId, label);
        const generation: OwnedGeneration = {
          paneId,
          mailbox: mailboxPath,
          runId,
          agentLabel: label,
          stop: consumeMailboxRequest(
            mailboxPath,
            (request, guard) => {
              if (guard()) acceptMailboxRequest(mailboxPath, request);
            },
            undefined,
            {
              expected: {
                runId,
                ownerSessionId,
                workspaceId,
                agentLabel: label,
                paneId,
              },
            },
          ),
        };
        generations.add(generation);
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

export async function assertRestrictiveManagedDefinition(
  t: TestContext,
  name: string,
  content: string,
): Promise<void> {
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  setLeadEnvironment();
  realFs.writeFileSync(definitionPath, content);
  const environmentCommands: string[] = [];
  const startup = startupExecutor(t, name, () => DEFAULT_PI_SESSION_ID);
  const root = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && args[0] === "pane" && args[1] === "run")
        environmentCommands.push(args.at(-1) ?? "");
      if (command === "herdr" && args[0] === "pane" && args[1] === "split") {
        const allowed = args.find((arg) =>
          arg.startsWith("PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS="),
        );
        if (allowed)
          environmentCommands.push(
            `PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS='${allowed.slice("PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS=".length)}'`,
          );
      }
      return startup.exec(command, args, options);
    },
  });
  let allowedAgentDefinitions: string[] = [];
  try {
    registerExtension!(root.pi as never);
    const result = await root.tools[0].execute(
      "id",
      {
        action: "delegate",
        definition: name,
        label: name,
        task: "restricted task",
      },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    const environment = environmentCommands.find((command) =>
      command.includes("PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS="),
    );
    assert.ok(environment);
    const encoded = /PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS='([^']*)'/.exec(environment)?.[1];
    assert.equal(encoded, "[]");
    allowedAgentDefinitions = JSON.parse(encoded);
  } catch (error) {
    realFs.rmSync(definitionPath, { force: true });
    throw error;
  } finally {
    root.events.get("session_shutdown")?.[0]();
    await startup.stopMailboxConsumer();
    resetAgentMailbox(startup.mailbox);
  }

  const mailbox = setAgentEnvironment(name, allowedAgentDefinitions);
  process.env.PI_HERDSMAN_AGENT_DEFINITION = name;
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  try {
    assert.equal(agent.tools.filter((tool) => tool.name === "agent").length, 0);
    assert.equal(agent.tools.filter((tool) => tool.name === "await_owner").length, 1);
    await agent.events.get("session_start")![0](undefined, fakeAgentContext(agent.entries));
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    realFs.rmSync(definitionPath, { force: true });
    setLeadEnvironment();
  }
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

type MailboxRequestGuard = () => boolean;

type ReceiverIdentity = Pick<
  ManagedAgentState,
  "runId" | "ownerSessionId" | "workspaceId" | "agentLabel" | "paneId"
>;

function receiverIdentity(state: ManagedAgentState): ReceiverIdentity {
  return {
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
  };
}

function sameReceiverIdentity(a: ReceiverIdentity, b: ReceiverIdentity): boolean {
  return (
    a.runId === b.runId &&
    a.ownerSessionId === b.ownerSessionId &&
    a.workspaceId === b.workspaceId &&
    a.agentLabel === b.agentLabel &&
    a.paneId === b.paneId
  );
}

type ReceiverMode = "accepting" | "writer" | "observe";

function matchesExpected(expected: Partial<ReceiverIdentity>, actual: ReceiverIdentity): boolean {
  return (
    (expected.runId === undefined || expected.runId === actual.runId) &&
    (expected.ownerSessionId === undefined || expected.ownerSessionId === actual.ownerSessionId) &&
    (expected.workspaceId === undefined || expected.workspaceId === actual.workspaceId) &&
    (expected.agentLabel === undefined || expected.agentLabel === actual.agentLabel) &&
    (expected.paneId === undefined || expected.paneId === actual.paneId)
  );
}

function consumeMailboxRequest(
  mailbox: string,
  onRequest: (request: RequestRecord, guard: MailboxRequestGuard) => void | Promise<void>,
  onStop?: () => void,
  options: { expected?: Partial<ReceiverIdentity>; mode?: ReceiverMode } = {},
): () => Promise<void> | undefined {
  const mode: ReceiverMode = options.mode ?? "accepting";
  let seen: string | undefined;
  let stopped = false;
  let mailboxInitialized = false;
  let processing: Promise<void> | undefined;
  let failure: unknown;
  let drain: Promise<void> | undefined;
  // Accepting and writer receivers bind to one intended generation: the
  // expected identity (complete at launch, partial at acquisition) when
  // known, completed by the first matching state sighting. A different
  // generation on the same mailbox is never consumed or rebound to.
  // Observe receivers are separate and non-writing: they surface requests
  // (including deliberate mismatches) to the owning scenario callback.
  let bound: ReceiverIdentity | undefined =
    options.expected &&
    options.expected.runId !== undefined &&
    options.expected.ownerSessionId !== undefined &&
    options.expected.workspaceId !== undefined &&
    options.expected.agentLabel !== undefined &&
    options.expected.paneId !== undefined
      ? (options.expected as ReceiverIdentity)
      : undefined;
  const guardFor =
    (requestId: string): MailboxRequestGuard =>
    () =>
      !stopped &&
      (() => {
        try {
          if (mode === "observe")
            return readUnacknowledgedRequest(mailbox)?.requestId === requestId;
          const current = readAgentState(mailbox);
          if (!current || !bound || !sameReceiverIdentity(bound, receiverIdentity(current)))
            return false;
          // Writer callbacks commit acknowledgements themselves, but the
          // request was read state-aware at poll and is rechecked here:
          // identity and already-acknowledged filtering match production.
          return readUnacknowledgedRequest(mailbox, current)?.requestId === requestId;
        } catch {
          return false;
        }
      })();
  const poll = () => {
    if (stopped || processing) return;
    let state: ManagedAgentState | undefined;
    try {
      state = readAgentState(mailbox);
    } catch {
      return;
    }
    if (state) mailboxInitialized = true;
    else if (mailboxInitialized) {
      stop();
      return;
    }
    if (!state) return;
    if (mode !== "observe") {
      if (!bound) {
        if (options.expected && !matchesExpected(options.expected, receiverIdentity(state))) return;
        bound = receiverIdentity(state);
      }
      if (!sameReceiverIdentity(bound, receiverIdentity(state))) return;
    }
    let request: RequestRecord | undefined;
    try {
      request =
        mode === "observe"
          ? readUnacknowledgedRequest(mailbox)
          : readUnacknowledgedRequest(mailbox, state);
    } catch {
      // Intentionally modeled malformed input stays pending, like a live child.
      return;
    }
    if (!request || request.requestId === seen) return;
    const guard = guardFor(request.requestId);
    if (mode === "writer" && !guard()) return;
    processing = Promise.resolve()
      .then(() => (guard() ? onRequest(request, guard) : undefined))
      .then(() => {
        if (guard()) seen = request.requestId;
      })
      .catch((error: unknown) => {
        if (failure === undefined) failure = error;
        stopped = true;
        clearInterval(timer);
        try {
          onStop?.();
        } catch {
          // Preserve the callback failure as the reported error.
        }
      })
      .finally(() => {
        processing = undefined;
      });
  };
  const timer = setInterval(poll, 10);
  timer.unref?.();
  const stop = (): Promise<void> | undefined => {
    if (!stopped) {
      stopped = true;
      onStop?.();
      clearInterval(timer);
    }
    if (!drain) {
      drain = (async () => {
        await processing;
        if (failure !== undefined) throw failure;
      })();
      drain.catch(() => {});
    }
    return drain;
  };
  return stop;
}

export function registerMailboxReceiver(
  t: TestContext,
  mailbox: string,
  onRequest: (request: RequestRecord) => void | Promise<void>,
  options: { mode?: ReceiverMode; expected?: Partial<ReceiverIdentity> } = {},
): () => Promise<void> | undefined {
  const existing = options.expected ? undefined : safeReadAgentState(mailbox);
  const stop = consumeMailboxRequest(mailbox, onRequest, undefined, {
    mode: options.mode ?? "accepting",
    expected: options.expected ?? (existing ? receiverIdentity(existing) : undefined),
  });
  t.after(() => stop());
  return stop;
}

function safeReadAgentState(mailbox: string): ManagedAgentState | undefined {
  try {
    return readAgentState(mailbox);
  } catch {
    return undefined;
  }
}

function acceptMailboxRequest(mailbox: string, request: RequestRecord): void {
  const state = readAgentState(mailbox);
  if (!state) return;
  writeAgentState(mailbox, {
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
  const handoff = testGate<void>();
  const initialStatusReached = testGate();
  const startReached = testGate();
  const preSubmitValidationReached = testGate();
  const requestReached = testGate();
  let holdInitialStatus = true;
  let holdStart = true;
  let holdPreSubmitValidation = true;
  let holdHandoff = true;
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
  const startup = startupExecutor(
    t,
    label,
    () => DEFAULT_PI_SESSION_ID,
    undefined,
    async (_text, request) => {
      requestId = request?.requestId;
      requestReached.resolve();
      if (holdHandoff) {
        holdHandoff = false;
        await handoff.promise;
      }
    },
    false,
    undefined,
    "/tmp",
    AGENT_ID,
    false,
    false,
    false,
    (request) => {
      const state = readAgentState(startupMailbox);
      assert.ok(state, "staged request must retain mailbox state");
      acceptedRequestIdWritten = state.activeRequestId;
      if (!completeOnAcceptance)
        writeAgentState(startupMailbox, {
          ...state,
          activeRequestId: undefined,
          completedRequestId: undefined,
          updatedAt: Date.now(),
        });
      if (completeOnAcceptance) {
        writeResult(startupMailbox, {
          version: 5,
          runId: state.runId,
          requestId: mismatchResultIdentity ? randomUUID() : request.requestId,
          ownerSessionId: state.ownerSessionId,
          workspaceId: state.workspaceId,
          agentLabel: state.agentLabel,
          paneId: state.paneId,
          status: "completed",
          text: "completed during the initial result check",
          completedAt: Date.now(),
        });
      }
    },
    undefined,
    undefined,
    undefined,
    true,
  );
  let fixtureClosed = false;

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
        // Modeled close retires the startup receiver even though the inner
        // fixture forwards with closePaneOnClose disabled.
        void startup.stopMailboxConsumer();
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

  registerExtension!(pi.pi as never);
  let shutdownPromise: Promise<void> | undefined;
  const shutdownFixture = (): Promise<void> => {
    if (!shutdownPromise) {
      fixtureClosed = true;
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
        handoff.resolve();
        let failure: unknown;
        const shutdownWork: Promise<unknown>[] = [];
        for (const handler of pi.events.get("session_shutdown") ?? []) {
          try {
            const result = (handler as () => unknown)();
            if (result && typeof (result as { then?: unknown }).then === "function")
              shutdownWork.push(result as Promise<unknown>);
          } catch (error) {
            failure ??= error;
          }
        }
        const drain = startup.stopMailboxConsumer();
        if (drain) shutdownWork.push(drain);
        const settled = await Promise.allSettled(shutdownWork);
        for (const result of settled) if (result.status === "rejected") failure ??= result.reason;
        try {
          resetAgentMailbox(startup.mailbox);
        } catch (error) {
          failure ??= error;
        }
        if (failure !== undefined) throw failure;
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
    releaseAcknowledgement: () => handoff.resolve(),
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

export function startupExecutor(
  t: TestContext,
  label: string,
  sessionForGet: (count: number) => string | null,
  onGet?: (count: number) => void,
  onRequest?: (text: string, request?: RequestRecord) => void | Promise<void>,
  reportNullSession = false,
  onStart?: (args: string[]) => void,
  testCwd = "/tmp",
  testRunId = AGENT_ID,
  includeResult = false,
  closePaneOnClose = false,
  countStartup = false,
  onAccepted?: (request: RequestRecord) => void | Promise<void>,
  sessionFile = "/tmp/registered-agent.jsonl",
  sessionObservationId?: string,
  testPaneId = "startup-pane",
  ownerManagedTeardown = false,
  acceptance: { acceptRequests?: boolean } = {},
): {
  exec: (
    command: string,
    args: string[],
    options?: { timeout?: number; signal?: AbortSignal },
  ) => ExecResult;
  mailbox: string;
  getCount: () => number;
  stopMailboxConsumer: () => Promise<void> | undefined;
  restartMailboxConsumer: (expected?: Partial<ReceiverIdentity>) => void;
} {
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
  const consumerStops: Array<() => Promise<void> | undefined> = [];
  let aggregateDrain: Promise<void> | undefined;
  let aggregateWrapper: Promise<void> | undefined;
  let aggregateFailureSurfaced = false;
  const acceptRequests = acceptance.acceptRequests ?? true;
  const startMailboxConsumer = (expected?: Partial<ReceiverIdentity>) => {
    if (!acceptRequests) {
      const stop = (): undefined => undefined;
      consumerStops.push(stop);
      aggregateDrain = undefined;
      aggregateWrapper = undefined;
      aggregateFailureSurfaced = false;
      return stop;
    }
    let consumerStopped = false;
    const stop = consumeMailboxRequest(
      mailbox,
      async (request, guard) => {
        if (!readAgentState(mailbox)) return;
        await onRequest?.(request.text, request);
        // The callback may have been gated while this consumer was stopped
        // (e.g. by a synchronous environment reset that cannot await it).
        // Never commit the accept write or the acceptance callback after stop.
        if (consumerStopped || !guard()) return;
        acceptMailboxRequest(mailbox, request);
        if (consumerStopped) return;
        await onAccepted?.(request);
      },
      () => {
        consumerStopped = true;
      },
      { expected },
    );
    consumerStops.push(stop);
    aggregateDrain = undefined;
    aggregateWrapper = undefined;
    aggregateFailureSurfaced = false;
    return stop;
  };
  const seededState = safeReadAgentState(mailbox);
  let stopMailboxConsumer = startMailboxConsumer(
    seededState ? receiverIdentity(seededState) : { workspaceId: WORKSPACE, agentLabel: label },
  );
  const launchIdentity = (includePane = true): Partial<ReceiverIdentity> => ({
    workspaceId: WORKSPACE,
    agentLabel: label,
    ...(includePane ? { paneId: activePaneId } : {}),
    ...(runId ? { runId } : {}),
    ...(ownerSessionId ? { ownerSessionId } : {}),
  });
  const restartMailboxConsumer = (expected: Partial<ReceiverIdentity> = launchIdentity()): void => {
    if (!acceptRequests) return;
    stopMailboxConsumer();
    stopMailboxConsumer = startMailboxConsumer(expected);
  };
  const stopAllMailboxConsumers = (): Promise<void> => {
    aggregateDrain ??= (async (): Promise<void> => {
      const results = await Promise.allSettled(consumerStops.map((stop) => stop()));
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })();
    aggregateDrain.catch(() => {});
    // Return the SAME handled drain wrapper for this generation set.
    // Awaiting it is the owner-facing surfacing point (its then/catch/
    // finally record observation); an unawaited stop creates no unhandled
    // rejection because the underlying drain is already handled, and the
    // automatic hook can still surface the retained failure at disposal.
    if (!aggregateWrapper) {
      const drain = aggregateDrain;
      aggregateWrapper = {
        // oxlint-disable-next-line unicorn/no-thenable -- await-detection is the surfacing contract
        then(onFulfilled, onRejected) {
          aggregateFailureSurfaced = true;
          return drain.then(onFulfilled, onRejected);
        },
        catch(onRejected) {
          aggregateFailureSurfaced = true;
          return drain.catch(onRejected);
        },
        finally(onFinally) {
          aggregateFailureSurfaced = true;
          return drain.finally(onFinally);
        },
      } as Promise<void>;
    }
    return aggregateWrapper;
  };
  if (!ownerManagedTeardown) {
    t.after(async () => {
      const surfacedBeforeHook = aggregateFailureSurfaced;
      try {
        await stopAllMailboxConsumers();
      } catch (error) {
        if (!surfacedBeforeHook) throw error;
      }
    });
  }
  return {
    mailbox,
    getCount: () => getCount,
    stopMailboxConsumer: () => stopAllMailboxConsumers(),
    restartMailboxConsumer,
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
          if (restartAfterClose) restartMailboxConsumer(launchIdentity(false));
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
        // Modeled shutdown (closePaneOnClose fixtures) retires the receiver
        // synchronously; the drain (and any callback failure) is retained
        // for aggregate disposal.
        if (closePaneOnClose) {
          stopMailboxConsumer();
          stopped = true;
          paneClosed = true;
        }
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (isTabClose(args)) {
        if (closePaneOnClose) {
          stopMailboxConsumer();
          stopped = true;
          tabClosed = true;
        }
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (isPreservePaneStop(args)) {
        stopMailboxConsumer();
        stopped = true;
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (args[0] !== "agent" || args[1] !== "start") return { stdout: "{}", stderr: "", code: 0 };
      // Intentional (re)launch: fresh receiver guard for the new
      // generation, with prior generations retained for aggregate disposal.
      restartMailboxConsumer();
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
      writeAgentState(mailbox, {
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
      });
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
