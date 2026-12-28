import { basename } from "node:path";
import { editSharedMarkdown } from "./shared-markdown.ts";
import { formatShutdownOutcome, type createHierarchyShutdown } from "./shutdown.ts";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatRuntimeBuild, type RuntimeBuild } from "../compatibility.ts";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { SelectItem } from "@earendil-works/pi-tui";
import { overrideModelPickerTitle, pickOverrideModels } from "./override-model-picker.ts";
import {
  DEFAULT_CONFIG,
  DEFAULT_MAX_AGENT_DEPTH,
  DEFAULT_STATUS_WIDGET_MAX_ROWS,
  effectiveMergePolicy,
  effectiveManagerGitManagement,
  setManagerGitManagementOverride,
  setManagerGitPushPreapproved,
} from "../config.ts";
import {
  NEW_SHARED_CONTENT,
  commitSharedEdit,
  patchSharedSetting,
  prepareSharedEdit,
  readSharedEditSnapshot,
  sharedEditTargets,
  notifyDefinitionWarning,
  discoverRoleDefinitions,
  inspectCoordinatorDirectories,
  expandDefinitionBodyFragments,
  expandDefinitionBodyFragmentsWithSources,
  type ExpandedDefinitionBodyPart,
  selectedAgentContextFiles,
  contextInheritance,
  type DefinitionInspection,
  definitionEditTargets,
  readDefinitionEditSnapshot,
  supportsDefinitionLaunchSettings,
  type DefinitionCategory,
  type DiscoverAgentDefinitionsOptions,
  type AgentDefinition,
  type DefinitionEditScope,
} from "../agent-definitions.ts";
import { isLeadExecutionMode, type LeadExecutionMode, type SpawnPlacement } from "../core.ts";
import {
  collapseDisplayText,
  compactModelToken,
  managedExecutionLabel,
  summarizeDefinitionLayerChanges,
  type InstructionSection,
} from "../presentation.ts";

type LeadCommandHost = {
  definitionEditing(ctx: ExtensionContext): "tui" | "core-lead" | "restricted";
  supportsDelegationCwd: boolean;
  nativeLayout?(ctx: ExtensionContext): void;
  coreManager?: boolean;
  coreChief?: boolean;
  coreMenuRole?(ctx: ExtensionContext): "lead" | "manager" | "chief";
  hierarchyShutdown: ReturnType<typeof createHierarchyShutdown>;
  collectOwnedSessionUsage(
    ctx: ExtensionContext,
    managedLeads?: readonly { id: string; piSessionFile?: string }[],
  ): ReturnType<typeof import("../agent-controller.ts").collectSessionUsage>;
  formatSessionUsage: typeof import("../presentation.ts").formatSessionUsage;
  runHerdr: typeof import("../herdr.ts").runHerdr;
  presentStopSummary(summary: string): void;
  refreshManagedLeadAssignment?(ctx: ExtensionContext): Promise<void>;
  build: RuntimeBuild;
  selectMenu(
    ctx: ExtensionContext,
    title: string,
    items: readonly (SelectItem & { help?: string; compactHelp?: string; searchText?: string })[],
    selectedValue?: string,
  ): Promise<string | undefined>;
  updateConfig(
    key: string,
    value: unknown,
    expectedManagerMergeEnabled?:
      | import("../config.ts").ManagerMergeSetting
      | import("../config.ts").ManagerGitManagementSetting,
  ): void;
  readConfig: typeof import("../config.ts").readConfig;
  readEffectiveConfig: typeof import("../config.ts").readEffectiveConfig;
  readProjectOverrides: typeof import("../config.ts").readProjectOverrides;
  updateProjectOverride: typeof import("../config.ts").updateProjectOverride;
  readPrivateRepositoryOverrides: typeof import("../config.ts").readPrivateRepositoryOverrides;
  updatePrivateRepositoryOverride: typeof import("../config.ts").updatePrivateRepositoryOverride;
  reviewPendingRemoval(ctx: ExtensionCommandContext): Promise<void>;
  getRemovalPreauthorization: ReturnType<
    typeof import("./project.ts").createLeadProjectRuntime
  >["getRemovalPreauthorization"];
  setRemovalPreauthorization: ReturnType<
    typeof import("./project.ts").createLeadProjectRuntime
  >["setRemovalPreauthorization"];
  revalidateRepositorySettings: ReturnType<
    typeof import("./project.ts").createLeadProjectRuntime
  >["revalidateRepositorySettings"];
  setRepositoryMergeOverride: ReturnType<
    typeof import("./project.ts").createLeadProjectRuntime
  >["setRepositoryMergeOverride"];
  contextAgentDefinitions(
    ctx: ExtensionContext,
    onWarning?: (message: string) => void,
  ): Promise<{
    definitions: AgentDefinition[];
    roleDefinitions: AgentDefinition[];
    projectTrusted: boolean;
  }>;
  getSystemPromptOptions(
    ctx: ExtensionCommandContext,
  ): import("@earendil-works/pi-coding-agent").BuildSystemPromptOptions;
  chiefSystemPrompt(
    options: import("@earendil-works/pi-coding-agent").BuildSystemPromptOptions | undefined,
    body: string,
  ): string;
  chiefGlobalInstructions(
    options: import("@earendil-works/pi-coding-agent").BuildSystemPromptOptions | undefined,
  ): Array<{ path: string; content: string }>;
  roleCharter(ctx: ExtensionContext): string;
  isCurrentChief(ctx: ExtensionContext): boolean;
  supervisoryProfileBody(ctx: ExtensionContext, role: "manager" | "chief"): string;
  managerProfileName?(ctx: ExtensionContext): string | undefined;
  executionPrompt(): string | undefined;
  leadExecutionDefinition(): AgentDefinition | undefined;
  resolveDefinition(
    category: DefinitionCategory,
    name: string,
    options?: DiscoverAgentDefinitionsOptions,
  ): AgentDefinition;
  inspectDefinition(
    category: DefinitionCategory,
    name: string,
    options?: DiscoverAgentDefinitionsOptions,
  ): DefinitionInspection;
  expandDefinitionBodyFragments: typeof expandDefinitionBodyFragments;
  expandDefinitionBodyFragmentsWithSources?: typeof expandDefinitionBodyFragmentsWithSources;
  expandAgentBodyFiles: typeof import("../agent-definitions.ts").expandAgentBodyFiles;
  selectedAgentContextFiles: typeof selectedAgentContextFiles;
  leadExecutionPresentation(): {
    managed: boolean;
    mode: LeadExecutionMode;
    nativeOnly?: boolean;
    boundProfile?: string;
    lifecycle?: "assigned" | "unavailable" | "retired";
  };
  agentDefinitionEnabled(definition: AgentDefinition): boolean;
  agentDefinitionMetadata(definition: AgentDefinition): Record<string, unknown>;
  appendDefinitionsEntry(data: {
    definitions: Record<string, unknown>[];
    inspector: { summary: string[]; sections: InstructionSection[] };
  }): void;
  formatAgentDefinitions(definitions: readonly Record<string, unknown>[]): string[];
  validThinkingLevels: readonly string[];
  updateAgentOverride(
    definition: AgentDefinition,
    field: string,
    value: unknown,
    options?: { scope?: DefinitionEditScope; expectedContent?: string | null },
  ): { changed: boolean; path?: string };
  placementSettings(ctx: ExtensionContext): Promise<{ effective: SpawnPlacement }>;
  updateSpawnPlacement(placement: string): void;
  messageLimits(
    ctx: ExtensionContext,
  ): Promise<{ inline: { bytes: number }; mailbox: { bytes: number } }>;
  formatMessageLimit(bytes: number): string;
  validByteLimit(bytes: number): boolean;
  validStatusWidgetMaxRows: typeof import("../config.ts").validStatusWidgetMaxRows;
  validMaxAgentDepth: typeof import("../config.ts").validMaxAgentDepth;
  input(ctx: ExtensionCommandContext, label: string): Promise<string | undefined>;
  updateMessageLimit(key: string, value: number | undefined): void;
  isLead(): boolean;
  openSupervisionOverview(ctx: ExtensionCommandContext): Promise<void>;
  roleActive(role: "manager" | "chief"): boolean;
  switchRole(ctx: ExtensionCommandContext, target: RoleTarget): Promise<void>;
  refreshRole(ctx: ExtensionCommandContext, role: "manager" | "chief"): Promise<void>;
  maybeFinishHerdRun(ctx: ExtensionContext): Promise<void>;
  getThinkingLevel(): string;
};
export type RoleTarget =
  | { role: "lead"; mode?: LeadExecutionMode }
  | { role: "manager" }
  | { role: "chief" };

export type LeadCommandBaseHost = Omit<
  LeadCommandHost,
  | "definitionEditing"
  | "supportsDelegationCwd"
  | "isLead"
  | "openSupervisionOverview"
  | "roleActive"
  | "switchRole"
  | "refreshRole"
  | "revalidateRepositorySettings"
  | "maybeFinishHerdRun"
  | "getThinkingLevel"
>;

const layoutLabels = {
  tab: "Shared tab",
  subtree: "Separate tabs",
  split: "Split panes",
} as const;

const leadModeLabels = {
  flexible: "Flexible",
  orchestrate: "Orchestrate",
} as const;

const sizeLabel = (bytes: number) => (bytes % 1024 === 0 ? `${bytes / 1024} KiB` : `${bytes} B`);

const countLabel = (count: number, unit: "line" | "level") =>
  `${count} ${unit}${count === 1 ? "" : "s"}`;

const mergeDescription = (policy: ReturnType<typeof effectiveMergePolicy>) =>
  `${!policy.enabled ? "Off" : policy.allowDivergence ? "Conflict-free" : "Fast-forward"} · ${policy.source === "repository" ? "Repository" : "Global"}`;

const markCurrent = <T extends SelectItem>(items: T[], current: string): T[] =>
  items.map((item) =>
    item.value === current
      ? {
          ...item,
          description: item.description ? `${item.description} · current` : "current",
        }
      : item,
  );

const displaySettings = {
  statusWidgetMaxRows: {
    title: "Status widget lines",
    unit: "line",
    defaultValue: DEFAULT_STATUS_WIDGET_MAX_ROWS,
    values: [3, 5, 8, 12, 20],
    prompt: "Custom status widget lines (1–100)",
    invalid: "Enter an integer from 1 through 100",
  },
  maxAgentDepth: {
    title: "Agent nesting limit",
    unit: "level",
    defaultValue: DEFAULT_MAX_AGENT_DEPTH,
    values: [1, 2, 3, 4, 5],
    prompt: "Custom Agent nesting limit (positive integer)",
    invalid: "Enter a positive integer",
  },
} as const;

type LeadDisplaySetting = keyof typeof displaySettings;
export async function editLeadDisplaySetting(
  ctx: ExtensionCommandContext,
  host: Pick<
    LeadCommandHost,
    "readConfig" | "selectMenu" | "input" | "validStatusWidgetMaxRows" | "validMaxAgentDepth"
  > & {
    updateConfig(key: LeadDisplaySetting, value: number | undefined): void;
  },
  key: LeadDisplaySetting,
): Promise<void> {
  const { title, unit, defaultValue, prompt, invalid } = displaySettings[key];
  const values: readonly number[] = displaySettings[key].values;
  const validate =
    key === "statusWidgetMaxRows" ? host.validStatusWidgetMaxRows : host.validMaxAgentDepth;
  const current = host.readConfig()[key];
  const selected =
    current === defaultValue ? "default" : values.includes(current) ? String(current) : "custom";
  while (!ctx.signal?.aborted) {
    const choice = await host.selectMenu(
      ctx,
      title,
      markCurrent(
        [
          { value: "default", label: `Use default (${defaultValue})` },
          ...values
            .filter((value) => value !== defaultValue)
            .map((value) => ({
              value: String(value),
              label: countLabel(value, unit),
            })),
          {
            value: "custom",
            label: "Custom…",
            description: selected === "custom" ? countLabel(current, unit) : undefined,
          },
        ],
        selected,
      ),
      selected,
    );
    if (!choice || ctx.signal?.aborted) return;
    const input = choice === "custom" ? await host.input(ctx, prompt) : choice;
    if (input === undefined) continue;
    if (ctx.signal?.aborted) return;
    const value = choice === "default" ? undefined : Number(input.trim());
    if (value !== undefined && (!/^\d+$/u.test(input.trim()) || !validate(value))) {
      ctx.ui.notify(invalid, "error");
      continue;
    }
    if (value === current) return;
    try {
      host.updateConfig(key, value);
      ctx.ui.notify(
        `${title}: ${value === undefined ? "default restored" : countLabel(value, unit)}`,
      );
      return;
    } catch (error) {
      ctx.ui.notify(`Could not update ${title}: ${String(error)}`, "error");
    }
  }
}

