import {
  inspectDefinitionInventory,
  sharedEditTargets,
  type DefinitionInspection,
  type SharedEditTarget,
} from "../agent-definitions.ts";

export type DesignerContext = {
  projectRoot?: string;
  editing: "tui" | "core-lead" | "restricted";
};

export type DesignerInventory = {
  definitions: DefinitionInspection[];
  shared: (SharedEditTarget & { present: boolean })[];
};

export function readDesignerInventory({
  projectRoot,
  editing,
}: DesignerContext): DesignerInventory {
  const restricted = editing === "restricted";
  const definitions = inspectDefinitionInventory(projectRoot).filter(
    ({ definition }) => !restricted || definition.category !== "agent",
  );
  const present = new Set(
    definitions.flatMap(({ layers }) =>
      layers.filter((layer) => layer.audience).map((layer) => layer.path),
    ),
  );
  const shared = sharedEditTargets({ projectRoot, core: editing !== "tui" })
    .filter(({ audience }) => !restricted || audience !== "agents")
    .map((target) => ({ ...target, present: present.has(target.path) }));
  return { definitions, shared };
}
