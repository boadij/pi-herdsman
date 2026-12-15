# Architecture decisions

Start with the effective decisions below rather than reconstructing the
architecture from successive amendments. These thematic records consolidate
the original decisions; they do not introduce new runtime behavior.

- [Native orchestration boundaries and interfaces](native-orchestration.md)
- [Agent identity, ownership and durable lifecycle](agent-lifecycle.md)
- [Project assignments, supervision and Manager recovery](project-authority.md)
- [Authorization for Git operations and hierarchical shutdown](operation-authority.md)
- [Execution definitions, profiles and configuration boundaries](execution-definitions.md)
- [Evidence ownership, transfer and result identity](evidence.md)
- [Documentation architecture](0011-use-progressive-disclosure-and-single-owner-documentation.md)

## Historical records

The numbered records remain available at their original paths to preserve
provenance and inbound links. They describe the decisions at the time and
may contain superseded behavior. The thematic records link directly to the
immutable original versions. Do not treat old examples as current interfaces.

When making a consequential architectural change, update the relevant
thematic decision and preserve the original rationale through Git history.
Record a new decision only when it has a genuinely distinct architectural
subject. Do not rewrite a historical record to make it appear current.
