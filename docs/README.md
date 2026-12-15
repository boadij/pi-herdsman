# Pi Herdsman documentation

[Repository README](../README.md)

Start with the task you want to accomplish. Guides give you the whole workflow;
references specify the exact contracts when you need more control.

## Get working

- [Install and delegate your first task](getting-started.md)
- [Work with Agents](guides/working-with-agents.md): background work, parallel delegation and results
- [Coordinate independent branches](guides/project-orchestration.md): assignments, review and integration
- [Supervise multiple projects](guides/chief-supervision.md)
- [Run in Docker](guides/container-deployment.md): setup, [networking and storage](guides/container-configuration.md), [maintenance](guides/container-maintenance.md)
- [Recover work](guides/recovery.md): diagnose startup, configuration or execution problems

## Make it yours

- [Agent definitions](guides/agent-definitions.md) and [customizing bundled Agents](guides/customizing-agents.md)
- [Coordinator profiles](guides/customizing-coordinators.md)
- [Settings and preferences](reference/configuration.md)

## Understand and look up behavior

- [Coordination](concepts/coordination.md): roles, scope, authority and ownership
- [Agent identity](concepts/agents.md), [delegation](concepts/delegation.md) and [lifecycle](concepts/lifecycle.md)
- [Commands](reference/commands.md) and [Status widget](reference/status-widget.md)
- [Definition schema](reference/agent-definition-schema.md)
- [Evidence and result references](reference/evidence.md) and [handoff examples](guides/handoffs.md)
- [Agent states](reference/agent-states.md) and [errors](reference/errors.md)
- [Coordination API](coordination-api.md): [Agent](reference/agent.md), [Staff](reference/staff.md), [Supervisor](reference/supervisor.md), [Peer](reference/peer.md), [owner notifications](reference/notify-owner.md), [owner questions](reference/await-owner.md)

## Develop Herdsman

- [Contributing](https://github.com/boadij/pi-herdsman/blob/main/CONTRIBUTING.md)
- [Product philosophy](https://github.com/boadij/pi-herdsman/blob/main/docs/development/product-philosophy.md)
- [Architecture decisions](https://github.com/boadij/pi-herdsman/tree/main/docs/adr)
- [Validation](https://github.com/boadij/pi-herdsman/blob/main/docs/development/validation.md) and [Smoke testing](https://github.com/boadij/pi-herdsman/blob/main/docs/development/smoke-testing.md)