type HerdsmanMenuSection =
  | "execution"
  | "agents"
  | "stop-hierarchy"
  | "manager"
  | "chief"
  | "settings"
  | "stats";

export async function openHerdsmanMenu(
  ctx: ExtensionCommandContext,
  host: Pick<LeadCommandHost, "selectMenu" | "build"> &
    Partial<
      Pick<
        LeadCommandHost,
        "leadExecutionPresentation" | "isLead" | "roleActive" | "coreManager" | "coreMenuRole"
      >
    >,
  actions: Partial<Record<HerdsmanMenuSection, () => Promise<void>>>,
): Promise<void> {
  let selectedSection = "execution";
  while (true) {
    const coreRole = host.coreMenuRole?.(ctx);
    const supervisingOnCore = coreRole === "chief" || coreRole === "manager";
    const execution = host.leadExecutionPresentation?.();
    if ((!execution || execution.managed || !host.isLead?.()) && selectedSection === "execution")
      selectedSection = "agents";
    const items = [
      ...(execution && !execution.managed
        ? [
            {
              value: "execution",
              label: "Lead mode",
              description:
                execution.boundProfile ??
                (execution.nativeOnly ? `${execution.mode} · native tools only` : execution.mode),
              help: execution.nativeOnly
                ? "The Flexible Lead profile could not be applied. Native Pi tools remain available, but new Agent delegation is unavailable. Repair the profile and run /lead-flexible to reapply it."
                : "Select or switch to a Lead execution profile.",
            },
          ]
        : []),
      {
        value: "agents",
        label: supervisingOnCore ? "Coordinator profiles" : "Agents & definitions",
        help: supervisingOnCore
          ? "Inspect Coordinator profiles."
          : "Configure Agent definitions and Coordinator profiles.",
      },
      {
        value: "stop-hierarchy",
        label: "Stop hierarchy…",
        help: "Emergency stop for the current session's execution hierarchy.",
      },
      {
        value: "manager",
        label: host.coreManager ? "Manager" : "Project management",
        description: host.coreManager
          ? host.roleActive?.("manager")
            ? "Active"
            : "Inactive · available for this verified Core Lead"
          : host.roleActive?.("manager")
            ? "Active"
            : "Inactive",
        help: host.coreManager
          ? "Activate or leave Manager mode. Project placement, recovery, and forced termination are unavailable in Core Manager mode."
          : "Coordinate independent project work across Git branches.",
      },
      {
        value: "chief",
        label: "Chief coordination",
        description: host.roleActive?.("chief") ? "Active" : "Inactive",
        help: host.coreManager
          ? "Activate or leave Chief mode to supervise direct-report Managers."
          : "Supervise Managers and unassigned Leads across Herdsman.",
      },
      {
        value: "settings",
        label: "Settings",
        help: "Change Herdsman preferences.",
      },
      {
        value: "stats",
        label: "Usage & costs",
        help: "View token usage and model costs for this session and its managed work.",
      },
    ].filter(
      (item) =>
        Object.hasOwn(actions, item.value) &&
        (!supervisingOnCore ||
          item.value === "agents" ||
          item.value === "manager" ||
          (item.value === "chief" && coreRole === "chief")),
    );
    const selected = await host.selectMenu(
      ctx,
      `Pi Herdsman · ${formatRuntimeBuild(host.build)}`,
      items,
      selectedSection,
    );
    if (!selected || !items.some((item) => item.value === selected)) return;
    await actions[selected as HerdsmanMenuSection]?.();
    if (selected === "stop-hierarchy") return;
    selectedSection = selected;
  }
}

export async function openLeadSettingsMenu(
  ctx: ExtensionCommandContext,
  selectMenu: LeadCommandHost["selectMenu"],
  openCategory: (category: string) => Promise<void>,
  available?: readonly string[],
): Promise<void> {
  const categories = [
    { value: "sessions", label: "Sessions & agents" },
    { value: "manager", label: "Manager" },
    { value: "chief", label: "Chief" },
    { value: "interface", label: "Interface" },
    { value: "delegation", label: "Delegation options" },
    { value: "communication", label: "Communication" },
  ].filter(({ value }) => !available || available.includes(value));
  let selectedCategory = categories[0]?.value;
  while (selectedCategory) {
    const category = await selectMenu(ctx, "Settings", categories, selectedCategory);
    if (!category || !categories.some(({ value }) => value === category)) return;
    selectedCategory = category;
    await openCategory(category);
  }
}

function gitManagementLabel(setting: import("../config.ts").ManagerGitManagementSetting) {
  return setting === "full" ? "Full" : setting ? "Switch/fetch" : "Off";
}

