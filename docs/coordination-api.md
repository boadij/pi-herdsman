# Coordination API

[Documentation index](README.md) · [Coordination](concepts/coordination.md)

Herdsman exposes role-specific, operation-specific Pi tools. The runtime
enforces eligibility and exact ownership; a tool or target name is not
authority.

| Interface | Use it for                                                                                                       | Contract                          |
| --------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Agent     | Delegate, resume, inspect and control owned Agents; owner questions and notifications                            | [Agent tools](reference/agent.md) |
| Staff     | Observe, inspect and message direct reports; Manager project work and Git operations; upward supervisor messages | [Staff tools](reference/staff.md) |
| Chief     | Repository/workspace preparation, Coordinator startup and recovery, hierarchy shutdown                           | [Chief tools](reference/chief.md) |
| Peer      | Discover and message eligible same-role sessions                                                                 | [Peer tools](reference/peer.md)   |
| Evidence  | Explicit files, result references and authorized reuse                                                           | [Evidence](reference/evidence.md) |

## Code-mode tool access

Herdsman tools use Pi's native `direct` exposure except
[`await_owner`](reference/agent.md#await_owner), which is `model-only` because
it must be the sole, final tool call of its turn. Delegation returns after
acceptance, not completion; eventual results use normal delivery.

Third-party Code Mode integrations may have additional approval or foreground
settings. For example, when Fabric and `await_owner` are both registered,
Fabric may configure the latter as a foreground tool:

```json
{
  "foreground": {
    "tools": [
      {
        "name": "await_owner",
        "owner": "pi-herdsman",
        "reason": "turn-steering"
      }
    ]
  }
}
```

Users preferring model-facing tools may choose Fabric's `fullCodeMode: false`
where supported; verify the installed Fabric version.

## Human UI

Use [Commands](reference/commands.md) and the [Status widget](reference/status-widget.md)
for slash commands and TUI behavior. These are separate from the model-facing
tool contracts.
