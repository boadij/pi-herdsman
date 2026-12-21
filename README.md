# Pi Herdsman 🐏

![Pi Herdsman banner](docs/assets/banner.webp)

[![npm](https://img.shields.io/npm/v/pi-herdsman)](https://www.npmjs.com/package/pi-herdsman)
[![Validate](https://github.com/boadij/pi-herdsman/actions/workflows/validate.yml/badge.svg?branch=main)](https://github.com/boadij/pi-herdsman/actions/workflows/validate.yml)
[![Platforms](https://img.shields.io/badge/platforms-Linux%20%7C%20macOS%20%7C%20Windows-blue)](https://github.com/boadij/pi-herdsman/actions/workflows/validate.yml)
[![License](https://img.shields.io/npm/l/pi-herdsman)](LICENSE)

**Delegate. Orchestrate. Scale.**

Asynchronous subagents and agent fleet orchestration for the
[Pi coding agent](https://github.com/earendil-works/pi).

Delegate tasks to background Agents while you keep working. Run specialized
agent teams in parallel, coordinate agent swarms across Git worktrees and
supervise multiple projects.

Start with one Agent. Scale when your work calls for it.

Pi handles model conversations, [Herdr](https://github.com/herdrdev/herdr)
provides the terminal and workspace infrastructure, and Herdsman coordinates the work.

Run your herd in **Herdr TUI** or explore experimental native support for
[Herdr Core](https://github.com/herdrdev/herdr-core) and
[Herdr App](https://github.com/herdrdev/herdr-app), locally or on remote machines.

[![Live demo: parallel coding agents and hierarchical agent fleet orchestration](https://github.com/user-attachments/assets/e1355ace-aaba-418e-a1d0-1246f1840fc6)](https://github.com/user-attachments/assets/d6ee6687-a96d-493e-ae75-429f586be393)

_Live demonstration of a Manager → Lead → Agent workflow in Herdr TUI._

## Quick start

Get started with Herdr TUI, the established and fully supported environment for
Pi Herdsman.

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

Scout works in the background and returns its findings to your conversation.
Keep working while it runs.

Use `/herdsman` to explore available controls.

[Installation and first use](docs/getting-started.md) ·
[Docker deployment](docs/guides/container-deployment.md)

## Choose your Herdr environment

**[Herdr TUI](https://github.com/herdrdev/herdr)**

The established terminal-based experience with the full Herdsman feature set.

**[Herdr Core](https://github.com/herdrdev/herdr-core) + [Herdr App](https://github.com/herdrdev/herdr-app) (experimental)**

Native orchestration with background Agents, parallel delegation, Git worktrees
and hierarchical supervision. Work locally or connect to remote machines through
Herdr App. Core also supports direct terminal attachment without the App.

> [!NOTE]
> Herdr Core and App support is experimental and actively evolving toward
> first-class support. Not all Herdr TUI features are available yet.

[Get started with Herdr Core](docs/guides/herdr-core.md) ·
[Remote container deployment](docs/guides/container-deployment.md)

## Work at your own scale

### Delegate to background Agents

```text
Have scout trace the parser and researcher check the upstream API.
Run them in parallel if their work is independent.
```

```text
You ↔ Lead
      ├─ Scout
      └─ Researcher
```

A normal Pi session (a Lead) can work directly or delegate bounded tasks to
parallel coding agents. Permitted nested subagents can take on further subtasks,
forming a herd.

[Work with Agents](docs/guides/working-with-agents.md)

### Orchestrate parallel development

```text
Implement the API on feat/api-change.
Update the documentation on feat/docs.
Run both independently where possible.
```

Scale from individual subagents to multi-agent project orchestration. Use
`/manager` in your project's primary workspace from an eligible Lead. Each
independent assignment has its own Lead and Git worktree. Leads can delegate
work to their own herds.

```text
You ↔ Manager
      ├─ feat/api-change
      │  └─ Lead → Agents
      └─ feat/docs
         └─ Lead → Agents
```

[Coordinate project work](docs/guides/project-orchestration.md)

### Supervise multiple projects

For larger agent fleets, an optional Chief supervises Managers and eligible
ordinary Leads within the same Herdr runtime.

[Chief supervision](docs/guides/chief-supervision.md)

## Define the boundaries, not the workflow

Build emergent agentic workflows. No prescribed agent pipelines. No mandatory
handoff sequences.

Choose your models, tools, skills, Pi extensions and specialized Agents. Let them
determine how to approach the work while Herdsman enforces ownership, delegation
and supervision boundaries.

Software gardening means continually improving your codebase and the environment
in which Agents work. Whether maintaining a software garden or building an
agentic software factory, workflows emerge from the task at hand, not from a
predefined orchestration graph.

[Customize Agents](docs/guides/agent-definitions.md) ·
[Customize Coordinators](docs/guides/customizing-coordinators.md) ·
[Understand coordination](docs/concepts/coordination.md)

## Documentation

| I want to…                   | Read                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------- |
| Find a command or setting    | [Commands](docs/reference/commands.md) · [Configuration](docs/reference/configuration.md) |
| Share evidence and results   | [Evidence](docs/reference/evidence.md)                                                    |
| Connect sessions or machines | [Peer communication](docs/reference/peer.md)                                              |
| Integrate with Herdsman      | [Coordination API](docs/coordination-api.md)                                              |
| Try Herdr Core and App       | [Experimental Herdr Core](docs/guides/herdr-core.md)                                      |
| Diagnose a problem           | [Recovery](docs/guides/recovery.md)                                                       |

[Complete documentation](docs/README.md)

Pi Herdsman is pre-1.0; releases may introduce breaking changes.
See the [changelog](CHANGELOG.md) for migration guidance and
[open issues](https://github.com/boadij/pi-herdsman/issues) for the roadmap.

[Discussions](https://github.com/boadij/pi-herdsman/discussions) ·
[Contributing](https://github.com/boadij/pi-herdsman/blob/main/CONTRIBUTING.md) ·
[Community contributors](https://github.com/boadij/pi-herdsman/blob/main/CONTRIBUTORS.md) ·
[Apache 2.0](LICENSE)
