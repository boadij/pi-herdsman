export function normalizedToolNames(tools: readonly string[] | undefined): string[] {
  return (tools ?? [])
    .flatMap((tool) => tool.split(","))
    .map((tool) => tool.trim())
    .filter(Boolean);
}
