# Core App smoke: one same-account Lead and Agent

`npm run smoke -- core-app --simulated` still refuses before setup. It does not start App/Core or load the prototype. The separate `core` scenario is native Herdr smoke, not App/Core coverage.

## Stage offline

From the dedicated implementation worktree, use the installed dependencies and a verified local `REV` for the scratch checkout. Use an ordinary non-root account. These commands do not connect to App/Core or launch Pi. Use the already-installed Rust and cached `libc` described in [the Lead launcher build instructions](core-app-lead.md). Use the portable distribution build for this isolated probe, then build its observer.

```sh
set -eu
umask 077
BUILD=$(pwd -P)
REV=$(git rev-parse --verify HEAD^{commit})
npm run prepack
RUST_BIN="$HOME/.rustup/toolchains/1.96.1-aarch64-apple-darwin/bin"
CARGO="$RUST_BIN/cargo" RUSTC="$RUST_BIN/rustc" sh scripts/build-core-a3-observer.sh
LANE=$(mktemp -d "$(cd "${TMPDIR:-/tmp}" && pwd -P)/herdsman-core-smoke.XXXXXXXX")
mkdir -m 700 "$LANE/profile" "$LANE/profile/agents" "$LANE/sessions" "$LANE/tmp" "$LANE/home"
git clone --no-local --no-hardlinks --no-checkout "$BUILD" "$LANE/checkout"
git -C "$LANE/checkout" -c core.hooksPath=/dev/null checkout --detach "$REV"
Faux="$BUILD/scripts/smoke-faux.mjs"
node --input-type=module - "$LANE/profile" "$Faux" <<'JS'
import { writeFileSync } from "node:fs";
const [profile, provider] = process.argv.slice(2);
writeFileSync(`${profile}/agents/smoke-core-app-agent.md`, [
  "---", "name: smoke-core-app-agent", "description: Deterministic Core App smoke leaf",
  "model: smoke-faux/core-app-agent", "tools: []", "agents: []", "noExtensions: true",
  `extensions: [${JSON.stringify(`+${provider}`)}]`, "---", "",
  "Return the requested smoke marker without calling tools.", "",
].join("\n"), { flag: "wx", mode: 0o600 });
JS
```

Use a trusted local revision with no active Git filters. The independent checkout avoids shared Git-common-dir definitions; verify it has no Herdsman definition or config overrides before staging a run. Keep the provider at its worktree path for installed dependency resolution. Do not copy production config, credentials, or sessions. The lane must remain exclusively owned by this run; do not launch any other Pi or Coordinator against these paths. Fresh exact activation locks are held under scratch `TMPDIR`; they do not interlock with plain Pi or another runtime using a different lock namespace. Core startup rejects Coordinator intent and performs no Coordinator admission or Manager authority read/write.

## Prepare the one Lead request (offline; no submission)

Set `PI` to the canonical executable of the pinned Pi build, `CORE_SOCKET` to the exact canonical socket path supplied for the running App instance, and `CORE_ID` to its pinned instance ID. Do not discover them by looking through existing App terminals or Pi sessions. The actual socket may be outside the lane: it must be a same-UID socket in a canonical endpoint directory not writable by other users, with no proxy, symlink, or fallback. The adapter owner must supply the guarded helper invocation and instance token; a path and ID alone do not authorize mutation.

```sh
: "${PI:?canonical Pi executable required}"
: "${CORE_SOCKET:?exact canonical App socket required}"
: "${CORE_ID:?pinned Core instance ID required}"
node --input-type=module - "$LANE" "$BUILD" "$PI" "$CORE_SOCKET" "$CORE_ID" <<'JS'
import { writeFileSync } from "node:fs";
const [lane, build, pi, socket, id] = process.argv.slice(2);
const suffix = lane.split(".").at(-1).toLowerCase();
const leadLabel = `m1-lead-${suffix}`;
if (!/^[a-z0-9][a-z0-9_.-]{0,31}$/.test(leadLabel)) throw new Error("Invalid Core terminal name");
writeFileSync(`${lane}/lead-request.json`, JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "terminal.run",
  params: {
    argv: [`${build}/dist/core-a3-observer-macos`, "clean-pi-lead",
      pi, "--agent-dir", `${lane}/profile`, "--session-dir", `${lane}/sessions`,
      "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
      "--extension", `${build}/dist/index.js`, "--extension", `${build}/scripts/smoke-faux.mjs`,
      "--model", "smoke-faux/core-app-lead", "--no-tools", "--tools", "+delegate_agent"],
    cwd: `${lane}/checkout`, name: leadLabel,
    no_parent: true, no_notify: true, keep: true, rm: false, wait: false,
    labels: { "herdr.space": `m1-${suffix}`, "herdr.tab": leadLabel },
    env: {
      PI_OFFLINE: "1",
      HOME: `${lane}/home`, TMPDIR: `${lane}/tmp`,
      PI_CODING_AGENT_DIR: `${lane}/profile`, PI_CODING_AGENT_SESSION_DIR: `${lane}/sessions`,
      PI_HERDSMAN_CORE_A3: "1", PI_HERDSMAN_CORE_A3_ID: id,
      PI_HERDSMAN_CORE_A3_SOCKET: socket, PI_HERDSMAN_CORE_A3_PI: pi,
    },
  },
}, null, 2) + "\n", { flag: "wx", mode: 0o600 });
JS
```

