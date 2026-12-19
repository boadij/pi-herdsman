# Pi Herdsman documentation

[Repository README](../README.md)

Choose the task you want to accomplish. Guides explain complete workflows;
references give exact contracts when you need more control.

## Get working

- [Use experimental Herdr Core](guides/herdr-core.md): native execution and current limitations

- [Install and delegate your first task](getting-started.md)
- [Work with Agents](guides/working-with-agents.md): background work, parallel delegation and results
- [Coordinate independent branches](guides/project-orchestration.md): assignments, review and integration
- [Supervise multiple projects](guides/chief-supervision.md)
- [Run in Docker](guides/container-deployment.md): setup, networking and storage; [maintenance](guides/container-maintenance.md)
- [Recover work](guides/recovery.md): diagnose startup, configuration or execution problems

## Make it yours

- [Create or customize Agents](guides/agent-definitions.md)
- [Customize Coordinator profiles](guides/customizing-coordinators.md)
- [Settings and preferences](reference/configuration.md)

## Understand and look up behavior

- [Coordination](concepts/coordination.md): roles, scope, identity and authority
- [Commands](reference/commands.md) and [Status widget](reference/status-widget.md)
- [Definition schema](reference/agent-definition-schema.md)
- [Evidence and result references](reference/evidence.md): sharing files and results
- [Agent states](reference/agent-states.md) and [errors](reference/errors.md)
- [Coordination API](coordination-api.md): [Agent](reference/agent.md), [Staff and Manager](reference/staff.md), [Chief](reference/chief.md), [Peer](reference/peer.md)

## Develop Herdsman

- [Contributing](https://github.com/boadij/pi-herdsman/blob/main/CONTRIBUTING.md)
- [Product philosophy](https://github.com/boadij/pi-herdsman/blob/main/docs/development/product-philosophy.md)
- [Architecture decisions](https://github.com/boadij/pi-herdsman/blob/main/docs/adr/README.md)
- [Validation](https://github.com/boadij/pi-herdsman/blob/main/docs/development/validation.md) and [Smoke testing](https://github.com/boadij/pi-herdsman/blob/main/docs/development/smoke-testing.md)
