# Errors

[Documentation index](../README.md)

Normal public `agent` failures use structured error details.

## Shape

A structured error contains:

```text
category
message
operation
rollbackOccurred
retryAttempted
```

and may include:

```text
ids
nextAction
primary
cleanup
details
```

Do not discard `primary` when `cleanup` also failed.

`retryAttempted` is true only after a retry or recovery attempt is scheduled or
entered. It is preserved when a structured error is wrapped. Cleanup that is
still pending remains represented by cleanup evidence and retry wording; it
must not be presented as exhausted cleanup.

## Categories

| Category                   | Meaning                                                                             |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `not_running_inside_herdr` | Required herdr environment is missing.                                              |
| `agent_label_exists`       | Requested, inherited, or generated live label conflicts with an existing agent.     |
| `pane_not_ready`           | Agent pane/startup did not reach the required readiness boundary.                   |
| `target_not_found`         | Exact requested identity or ownership evidence was not found.                       |
| `target_ambiguous`         | More than one live candidate matched an identity that must be exact.                |
| `rollback_failure`         | Primary operation failed and cleanup did not fully converge.                        |
| `agent_busy`               | Agent state or readiness does not allow the requested action.                       |
| `invalid_request`          | Request fields, values, definition input, file input, or preconditions are invalid. |
| `internal_failure`         | An invariant or underlying operation failed outside a narrower public category.     |

## Identity failures

`target_not_found` can intentionally mean "could not prove this exact target",
not necessarily "nothing exists physically".

`target_ambiguous` means Pi Herdsman refuses to choose among multiple candidates.

Both are fail-closed behavior.

## Startup diagnostics

Fresh Agent delegation and historical-session continuation have bounded startup
budgets. Structured Herdr failures are preserved. For a structured startup
timeout, or empty or malformed output without better evidence, Herdsman attempts
one bounded exact-pane diagnostic within that budget. Diagnostics can identify
known stages and extension conflicts but do not prove process exit, ownership
or safe removal. Ownership-safe rollback preserves resources when their identity
cannot be proved.

For supervised Coordinators, a verified initialization failure may include the
startup stage, bounded cause, and exact session and pane. An unverified startup
means Herdsman could not establish final readiness; neither outcome proves
process exit or authorizes stopping an occupant. Use the existing lifecycle
operation to reconcile late readiness or verified absence before retrying.

Startup reconciliation can report that it cannot rule out dispatch by the
recorded launcher or cannot prove exact Herdr placement absent. A changed
record calls for a fresh observation. An inventory diagnostic with unknown
scope reports the kind of evidence problem, not an attributed session or pane.
Use the cause and any identifiers included in the diagnostic to investigate.
A refusal to replace a Coordinator does not establish that its execution ended.

See [Coordinator startup recovery](../guides/recovery.md#coordinator-startup-recovery).

## Rollback

When an agent launch fails, exact resources created by that attempt are cleaned
only when ownership is proved.

A `rollback_failure` can preserve:

- primary startup/control error;
- cleanup error;
- known label/pane/tab/session evidence;
- stage;
- next action.

Inspect these fields before another destructive attempt.

Model-facing error text surfaces operation, rollback and retry state, available
identity, stage, primary cause, cleanup cause, and next action. Complete
structured error details remain available in tool-result details for UI and
logging.

## Model-visible truncation

Very large tool output can be bounded for model delivery. When full output is
persisted, tool details may include a `full_output_path`.

This is output presentation behavior, not an error category.

## See also

- [Recovery](../guides/recovery.md)
- [Agent tools](agent.md)
