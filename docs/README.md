# Pi Herdsman documentation

[Repository README](../README.md)

Choose what you want to do. Guides show practical workflows; concepts explain
the model; references specify exact behavior.

## Get started

- [Install and delegate your first task](getting-started.md)
- [Run Herdsman in Docker](guides/container-deployment.md)
  - [Networking and storage](guides/container-configuration.md)
  - [Updates and maintenance](guides/container-maintenance.md)
- [Work with Agents in an ordinary Pi session](guides/working-with-agents.md)
- [Use experimental Herdr Core on macOS](guides/herdr-core.md)

## Coordinate work

- [Run independent work on Git branches with Manager](guides/project-orchestration.md)
- [Supervise multiple projects with Chief](guides/chief-supervision.md)
- [Share files and results between sessions](guides/handoffs.md)
- [Diagnose problems and recover work](guides/recovery.md)

## Customize your setup

- [Create and select Agent definitions](guides/agent-definitions.md)
- [Customize bundled Agents](guides/customizing-agents.md)
- [Customize Lead, Manager and Chief profiles](guides/customizing-coordinators.md)
- [Change settings and preferences](reference/configuration.md)

## Understand the system

- [Roles, authority and project scope](concepts/coordination.md)
- [Agents and identity](concepts/agents.md)
- [Delegation and ownership](concepts/delegation.md)
- [Assignment lifecycle](concepts/lifecycle.md)

## Look up exact behavior

- [Commands](reference/commands.md) and [Status widget](reference/status-widget.md)
- [Agent-definition schema](reference/agent-definition-schema.md)
- [Configuration](reference/configuration.md)
- [Coordination API](coordination-api.md): [Agent tools](reference/agent.md), [Staff tools](reference/staff.md), [Supervisor tools](reference/supervisor.md), [Peer tools](reference/peer.md)
- [Owner notifications](reference/notify-owner.md) and [Owner questions](reference/await-owner.md)
- [Evidence and result references](reference/evidence.md)
- [Agent states](reference/agent-states.md) and [Errors](reference/errors.md)

## Develop Pi Herdsman

- [Contributing](../CONTRIBUTING.md)
- [Product philosophy](development/product-philosophy.md)
- [Architecture decision records](adr/)
- [Validation](development/validation.md)
- [Smoke testing](development/smoke-testing.md)
- [Documentation maintenance](development/documentation.md)
- [Instruction and interface design](development/instruction-interface-design.md)
