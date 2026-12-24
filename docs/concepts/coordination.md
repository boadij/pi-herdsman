# Coordination

[Documentation index](../README.md) · [Project orchestration](../guides/project-orchestration.md)

Choose the role for the scope of work, not the number of Agents. An execution
definition controls how a session works; its exact Pi identity and verified
relationships determine what it can control.

## Roles

```mermaid
flowchart TD
    C[Chief] -->|supervises| M[Manager]
    M -->|supervises| L1[Lead]
    C -->|supervises ordinary Lead without project Manager| L2[Lead]
    L1 -->|owns| A1[Agent]
    A1 -->|may own| A2[Agent]
    L2 -->|owns| A3[Agent]
```

| Role    | Responsibility                                                       |
| ------- | -------------------------------------------------------------------- |
| Agent   | Execute one bounded assignment for its direct owner.                 |
| Lead    | Work directly or delegate and integrate Agent results.               |
| Manager | Coordinate independent, branch-scoped project assignments.           |
| Chief   | Supervise Managers and eligible ordinary Leads in one Herdr runtime. |

Chief and Manager are optional. A Lead and its recursively owned Agents form
a **herd**. Reviews within that herd inform the Lead, not human or supervisor
approval. Managers and Chiefs can own separate Agents when their profiles
permit it; supervision never makes another Lead's Agents theirs.

### Lead

An ordinary Lead uses Flexible or Orchestrate execution; an assigned Lead uses
its bound launch profile (default `managed-lead`). A Managed Lead's session
kind is immutable even after assignment retirement. Managed Leads and Agents
cannot switch to ordinary Coordinator roles.

### Manager

A Manager coordinates a verified Git repository's primary workspace and linked
worktrees. Its exact current assignments authorize project execution and
integration; supervision of eligible ordinary Leads grants observation,
communication and cooperative steering, not assignment control. Technical
implementation, review, conflict repair and validation remain the Lead's job.
See [Project orchestration](../guides/project-orchestration.md).

### Chief

Chief is workspace-neutral within one Herdr runtime. It supervises Managers
and eligible ordinary Leads without an active project Manager. Assigned Leads
remain under their Manager role even when its process is unavailable. Chief may
observe descendant summaries but normally acts on direct reports. See
[Chief tools](../reference/chief.md) for verified hierarchy shutdown.

### Agent

A managed Agent handles one assignment. On completion, its terminal result
returns to its direct owner, and the generation is cleaned up. Its saved Pi
session may remain eligible for a new assignment through continuation. Agents
have no staff, supervisor or peer authority.

## Emergent workflows, explicit boundaries

Herdsman provides coordination capabilities, not a prescribed pipeline. Leads
and permitted Agents choose how to decompose work; Managers select independent
project objectives. Owners retain direction and acceptance while each assigned
executor owns its unresolved scope. Independent work can run concurrently;
dependent tasks remain ordered. No Agent can grant itself additional authority.

## Agent identity

| Identity          | Meaning                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| Agent definition  | Configuration: model, tools, instructions, skills and extensions.                                     |
| Logical label     | Stable name across sequential generations; exact live control target for the current generation only. |
| Pi session        | Durable conversation and continuation identity.                                                       |
| Herdr identifiers | Physical execution, placement and cleanup evidence.                                                   |

