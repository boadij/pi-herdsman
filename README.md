# Pi Herdsman 🐏

![Pi Herdsman: asynchronous Pi subagents and agent fleet orchestration](docs/assets/banner.webp)

[![npm](https://img.shields.io/npm/v/pi-herdsman)](https://www.npmjs.com/package/pi-herdsman)
[![Validate](https://github.com/boadij/pi-herdsman/actions/workflows/validate.yml/badge.svg?branch=main)](https://github.com/boadij/pi-herdsman/actions/workflows/validate.yml)
[![Platforms](https://img.shields.io/badge/platforms-Linux%20%7C%20macOS%20%7C%20Windows-blue)](https://github.com/boadij/pi-herdsman/actions/workflows/validate.yml)
[![License](https://img.shields.io/npm/l/pi-herdsman)](LICENSE)

**One conversation. Many Agents.**

Delegate work to background coding Agents while you keep working. When a project
grows, coordinate independent Leads across Git worktrees. [Pi](https://github.com/earendil-works/pi)
handles the model conversation, [Herdr](https://github.com/herdrdev/herdr) handles
terminal sessions, and Herdsman coordinates the work.

[![Live demo: Manager, Lead and Agent orchestration](https://github.com/user-attachments/assets/e1355ace-aaba-418e-a1d0-1246f1840fc6)](https://github.com/user-attachments/assets/d6ee6687-a96d-493e-ae75-429f586be393)

_Live demonstration of a Manager → Lead → Agent workflow._

## Get started

**Linux/macOS** (Node.js 22.19+ and npm):

```sh
curl -fsSL https://raw.githubusercontent.com/boadij/pi-herdsman/main/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/boadij/pi-herdsman/main/install.ps1 | iex
```

**Already using Pi and Herdr?**

```sh
pi install npm:pi-herdsman
herdr integration install pi
```

Start `herdr` in your project directory, then run `pi` in its pane. Use
`/login` if Pi needs model authentication. Try:

```text
Use scout to identify this repository's main entry points.
Explain how the application starts.
```

Keep working while the Agent investigates. Its result returns to your Pi
conversation. Use `/herdsman` to discover controls.

[Installation and first use](docs/getting-started.md) ·
[Docker deployment](docs/guides/container-deployment.md)

## Work at your own scale

### Delegate without waiting

```text
Have scout trace the parser and researcher check the upstream API.
Run them in parallel if their work is independent.
```

A normal Pi session (a Lead) can work directly, delegate bounded tasks, or
coordinate permitted nested Agents. [Work with Agents](docs/guides/working-with-agents.md).

### Coordinate a project

```text
Implement the API on feat/api-change.
Update the documentation on feat/docs.
Run both independently where possible.
```

Use `/manager` in an eligible Lead to coordinate independent work across Git
worktrees, with a Lead responsible for each assignment.

```text
You ↔ Manager
      ├─ Lead → Agents
      └─ Lead → Agents
```

[Coordinate project work](docs/guides/project-orchestration.md).

### Supervise multiple projects

An optional Chief supervises Managers and eligible ordinary Leads in the current
Herdr runtime. [Chief supervision](docs/guides/chief-supervision.md).

## Define the boundaries, not the workflow

No prescribed agent pipeline or mandatory handoff sequence. Choose models,
tools, skills, extensions and specialized Agents. Let them determine how to
approach the work while Herdsman enforces ownership, delegation and supervision
boundaries.

[Customize Agents](docs/guides/agent-definitions.md) ·
[Customize Coordinators](docs/guides/customizing-coordinators.md) ·
[Understand coordination](docs/concepts/coordination.md)

## Explore

| I want to…                   | Read                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------- |
| Find a command or setting    | [Commands](docs/reference/commands.md) · [Configuration](docs/reference/configuration.md) |
| Share evidence and results   | [Evidence](docs/reference/evidence.md)                                                    |
| Connect sessions or machines | [Peer communication](docs/reference/peer.md)                                              |
| Integrate with Herdsman      | [Coordination API](docs/coordination-api.md)                                              |
| Diagnose a problem           | [Recovery](docs/guides/recovery.md)                                                       |

[Complete documentation](docs/README.md)

Pi Herdsman is pre-1.0; releases may introduce breaking changes.
See the [changelog](CHANGELOG.md) for migration guidance and
[open issues](https://github.com/boadij/pi-herdsman/issues) for the roadmap.

[Discussions](https://github.com/boadij/pi-herdsman/discussions) ·
[Contributing](https://github.com/boadij/pi-herdsman/blob/main/CONTRIBUTING.md) ·
[Community contributors](https://github.com/boadij/pi-herdsman/blob/main/CONTRIBUTORS.md) ·
[Apache 2.0](LICENSE)
