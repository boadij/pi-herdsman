# Experimental Herdr Core

On macOS with Pi 1.8.0, Core 0.1.23 and Herdr App 0.1.20, open a shell in the
App and run this from the trusted Herdsman development checkout:

```sh
npm run build
pi -ne -e .
```

The development build requires Rust and pins an immutable bundle and native
helper. Keep that generation while the Lead or its Agents may still use it.
Ordinary admission uses the current Pi profile and requires a fresh, persistent
Pi session. Flexible and Orchestrator use the same profiles, default setting,
and `/lead`, `/lead-flexible`, and `/lead-orchestrate` commands as legacy Herdr.
Switching mode changes the Lead's instructions and tool policy, not its role
or session identity. The shared menus use Pi's selection keybindings.
Portable packaging and legacy Herdr do not require Rust.

Core uses native App layout. The verified Core/App pair has no supported API to
place an existing verified terminal in an exact destination; tab, subtree and
split placement are unavailable under Core. Refusal leaves placement settings
unchanged and does not dispatch an Agent. Legacy placement is unchanged.

The Herdsman menu exposes Agent definitions, the two ordinary Lead profiles,
and applicable session, interface, and delegation settings. Agent model and
thinking overrides use the shared allowlist and are rechecked before dispatch.
Core only launches Agents in the Lead's directory; cross-directory delegation
is unavailable. The ordinary Lead can use Pi skills and the shared skill loader.

The widget and `list_agents` show observed Agent status without focusing
terminals. `read_agent_transcript` reads bounded Pi transcript evidence for
an exact, live, directly owned Agent; it does not capture terminal output.
`/herdsman-stats` counts recorded usage from this Lead and from child sessions
whose ownership and persisted Pi identity agree. It is not a process-wide or
provider billing total; unavailable owned session records make coverage incomplete.

Core tracks herd runs locally and verifies natural exit before result delivery.
Core does not expose Manager, Chief, assigned Leads, peer coordination, live
Agent controls, recovery, forced termination, or destructive terminal cleanup.
Settlement evidence is retained.
Core execution does not require the App, but keep the owning Pi session active
until its Agents settle. Exiting that session can leave Agents unresolved:
reopening it does not restore Core execution bindings.

Managed Core Agents load explicitly configured extensions but disable ambient
extension discovery and MCP. External managed bootstrap participants are not
supported. The native launcher passes only an allowlist of environment variables
needed for Pi, Core and Herdsman, plus basic shell context; arbitrary inherited
variables, including provider credentials supplied through the environment, are
not forwarded.

Normal-profile delegation was exercised; Scout inspector and Generalist CPA
extension registration were not verified. Do not infer registration from a
managed startup record or from the absence of a filtered tool.

See the [isolated simulated smoke](../../scripts/core-app-smoke.md) for
launch-through-settlement verification without real-model inference. The
isolated Core smoke refuses real-model mode before launch: it cannot safely
reuse normal-profile authentication without risking changes to it.