export function createLeadCommandRuntime(host: LeadCommandHost) {
  const confirmMergeGrant = (
    ctx: ExtensionCommandContext,
    setting: true | "divergent",
    scope: string,
  ) =>
    ctx.ui.confirm(
      `Allow Manager integration for ${scope}?`,
      setting === "divergent"
        ? "Allow conflict-free divergent merges? Git may create a merge commit and verified integration may automatically remove the exact source worktree."
        : "Allow fast-forward integration and automatic cleanup of successfully integrated source worktrees?",
      { signal: ctx.signal },
    );
  const preferenceState = (ctx: ExtensionContext) => {
    let project: ReturnType<typeof host.readProjectOverrides> | undefined;
    let repository: ReturnType<typeof host.readPrivateRepositoryOverrides>;
    let projectError: string | undefined;
    let repositoryError: string | undefined;
    if (!ctx.isProjectTrusted()) projectError = "Project is not trusted";
    else {
      try {
        project = host.readProjectOverrides(ctx);
      } catch (error) {
        projectError = `Project settings unavailable: ${String(error)}`;
      }
      try {
        repository = host.readPrivateRepositoryOverrides(ctx);
      } catch (error) {
        repositoryError = `Private repository settings unavailable: ${String(error)}`;
      }
    }
    return { project, repository, projectError, repositoryError };
  };
  const modelToken = (model: { provider: string; id: string }): string =>
    `${model.provider}/${model.id}`;
  return {
    async openPlacementMenu(ctx: ExtensionCommandContext): Promise<void> {
      if (host.nativeLayout) {
        ctx.ui.notify(
          "Exact agent terminal placement is unavailable. The App's native layout is used; the placement preference was not changed.",
          "info",
        );
        return;
      }
      const current = await host.placementSettings(ctx);
      const selected = await host.selectMenu(
        ctx,
        "Agent terminal layout",
        markCurrent(
          [
            {
              value: "tab",
              label: "Shared Agents tab",
              help: "Directly delegated Agents from this controller share one tab.",
            },
            {
              value: "subtree",
              label: layoutLabels.subtree,
              help: "Each directly delegated Agent gets its own tab.",
            },
            {
              value: "split",
              label: layoutLabels.split,
              help: "Open directly delegated Agents in split panes beside the caller's pane.",
            },
          ].map((item) => ({
            ...item,
            help: `${item.help} Nested Agents still split within their owner's tab.`,
          })),
          current.effective,
        ),
        current.effective,
      );
      if (!selected || selected === current.effective) return;
      host.updateSpawnPlacement(selected);
      const verified = await host.placementSettings(ctx);
      if (verified.effective !== selected)
        throw new Error(`Agent placement did not become effective: ${verified.effective}`);
      ctx.ui.notify(`Agent terminal layout: ${layoutLabels[verified.effective]}`);
    },
    async openMessageLimitsMenu(ctx: ExtensionCommandContext): Promise<void> {
      let selectedLimit = "inlineAttachmentLimitBytes";
      const labels = {
        inlineAttachmentLimitBytes: "Shared file content",
        mailboxPayloadLimitBytes: "Coordination messages",
      } as const;
      while (true) {
        const limits = await host.messageLimits(ctx);
        const setting = await host.selectMenu(
          ctx,
          "Message and file limits",
          [
            {
              value: "inlineAttachmentLimitBytes",
              label: labels.inlineAttachmentLimitBytes,
              description: host.formatMessageLimit(limits.inline.bytes),
              help: "Maximum size of complete text content included from a single attached file. Whether larger files can be referenced depends on the handoff.",
            },
            {
              value: "mailboxPayloadLimitBytes",
              label: labels.mailboxPayloadLimitBytes,
              description: host.formatMessageLimit(limits.mailbox.bytes),
              help: "Maximum payload size for managed Agent requests and other supported coordination messages, including Manager assignments.",
            },
          ],
          selectedLimit,
        );
        if (setting !== "inlineAttachmentLimitBytes" && setting !== "mailboxPayloadLimitBytes")
          return;
        selectedLimit = setting;
        const currentBytes =
          setting === "inlineAttachmentLimitBytes" ? limits.inline.bytes : limits.mailbox.bytes;
        const defaultBytes = DEFAULT_CONFIG[setting];
        const presets = [1, 4, 16, 64, 128]
          .map((kib) => kib * 1024)
          .filter((bytes) => bytes !== defaultBytes);
        const currentChoice =
          currentBytes === defaultBytes
            ? "default"
            : presets.includes(currentBytes)
              ? String(currentBytes)
              : "custom";
        const choice = await host.selectMenu(
          ctx,
          labels[setting],
          markCurrent(
            [
              {
                value: "default",
                label: `Use default (${host.formatMessageLimit(defaultBytes)})`,
              },
              ...presets.map((bytes) => ({
                value: String(bytes),
                label: host.formatMessageLimit(bytes),
              })),
              {
                value: "custom",
                label: "Custom…",
                description:
                  currentChoice === "custom" ? host.formatMessageLimit(currentBytes) : undefined,
                help: "Enter a custom limit in KiB, from 1 through 1024.",
              },
            ],
            currentChoice,
          ),
          currentChoice,
        );
        if (!choice) continue;
        let value: number | undefined;
        if (choice === "default") value = undefined;
        else if (choice === "custom") {
          const input = await host.input(ctx, "Custom limit in KiB (1–1024)");
          if (input === undefined) continue;
          const kib = Number(input);
          if (!/^\d+$/u.test(input.trim()) || !host.validByteLimit(kib * 1024)) {
            ctx.ui.notify("Enter an integer from 1 through 1024 KiB", "error");
            continue;
          }
          value = kib * 1024;
        } else value = Number(choice);
        if (value !== undefined && value === currentBytes) continue;
        try {
          host.updateMessageLimit(setting, value);
          ctx.ui.notify(
            `${labels[setting]}: ${value === undefined ? "default restored" : host.formatMessageLimit(value)}`,
          );
        } catch (error) {
          ctx.ui.notify(`Could not update ${labels[setting]}: ${String(error)}`, "error");
        }
      }
    },
    resolveConfiguredModel(ctx: ExtensionContext, configured: string): Model<Api> | undefined {
      const models = ctx.modelRegistry.getAll();
      const canonical = models.find(
        (candidate: Model<Api>) => modelToken(candidate) === configured,
      );
      if (canonical) return canonical;
      const compactMatches = models.filter(
        (candidate: Model<Api>) => compactModelToken(modelToken(candidate)) === configured,
      );
      return compactMatches.length === 1 ? compactMatches[0] : undefined;
    },
    async selectLaunchSetting(
      ctx: ExtensionContext,
      field: "model" | "thinking",
      local: unknown,
      modelValue: unknown,
      shared = false,
    ) {
      await ctx.modelRegistry.refresh();
      if (field === "model") {
        const models = ctx.modelRegistry.getAvailable();
        const tokens = [...new Set(models.map((item: Model<Api>) => modelToken(item)))].sort();
        const configured = typeof local === "string" ? local : undefined;
        if (configured && !tokens.includes(configured)) {
          const resolved = this.resolveConfiguredModel(ctx, configured);
          const resolvedToken = resolved ? modelToken(resolved) : configured;
          if (!tokens.includes(resolvedToken)) tokens.push(resolvedToken);
        }
        const idCounts = new Map<string, number>();
        for (const token of tokens) {
          const id = compactModelToken(token);
          idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
        }
        const resolvedConfigured = configured
          ? this.resolveConfiguredModel(ctx, configured)
          : undefined;
        const modelsByToken = new Map(models.map((item: Model<Api>) => [modelToken(item), item]));
        if (resolvedConfigured)
          modelsByToken.set(modelToken(resolvedConfigured), resolvedConfigured);
        const modelItems = tokens.map((token) => {
          const id = compactModelToken(token);
          return {
            value: token,
            label: idCounts.get(id) === 1 ? id : token,
            searchText: `${id} ${token} ${modelsByToken.get(token)?.name ?? ""}`,
          };
        });
        return host.selectMenu(
          ctx,
          "Model",
          [
            {
              value: "inherit",
              label: "Remove local override",
              searchText: "Remove local override inherit",
            },
            ...modelItems,
          ],
          configured
            ? resolvedConfigured
              ? modelToken(resolvedConfigured)
              : configured
            : "inherit",
        );
      }
      const configured = typeof modelValue === "string" ? modelValue : undefined;
      const model = configured
        ? this.resolveConfiguredModel(ctx, configured)
        : shared
          ? undefined
          : ctx.model;
      const levels = model ? getSupportedThinkingLevels(model) : [...host.validThinkingLevels];
      const configuredThinking =
        local === false ? "off" : typeof local === "string" ? local : undefined;
      const thinkingItems = [
        { value: "inherit", label: "Remove local override" },
        ...levels.map((level: string) => ({
          value: level,
          label: level,
        })),
      ];
      if (configuredThinking && !levels.includes(configuredThinking))
        thinkingItems.push({
          value: configuredThinking,
          label: configuredThinking,
        });
      return host.selectMenu(ctx, "Thinking", thinkingItems, configuredThinking ?? "inherit");
    },
    async openSharedSettings(ctx: ExtensionCommandContext) {
      const context = (editing = host.definitionEditing(ctx)) => ({
        core: editing !== "tui",
        projectRoot: ctx.isProjectTrusted() ? ctx.cwd : undefined,
      });
      const visibility = {
        global: "Global user settings",
        project: "Project file · visible to collaborators if committed",
        private: "Private to this clone · shared by linked worktrees",
      };
      try {
        const targets = sharedEditTargets(context());
        const scope = await host.selectMenu(
          ctx,
          "Shared settings · scope",
          [...new Set(targets.map((target) => target.scope))].map((value) => ({
            value,
            label:
              value === "private"
                ? "Private repository"
                : value === "project"
                  ? "Project"
                  : "Global",
            description: visibility[value],
          })),
        );
        if (!scope) return;
        const restricted = host.definitionEditing(ctx) === "restricted";
        const available = targets.filter(
          (target) => target.scope === scope && (!restricted || target.audience !== "agents"),
        );
        const labels = {
          all: "All definitions",
          agents: "Agents",
          coordinators: "Coordinators",
          leads: "Leads",
          managers: "Managers",
        };
        const audience = await host.selectMenu(
          ctx,
          "Shared settings · audience",
          available.map((target) => ({
            value: target.audience,
            label: labels[target.audience],
            description: target.path,
            help: target.readOnly,
          })),
        );
        const selected = available.find((target) => target.audience === audience);
        const editing = host.definitionEditing(ctx);
        if (!selected || (editing === "restricted" && selected.audience === "agents")) return;
        const snapshot = readSharedEditSnapshot(context(editing), selected);
        const { target, content, frontmatter, diagnostic } = snapshot;
        const title = `${labels[target.audience]} · ${target.path}`;
        const state = content === null ? "Absent" : diagnostic ? "Invalid" : "Present";
        const declarations = Object.entries(frontmatter).map(([field, value]) =>
          field === "permission" ? "permission: configured" : `${field}: ${JSON.stringify(value)}`,
        );
        const summary = [
          title,
          state,
          visibility[target.scope],
          diagnostic,
          !diagnostic && `Local settings: ${declarations.join(" · ") || "none"}`,
          target.readOnly && `Read only: ${target.readOnly}`,
        ]
          .filter(Boolean)
          .join("\n");
        if (target.readOnly) {
          ctx.ui.notify(summary, diagnostic ? "warning" : "info");
          return;
        }
        const fields = [
          "model",
          "thinking",
          ...(["all", "agents"].includes(target.audience) ? ["enabled"] : []),
        ];
        const action = await host.selectMenu(ctx, summary, [
          {
            value: "markdown",
            label:
              content === null
                ? "Create Markdown…"
                : diagnostic
                  ? "Repair Markdown…"
                  : "Edit Markdown…",
          },
          ...(diagnostic
            ? []
            : fields.map((field) => ({
                value: field,
                label: field[0]!.toUpperCase() + field.slice(1),
                description: String(frontmatter[field] ?? "unset"),
              }))),
          ...(content === null ? [] : [{ value: "remove", label: "Remove file…" }]),
          { value: "cancel", label: "Cancel" },
        ]);
        let proposed: string | null | undefined;
        if (action === "markdown")
          proposed = await editSharedMarkdown(ctx, title, content ?? NEW_SHARED_CONTENT);
        else if (action === "remove" && content !== null) proposed = null;
        else if (action === "model" || action === "thinking" || action === "enabled") {
          if (diagnostic || !fields.includes(action)) return;
          const local = frontmatter[action];
          const choice =
            action === "enabled"
              ? await host.selectMenu(
                  ctx,
                  "Enabled · Agents only",
                  [
                    { value: "inherit", label: "Remove local override" },
                    { value: "true", label: "On" },
                    { value: "false", label: "Off" },
                  ],
                  String(local ?? "inherit"),
                )
              : await this.selectLaunchSetting(ctx, action, local, frontmatter.model, true);
          if (!choice || (choice === "inherit" && local === undefined)) return;
          proposed = patchSharedSetting(
            snapshot,
            action,
            choice === "inherit" ? undefined : action === "enabled" ? choice === "true" : choice,
          );
        }
        if (proposed === undefined || ctx.signal?.aborted) return;
        const editContext = () => {
          const current = host.definitionEditing(ctx);
          if (current === "restricted")
            throw new Error("Shared settings are read only for this Core role.");
          return context(current);
        };
        const proposal = prepareSharedEdit(snapshot, proposed, editContext());
        if (!proposal.changed) return;
        if (proposal.content === null || proposal.replacement) {
          const confirmed = await ctx.ui.confirm(
            proposal.content === null
              ? "Remove shared settings file?"
              : "Replace earlier instructions for this audience?",
            title,
            { signal: ctx.signal },
          );
          if (!confirmed) return;
        }
        if (ctx.signal?.aborted) return;
        const result = commitSharedEdit(editContext(), proposal);
        ctx.ui.notify(
          `${result.content === null ? "Removed" : "Saved"} ${target.path}. Running sessions are unchanged.`,
        );
        if (result.diagnostic) ctx.ui.notify(result.diagnostic, "warning");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
    async openDefinitionsMenu(
      ctx: ExtensionCommandContext,
      initialSection?: "agents" | "roles",
    ): Promise<void> {
      const canEdit = (definition: AgentDefinition) => {
        const editing = host.definitionEditing(ctx);
        return (
          supportsDefinitionLaunchSettings(definition) &&
          (editing === "tui" || (editing === "core-lead" && definition.category === "agent"))
        );
      };
      let selectedSection = "agents";
      const selectedDefinitions: Record<string, string | undefined> = {};
      const loadDefinitions = async (section: string, onWarning?: (message: string) => void) => {
        if (section === "agents")
          return (await host.contextAgentDefinitions(ctx, onWarning)).definitions;
        const projectRoot = ctx.isProjectTrusted() ? ctx.cwd : undefined;
        const definitions = discoverRoleDefinitions({
          projectRoot,
          onWarning: (message) => {
            notifyDefinitionWarning(ctx, message);
            onWarning?.(message);
          },
        });
        if (onWarning) {
          for (const { scope, filename } of inspectCoordinatorDirectories(projectRoot)) {
            const name = collapseDisplayText(
              filename?.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "�"),
              280,
            );
            onWarning(
              name
                ? `${scope}: coordinators/${name} is ignored. Only global chief.md belongs directly in coordinators/. Place Lead profiles in coordinators/leads/ or Manager profiles in coordinators/managers/.`
                : `${scope}: Could not inspect coordinators/ for ignored files.`,
            );
          }
        }
        return definitions;
      };
      const definitionKey = ({ category, name }: AgentDefinition) =>
        category === "agent" ? name : `${category}:${name}`;
      const reloadDefinition = async (category: DefinitionCategory, name: string) => {
        const loaded = await loadDefinitions(category === "agent" ? "agents" : "roles");
        return loaded.find(
          (candidate) => candidate.category === category && candidate.name === name,
        );
      };
      while (true) {
        const editing = host.definitionEditing(ctx);
        const rolesOnly = editing === "restricted";
        if (rolesOnly) initialSection = undefined;
        if (rolesOnly && selectedSection === "agents") selectedSection = "roles";
        const section =
          initialSection ??
          (await host.selectMenu(
            ctx,
            "Agents & Coordinators",
            [
              ...(rolesOnly
                ? []
                : [
                    {
                      value: "agents",
                      label: "Agent definitions",
                      help: "Definitions available for Agent delegation.",
                    },
                  ]),
              {
                value: "roles",
                label: "Coordinator profiles",
                help:
                  editing !== "tui"
                    ? "Inspect Lead, Manager and Chief profiles without editing them. Profiles do not grant authority."
                    : "Profiles for existing Lead, Manager, and Chief roles; these do not grant authority.",
              },
              { value: "shared", label: "Shared settings" },
            ],
            selectedSection,
          ));
        if (section === "shared") {
          selectedSection = section;
          await this.openSharedSettings(ctx);
          continue;
        }
        if (
          (section !== "agents" && section !== "roles") ||
          (section === "agents" && host.definitionEditing(ctx) === "restricted")
        )
          return;

        selectedSection = section;
        definitionList: while (true) {
          const warnings: string[] = [];
          const availableDefinitions = await loadDefinitions(section, (message) =>
            warnings.push(message),
          );
          if (!availableDefinitions.length && !warnings.length) {
            ctx.ui.notify(
              `No ${section === "agents" ? "Agent definitions" : "Coordinator profiles"} are available.`,
            );
            break definitionList;
          }
          const options = availableDefinitions.map((definition) => {
            const role = definition.frontmatter.description;
            const help = typeof role === "string" ? collapseDisplayText(role, 280) : undefined;
            const sources = [
              definition.extensionSource ? "bundled" : undefined,
              definition.overrideSource ? "global" : undefined,
              definition.projectSource ? "project" : undefined,
              definition.privateRepositorySource ? "private repo" : undefined,
            ]
              .filter(Boolean)
              .join(" + ");
            const coordinator = definition.category !== "agent";
            const launchSettings = supportsDefinitionLaunchSettings(definition);
            const disabled = !coordinator && !host.agentDefinitionEnabled(definition);
            const { model, thinking } = definition.frontmatter;
            const configured = typeof model === "string";
            const fullModel = configured
              ? model
              : coordinator
                ? "automatic"
                : ctx.model
                  ? modelToken(ctx.model)
                  : undefined;
            const level =
              thinking === false
                ? "off"
                : typeof thinking === "string"
                  ? thinking
                  : coordinator
                    ? "automatic"
                    : `inherit · ${host.getThinkingLevel()}`;
            const summary = (token?: string) =>
              [disabled && "disabled", !coordinator && !configured && "inherit", token, level]
                .filter(Boolean)
                .join(" · ");
            return {
              value: definitionKey(definition),
              label: coordinator ? `${definition.name} (${definition.category})` : definition.name,
              description: launchSettings ? summary(compactModelToken(fullModel)) : "",
              help,
              ...(launchSettings
                ? { compactHelp: [summary(fullModel), help].filter(Boolean).join(" · ") }
                : {}),
              ...(sources ? { searchText: `named: ${sources}` } : {}),
            };
          });
          let warningValue = "__definition_warnings__";
          while (
            availableDefinitions.some((definition) => definitionKey(definition) === warningValue)
          )
            warningValue += "_";
          if (warnings.length)
            options.unshift({
              value: warningValue,
              label: `⚠ ${warnings.length} misplaced definition(s)`,
              description: "Select to inspect paths",
              help: warnings[0],
            });
          const selected = await host.selectMenu(
            ctx,
            section === "agents" ? "Agents" : "Coordinators",
            options,
            selectedDefinitions[section],
          );
          if (selected === undefined) break definitionList;
          if (!selected) continue;
          if (selected === warningValue) {
            for (const warning of warnings) ctx.ui.notify(warning, "warning");
            continue;
          }
          const selectedEntry = availableDefinitions.find(
            (definition) => definitionKey(definition) === selected,
          );
          if (!selectedEntry) continue;
          selectedDefinitions[section] = definitionKey(selectedEntry);
          let definition = selectedEntry;
          const { category, name: selectedName } = definition;
          const launchSettings = supportsDefinitionLaunchSettings(definition);
          const inspect = () => {
            try {
              return host.inspectDefinition(
                category,
                selectedName,
                ctx.isProjectTrusted() ? { projectRoot: ctx.cwd } : {},
              );
            } catch (error) {
              ctx.ui.notify(String(error), "warning");
              return undefined;
            }
          };
          let selectedScope = definitionEditTargets(definition)[0]?.scope ?? "global";
          let selectedAction = "model";
          while (true) {
            const previous = definitionEditTargets(definition).find(
              ({ scope }) => scope === selectedScope,
            );
            const inspection = inspect();
            if (!inspection) break;
            definition = inspection.definition;
            const readOnly = !canEdit(definition);
            const targets = definitionEditTargets(definition);
            const target = targets.find(({ scope }) => scope === selectedScope);
            if (!readOnly && (!target || target.path !== previous?.path)) {
              ctx.ui.notify(
                `The ${selectedScope} definition source is no longer available.`,
                "warning",
              );
              break;
            }
            const snapshotResult = (() => {
              if (readOnly || !target) return {};
              try {
                return {
                  snapshot: readDefinitionEditSnapshot(definition, target),
                };
              } catch (error) {
                return { error };
              }
            })();
            const snapshot = "snapshot" in snapshotResult ? snapshotResult.snapshot : undefined;
            const snapshotError = "error" in snapshotResult ? snapshotResult.error : undefined;
            const scopeLabel = selectedScope === "private" ? "private repo" : selectedScope;
            const managedDefinition = category === "lead" && launchSettings;
            const throughTarget = (scope: string) =>
              scope === "bundled" ||
              scope === "global" ||
              scope === selectedScope ||
              selectedScope === "private";
            const atScope = ({ layers }: DefinitionInspection) =>
              layers.filter(({ scope }) => throughTarget(scope)).at(-1)?.after;
            const nextEnabled = atScope(inspection)?.enabled === false;
            const display = (value: unknown) =>
              value === false
                ? "off"
                : value === true
                  ? "on"
                  : typeof value === "string"
                    ? value
                    : "inherit";
            const setting = (field: "model" | "thinking" | "enabled", label: string) => {
              const winner = inspection.layers
                .filter((layer) => Object.hasOwn(layer.supplied, field) && !layer.skipped?.[field])
                .at(-1);
              const masked = winner && !throughTarget(winner.scope);
              const effective = display(
                field === "enabled"
                  ? host.agentDefinitionEnabled(definition)
                  : (definition.frontmatter[field] ??
                      (category === "agent" ? undefined : "automatic")),
              );
              const local = display(snapshot?.frontmatter[field]);
              const origin = [masked && winner.scope, winner?.audience && "shared"]
                .filter(Boolean)
                .join(" ");
              const source = winner
                ? `${winner.scope} ${winner.audience && winner.audience !== "all" ? winner.audience + "/" : ""}${basename(winner.path)}`
                : field === "enabled"
                  ? "enabled by default"
                  : category === "agent"
                    ? "inherited from controller"
                    : managedDefinition
                      ? "Manager on fresh delegation, saved session on resume"
                      : "Pi decides at launch or resume";
              const action = !snapshot
                ? "Edit unavailable."
                : field === "enabled"
                  ? `${scopeLabel} is ${display(!nextEnabled)}${local === "inherit" ? " (inherited)" : ""}. Enter turns ${scopeLabel} ${display(nextEnabled)}.`
                  : `${masked ? `${scopeLabel}: ${local === effective ? "same value" : local}. ` : ""}Enter edits the named ${scopeLabel} override.`;
              const unchanged = masked
                ? field === "enabled"
                  ? `${winner.scope} stays ${effective}.`
                  : `${winner.scope} still wins.`
                : "";
              const future =
                field === "enabled"
                  ? "New assignments only."
                  : category === "agent"
                    ? "Future Agent generations only."
                    : `Future ${managedDefinition ? "managed Lead" : "Manager"} launches only.`;
              const help = `${effective} · ${source} · ${[action, unchanged, future].filter(Boolean).join(" ")}`;
              return {
                value: field,
                label,
                description: [field === "model" ? compactModelToken(effective) : effective, origin]
                  .filter(Boolean)
                  .join(" · "),
                searchText: [scopeLabel, effective, local, source].join(" "),
                help,
                compactHelp: help,
              };
            };
            const action = await host.selectMenu(
              ctx,
              !readOnly && targets.length === 1
                ? `${definition.name} · Editing ${scopeLabel}`
                : definition.name,
              [
                ...(!readOnly && targets.length > 1
                  ? [
                      {
                        value: "scope",
                        label: "Edit scope",
                        description: scopeLabel,
                      },
                    ]
                  : []),
                ...(!readOnly ? [setting("model", "Model"), setting("thinking", "Thinking")] : []),
                ...(!readOnly && category === "agent" ? [setting("enabled", "Enabled")] : []),
                {
                  value: "details",
                  label: "Details…",
                  help: "Show effective definition metadata and expanded instructions.",
                },
              ],
              readOnly ? "details" : selectedAction,
            );
            if (!action || (action !== "details" && (readOnly || !canEdit(definition)))) break;
            selectedAction = action;
            if (action === "scope") {
              const chosen = await host.selectMenu(
                ctx,
                "Edit scope",
                targets.map((candidate) => ({
                  value: candidate.scope,
                  label:
                    candidate.scope === "private"
                      ? "Private repository"
                      : candidate.scope[0].toUpperCase() + candidate.scope.slice(1),
                  description: candidate.path,
                  help:
                    candidate.scope === "project"
                      ? "This worktree's project file may be included in a Git commit."
                      : candidate.scope === "private"
                        ? "Private file shared by trusted linked worktrees in this clone."
                        : "Global user definition.",
                })),
                selectedScope,
              );
              if (chosen === "private" || chosen === "project" || chosen === "global")
                selectedScope = chosen;
              continue;
            }
            if (action === "details") {
              let current;
              try {
                current = await reloadDefinition(category, selectedName);
              } catch (error) {
                ctx.ui.notify(String(error), "error");
                break;
              }
              if (!current) {
                ctx.ui.notify(`Definition ${selectedName} is no longer available.`, "warning");
                break;
              }
              definition = current;
              if (ctx.mode === "tui") {
                try {
                  const promptOptions =
                    category !== "agent" ? host.getSystemPromptOptions(ctx) : undefined;
                  const inspection = host.inspectDefinition(
                    category,
                    current.name,
                    ctx.isProjectTrusted() ? { projectRoot: ctx.cwd } : {},
                  );
                  current = inspection.definition;
                  const expandedFragments: ExpandedDefinitionBodyPart[][] =
                    host.expandDefinitionBodyFragmentsWithSources?.(
                      inspection.bodyFragments,
                      [],
                      "definition details",
                    ) ??
                    host
                      .expandDefinitionBodyFragments(
                        inspection.bodyFragments,
                        [],
                        "definition details",
                      )
                      .map((text) => [{ text }]);
                  const fragments = expandedFragments.map((parts) =>
                    parts.map(({ text }) => text).join(""),
                  );
                  const roleProfile = category !== "agent";
                  const selectedLead =
                    category === "lead" ? host.leadExecutionDefinition() : undefined;
                  const managedLeadProfile = managedDefinition;
                  let activeRole =
                    (category === "manager" &&
                      current.name === (host.managerProfileName?.(ctx) ?? "manager") &&
                      host.roleActive("manager")) ||
                    (category === "chief" && host.isCurrentChief(ctx)) ||
                    (category === "lead" &&
                      selectedLead?.category === category &&
                      selectedLead.name === current.name &&
                      !host.roleActive("manager") &&
                      !host.roleActive("chief"));
                  const activeChief = category === "chief" && activeRole;
                  const currentRoleCharter =
                    activeRole && category !== "chief" ? host.roleCharter(ctx) : undefined;
                  if (
                    currentRoleCharter?.includes(
                      "No active Herdsman role is verified for this Pi session.",
                    )
                  )
                    activeRole = false;
                  const activeExecutionDefinition = activeRole
                    ? host.leadExecutionDefinition()
                    : undefined;
                  const inheritance =
                    !roleProfile || managedLeadProfile ? contextInheritance(current) : undefined;
                  const roleContextFiles =
                    activeRole && category !== "chief"
                      ? (promptOptions?.contextFiles ?? []).map((file) => ({
                          path: file.path,
                          text: file.content,
                        }))
                      : [];
                  const chiefContextFiles =
                    category === "chief"
                      ? host.chiefGlobalInstructions(promptOptions).map((file) => ({
                          path: file.path,
                          text: file.content,
                        }))
                      : [];
                  const futureContextFiles =
                    inheritance && (!roleProfile || !activeRole)
                      ? host.selectedAgentContextFiles(current, ctx.cwd).map((file) => ({
                          path: file.path,
                          text: file.content,
                        }))
                      : [];
                  const contextFiles =
                    category === "chief"
                      ? chiefContextFiles
                      : roleProfile
                        ? activeRole
                          ? roleContextFiles
                          : futureContextFiles
                        : futureContextFiles;
                  const contextCount = inheritance
                    ? String(contextFiles.length)
                    : category === "chief"
                      ? String(chiefContextFiles.length)
                      : activeRole
                        ? String(roleContextFiles.length)
                        : "session-dependent";
                  const contextMode =
                    category === "chief"
                      ? "Chief prompt includes only global user instructions; project context excluded"
                      : activeRole
                        ? "Current Pi context from getSystemPromptOptions()"
                        : inheritance
                          ? inheritance.global && inheritance.ancestor && inheritance.project
                            ? "Pi native context: global, ancestor, project"
                            : [
                                  inheritance.global && "global",
                                  inheritance.ancestor && "ancestor",
                                  inheritance.project && "project",
                                ].filter(Boolean).length
                              ? `Selected Pi context: ${[
                                  inheritance.global && "global",
                                  inheritance.ancestor && "ancestor",
                                  inheritance.project && "project",
                                ]
                                  .filter(Boolean)
                                  .join(", ")}`
                              : "Pi context files disabled"
                          : "Coordinator profile context depends on its future session";
                  const rolePreview = activeRole
                    ? "active-session inputs"
                    : managedLeadProfile
                      ? "future Managed Lead launch"
                      : "prospective Coordinator profile";
                  const sections: InstructionSection[] = [];
                  const add = (
                    title: string,
                    content?: string,
                    source?: string,
                    format: "markdown" | "text" = "text",
                    changes?: string[],
                  ) => sections.push({ title, content, source, format, changes });
                  const addContexts = () => {
                    for (const file of contextFiles)
                      add("Pi context", file.text, file.path, "markdown");
                  };
                  const appendDefinition = (title: string) => {
                    const provenance = inspection.layers.flatMap((layer) => [
                      `${layer.scope} · ${layer.audience ? `shared: ${layer.audience}` : "named"} · ${layer.path}`,
                      ...summarizeDefinitionLayerChanges(layer).map((change) => `  ${change}`),
                    ]);
                    const fragments = inspection.bodyFragments;
                    let provenanceAttached = false;
                    fragments.forEach((fragment, index) => {
                      for (const part of expandedFragments[index] ?? []) {
                        if (!part.text.length) continue;
                        add(
                          title,
                          part.text,
                          part.filePath ?? fragment.path,
                          "markdown",
                          provenanceAttached ? undefined : provenance,
                        );
                        provenanceAttached = true;
                      }
                    });
                    if (!provenanceAttached)
                      add(
                        title,
                        undefined,
                        undefined,
                        "text",
                        provenance.length ? provenance : undefined,
                      );
                  };
                  const promptMode = current.frontmatter.systemPromptMode ?? "append";
                  const chiefBody = activeChief
                    ? host.supervisoryProfileBody(ctx, "chief")
                    : fragments.join("\n\n");
                  const chiefPrompt =
                    category === "chief"
                      ? host.chiefSystemPrompt(promptOptions, chiefBody)
                      : undefined;
                  if (!roleProfile) {
                    add(
                      promptMode === "replace" ? "Replacement prompt" : "Pi base instructions",
                      promptMode === "replace"
                        ? "Pi base prefix replaced."
                        : "Native Pi defaults and tool guidance are not reconstructed.",
                    );
                    appendDefinition(
                      promptMode === "replace"
                        ? "Replacement body · Herdsman definition"
                        : "Herdsman definition",
                    );
                    const addGuidance = () =>
                      add("Herdsman shared guidance", "Managed launch input.");
                    if (inheritance?.global && inheritance.ancestor && inheritance.project) {
                      addGuidance();
                      addContexts();
                    } else {
                      addContexts();
                      addGuidance();
                    }
                    add("Pi skills/extensions", "Configured selections; load status unknown.");
                    add("Working directory", ctx.cwd);
                    add("Runtime contributions", "Session-dependent.");
                  } else if (category === "chief") {
                    add(
                      activeChief ? "Active Chief instructions" : "Prospective Chief instructions",
                      chiefPrompt ?? "",
                      undefined,
                      "text",
                    );
                    appendDefinition(
                      "Effective Chief profile on disk · may differ from active snapshot",
                    );
                    add(
                      "Chief context",
                      `Global user instruction files included: ${chiefContextFiles.length}; project context excluded.`,
                    );
                  } else if (managedLeadProfile) {
                    if (activeRole) {
                      if (activeExecutionDefinition?.name === current.name)
                        add(
                          "Managed Lead body",
                          host.expandAgentBodyFiles(
                            activeExecutionDefinition.body,
                            [],
                            "definition details",
                          ),
                          undefined,
                          "text",
                        );
                      add("Herdsman shared guidance", "Managed launch input.");
                      addContexts();
                      add("Runtime role contract", currentRoleCharter ?? "", undefined, "text");
                      appendDefinition(
                        "Effective Managed Lead profile on disk · may differ from active snapshot",
                      );
                    } else {
                      appendDefinition("Managed Lead definition · future launch");
                      add("Herdsman shared guidance", "Managed Lead launch input.");
                      addContexts();
                    }
                    add("Working directory", ctx.cwd);
                    add("Runtime contributions", "Managed session-dependent.");
                  } else if (activeRole) {
                    add("Pi base prompt", "Native and not reconstructed.");
                    addContexts();
                    add("Working directory", ctx.cwd);
                    add(
                      "Herdsman role contract/profile",
                      currentRoleCharter ?? "",
                      undefined,
                      "text",
                    );
                    if (current.name === "flexible-lead" || current.name === "orchestrator-lead") {
                      const activeBody = host.executionPrompt();
                      if (activeBody) add("Lead execution profile", activeBody, undefined, "text");
                      appendDefinition(
                        "Effective Lead profile on disk · active prompt is a session snapshot",
                      );
                    } else if (category === "manager")
                      appendDefinition(
                        "Effective Manager profile on disk · active prompt is a session snapshot",
                      );
                    add("Runtime contributions", "Session-dependent.");
                  } else {
                    appendDefinition("Prospective Coordinator profile contribution");
                    add("Runtime sections", "Depend on active role/session.");
                    add("Exact future prompt", "Unavailable until launch.");
                  }
                  if (roleProfile && !activeRole && !managedLeadProfile && category !== "chief")
                    add("Working directory", ctx.cwd);
                  host.appendDefinitionsEntry({
                    definitions: [host.agentDefinitionMetadata(current)],
                    inspector: {
                      summary: [
                        `${roleProfile ? rolePreview : "Future Agent launch"} · ${inspection.layers.length} source(s) · ${contextCount} Pi context files`,
                        `${managedLeadProfile && !activeRole ? "Preview cwd" : "Context"}: ${ctx.cwd} · ${contextMode}`,
                        "Known-input preview only; provider/runtime transformations may add inputs.",
                      ],
                      sections,
                    },
                  });
                  return;
                } catch (error) {
                  ctx.ui.notify(
                    `Could not inspect ${current.name}: ${String(error).replace(/^Error: /u, "")}`,
                    "error",
                  );
                }
              } else {
                ctx.ui.notify(
                  host.formatAgentDefinitions([host.agentDefinitionMetadata(current)]).join("\n"),
                );
              }
              continue;
            }
            if (!snapshot || !target) {
              if (snapshotError) ctx.ui.notify(String(snapshotError), "warning");
              continue;
            }
            if (action !== "enabled" && action !== "model" && action !== "thinking") continue;
            const field = action;
            let value: string | boolean | undefined;
            const fresh = inspect();
            if (!fresh) break;
            const currentScope = atScope(fresh);
            if (field === "enabled") {
              value = currentScope?.enabled === false;
              if (value !== nextEnabled) continue;
            } else {
              const selected = await this.selectLaunchSetting(
                ctx,
                field,
                snapshot.frontmatter[field],
                currentScope?.model,
              );
              if (!selected) continue;
              value = selected === "inherit" ? undefined : selected;
            }
            const latest = await reloadDefinition(category, selectedName);
            if (
              !latest ||
              !definitionEditTargets(latest).some(
                (candidate) => candidate.scope === selectedScope && candidate.path === target.path,
              )
            ) {
              ctx.ui.notify(
                `The ${selectedScope} definition source changed; reopen the setting.`,
                "warning",
              );
              break;
            }
            if (!canEdit(latest)) return;
            const result = host.updateAgentOverride(latest, field, value, {
              scope: selectedScope,
              expectedContent: snapshot.content,
            });
            const verified = await reloadDefinition(category, definition.name);
            if (!verified) throw new Error(`definition ${definition.name} is no longer available`);
            if (
              result.changed &&
              !definitionEditTargets(verified).some(
                (candidate) => candidate.scope === selectedScope && candidate.path === result.path,
              )
            )
              throw new Error(`agent ${definition.name} override verification failed`);
            const effectiveValue =
              field === "enabled"
                ? host.agentDefinitionEnabled(verified)
                : verified.frontmatter[field];
            ctx.ui.notify(
              result.changed
                ? `${value === undefined ? "Removed" : "Updated"} ${selectedScope} ${definition.name} ${field}${value === undefined ? " override" : ` to ${value}`}.${(value === undefined ? effectiveValue !== undefined : effectiveValue !== value) ? ` Effective here: ${effectiveValue ?? "inherited"}.` : ""}`
                : `${definition.name} ${field} is already inherited; no change made.`,
            );
            definition = verified;
          }
        }
        if (initialSection) return;
      }
    },
    async showSessionStats(ctx: ExtensionCommandContext): Promise<void> {
      host.nativeLayout?.(ctx);
      const managerActive = host.roleActive("manager");
      const stats = host.collectOwnedSessionUsage(ctx);
      ctx.ui.notify(
        host.formatSessionUsage(
          stats.current,
          stats.agents,
          stats.agentSessions,
          stats.complete,
          stats.breakdown,
          managerActive
            ? {
                usage: stats.leads,
                sessions: stats.leadSessions,
              }
            : undefined,
        ),
      );
    },
    async confirmAndStopHierarchy(ctx: ExtensionCommandContext): Promise<void> {
      const shutdown = host.hierarchyShutdown;
      const request = { kind: "human_descendants" } as const;
      await host.refreshManagedLeadAssignment?.(ctx);
      let preview = await shutdown.preview(ctx);
      if (preview.empty) {
        const outcome = await shutdown.execute(
          ctx,
          request,
          preview.signal,
          preview.identity,
          true,
        );
        if (outcome.status !== "changed") {
          host.presentStopSummary(formatShutdownOutcome(outcome, preview.identity.role));
          return;
        }
        ctx.ui.notify("Execution changed since preview; review the current hierarchy.", "warning");
        preview = await shutdown.preview(ctx);
      }
      const role = preview.identity.role;
      const title =
        role === "lead"
          ? "Stop all agents?"
          : role === "manager"
            ? "Stop project hierarchy?"
            : "Stop supervised hierarchy?";
      const counts =
        role === "lead"
          ? preview.agentCounts || `${preview.agentCount} owned Agents`
          : `${preview.coordinatorCount} Coordinator${preview.coordinatorCount === 1 ? "" : "s"} and ${preview.agentCount} Agent${preview.agentCount === 1 ? "" : "s"} observed`;
      if (
        !(await ctx.ui.confirm(
          title,
          [
            counts,
            ...(preview.unresolved ? ["Some execution could not be verified."] : []),
            "This session remains open. Active work or pending results may be discarded.",
          ].join("\n\n"),
        ))
      )
        return;
      const outcome = await shutdown.execute(ctx, request, preview.signal, preview.identity);
      host.presentStopSummary(formatShutdownOutcome(outcome, role));
      if (role === "lead" && host.isLead()) await host.maybeFinishHerdRun(ctx);
    },
    async openExecutionMenu(ctx: ExtensionCommandContext): Promise<void> {
      host.nativeLayout?.(ctx);
      const execution = host.leadExecutionPresentation();
      if (execution.managed) {
        await host.selectMenu(ctx, "Managed orchestration", [
          {
            value: "managed",
            label: managedExecutionLabel(execution.lifecycle),
            help: "Dedicated Managed Lead. Use Pi /fork or /clone to continue independently; the Git checkout is shared.",
          },
        ]);
        return;
      }
      const mode = await host.selectMenu(
        ctx,
        "Lead mode",
        execution.boundProfile
          ? [{ value: "bound", label: execution.boundProfile }]
          : [
              {
                value: "flexible",
                label: "flexible",
                description:
                  host.isLead() && execution.mode === "flexible"
                    ? execution.nativeOnly
                      ? "current · native tools only · delegation unavailable"
                      : "current"
                    : undefined,
                help: execution.nativeOnly
                  ? "The Flexible Lead profile could not be applied. Native Pi tools remain available, but new Agent delegation is unavailable. Repair the profile and run /lead-flexible to reapply it."
                  : undefined,
              },
              {
                value: "orchestrate",
                label: "orchestrate",
                description:
                  host.isLead() && execution.mode === "orchestrate" ? "current" : undefined,
              },
            ],
        execution.boundProfile ? "bound" : execution.mode,
      );
      if (mode === "bound" || mode === "flexible" || mode === "orchestrate") {
        try {
          await host.switchRole(ctx, { role: "lead", ...(mode !== "bound" ? { mode } : {}) });
        } catch (error) {
          ctx.ui.notify(String(error).replace(/^Error: /, ""), "error");
        }
      }
    },
    openSettingsMenu(ctx: ExtensionCommandContext): Promise<void> {
      host.nativeLayout?.(ctx);
      return openLeadSettingsMenu(
        ctx,
        host.selectMenu,
        (category) => this.openSettingsCategory(ctx, category),
        host.nativeLayout ? ["sessions", "interface", "delegation", "manager", "chief"] : undefined,
      );
    },
    async openSettingsCategory(ctx: ExtensionCommandContext, category: string): Promise<void> {
      let selectedSetting =
        category === "sessions"
          ? "default-lead-execution"
          : category === "manager"
            ? "auto-activate-manager"
            : category === "chief"
              ? "projects-directory"
              : category === "delegation"
                ? "max-agent-depth"
                : category === "communication"
                  ? "peer-communication"
                  : "agent-layout";
      while (true) {
        const config = host.readConfig();
        const preferences = preferenceState(ctx);
        let repository: Awaited<ReturnType<typeof host.getRemovalPreauthorization>> | undefined;
        if (category === "manager" && !host.nativeLayout) {
          try {
            repository = await host.getRemovalPreauthorization(ctx);
          } catch {
            /* Repository settings remain unavailable. */
          }
        }
        const merge = repository ? effectiveMergePolicy(config, repository.repoKey) : undefined;
        let messageSummary: string | undefined;
        if (category === "sessions") {
          try {
            const limits = await host.messageLimits(ctx);
            messageSummary = `Files ${sizeLabel(limits.inline.bytes)} · Messages ${sizeLabel(limits.mailbox.bytes)}`;
          } catch {
            messageSummary = "Unavailable";
          }
        }
        const projectDescription = (key: "autoActivateManager" | "contextRetirement") => {
          if (preferences.repositoryError) return "Private repository unavailable";
          if (preferences.projectError && ctx.isProjectTrusted()) return "Project unavailable";
          const privateValue = preferences.repository?.overrides[key];
          const projectValue = preferences.project?.[key];
          const enabled = privateValue ?? projectValue ?? config[key];
          const source =
            privateValue !== undefined
              ? "Private repository"
              : projectValue !== undefined
                ? "Project"
                : "Global";
          return `${enabled ? "On" : "Off"} · ${source}`;
        };
        const available = (value: string) => {
          if (value === "cwd-override") return host.supportsDelegationCwd;
          return (
            !host.nativeLayout ||
            ![
              "agent-layout",
              "auto-activate-manager",
              "manager-git-management",
              "manager-merge",
              "removal-confirmation",
            ].includes(value)
          );
        };
        const selected = await host.selectMenu(
          ctx,
          category === "sessions"
            ? "Sessions & agents"
            : category === "manager"
              ? "Manager"
              : category === "chief"
                ? "Chief"
                : category === "delegation"
                  ? "Delegation options"
                  : category === "communication"
                    ? "Communication"
                    : "Interface",
          [
            {
              value: "agent-layout",
              category: "interface",
              label: "Agent terminal layout",
              description:
                category === "interface" && !host.nativeLayout
                  ? layoutLabels[(await host.placementSettings(ctx)).effective]
                  : undefined,
              help: "Choose how directly delegated Agents appear in the terminal. Nested Agents still split within their owner's tab.",
            },
            {
              value: "default-lead-execution",
              category: "sessions",
              label: "Default Lead mode",
              description: leadModeLabels[config.defaultLeadExecution],
              help: "Mode used for new ordinary Lead sessions without a saved choice. Existing sessions keep their mode.",
            },
            {
              value: "automatic-session-names",
              category: "sessions",
              label: "Automatic session names",
              description: config.automaticSessionNames ? "On" : "Off",
              searchText: "title rename resume",
              help: "Automatically name ordinary Lead, Manager and Chief sessions by role or profile. Turn off to let Pi or other extensions handle naming. Assigned Leads and Agents are unaffected.",
            },
            {
              value: "auto-activate-manager",
              category: "manager",
              label: "Start Manager automatically",
              description: projectDescription("autoActivateManager"),
              help: "Try to start Manager when a new eligible session opens in a primary workspace. Does not change the current session or initialize Git.",
            },
            {
              value: "manager-git-bootstrap-confirmation",
              category: "manager",
              label: "Confirm Git initialization",
              description: config.managerGitBootstrapWithoutConfirmation ? "Skipped" : "Required",
              help: "Ask before initializing Git when Manager is started explicitly in a directory without a Git repository.",
            },
            {
              value: "context-retirement",
              category: "sessions",
              label: "Finish Agents near context limit",
              description: projectDescription("contextRetirement"),
              help: "Ask managed Agents to finish their assignments as context fills up, instead of compacting their sessions. Follow-up work needs a new Agent.",
            },
            {
              value: "manager-git-management",
              category: "manager",
              label: "Manage Git branches and remotes",
              description:
                repository &&
                Object.hasOwn(config.managerGitManagementOverrides, repository.repoKey)
                  ? `${gitManagementLabel(effectiveManagerGitManagement(config, repository.repoKey))} · Repository`
                  : `${gitManagementLabel(config.managerGitManagementEnabled)} · Global`,
              help: "Allow switching and fetching, or additionally creating branches and fast-forwarding from remote-tracking branches.",
            },
            {
              value: "manager-git-push",
              category: "manager",
              label: "Push Git branches",
              description: repository
                ? config.managerGitPushPreapprovedRepos.includes(repository.repoKey)
                  ? "On · Repository"
                  : "Off · Repository"
                : "Repository unavailable",
              help: "Allow Manager to publish the current local branch to a configured remote without force-pushing.",
            },
            {
              value: "manager-merge",
              category: "manager",
              label: "Merge accepted branches",
              description: merge ? mergeDescription(merge) : "Repository unavailable",
              help: "Control whether Manager can merge accepted local branches, using fast-forward only or conflict-free divergent merges.",
            },
            {
              value: "projects-directory",
              category: "chief",
              label: "Projects directory",
              description: config.projectsDirectory,
              help: "Set the global projects root for this Pi profile. Enter an absolute or ~/ path. Changing this setting does not move or create repositories.",
            },
            {
              value: "chief-git-bootstrap-confirmation",
              category: "chief",
              label: "Confirm Git initialization",
              description: config.chiefGitBootstrapWithoutConfirmation ? "Skipped" : "Required",
              help: "Ask before Chief initializes a local Git repository, including a missing destination directory. Applies to any valid destination, not only the projects directory.",
            },
            {
              value: "status-widget-rows",
              category: "interface",
              label: "Status widget lines",
              description: countLabel(config.statusWidgetMaxRows, "line"),
              help: "Maximum number of lines in the compact status display, including its header and overflow line.",
            },
            {
              value: "max-agent-depth",
              category: "delegation",
              label: "Agent nesting limit",
              description: countLabel(config.maxAgentDepth, "level"),
              help: "Maximum Agent levels below a Lead, Manager or Chief. 1 = no nested Agents; 2 = one nested level.",
            },
            {
              value: "message-limits",
              category: "sessions",
              label: "Message and file limits",
              description: messageSummary,
              help: "Set the maximum size of shared file contents and coordination messages.",
            },
            {
              value: "cwd-override",
              category: "delegation",
              label: "Delegate Agents to other directories (cwd)",
              description: config.allowAgentCwdOverride ? "On" : "Off",
              help: "Allow ordinary Leads to select another directory using `cwd` in `delegate_agent`. Without it, Agents use the Lead's directory. Global setting; changes apply to subsequent model turns without `/reload`.",
            },
            {
              value: "model-overrides",
              category: "delegation",
              label: "Agent model overrides",
              description: config.allowAgentModelOverrides ? "On" : "Off",
              help: host.nativeLayout
                ? "Allow Lead, Manager and Chief owners to choose a model or thinking level for one fresh Agent assignment. Nested Core Agents cannot override models or thinking."
                : "Allow authorized owners to choose a model or thinking level for one fresh Agent assignment.",
            },
            {
              value: "allowed-override-models",
              category: "delegation",
              label: overrideModelPickerTitle,
              description: config.allowedAgentModels.length
                ? `Custom selection · ${config.allowedAgentModels.length} selected`
                : "Using Pi scoped models",
              help: "Preview inherited Pi scoped models or save a custom selection. Use Pi scoped models to restore inheritance.",
            },
            {
              value: "removal-confirmation",
              category: "manager",
              label: "Confirm worktree removal",
              description: repository
                ? `${repository.enabled ? "Skipped" : "Required"} · Repository`
                : "Repository unavailable",
              help: "Require separate approval for explicit worktree removal. Other safety checks always apply.",
            },
            {
              value: "peer-communication",
              category: "communication",
              label: "Peer communication",
              description: config.peerCommunicationEnabled ? "On" : "Off",
              help: "Allow horizontal peer communication. Does not affect supervision or Agent delegation.",
            },
            {
              value: "peer-federation",
              category: "communication",
              label: "Peer federation",
              description: `${config.peerFederationEnabled ? "On" : "Off"}${config.peerCommunicationEnabled ? "" : " (inactive)"}`,
              help: "Allow communication with peers on other machines when peer communication is on.",
            },
          ]
            .filter((item) => item.category === category && available(item.value))
            .map(({ category: _category, ...item }) => item),
          selectedSetting,
        );
        if (!selected || !available(selected)) return;
        selectedSetting = selected;
        if (selected === "agent-layout") {
          await this.openPlacementMenu(ctx);
        } else if (selected === "automatic-session-names") {
          const current = config.automaticSessionNames ? "on" : "off";
          const choice = await host.selectMenu(
            ctx,
            "Automatic session names",
            markCurrent(
              [
                { value: "on", label: "On", description: "Name sessions by role or profile" },
                {
                  value: "off",
                  label: "Off",
                  description: "Leave session naming to Pi and other extensions",
                },
              ],
              current,
            ),
            current,
          );
          if ((choice !== "on" && choice !== "off") || choice === current || ctx.signal?.aborted)
            continue;
          try {
            host.updateConfig("automaticSessionNames", choice === "on");
            ctx.ui.notify(`Automatic session names: ${choice === "on" ? "On" : "Off"}.`);
          } catch (error) {
            ctx.ui.notify(`Could not update “Automatic session names”: ${String(error)}`, "error");
          }
        } else if (selected === "model-overrides") {
          const current = config.allowAgentModelOverrides ? "on" : "off";
          const choice = await host.selectMenu(
            ctx,
            "Agent model overrides",
            markCurrent(
              [
                { value: "off", label: "Off" },
                { value: "on", label: "On" },
              ],
              current,
            ),
            current,
          );
          if ((choice !== "on" && choice !== "off") || choice === current || ctx.signal?.aborted)
            continue;
          try {
            host.updateConfig("allowAgentModelOverrides", choice === "on");
            ctx.ui.notify(
              `Agent model overrides: ${choice === "on" ? "On" : "Off"}. Applies to subsequent delegations and model turns.`,
            );
          } catch (error) {
            ctx.ui.notify(`Could not update “Agent model overrides”: ${String(error)}`, "error");
          }
        } else if (selected === "allowed-override-models") {
          try {
            const models = await pickOverrideModels(
              ctx,
              config.allowedAgentModels,
              (title, items) => host.selectMenu(ctx, title, items),
            );
            if (models !== undefined && !ctx.signal?.aborted) {
              host.updateConfig("allowedAgentModels", models);
            }
          } catch (error) {
            ctx.ui.notify(
              `Could not update “${overrideModelPickerTitle}”: ${String(error)}`,
              "error",
            );
          }
        } else if (selected === "cwd-override") {
          const current = config.allowAgentCwdOverride ? "on" : "off";
          const choice = await host.selectMenu(
            ctx,
            "Delegate Agents to other directories (cwd)",
            markCurrent(
              [
                { value: "off", label: "Off" },
                { value: "on", label: "On" },
              ],
              current,
            ),
            current,
          );
          if ((choice !== "on" && choice !== "off") || choice === current || ctx.signal?.aborted)
            continue;
          try {
            host.updateConfig("allowAgentCwdOverride", choice === "on");
            ctx.ui.notify(
              `Delegate Agents to other directories (cwd): ${choice === "on" ? "On" : "Off"}. Applies to subsequent delegations and model turns.`,
            );
          } catch (error) {
            ctx.ui.notify(
              `Could not update “Delegate Agents to other directories (cwd)”: ${String(error)}`,
              "error",
            );
          }
        } else if (selected === "peer-communication" || selected === "peer-federation") {
          const federation = selected === "peer-federation";
          const key = federation ? "peerFederationEnabled" : "peerCommunicationEnabled";
          const inactiveMessage =
            "Peer federation is inactive while peer communication is off. Its saved setting is unchanged.";
          try {
            const current = host.readConfig();
            if (federation && !current.peerCommunicationEnabled) {
              ctx.ui.notify(inactiveMessage, "info");
              continue;
            }
            const currentChoice = current[key] ? "on" : "off";
            const choice = await host.selectMenu(
              ctx,
              federation ? "Peer federation" : "Peer communication",
              markCurrent(
                [
                  { value: "on", label: "On" },
                  { value: "off", label: "Off" },
                ],
                currentChoice,
              ),
              currentChoice,
            );
            if ((choice !== "on" && choice !== "off") || ctx.signal?.aborted) continue;
            const latest = host.readConfig();
            if (federation && !latest.peerCommunicationEnabled) {
              ctx.ui.notify(inactiveMessage, "info");
              continue;
            }
            const enabled = choice === "on";
            if (enabled !== latest[key]) host.updateConfig(key, enabled);
          } catch (error) {
            ctx.ui.notify(String(error).replace(/^Error: /, ""), "error");
          }
        } else if (
          selected === "manager-git-bootstrap-confirmation" ||
          selected === "chief-git-bootstrap-confirmation"
        ) {
          const chief = selected === "chief-git-bootstrap-confirmation";
          const role = chief ? "Chief" : "Manager";
          const key = chief
            ? "chiefGitBootstrapWithoutConfirmation"
            : "managerGitBootstrapWithoutConfirmation";
          const current = config[key] ? "skip" : "required";
          const choice = await host.selectMenu(
            ctx,
            "Confirm Git initialization",
            markCurrent(
              [
                { value: "required", label: "Require confirmation" },
                {
                  value: "skip",
                  label: chief
                    ? "Skip confirmation"
                    : "Skip confirmation on explicit Manager start",
                },
              ],
              current,
            ),
            current,
          );
          if ((choice !== "skip" && choice !== "required") || ctx.signal?.aborted) continue;
          try {
            const skip = choice === "skip";
            if (host.readConfig()[key] === skip) continue;
            if (
              skip &&
              !(await ctx.ui.confirm(
                `Skip ${role} Git setup confirmation?`,
                chief
                  ? "Chief may initialize local Git repositories and create missing directories at any valid destination without asking again, including outside the projects directory. Existing files will not be committed; safety checks remain in effect."
                  : "Explicit Manager activation may initialize a non-Git workspace without asking again.",
                { signal: ctx.signal },
              ))
            )
              continue;
            if (ctx.signal?.aborted) continue;
            host.updateConfig(key, skip);
            ctx.ui.notify(`Confirm Git initialization: ${skip ? "Skipped" : "Required"}.`);
          } catch (error) {
            ctx.ui.notify(
              `Could not update ${role} Git initialization confirmation: ${String(error)}`,
              "error",
            );
          }
        } else if (selected === "status-widget-rows") {
          await editLeadDisplaySetting(ctx, host, "statusWidgetMaxRows");
        } else if (selected === "max-agent-depth") {
          await editLeadDisplaySetting(ctx, host, "maxAgentDepth");
        } else if (selected === "message-limits") await this.openMessageLimitsMenu(ctx);
        else if (selected === "default-lead-execution") {
          const mode = await host.selectMenu(
            ctx,
            "Default Lead mode",
            markCurrent(
              [
                {
                  value: "flexible",
                  label: leadModeLabels.flexible,
                  help: "Work directly or delegate tasks when useful.",
                },
                {
                  value: "orchestrate",
                  label: leadModeLabels.orchestrate,
                  help: "Delegate execution work and focus on coordination and review.",
                },
              ],
              config.defaultLeadExecution,
            ),
            config.defaultLeadExecution,
          );
          if (mode && isLeadExecutionMode(mode) && mode !== config.defaultLeadExecution) {
            host.updateConfig("defaultLeadExecution", mode);
            ctx.ui.notify(`Default Lead mode: ${leadModeLabels[mode]}`);
          }
        } else if (selected === "context-retirement" || selected === "auto-activate-manager") {
          await this.openProjectSetting(
            ctx,
            selected === "context-retirement" ? "contextRetirement" : "autoActivateManager",
          );
        } else if (selected === "projects-directory") {
          const defaultPath = DEFAULT_CONFIG.projectsDirectory;
          const input = await host.input(ctx, `Projects directory (default: ${defaultPath})`);
          if (input === undefined || ctx.signal?.aborted) continue;
          try {
            host.updateConfig("projectsDirectory", input === defaultPath ? undefined : input);
          } catch (error) {
            ctx.ui.notify(String(error).replace(/^Error: /, ""), "error");
          }
        } else if (selected === "manager-git-management") {
          await this.openManagerGitManagementSetting(ctx);
        } else if (selected === "manager-git-push") {
          await this.openManagerGitPushSetting(ctx);
        } else if (selected === "manager-merge") {
          await this.openMergeSetting(ctx);
        } else if (selected === "removal-confirmation") {
          await this.openRemovalSetting(ctx);
        }
      }
    },
    async openProjectSetting(
      ctx: ExtensionCommandContext,
      key: "autoActivateManager" | "contextRetirement",
    ): Promise<void> {
      const title =
        key === "autoActivateManager"
          ? "Start Manager automatically"
          : "Finish Agents near context limit";
      let selectedScope: string | undefined;
      const label = (value: boolean) => (value ? "On" : "Off");
      while (true) {
        const global = host.readConfig()[key];
        const { project, repository, projectError, repositoryError } = preferenceState(ctx);
        const projectValue = project?.[key];
        const privateValue = repository?.overrides[key];
        const inherited = projectValue ?? global;
        const scope = await host.selectMenu(
          ctx,
          title,
          [
            {
              value: "global",
              label: "Global default",
              description:
                label(global) +
                (privateValue !== undefined || projectValue !== undefined ? " · overridden" : ""),
            },
            {
              value: "project",
              label: "Current project (may change Git status)",
              description:
                projectError ??
                (projectValue === undefined
                  ? `Use global setting (${label(global)})`
                  : label(projectValue)) +
                  (privateValue !== undefined ? " · overridden by private repository" : ""),
            },
            ...(repository || repositoryError
              ? [
                  {
                    value: "private",
                    label: "Private repository",
                    description:
                      repositoryError ??
                      (privateValue === undefined
                        ? `Inherit ${projectValue === undefined ? "global" : "project"} setting (${label(inherited)})`
                        : label(privateValue)),
                    help: "Personal preferences shared across linked worktrees in this clone.",
                  },
                ]
              : []),
          ],
          selectedScope ?? (repository ? "private" : "global"),
        );
        if (scope !== "global" && scope !== "project" && scope !== "private") return;
        selectedScope = scope;
        if (scope === "project" && projectError) {
          ctx.ui.notify(projectError, "warning");
          continue;
        }
        if (scope === "private" && (!repository || repositoryError)) {
          ctx.ui.notify(repositoryError ?? "Private repository unavailable", "warning");
          continue;
        }
        const previous =
          scope === "global" ? global : scope === "project" ? projectValue : privateValue;
        const currentChoice = previous === undefined ? "inherit" : previous ? "on" : "off";
        const choice = await host.selectMenu(
          ctx,
          `${scope === "global" ? "Global" : scope === "project" ? "Project" : "Private repository"} · ${title}`,
          markCurrent(
            [
              ...(scope !== "global"
                ? [
                    {
                      value: "inherit",
                      label:
                        scope === "project"
                          ? `Use global setting (${label(global)})`
                          : `Inherit ${projectValue === undefined ? "global" : "project"} setting (${label(inherited)})`,
                    },
                  ]
                : []),
              { value: "on", label: "On" },
              { value: "off", label: "Off" },
            ],
            currentChoice,
          ),
          currentChoice,
        );
        if (choice !== "on" && choice !== "off" && choice !== "inherit") continue;
        const value = choice === "inherit" ? undefined : choice === "on";
        if (value === previous) continue;
        try {
          if (scope === "global") {
            if (value === undefined) continue;
            host.updateConfig(key, value);
          } else if (scope === "project") {
            host.updateProjectOverride(ctx, key, value);
          } else {
            host.updatePrivateRepositoryOverride(ctx, key, value, repository!.root);
          }
          const masked =
            scope === "global"
              ? privateValue !== undefined || projectValue !== undefined
              : scope === "project" && privateValue !== undefined;
          ctx.ui.notify(
            `${title}: ${value === undefined ? "Inherits lower setting" : label(value)} (${scope})${masked ? " · overridden" : ""}.`,
          );
        } catch (error) {
          ctx.ui.notify(String(error).replace(/^Error: /, ""), "error");
        }
      }
    },
    async openMergeSetting(ctx: ExtensionCommandContext): Promise<void> {
      let selectedScope = "global";
      while (true) {
        const config = host.readConfig();
        const global = config.managerMergeEnabled;
        let policy: Awaited<ReturnType<typeof host.getRemovalPreauthorization>> | undefined;
        let unavailable = "";
        try {
          policy = await host.getRemovalPreauthorization(ctx);
        } catch (error) {
          unavailable = String(error).replace(/^Error: /, "");
        }
        const repositoryPolicy = policy ? effectiveMergePolicy(config, policy.repoKey) : undefined;
        const label = (value: false | true | "divergent") =>
          value === false ? "Off" : value === true ? "Fast-forward" : "Conflict-free merges";
        const scope = await host.selectMenu(
          ctx,
          "Merge accepted branches",
          [
            {
              value: "global",
              label: "Global default",
              description: label(global),
            },
            {
              value: "repository",
              label: "Current repository",
              description: repositoryPolicy ? mergeDescription(repositoryPolicy) : "Unavailable",
            },
          ],
          selectedScope,
        );
        if (!scope) return;
        selectedScope = scope;
        if (scope === "repository") {
          if (!policy || !repositoryPolicy) {
            ctx.ui.notify(`Repository unavailable: ${unavailable}`, "warning");
            continue;
          }
          const override = config.managerMergeOverrides[policy.repoKey];
          const currentChoice =
            override === undefined
              ? "inherit"
              : override === false
                ? "off"
                : override === true
                  ? "fast-forward"
                  : "divergent";
          const choice = await host.selectMenu(
            ctx,
            `Repository · Merge accepted branches · ${policy.repoKey}`,
            markCurrent(
              [
                {
                  value: "inherit",
                  label: `Use global setting (${label(global)})`,
                },
                { value: "off", label: "Off" },
                { value: "fast-forward", label: "Fast-forward only" },
                { value: "divergent", label: "Conflict-free merges" },
              ],
              currentChoice,
            ),
            currentChoice,
          );
          if (!choice) continue;
          const value =
            choice === "inherit"
              ? undefined
              : choice === "off"
                ? false
                : choice === "fast-forward"
                  ? true
                  : "divergent";
          if (value === override) continue;
          try {
            const stored = await host.setRepositoryMergeOverride(value, ctx, policy.identity, {
              global,
              override,
            });
            if (stored)
              ctx.ui.notify(
                `Merge accepted branches: ${value === undefined ? "Uses global setting" : label(value)} (${policy.repoKey}).`,
              );
          } catch (error) {
            ctx.ui.notify(String(error).replace(/^Error: /, ""), "error");
          }
          continue;
        }
        const current = host.readConfig().managerMergeEnabled;
        const currentChoice =
          current === false ? "off" : current === true ? "fast-forward" : "divergent";
        const choice = await host.selectMenu(
          ctx,
          "Global · Merge accepted branches",
          markCurrent(
            [
              { value: "off", label: "Off" },
              { value: "fast-forward", label: "Fast-forward only" },
              { value: "divergent", label: "Conflict-free merges" },
            ],
            currentChoice,
          ),
          currentChoice,
        );
        if (!choice) continue;
        const setting = choice === "off" ? false : choice === "fast-forward" ? true : "divergent";
        if (setting === current) continue;
        if (
          setting !== false &&
          (current === false || (setting === "divergent" && current !== "divergent"))
        ) {
          if (!(await confirmMergeGrant(ctx, setting, "global settings")) || ctx.signal?.aborted)
            continue;
        }
        if (ctx.signal?.aborted) continue;
        if (host.readConfig().managerMergeEnabled !== current) {
          ctx.ui.notify(
            "Global Manager integration policy changed; reopen the selector.",
            "warning",
          );
          continue;
        }
        try {
          host.updateConfig("managerMergeEnabled", setting, current);
        } catch (error) {
          ctx.ui.notify(String(error).replace(/^Error: /, ""), "error");
          continue;
        }
        ctx.ui.notify(`Merge accepted branches: ${label(setting)} (global).`);
      }
    },
    async openManagerGitManagementSetting(ctx: ExtensionCommandContext): Promise<void> {
      try {
        const config = host.readConfig();
        const repo = await host.getRemovalPreauthorization(ctx).catch(() => undefined);
        const scope = await host.selectMenu(ctx, "Manage Git branches and remotes", [
          ...(repo
            ? [{ value: "repository", label: "Repository", description: repo.repoKey }]
            : []),
          { value: "global", label: "Global" },
        ]);
        if (scope !== "global" && (scope !== "repository" || !repo)) return;
        const repository = scope === "repository" ? repo : undefined;
        const global = config.managerGitManagementEnabled;
        const override = repository
          ? config.managerGitManagementOverrides[repository.repoKey]
          : undefined;
        const previous = repository ? override : global;
        const current =
          previous === undefined
            ? "inherit"
            : previous === "full"
              ? "full"
              : previous
                ? "on"
                : "off";
        const choice = await host.selectMenu(
          ctx,
          repository
            ? "Repository · Manage Git branches and remotes"
            : "Global · Manage Git branches and remotes",
          markCurrent(
            [
              ...(repository
                ? [
                    {
                      value: "inherit",
                      label: `Use global setting (${gitManagementLabel(global)})`,
                    },
                  ]
                : []),
              { value: "off", label: "Off" },
              { value: "on", label: "Switch and fetch only" },
              { value: "full", label: "Full local Git management" },
            ],
            current,
          ),
          current,
        );
        if (
          !choice ||
          choice === current ||
          (choice !== "on" &&
            choice !== "off" &&
            choice !== "full" &&
            !(repository && choice === "inherit"))
        )
          return;
        const enabled =
          choice === "inherit" ? undefined : choice === "full" ? "full" : choice === "on";
        if (
          (enabled === true ||
            enabled === "full" ||
            (enabled === undefined && global && override !== global)) &&
          !(await ctx.ui.confirm(
            repository
              ? "Allow Manager Git management for this repository?"
              : "Allow Manager Git management globally?",
            (enabled ?? global) === "full"
              ? "Managers may create and switch local branches, fetch configured remotes, and fast-forward the current branch from its remote-tracking counterpart without asking again. Push permission is separate."
              : "Managers may switch the primary checkout to existing local branches and fetch configured remotes to refresh remote-tracking refs without asking again.",
            { signal: ctx.signal },
          ))
        )
          return;
        if (ctx.signal?.aborted || !ctx.hasUI) return;
        if (repository) {
          await host.revalidateRepositorySettings(ctx, repository.identity);
          setManagerGitManagementOverride(repository.repoKey, enabled, { global, override });
        } else {
          host.updateConfig("managerGitManagementEnabled", enabled, global);
        }
      } catch (error) {
        ctx.ui.notify(String(error).replace(/^Error: /, ""), "error");
      }
    },
    async openManagerGitPushSetting(ctx: ExtensionCommandContext): Promise<void> {
      try {
        const repository = await host.getRemovalPreauthorization(ctx);
        const enabled = host
          .readConfig()
          .managerGitPushPreapprovedRepos.includes(repository.repoKey);
        const choice = await host.selectMenu(
          ctx,
          "Repository · Push Git branches",
          markCurrent(
            [
              { value: "off", label: "Off" },
              { value: "on", label: "On" },
            ],
            enabled ? "on" : "off",
          ),
          enabled ? "on" : "off",
        );
        if ((choice !== "on" && choice !== "off") || (choice === "on") === enabled) return;
        if (
          choice === "on" &&
          !(await ctx.ui.confirm(
            "Allow Manager to push Git branches for this repository?",
            "Managers may publish the exact committed tip of the current branch to a configured remote without asking again. Force-push, remote deletion and tag publication are not authorized.",
            { signal: ctx.signal },
          ))
        )
          return;
        if (ctx.signal?.aborted || !ctx.hasUI) return;
        await host.revalidateRepositorySettings(ctx, repository.identity);
        setManagerGitPushPreapproved(repository.repoKey, choice === "on", enabled);
      } catch (error) {
        ctx.ui.notify(String(error).replace(/^Error: /, ""), "error");
      }
    },
    async openRemovalSetting(ctx: ExtensionCommandContext): Promise<void> {
      try {
        const policy = await host.getRemovalPreauthorization(ctx);
        const choice = await host.selectMenu(
          ctx,
          `Repository · Confirm worktree removal · ${policy.repoKey}`,
          markCurrent(
            [
              { value: "required", label: "Require approval for each removal" },
              {
                value: "skip",
                label: "Allow explicit removals without individual approval",
              },
            ],
            policy.enabled ? "skip" : "required",
          ),
          policy.enabled ? "skip" : "required",
        );
        if (!choice || (choice === "skip") === policy.enabled) return;
        const stored = await host.setRemovalPreauthorization(
          choice === "skip",
          ctx,
          policy.identity,
        );
        if (stored)
          ctx.ui.notify(
            `Confirm worktree removal: ${choice === "skip" ? "Skipped" : "Required"} (${policy.repoKey}).`,
          );
      } catch (error) {
        ctx.ui.notify(String(error).replace(/^Error: /, ""), "error");
      }
    },
    async openAgentsMenu(ctx: ExtensionCommandContext): Promise<void> {
      let selectedSection = "agent-definitions";
      while (!ctx.signal?.aborted) {
        if (host.definitionEditing(ctx) === "restricted")
          return this.openDefinitionsMenu(ctx, "roles");
        const selected = await host.selectMenu(
          ctx,
          "Agents & definitions",
          [
            { value: "agent-definitions", label: "Agent definitions" },
            {
              value: "coordinator-profiles",
              label: "Coordinator profiles",
            },
            { value: "shared", label: "Shared settings" },
          ],
          selectedSection,
        );
        if (!selected) return;
        selectedSection = selected;
        if (selected === "shared") await this.openSharedSettings(ctx);
        else if (selected === "agent-definitions") await this.openDefinitionsMenu(ctx, "agents");
        else if (selected === "coordinator-profiles") await this.openDefinitionsMenu(ctx, "roles");
      }
    },
    openHerdsmanMenu(ctx: ExtensionCommandContext): Promise<void> {
      return openHerdsmanMenu(ctx, host, {
        execution: () => this.openExecutionMenu(ctx),
        agents: () => this.openAgentsMenu(ctx),
        ...(!host.nativeLayout && {
          "stop-hierarchy": () => this.confirmAndStopHierarchy(ctx),
          manager: () => this.openRoleMenu("manager", ctx),
        }),
        ...((!host.nativeLayout || host.coreChief) && {
          chief: () => this.openRoleMenu("chief", ctx),
        }),
        ...(host.coreManager && { manager: () => this.openRoleMenu("manager", ctx) }),
        settings: () => this.openSettingsMenu(ctx),
        stats: () => this.showSessionStats(ctx),
      });
    },
    async openRoleMenu(role: "manager" | "chief", ctx: ExtensionCommandContext): Promise<void> {
      const name = role === "manager" ? "Manager" : "Chief";
      const title = role === "manager" ? "Project management" : "Chief mode";
      let selectedAction: string | undefined;
      while (true) {
        const coreRole = host.coreMenuRole?.(ctx);
        if (coreRole === "manager" && role === "chief") return;
        const active = coreRole ? coreRole === role : host.roleActive(role);
        const selected = await host.selectMenu(
          ctx,
          title,
          active
            ? [
                ...(!host.nativeLayout
                  ? [
                      {
                        value: "overview",
                        label: role === "manager" ? "Project overview" : "Overview",
                      },
                    ]
                  : []),
                ...(role === "manager" && !host.coreManager
                  ? [
                      {
                        value: "pending-removals",
                        label: "Pending removal requests",
                      },
                    ]
                  : []),
                ...(!host.nativeLayout
                  ? [
                      {
                        value: "refresh",
                        label: role === "manager" ? "Refresh Manager profile" : "Refresh profile",
                        help: "Apply definition changes after the current turn becomes idle.",
                      },
                    ]
                  : []),
                { value: "leave", label: `Leave ${name} mode` },
              ]
            : [
                {
                  value: "start",
                  label: host.roleActive(role === "manager" ? "chief" : "manager")
                    ? `Switch to ${name}`
                    : `Start ${name} mode`,
                },
              ],
          selectedAction,
        );
        if (!selected) return;
        selectedAction = selected;
        if (selected === "overview" || selected === "start")
          await this.runRoleCommand(role, "open", ctx);
        else if (selected === "pending-removals") await host.reviewPendingRemoval(ctx);
        else if (selected === "refresh") await this.runRoleCommand(role, "refresh", ctx);
        else if (selected === "leave") await this.runRoleCommand(role, "leave", ctx);
      }
    },
    async runRoleCommand(
      role: "manager" | "chief",
      action: "open" | "refresh" | "leave",
      ctx: ExtensionCommandContext,
    ): Promise<void> {
      try {
        if (action === "open" && host.roleActive(role)) {
          if (host.nativeLayout)
            ctx.ui.notify(
              `${role === "manager" ? "Manager" : "Chief"} mode is already active.`,
              "info",
            );
          else await host.openSupervisionOverview(ctx);
          return;
        }
        if (action !== "open" && !host.roleActive(role))
          throw new Error(`/${role}-${action} requires active ${role} mode`);
        if (action === "refresh") await host.refreshRole(ctx, role);
        else {
          if (
            action === "leave" &&
            role === "chief" &&
            ctx.hasUI &&
            !(await ctx.ui.confirm("Leave chief mode?", "Supervised leads will not be changed."))
          ) {
            ctx.ui.notify("Chief leave cancelled.");
            return;
          }
          if (action === "leave" && !host.roleActive(role))
            throw new Error(`/${role}-leave requires active ${role} mode`);
          await host.switchRole(ctx, action === "leave" ? { role: "lead" } : { role });
        }
      } catch (error) {
        ctx.ui.notify(String(error).replace(/^Error: /, ""), "error");
      }
    },
    async setPlacement(placement: SpawnPlacement, ctx: ExtensionCommandContext): Promise<void> {
      if (host.nativeLayout) return this.openPlacementMenu(ctx);
      host.updateConfig("spawnPlacement", placement);
      const verified = await host.placementSettings(ctx);
      if (verified.effective !== placement)
        throw new Error(`Agent placement did not become effective: ${verified.effective}`);
      ctx.ui.notify(`placement: ${verified.effective}`);
    },
    async setLeadMode(mode: LeadExecutionMode, ctx: ExtensionCommandContext): Promise<void> {
      try {
        await host.switchRole(ctx, { role: "lead", mode });
      } catch (error) {
        ctx.ui.notify(String(error).replace(/^Error: /, ""), "error");
      }
    },
  };
}
