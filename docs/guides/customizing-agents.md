# Customizing bundled Agents

[Documentation index](../README.md) · [Agent definitions](agent-definitions.md)

Override only the fields you need instead of copying a bundled definition.
The unchanged fields and instructions remain inherited. For Lead, Manager
or Chief profiles, use [Customizing Coordinators](customizing-coordinators.md).

## Minimal model override

Save a matching global override in `<agentDir>/agents/reviewer.md`
(default `~/.pi/agent/agents/reviewer.md`):

```markdown
---
name: reviewer
model: openai-codex/gpt-5.6-luna
thinking: high
---
```

Use a model available in your Pi registry. For interactive changes, open
`/herdsman-definitions` and select the Agent.

## Choose a scope

Use global overrides for personal defaults, trusted project overrides for
shared project policy and private repository overrides for local clone-wide
policy. The last applicable layer wins. See
[Sources and precedence](../reference/agent-definition-schema.md#sources-and-precedence).

## Frontmatter merge rules

Omitted fields inherit. Plain arrays replace; `+name` and `-name` modify
inherited values. For exact validation, see
[File format](../reference/agent-definition-schema.md#file-format).

To disable an Agent, use `enabled: false` in a matching overlay or the
Definitions UI.

## Body composition

An empty higher-precedence body inherits the lower-layer body.

A non-empty overlay body replaces it by default:

```markdown
---
name: reviewer
---

Use this completely different reviewer behavior.
```

Use `bodyMode: append` to preserve the lower-layer body and add local behavior:

```markdown
---
name: reviewer
bodyMode: append
---

Also verify database migrations.
```

See [Body composition](../reference/agent-definition-schema.md#body-composition)
for exact composition rules.

## Runtime system-prompt composition

`bodyMode` controls how definition layers compose; `systemPromptMode`
controls how that effective body combines with Pi's base prompt.

```text
lower-layer body + overlay body
          ↓ bodyMode
effective definition body
          ↓ systemPromptMode
Pi base system prompt
```

Prefer the default `append`. A replacement prompt does not automatically
preserve Pi's normal system-prompt instructions or tool guidelines.
Herdsman's mandatory coordination authority and tools are independent of
the configurable body. See [Runtime prompt order](../reference/agent-definition-schema.md#runtime-prompt-order).

## Add local body files

```markdown
---
name: reviewer
bodyMode: append
---

@./prompts/local-review-policy.md
```

The path is relative to the declaring definition and is expanded for each
new generation. Use a Pi skill instead for instructions that are optional or
needed on demand. See [Body file references](../reference/agent-definition-schema.md#body-file-references).

## Local tools, skills, and extensions

Bundled definitions are portable by design. Add repository-specific
capabilities in a matching project definition, or user-specific final
capabilities in a matching global override.

Example:

```markdown
---
name: reviewer
bodyMode: append
tools: ["read", "bash", "my_local_tool"]
skills: ["/absolute/path/to/code-review/SKILL.md"]
extensions: ["/absolute/path/to/local-extension.ts"]
---

Use my local tool only when it materially improves the review.
```

`extensions` loads the extension code, while `tools` controls which registered
tool names are callable by the model. Extension-provided tools use the same
name-based policy as built-in and custom tools, so an extension tool omitted
from an explicit allowlist is unavailable to the model (and an exclusion wins).
This does not sandbox the extension: its handlers, commands, shortcuts,
providers, and other non-tool behavior may still run.

Pi Herdsman passes this native policy through rather than maintaining a second
tool registry. Provider or conversion integrations can have their own
presentation layer, so their displayed tool set may require separate
integration-level verification; loaded provider code is not sandboxed by this
setting.

Managed roles retain their required coordination tools independently of
ordinary tool selection. Skill access is independent too: for example, an
Agent with `tools: [codemode]` can load a skill selected in `skills` without
adding `load_skill` to its tool list. See
[Session skill loading](../reference/agent-definition-schema.md#session-skill-loading)
for eligibility and Pi launch restrictions. The
[agent-definition schema](../reference/agent-definition-schema.md) owns the
exact precedence, protected-tool, collision, and launcher-injected extension
rules.

Plain arrays replace the inherited array. Use modifiers to add or remove
individual values without copying the inherited list. For example, a project
overlay can adjust an Agent's skills and a private repository overlay can
remove one inherited extension:

```yaml
# .pi/agents/reviewer.md
skills: ["+/absolute/path/to/review/SKILL.md"]

# <git-common-dir>/pi-herdsman/agents/reviewer.md
extensions: ["-./extensions/legacy.ts"]
```

For tools, a modifier-only list such as `tools: [+codemode, -write]` is
relative to Pi's ordinary tool selection, not a closed allowlist. Use a plain
list when a closed allowlist is intended. Tool modifiers accept exact names;
put wildcard patterns in `excludeTools`.

Skill and extension paths are passed to Pi unchanged; unlike body `@file`
references, herdr does not resolve them relative to the definition file.

## Interactive agent settings

Open `/herdsman-definitions` and choose **Agent definitions**. Select the
Agent and its editable source. Model, Thinking, Enabled and Details are
available. `Remove local override` clears the selected field only; a lower
layer may still supply a value. Edits apply to future assignments, not a
running Agent.

See [Commands](../reference/commands.md#herdsman-definitions) for exact
editing and inspection behavior.

## See also

- [Agent-definition schema](../reference/agent-definition-schema.md)
- [Customizing Coordinators](customizing-coordinators.md)