Use the live `agent` value for currently available controls. Labels start
with a lowercase letter, contain lowercase letters, digits, underscores or
hyphens, and have at most 32 characters. A label is not a continuation selector.
Use the exact eligible result reference, session path or full UUID for
[continuation](../reference/agent.md#resume_agent). Forwarded evidence is not
continuation authority. Current launch settings apply without changing the saved
cwd, definition, label or historical context.

## Ownership

Each Agent has one exact direct owner Pi session. Recursive visibility follows
verified durable ancestry; actions still require the appropriate direct
ownership edge. A physically missing parent does not detach its descendants.
Missing, foreign, ambiguous or cyclic ancestry fails closed.

### Direct delegation

An ordinary Lead with omitted `agents` can select any eligible definition;
an explicit list restricts fresh work, including continuation, and an empty
list disables it. Manager and Chief require explicit allowed definitions.
Changing fresh delegation permission does not remove existing ownership or
recovery access. Managed Agents require their own allowed definitions and
qualifying tool policy. All managed Agents receive the owner tools.

The default `maxAgentDepth` is 2: root → Agent → Agent. Lowering the limit
does not remove existing Agents; it prevents further launches at the new
limit. Nested Agents split within their owner's current tab, regardless of
direct-Agent placement. Layout never determines authority.

See the [definition schema](../reference/agent-definition-schema.md#managed-agent-coordination-tools)
and [Agent tools](../reference/agent.md) for exact eligibility.

## Project scope

A project is one verified local Git repository's Herdr worktree group. A
worktree is a physical checkout, not a separate project or ownership record.
Separate clones remain independent even when their remotes match.

Manager activation requires the verified primary workspace and exclusive
repository authority. A primary checkout need not already have linked
worktrees. The account-wide Manager lease prevents competing Managers for
the same physical repository across local Pi profiles and Herdr sockets;
staff discovery and recovery remain scoped to the current runtime/profile.

## Work assignments use a branch-scoped handle

| Identity                       | What it identifies                  |
| ------------------------------ | ----------------------------------- |
| Repository and original branch | Manager's durable assignment handle |
| Exact Pi session               | Assigned Lead                       |
| Verified linked checkout       | Physical execution location         |
| Currently checked-out branch   | Mutable Git state                   |

A Lead can switch branches without changing its assignment handle. Assignments
survive Manager turnover, stopping Leads and closing workspaces. Lead
settlement or a report is not retirement. Verified worktree removal or
authoritative checkout absence retires the assignment; uncertain inventory
preserves it. The narrowly scoped human-confirmed legacy release is not proof
of physical absence. See [Assignment retirement](../reference/staff.md#assignment-retirement).

## Direct edges only

| Direction | Interface                                                    | Boundary                                                                             |
| --------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Down      | Staff tools                                                  | Supervisor to verified direct report; project actions require assignment authority.  |
| Up        | `message_manager`, `message_chief`                           | Coordinator to verified direct supervisor.                                           |
| Sideways  | `message_peer`                                               | Eligible Lead and Manager peers, including a verified independent Lead–Manager pair. |
| Ownership | Agent controls, `notify_owner`, `await_owner`, `reply_agent` | Owner and directly owned Agent.                                                      |

Messages do not grant access or implicitly forward questions through the
hierarchy. A question or shared file does not suspend unrelated work. Assigned
Leads report settled work without closing the project assignment.

Peer eligibility is separate from supervision. Ordinary Leads can peer
globally; if either Lead is assigned, both need verified current eligibility
in the same worktree group and socket. A Managed Lead without a verified
assignment is not an ordinary peer. Manager peers are global. An ordinary,
unassigned Lead verified as independent — in a standalone non-Git workspace
or primary checkout without project Manager supervision, excluding linked
worktrees — can also peer reciprocally with an unrelated active Manager in
a different workspace, locally or across saved machines; Chief supervision
alone does not disqualify the Lead, and a peer message grants no authority.
See [Peer communication](../reference/peer.md) for federation and exact scope.

Local message Git metadata is historical observation, not evidence of
authorization or a description of unstaged work. Independent deliveries may
share a recipient turn without combining their identities or receipts.

## Usage follows ownership

`/herdsman-stats` uses Pi's native token and cost records. It covers the
current session and verified owned Agents; an active Manager also includes
current assigned Leads and their owned trees. Ordinary supervised Leads,
Chief staff and peers are excluded. Retired assignments leave current Manager
coverage; unverifiable usage is omitted and reported as incomplete.
See [Commands](../reference/commands.md#herdsman-stats).

## System responsibilities

| System   | Owns                                                                |
| -------- | ------------------------------------------------------------------- |
| Pi       | Conversations, turns, model interaction and session continuity      |
| Herdsman | Assignment ownership, coordination, authority and durable lifecycle |
| Herdr    | Processes, panes, tabs, workspaces and worktree topology            |
| Git      | Branches, commits and repository state                              |

Durable intent and ownership survive runtime change. Physical observations are
revalidated; missing or conflicting evidence fails closed.

## Role transitions

Eligible ordinary Coordinators can move among Lead, Manager and Chief.
Manager requires the verified primary workspace and exclusive repository
lease; Chief requires verified placement and exclusive runtime lease. Switching
releases old authority before acquiring new authority. An unavailable
destination detected before departure preserves the source role; a later
failure falls back to verified Lead or suspends coordination.

Returning to Lead restores ordinary tool policy and any bound named profile.
Managed sessions cannot switch roles. See
[Commands](../reference/commands.md#project-manager-and-chief) for exact
activation, recovery and leave behavior.
