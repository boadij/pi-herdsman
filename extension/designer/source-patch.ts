import { isDeepStrictEqual } from "node:util";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { Frontmatter, FrontmatterValue } from "../agent-definitions.ts";

export type SourcePatch = { field: string; value: FrontmatterValue | null };

function unsafe(): never {
  throw new Error("Cannot safely patch this source; use raw Markdown instead.");
}

// Only splice simple top-level declarations. Never serialize the whole YAML document.
function patchHeader(
  header: string,
  eol: string,
  { field, value }: SourcePatch,
  original: Frontmatter,
): string {
  if (/\r(?!\n)/u.test(header)) unsafe();
  const lines = header.match(/[^\r\n]*\r?\n/gu) ?? [];
  const start = lines.findIndex((line) => line.startsWith(field + ":"));
  const encoded = JSON.stringify(value);
  if (start < 0) {
    if (Object.hasOwn(original, field)) unsafe();
    return header + field + ": " + encoded + eol;
  }

  const line = lines[start];
  const ending = line.endsWith("\r\n") ? "\r\n" : "\n";
  const rest = line.slice(field.length + 1, -ending.length);
  const previous = JSON.stringify(original[field]);
  const offset =
    previous && rest.trimStart().startsWith(previous)
      ? rest.indexOf(previous) + previous.length
      : 0;
  const hash = rest.slice(offset).search(/[ \t]#/u);
  const comment = hash < 0 ? -1 : offset + hash;
  const declaration = comment < 0 ? rest : rest.slice(0, comment);
  const token = declaration.trim();
  if (/^[>|&*!]/u.test(token)) unsafe();
  // A hash inside a quoted value is not a comment. Decline ambiguous splits.
  if (comment >= 0 && /["']/u.test(token)) {
    if (!/^'(?:[^']|'')*'$/u.test(token)) {
      try {
        JSON.parse(token);
      } catch {
        unsafe();
      }
    }
  }

  let end = start + 1;
  while (end < lines.length && /^(?:[ \t]|#|- |\r?\n)/u.test(lines[end])) end++;
  while (end > start + 1 && /^(?:#|$)/u.test(lines[end - 1].trim())) end--;
  if (end > start + 1) {
    // Block sequences/mappings are replaced as a unit only without embedded comments.
    if (token || lines.slice(start + 1, end).some((item) => item.includes("#"))) unsafe();
  }
  const suffix = rest.slice(declaration.trimEnd().length);
  const replacement =
    value === null
      ? comment < 0
        ? ""
        : rest.slice(comment + 1) + ending
      : field +
        ":" +
        (token ? declaration.slice(0, declaration.indexOf(token)) : " ") +
        encoded +
        suffix +
        ending;
  lines.splice(start, end - start, replacement);
  return lines.join("");
}

// Null inherits; [] explicitly clears. The edit engine validates applicability and composition.
export function patchSource(markdown: string, patch: SourcePatch): string {
  const { field, value } = patch;
  if (!/^[a-z][a-zA-Z]*$/u.test(field) || field === "name" || value === undefined) unsafe();
  const opening = /^\uFEFF?---[ \t]*(\r?\n)/u.exec(markdown);
  if (!opening) unsafe();
  const eol = opening[1];
  const close = markdown.indexOf("\n---", opening[0].length - 1) + 1;
  const closing = /^---[ \t]*(?:\r?\n|$)/u.exec(markdown.slice(close));
  if (!close || !closing) unsafe();

  const original = parseFrontmatter<Frontmatter>(markdown);
  if (typeof original.frontmatter !== "object" || Array.isArray(original.frontmatter)) unsafe();
  const expected = { ...original.frontmatter };
  let body = original.body;
  let updated: string;
  if (field === "body") {
    if (value !== null && typeof value !== "string") unsafe();
    const instructions = (value ?? "").replace(/\r\n?/gu, "\n");
    body = instructions.trim();
    if (body === original.body) return markdown;
    const boundary = close + closing[0].length;
    const tail = markdown.slice(boundary);
    const leading = /^(?:[ \t]*\r?\n)*/u.exec(tail)?.[0] ?? "";
    const trailing = tail
      .slice(Math.max(leading.length, tail.trimEnd().length))
      .replace(/^[ \t]*/u, "");
    updated =
      markdown.slice(0, boundary) +
      (closing[0].endsWith("\n") ? "" : eol) +
      leading +
      instructions.replaceAll("\n", eol) +
      trailing;
  } else {
    if (value === null) delete expected[field];
    else expected[field] = value;
    if (isDeepStrictEqual(original.frontmatter, expected)) return markdown;
    const header = markdown.slice(opening[0].length, close);
    updated =
      opening[0] + patchHeader(header, eol, patch, original.frontmatter) + markdown.slice(close);
  }
  const parsed = parseFrontmatter<Frontmatter>(updated);
  if (parsed.body !== body || !isDeepStrictEqual(parsed.frontmatter, expected)) unsafe();
  return updated;
}
