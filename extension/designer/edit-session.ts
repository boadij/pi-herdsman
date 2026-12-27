import { randomUUID } from "node:crypto";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import {
  commitSourceEdit,
  VALID_THINKING_LEVELS,
  prepareSourceEdit,
  readSourceEditSnapshot,
  sourceEditOptions,
  sourceEditTemplate,
  type SourceEditSnapshot as Snapshot,
  type SourceEditProposal as Proposal,
  type SourceSelection,
} from "../agent-definitions.ts";
import {
  readDesignerInventory,
  readDesignerSharedSources,
  type DesignerContext,
} from "./inventory.ts";
import { normalizedToolNames } from "../tool-names.ts";
import { patchSource } from "./source-patch.ts";
import { collections } from "./suggestions.ts";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, ...names: string[]) {
  return (
    Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name))
  );
}

function selection(context: DesignerContext, value: unknown): SourceSelection {
  if (record(value)) {
    const options = sourceEditOptions(context).find(({ scope }) => scope === value.scope);
    if (options) {
      const { scope } = options;
      const audience = options.audiences.find((item) => item === value.audience);
      if (audience && keys(value, "scope", "audience")) return { scope, audience };
      const category = options.categories.find((item) => item === value.category);
      if (category && keys(value, "scope", "category", "name") && typeof value.name === "string")
        return { scope, category, name: value.name };
    }
  }
  throw new Error("Invalid source selection");
}

function applyChange(snapshot: Snapshot, change: unknown) {
  if (!record(change)) throw new Error("Invalid change");
  if (keys(change, "remove") && change.remove === true) return null;
  if (keys(change, "raw") && typeof change.raw === "string") return change.raw;
  if (
    !keys(change, "patches") ||
    !Array.isArray(change.patches) ||
    !change.patches.length ||
    change.patches.length > 32
  )
    throw new Error("Invalid patches");
  const template = sourceEditTemplate(snapshot);
  let markdown = template;
  for (const patch of change.patches) {
    if (!record(patch) || !keys(patch, "field", "value") || typeof patch.field !== "string")
      throw new Error("Invalid field patch");
    const { field } = patch;
    let { value } = patch;
    if (field === "permission" && typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        throw new Error("Enter a JSON mapping.");
      }
      if (!record(value)) throw new Error("Enter a JSON mapping.");
    }
    if (
      value !== null &&
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      !record(value) &&
      !(Array.isArray(value) && value.every((item) => typeof item === "string"))
    )
      throw new Error("Invalid patch value");
    if (
      collections.includes(field) &&
      Array.isArray(value) &&
      value.some((x) => !x.trim() || /^[+-]$/.test(x.trim()))
    )
      throw new Error("Complete the " + field + " entry.");
    if (field === "tools" && Array.isArray(value)) {
      if (value.some((x) => x.includes(",") || x.trim() !== x))
        throw new Error("Complete each tool name and leave the entry to preview.");
      if (
        snapshot.frontmatter.tools &&
        JSON.stringify(value) === JSON.stringify(normalizedToolNames(snapshot.frontmatter.tools))
      )
        continue;
    }
    markdown = patchSource(markdown, { field, value });
  }
  return markdown === template ? snapshot.content : markdown;
}

// Preparation throws for blocking errors; surviving diagnostics concern existing issues.
function view(proposal: Proposal) {
  const { content, diagnostic, changed, replacement, before, after, references } = proposal;
  return {
    content,
    diagnostic,
    changed,
    replacement,
    before,
    after,
    references,
    canSave: changed,
    unchanged: !changed,
  };
}

type Draft = {
  draftId: string;
  revision: number;
  snapshot: Snapshot;
  proposal?: Proposal;
  preview?: ReturnType<typeof view> & { draftId: string; revision: number; change: unknown };
};

