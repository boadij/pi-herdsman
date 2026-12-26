import { normalizedToolNames } from "../../tool-names.ts";
import { collections } from "../suggestions.ts";

export function list(field: string, value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const entries = value.filter((entry): entry is string => typeof entry === "string");
  return field === "tools" || field === "excludeTools" ? normalizedToolNames(entries) : entries;
}

export function configured(
  field: string,
  source: { supplied: Record<string, unknown>; body: string },
) {
  return field === "body" ? !!source.body : Object.hasOwn(source.supplied, field);
}

export function relativeTools(field: string, raw: unknown) {
  const entries = list(field, raw);
  return field === "tools" && entries.length > 0 && entries.every((x) => /^[+-]/.test(x));
}

export function memberName(entry: string) {
  return entry.replace(/^[+-]/, "");
}

export function members(field: string, values: unknown[]) {
  return collections.includes(field)
    ? [...new Set(values.flatMap((raw) => list(field, raw).map(memberName)))]
    : [];
}

export function memberLabel(field: string, member: string) {
  if (field !== "skills") return member;
  const parent = /(?:^|[/\\\\])([^/\\\\]+)[/\\\\]SKILL\.md$/iu.exec(member)?.[1];
  if (!parent) return member;
  // Keep the distinguishing end of a long directory name visible on narrow pins.
  const characters = Array.from(parent);
  return characters.length > 21 ? "…" + characters.slice(-20).join("") : parent;
}

export function hasMember(field: string, raw: unknown, member: string) {
  return !relativeTools(field, raw) && list(field, raw).includes(member);
}

export function memberAnswer(field: string, raw: unknown, member: string) {
  if (field === "tools" && (raw === undefined || relativeTools(field, raw)))
    return "Not enumerated";
  if (hasMember(field, raw, member)) {
    if ((field === "tools" || field === "excludeTools") && member.includes("*"))
      return "Pattern · " + member;
    return member;
  }
  if (field === "tools" && list(field, raw).some((entry) => entry.includes("*")))
    return "Not enumerated";
  return "—";
}

export function listAnswer(field: string, raw: unknown) {
  if (field === "tools" && raw === undefined) return "Pi defaults";
  if (relativeTools(field, raw)) return "Pi defaults · Relative policy";
  if (!Array.isArray(raw)) return "Not set";
  if (!list(field, raw).length) return "Empty list";
  if (field === "tools") return "Allowlist policy";
  if (field === "excludeTools") return "Excluded names / patterns";
  return "List";
}