This file is the request content, **not** a command to send over an unguarded socket. Submit only through the helper that owns the connection from connect through handshake, matching the pinned instance token, to the single mutation. No reconnect, retry, or `on` target. Core must supply `HC_TERMINAL_ID` and `HC_TERMINAL_SOCKET` (the latter must match the pinned path). Core merges overrides into its environment. On macOS, the trusted helper forwards only the explicit runtime contract and then replaces itself with the pinned Pi executable using the same PID. Its Lead mode excludes assignment variables. The Core terminal record must contain the exact helper invocation, and the OS process must contain the exact Pi argv after exec. The guarded handshake attests Core identity, not its effective environment. Optional App display labels hint at the Lead’s space when available; the App controls layout, not execution ownership. Do not point Pi at an existing session or use `--continue`/`--resume`.

## Guarded dispatch diagnostics

Preserve only a bounded classification if the already-verified relay returns a failed launch reply. In the operator relay's exchange, pass the bounded response line and expected request ID to this decoder. If it returns a failure, retain only that failure object in the private lane and stop: an RPC error, invalid reply, or lost response after dispatch does not authorize another launch. Never save or print the raw response, message, hint, or arbitrary server fields.

```python
import json


def decode_reply(line, expected_id):
    invalid = (None, {"class": "invalid_reply"})
    try:
        reply = json.loads(line)
    except (ValueError, RecursionError):
        return invalid
    if (not isinstance(reply, dict) or reply.get("jsonrpc") != "2.0"
            or type(reply.get("id")) is not int or reply["id"] != expected_id):
        return invalid
    if "error" not in reply:
        return (reply["result"], None) if "result" in reply else invalid
    error = reply["error"]
    if "result" in reply or not isinstance(error, dict):
        return invalid
    code = error.get("code")
    if type(code) is not int or not (-32099 <= code <= -32000 or code in (
        -32700, -32600, -32601, -32602, -32603,
    )):
        return invalid
    data = error.get("data")
    kind = data.get("kind") if isinstance(data, dict) else None
    if kind not in ("invalid_params", "unavailable", "spawn_failed", "config", "internal"):
        kind = "other"
    return None, {"class": "rpc_error", "code": code, "kind": kind}
```

## Approval requested (do not execute yet)

Approve **one attempt** on the existing same-account App and its explicitly named endpoint. Before requesting execution, attach the concrete helper invocation/token binding for `lead-request.json`, plus the exact endpoint, pinned Pi path and reviewed bundle/observer/provider. The helper must be wired on the Lead and Agent creation paths. Until that is available, the request file is offline staging only. App presentation, actual direct-Pi execution and `keep` behavior are observations for this test, not claims to verify by an extra live probe.

1. Start only the uniquely labeled Lead using `lead-request.json`. Within **30 seconds** verify the exact returned terminal generation, direct Pi process, newly allocated scratch session path/ID and the verified Core Lead startup notice. If any check fails, stop observing; do not submit a task.
2. Before entering the prompt, confirm the observer is ready in the verified scratch Lead’s App space. In that exact Lead only, enter `CORE_APP_SMOKE delegate` once. The existing delegation path creates one scratch-labeled leaf in the same checkout, with a freshly reserved exact Pi session and the scratch mailbox. The faux leaf waits 15 seconds before returning its result so the observer can see the live Agent; App closes its pane on exit even when Core retains the record. Observe only the two exact terminal generations and scratch files; never list, reuse, or deliver to existing terminals/sessions. Allow **90 seconds** from the prompt for assignment, result and natural Agent settlement.
3. Verify both visible in the App, exact reservation/receipt and publisher/acknowledger identities, one request and the task in the child transcript. Match request/run IDs to the durable result and owner-scoped mapping and handoff in the Lead transcript. Confirm zero exit/no signal for that original Agent generation, original process gone, and owner settlement. A marker or disappearance alone is not success.
4. On completion, refusal, timeout, ambiguity, or unexpected scope, stop. Those time bounds stop observation, not processes. The Agent must exit naturally; leave the Lead and retained scratch terminal records untouched. Preserve scratch evidence. No retries, cleanup, forced termination, restart, Coordinator/Manager action, network model or negative live test in this approval.

Expected App effects are at most two labeled scratch terminals, associated layout or focus changes, and possibly a retained finished Agent record (`keep` may differ from the request). No mutation of existing terminal/session state is authorized. If presentation is missing or retention prevents independent confirmation of clean exit, report that observation without modifying an existing terminal or relaxing settlement checks.