function describe({ draftId, revision, snapshot, preview }: Draft) {
  const { target, content, diagnostic } = snapshot;
  const frontmatter = { ...snapshot.frontmatter };
  if (!diagnostic && frontmatter.tools) frontmatter.tools = normalizedToolNames(frontmatter.tools);
  let body = "";
  if (content) {
    try {
      body = parseFrontmatter(content).body;
    } catch {
      // Keep invalid Markdown available for raw repair.
    }
  }
  return { draftId, revision, target, content, frontmatter, body, diagnostic, preview };
}

export function createEditSession(context: DesignerContext) {
  let draft: Draft | undefined;

  function reset() {
    draft = undefined;
  }

  function operation(input: unknown) {
    if (!record(input)) throw new Error("Invalid Designer operation");
    const { type, draftId, revision } = input;
    if (type === "inventory" && keys(input, "type")) return readDesignerInventory(context);
    if (type === "shared" && keys(input, "type")) return readDesignerSharedSources(context);
    if (type === "options" && keys(input, "type")) {
      const scopes = sourceEditOptions(context);
      return {
        editing: context.editing,
        scopes,
        thinkingLevels: VALID_THINKING_LEVELS,
      };
    }
    if (type === "draft" && keys(input, "type")) return draft ? describe(draft) : null;
    if (type === "begin" && keys(input, "type", "selection")) {
      if (draft) return { error: "Save or discard the current draft first" };
      const selected = selection(context, input.selection);
      try {
        const snapshot = readSourceEditSnapshot(context, selected);
        draft = { draftId: randomUUID(), revision: 0, snapshot };
        return describe(draft);
      } catch {
        return { error: "Cannot open this source. Check identity, scope and editing permissions." };
      }
    }
    if (type !== "save" && type !== "discard" && type !== "release" && type !== "preview")
      throw new Error("Invalid Designer operation");
    if (!draft || draftId !== draft.draftId) return { error: "Draft is no longer active" };
    if (typeof revision !== "number" || !Number.isSafeInteger(revision))
      throw new Error("Invalid preview revision");
    if ((type === "discard" || type === "release") && keys(input, "type", "draftId", "revision")) {
      if (revision !== draft.revision) return { error: "Draft revision changed" };
      if (type === "release" && revision !== 0 && !draft.preview?.unchanged)
        return { error: "Source has unsaved work" };
      reset();
      return { ok: true };
    }
    if (
      type === "preview" &&
      keys(input, "type", "draftId", "revision", "baseRevision", "change")
    ) {
      if (input.baseRevision !== draft.revision || revision <= draft.revision)
        return { error: "Preview superseded" };
      // Even a failed newer preview must invalidate the previous save capability.
      draft.revision = revision;
      draft.proposal = undefined;
      try {
        const content = applyChange(draft.snapshot, input.change);
        const proposal = prepareSourceEdit(draft.snapshot, content, context);
        draft.preview = { draftId, revision, change: input.change, ...view(proposal) };
        if (draft.preview.canSave) draft.proposal = proposal;
      } catch (error) {
        draft.preview = {
          draftId,
          revision,
          change: input.change,
          content: draft.snapshot.content,
          changed: false,
          replacement: false,
          canSave: false,
          unchanged: false,
          before: [],
          after: [],
          references: [],
          diagnostic: error instanceof Error ? error.message : "Invalid source change",
        };
      }
      return draft.preview;
    }
    if (
      type === "save" &&
      (keys(input, "type", "draftId", "revision") ||
        keys(input, "type", "draftId", "revision", "confirmReplacement"))
    ) {
      if (revision !== draft.revision || !draft.proposal)
        return { error: "Preview the current change before saving" };
      if (draft.proposal.replacement && input.confirmReplacement !== revision)
        return { error: "Confirm replacement of earlier instructions for this preview" };
      try {
        commitSourceEdit(context, draft.proposal);
      } catch {
        return { error: "Save failed. Review the source and its impact before retrying." };
      }
      reset();
      return { ok: true };
    }
    throw new Error("Invalid Designer operation");
  }

  function activeDraftVersion() {
    return draft && { draftId: draft.draftId, revision: draft.revision };
  }

  return { operation, reset, activeDraftVersion };
}
