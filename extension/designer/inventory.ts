import {
  inspectDefinitionInventory,
  readSharedEditSnapshot,
  sharedAudienceApplies,
  sharedEditLineage,
  sharedEditTargets,
  type DefinitionCategory,
  type DefinitionInspection,
  type SharedAudience,
  type SharedEditTarget,
} from "../agent-definitions.ts";

export type DesignerContext = {
  projectRoot?: string;
  editing: "tui" | "core-lead" | "restricted";
};

export type DesignerSharedSource = SharedEditTarget & {
  present: boolean | null;
  diagnostic?: string;
};

export type DesignerInventory = {
  definitions: DefinitionInspection[];
  shared: DesignerSharedSource[];
  audiences: {
    audience: SharedAudience;
    sources: DesignerSharedSource[];
    recipients: { category: DefinitionCategory; name: string }[];
  }[];
};

function sharedContext({ projectRoot, editing }: DesignerContext) {
  return { projectRoot, core: editing !== "tui" };
}

export function readDesignerSharedSources(context: DesignerContext): DesignerSharedSource[] {
  const options = sharedContext(context);
  return sharedEditTargets(options)
    .filter(({ audience }) => context.editing !== "restricted" || audience !== "agents")
    .map((selected) => {
      try {
        const { target, content, diagnostic } = readSharedEditSnapshot(options, selected);
        // Parser errors can include excerpts of the original Markdown.
        return {
          ...target,
          present: content !== null,
          diagnostic: diagnostic ? "Invalid shared settings." : undefined,
          readOnly: target.readOnly?.slice(0, 512),
        };
      } catch {
        const diagnostic = "Cannot safely read this shared source.";
        return { ...selected, present: null, diagnostic, readOnly: diagnostic };
      }
    });
}

export function readDesignerInventory(context: DesignerContext): DesignerInventory {
  const definitions = inspectDefinitionInventory(context.projectRoot).filter(
    ({ definition }) => context.editing !== "restricted" || definition.category !== "agent",
  );
  const shared = readDesignerSharedSources(context);
  const audiences = [...new Set(shared.map(({ audience }) => audience))].map((audience) => ({
    audience,
    sources: sharedEditLineage(sharedContext(context), audience).flatMap((target) =>
      shared.filter(({ scope, path }) => scope === target.scope && path === target.path),
    ),
    recipients: definitions.flatMap(({ definition: { category, name } }) =>
      sharedAudienceApplies(audience, category) ? [{ category, name }] : [],
    ),
  }));
  return { definitions, shared, audiences };
}
