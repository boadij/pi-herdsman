# Handoffs and files

[Documentation index](../README.md)

Share evidence explicitly when another session needs it. Sessions do not
automatically inherit each other's conversations or attachments.

## Coordination `files`

Ask the delegator to include a relevant file:

```text
Ask reviewer to review the implementation against plan.md.
Pass the plan to the Agent as evidence.
```

The coordination request uses `files`:

```json
{
  "definition": "reviewer",
  "task": "Review the implementation against the approved plan.",
  "files": ["plan.md"]
}
```

Use relevant, readable regular files. Unsupported or oversized explicit
attachments can reject the operation rather than silently dropping evidence.
The [evidence reference](../reference/evidence.md#coordination-files) specifies
the sizing, accepted formats and operation-specific behavior.

## Required assignment evidence

Use an ordinary handoff for a recipient's current task. Use required
assignment evidence for material that future assigned descendants must also
receive.

| Situation                                        | What to use                                     |
| ------------------------------------------------ | ----------------------------------------------- |
| Review one implementation against a plan         | Delegate with `files`                           |
| Set the continuing project brief or requirements | Manager's `delegate_work.files`                 |
| Add a continuing requirement later               | Eligible operation with `retain: true`          |
| Share an earlier completed result                | Pass the exact result reference through `files` |

For example, ask Manager to retain a revised acceptance document for the
assigned Lead when it should remain a requirement beyond this message.
Retained content is snapshotted. Sibling assignments do not automatically
share it, and retaining evidence does not grant control authority. Use the
[retained evidence menu](project-orchestration.md#give-a-lead-the-required-evidence)
to remove assignment-owned requirements.

See [Required assignment evidence](../reference/evidence.md#required-assignment-evidence)
for inheritance, scope, limits and receipts.

## Result handoff

When a completed Agent exposes a reusable ref, pass that exact reference to
the next recipient:

```json
{
  "definition": "reviewer",
  "task": "Review the implementation.",
  "files": ["result:implementation#1"]
}
```

A project report is summary text. Mentioning a result reference in prose is
not the same as attaching it; explicitly transfer the artifact if another
session needs it. Do not guess its backing path.

Use [read_evidence](../reference/agent.md#read_evidence) for authorized
retrieval and [attach_handoff](../reference/agent.md#attach_handoff) to select
evidence for a managed Agent's eventual completion.

## Instructions versus evidence

Use a definition body `@file` reference for instructions that belong in
every new generation's prompt. Use coordination `files` for a specific
assignment or message. See [Body file references](../reference/agent-definition-schema.md#body-file-references)
for exact syntax and overlap rules.

## See also

- [Evidence and result references](../reference/evidence.md)
- [Agent definitions](agent-definitions.md)
- [Project orchestration](project-orchestration.md)
