# Experimental Herdr Core

## Installed package in the Linux container

Follow the [interactive Core setup](container-deployment.md#try-experimental-herdr-core)
to start a Core terminal with the image's `hc attach` client and run Pi with the
installed Herdsman package. The image seeds the native observer for its Linux
architecture. No checkout, Rust toolchain or graphical App is needed for this
path. See [Core compatibility](container-maintenance.md#core-compatibility)
before updating an existing home.

## Development checkout on macOS

With Pi 1.10.0 and Core 0.1.23, open a shell in Herdr App and run this from
the trusted Herdsman development checkout:

```sh
npm run build
pi -ne -e .
```

The development build requires Rust and pins an immutable bundle and native
helper. Keep that generation while the Lead or its Agents may still use it.
Portable packaging and Herdr TUI do not require Rust. Use
`npm run build -- --portable` for a Herdr TUI development build without Rust.

## Working in Core

Ordinary admission uses the current Pi profile and starts a fresh,
persistent Pi session. Explicit restore is described below. Flexible and
Orchestrator use the same profiles, default setting,
and `/lead`, `/lead-flexible`, and `/lead-orchestrate` commands as Herdr TUI.
Switching mode changes the Lead's instructions and tool policy, not its role
or session identity. The shared menus use Pi's selection keybindings.

Core uses native layout. Core 0.1.23 with App 0.1.20 has no supported API to
place an existing verified terminal in an exact destination; tab, subtree and
split placement are unavailable under Core. Refusal leaves placement settings
unchanged and does not dispatch an Agent. Herdr TUI placement is unchanged.

From an admitted ordinary Lead, the Herdsman menu exposes Agent definitions,
read-only Coordinator profile inspection, Manager and Chief activation, and
applicable settings. Verified active Managers and Chiefs can inspect profiles
and leave their role from the menu. A Core Manager must leave Manager mode
before an eligible ordinary Lead can activate Chief. Manager and Chief settings include Git initialization confirmation;
Chief settings also include the projects directory. Coordinator owners can use
the shared Agent model and thinking override allowlist, which is rechecked
before dispatch. Nested Core Agents cannot override model or thinking or retain
new continuing requirements. Cross-directory Agent delegation is unavailable.
The ordinary Lead can use Pi skills and the shared skill loader.

The widget and `list_agents` show observed Agent status without focusing
terminals. `read_agent_transcript` reads bounded Pi transcript evidence for
an exact, live, directly owned Agent; it does not capture terminal output.
`/herdsman-stats` counts recorded usage from this Lead and from child sessions
whose ownership and persisted Pi identity agree. It is not a process-wide or
provider billing total; unavailable owned session records make coverage incomplete.

Core tracks herd runs locally and requires verified clean Agent exit before
result delivery. Managed launches set `keep: false` and retain terminal evidence;
ordinary user-created terminals keep their own settings.

| Observation on Core 0.1.23                                                                                                                                    | What it establishes                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A managed Agent kept the same terminal generation and Pi process after its owner quit, then saved its result and exited cleanly.                              | The Agent can finish independently. This does not deliver a result to the departed owner.                                                                                                                                                |
| Both a clean exit and a signal termination reported `exited`.                                                                                                 | The reason alone is not proof of success; check the exit code, signal, and native process generation. An exact abnormal exit with the original process absent and `keep: false` is loss, not settlement.                                 |
| A planned restart preserved running Pi processes but replaced the server generation. A stop/start restored a kept fixture at the same address as a new shell. | Neither the Core ID nor the terminal address proves execution identity. A missing terminal, RPC failure, or changed server pin leaves the old execution unverified. A kept terminal is not proof that automatic restoration is disabled. |

From a verified ordinary Core Lead in a repository's primary Git checkout,
use `/manager` to activate Manager mode and `/manager-leave` to leave it.
Core does not provide `/manager-refresh` or the Herdr TUI project overview.
The Manager's project tools are limited to:

- `delegate_work` for a fresh assignment. It creates a linked Git worktree
  and records the assignment before starting its Managed Lead. If startup
  cannot be verified, Core retains the worktree and startup evidence and
  blocks redispatch. A request for that same branch can confirm retained
  readiness under the original verified Manager authority. It does not
  launch a Lead or send the assignment again.
- `list_staff` for read-only assignment status. It reports an assigned Lead
  as active only when its native identity is verified; otherwise it reports
  unknown.

Assigned Leads delegate Agents in their own checkout; the widget shows their
assigned role and effective profile. Their normal response is delivered to the
Manager automatically, without file attachments. Direct Manager messaging
from an Assigned Lead is unavailable.

From a verified ordinary Core Lead, use `/chief` to activate Chief. Pass
`role: "manager"` and the exact canonical, trusted primary Git checkout path
as `checkout` to `start_coordinator`. Chief can list and message the verified
Managers launched this way in its Core runtime and Pi profile. Those Managers
can report back with `message_chief`. `/manager-leave` and `/chief-leave`
release their respective authority without stopping the remaining sessions or
removing the assignment or linked checkout.

Core does not expose Chief workspace placement, ordinary Lead startup from
Chief, other Coordinator recovery, peer coordination, Agent interruption, forced
termination, or destructive worktree or terminal cleanup. An unverified
Manager launch retains its reservation and blocks another Chief launch for
that repository. A start request for that checkout can return “already running”
if the original Chief authority verifies the claimed startup, live Manager,
and exact repository reservation. Pending, failed, and unverifiable attempts
stay reserved. This does not reopen a Pi session.

### Restore a stopped ordinary Lead

From an idle, admitted ordinary Core Lead with a saved session, use
the command below with the target's exact canonical session-file path:

```text
/lead-restore <absolute saved session path>
```

The target must be an unassigned ordinary Lead in the same Pi profile, trusted
checkout, and unchanged Core server generation. Its history must contain
ordinary Core execution evidence, and Core must still prove that exact prior
generation exited cleanly and is absent. Existing activation claims block
restore. Older histories without this evidence, assigned Leads, Managers,
Chiefs, and Agents are not eligible. Merely reopening a Pi session does not
restore execution bindings.

Before submission, command cancellation prevents launch. After submission,
Herdsman keeps launcher admission during a bounded readiness check, even if the
command is cancelled. Unconfirmed attempts stay reserved and are not
relaunched. If the replacement claimed readiness, the same still-running
launcher can issue the same command to verify and settle it without another
launch. A pending attempt that did not claim readiness before launcher
admission ended cannot be resumed by this command; inspect it rather than
reopening the session or deleting its reservation.

Restore can deliver verified results from directly owned Agents that exited
cleanly on that Core generation; saved result receipts suppress duplicates.
It can also rebind an exact, still-running directly owned Agent on that same
Core generation without reopening the Agent's session. When `list_agents` lists
`steer_agent` for that Agent, the restored Lead can send a cooperative correction.
A matching mailbox acknowledgement means Pi accepted the steering, not that
the new direction has completed. An unconfirmed steering request is not safe
to retry. Restore does not rebind lost or unverified Agents or enable
interruption, replies, or continuation. Keep the owner active until its Agents
settle when possible. Use the same Herdsman build for cooperating
processes sharing these locks. Mixed builds and Pi processes opened outside
Herdsman are not protected by this admission protocol.

Managed Core Agents load explicitly configured extensions but disable ambient
extension discovery and MCP. Owner questions and notifications and historical
Agent continuation are unavailable. Core rejects external managed bootstrap
participants before running their preparation callbacks. The native launcher passes only an allowlist of environment variables
needed for Pi, Core and Herdsman, plus basic shell context; arbitrary inherited
variables, including provider credentials supplied through the environment, are
not forwarded.

Normal-profile delegation was exercised; Scout inspector and Generalist CPA
extension registration were not verified. Do not infer registration from a
managed startup record or from the absence of a filtered tool.

See the [isolated simulated smoke](../../scripts/herdr-core-smoke.md) for
launch-through-settlement verification without real-model inference. The
isolated Core smoke refuses real-model mode before launch: it cannot safely
reuse normal-profile authentication without risking changes to it.
