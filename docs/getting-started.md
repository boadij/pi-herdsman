# Getting started

[Documentation index](README.md) · [Coordination API](coordination-api.md)

## Install

**Linux/macOS:** Requires Node.js 22.19+ and npm.

```sh
curl -fsSL https://raw.githubusercontent.com/boadij/pi-herdsman/main/install.sh | sh
```

**Windows:** Run in PowerShell.

```powershell
irm https://raw.githubusercontent.com/boadij/pi-herdsman/main/install.ps1 | iex
```

**Docker Compose:** For a prebuilt SSH-accessible environment instead of a
native installation, follow [Container deployment](guides/container-deployment.md).

**Already have Pi and Herdr?**

```sh
pi install npm:pi-herdsman
herdr integration install pi
```

The Herdr Pi integration is installed separately for each Pi agent directory.
If you select a custom Pi agent directory (including with Pi's `--agent-dir`),
install the integration with `PI_CODING_AGENT_DIR` set to that same directory.
See [Pi agent directory](reference/configuration.md#pi-agent-directory).

The native bootstraps install missing components and preserve compatible newer
versions. When `pi-web-access` is not already installed, they ask
`Install pi-web-access? [y/N]`; pressing Enter skips it. Existing installations
are preserved. For automation, set `PI_HERDSMAN_WEB_ACCESS=install` to install
it without prompting or `PI_HERDSMAN_WEB_ACCESS=skip` to skip. Without an
available interactive terminal, it is skipped. If installation fails, follow
the reported recovery instructions.

The Docker distribution includes web access in fresh Pi environments; existing
Docker homes retain their current package state. See
[Container deployment](guides/container-deployment.md#web-access) for package
management and security details. For manual installation, see
[Pi's Quickstart](https://pi.dev/docs/latest/quickstart) and
[Herdr's installation guide](https://herdr.dev/docs/install/).

## Start Pi in Herdr

For a native installation, start Herdr in your project directory, then Pi
in its pane:

```sh
herdr
pi
```

With Docker, [connect to the container](guides/container-deployment.md#quick-start)
and run `pi` in the Herdr pane instead.

Pi remains your normal coding assistant. Work directly or delegate when a separate
Agent is useful; no Manager or custom definition is required.

## Delegate your first task

If Pi needs model authentication, use `/login` and select a provider. Then ask
Pi to use the bundled `scout` Agent for a read-only reconnaissance task:

```text
Use scout to identify this repository's main entry points.
Explain how the application starts.
```

Delegation starts after Herdsman accepts the task. The Agent works
asynchronously, and its result returns to the exact Pi session that delegated
it. You can continue working while it runs.

## Explore Herdsman with the guide

Ask the optional Pi skill to explain a feature, help choose a workflow, or
show how to use it, without executing the suggested actions:

```text
/skill:herdsman-guide How should I organize implementation and reviews?
```

## Manage work with `/herdsman`

Use `/herdsman` to discover controls for your work. For command details, see
[Commands](reference/commands.md).


## Companion extensions

[pi-file](https://github.com/boadij/pi-file) turns pasted requirements and logs
into shareable Markdown and Pi context. [pi-bots](https://github.com/boadij/pi-bots)
makes Pi sessions addressable from GitHub issues, pull requests and discussions.
Both are preinstalled in fresh Pi Herdsman Docker environments and can also be
installed independently in compatible Pi environments.

## Next steps

- [Work with Agents](guides/working-with-agents.md): choose execution modes, delegate and review results.
- [Configure Herdsman](reference/configuration.md): open Settings through `/herdsman`.
- [Recover from errors](guides/recovery.md): diagnose startup, configuration or execution problems.
- [Coordinate independent branches](guides/project-orchestration.md) when a single Lead is not enough.
