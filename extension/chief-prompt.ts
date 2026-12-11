import { dirname, resolve } from "node:path";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";

export type ChiefPromptOptions = {
  contextFiles?: readonly { path?: string; content?: string }[];
};

export function chiefGlobalInstructions(
  options: ChiefPromptOptions | undefined,
  agentDir: string,
): Array<{ path: string; content: string }> {
  return (options?.contextFiles ?? []).filter(
    (file): file is { path: string; content: string } =>
      typeof file.path === "string" &&
      typeof file.content === "string" &&
      resolve(dirname(file.path)) === resolve(agentDir) &&
      file.content.length > 0,
  );
}

export function chiefSystemPrompt(
  options: ChiefPromptOptions | undefined,
  body: string,
  roleContract: string,
  agentDir: string,
): string {
  const globalInstructions = chiefGlobalInstructions(options, agentDir)
    .map(({ content }) => content)
    .join("\n\n");
  return [
    roleContract,
    body || undefined,
    globalInstructions
      ? `## global user instructions\n\n<global_instructions>\n${globalInstructions}\n</global_instructions>`
      : undefined,
  ]
    .filter((section): section is string => section !== undefined)
    .join("\n\n");
}

// Retain native model identity and tool discovery, not the previous role's instructions.
export function projectChiefSystemPrompt(
  messages: ContextWithSystemEvent["messages"],
  content: string | undefined,
  codemodeActive: boolean,
): ContextWithSystemEvent["messages"] {
  const head = getCurrentSystemMessage(messages);
  const model = content ? head?.sections?.model : undefined;
  const codemode = content && codemodeActive ? head?.sections?.codemode : undefined;
  const sections = {
    ...(model ? { model } : {}),
    ...(codemode ? { codemode } : {}),
  };
  return [
    {
      role: "system",
      content: content ?? "No active Herdsman role is verified for this Pi session.",
      timestamp: head?.timestamp ?? 0,
      ...(content && head?.toolsAdded ? { toolsAdded: head.toolsAdded } : {}),
      ...(model || codemode ? { sections } : {}),
    },
    ...messages.filter(({ role }) => role !== "system"),
  ];
}
