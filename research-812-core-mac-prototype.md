# Research 812: Mac Core prototype handoff

**Status: private local research proposal; not production support or publication authorization.** This is a fresh commit directly on public base 8309ec1a0a2c3ea5c5a2fed92ec79cf904803bca. The earlier local proposal with a raw-NUL source byte is not an ancestor. There is no behavior change beyond that byte's JavaScript spelling to the equivalent textual escape; Oxfmt applied repository formatting to the changed files. No Mac adapter, Manager/Coordinator integration, authority state, or runtime artifacts are added.

## Provenance and verified scope

- Frozen G2 positive candidate: a38cf943986616b9f5ebf0173ec993b2da604d98; its private bundle SHA-256 is 071fa0408766a8fbdac0b3b0cf51b34f596d86e47ab354af6dd97f7932d3d124. The separately preserved synthetic-negative fixture is e70d77730b9e48e99231c42253c48e5c3f70f7a0; it is test evidence, not source in this tree.
- A4 was the exact preserved patch on the G2 positive source (SHA-256 ad2f211f660b4201d39002bfd114e6f4ffb91fade9e8dfb076cd00e41e9a712b), changing only extension/agent-controller.ts, extension/core-a3.ts, and extension/managed-agent-runtime.ts. Its environment split used a raw U+0000 inside a JS string literal. This proposal changes only that literal spelling to the source escape \0. Offline Node evaluation confirmed both source spellings yield the same one-character NUL string. No runtime was rerun for this representation-only change.
- G2's Linux Pi 1.7.0/Core 0.1.23 positive run proved one managed assignment, durable result/owner handoff, session-switch refusal, and exact settlement. Its synthetic negative altered only an owner-side launch-generation receipt and proved rejection before request/task/turn/model delivery. Focused tests (69) and typecheck passed on G2.
- A4's isolated Linux Pi 1.7.0/Core 0.1.23 run proved Lead → managed Agent → managed leaf with exact owner/session/Core terminal-process/run/request binding on both edges, direct-owner-only durable results, role-specific definition refusal before terminal/mailbox creation, and child-first settlement. 99 focused tests and typecheck passed. This does not prove stop authority, Coordinator supervision, recovery, Manager-to-Lead, or cross-runtime authority.
- Before final formatting, current local revalidation after the escape normalization passed the same 99 focused tests, typecheck, warning-free lint, and build. Full npm run check exited 1 with 14 test failures (13 file-level import failures and one subtest); all report that the new core-a3.ts named readlinkSync import is absent from test-only node:fs mock exports. No unrelated source fix is included; resolve this compatibility with existing module mocks before integration. Oxfmt then formatted all changed files; format:check and git diff --check passed. No tests were rerun after formatting, and no live Core/Herdr smoke was run.

## Experimental behavior and limits

Core A3 is explicitly Linux-gated. It uses /proc for PID owner, command line, executable, cwd, and process birth/start-time identity; the Core A3 path refuses other platforms. There is no macOS process-instance implementation here. A Mac port must use and validate a native process-instance API with equivalent fail-closed checks; PID alone, a session header, a terminal address, or a stale startup snapshot is insufficient.

The verified experimental path is opt-in ordinary Lead → managed Agent, reusing native reservation, owner/run startup, mailbox, result, and settlement machinery. A managed depth-1 Agent may delegate only to an allowed leaf. Missing/mismatched binding is refused before mailbox delivery; managed session switching is refused. Manager activation, assigned Lead presence/admission, Coordinator stop/recovery/supervision, and cross-runtime exclusion are not implemented or verified. Mac currently is a refused path.

## Current baseline, ADR 0049, and simplification boundary

The candidate was frozen on public 8309ec1a0a2c3ea5c5a2fed92ec79cf904803bca and tested with Pi 1.7.0/Core 0.1.23. Public 83ac7a89379a3ef9e7b76a2fb090b9f39b0d2a40 pins Pi 1.8.0; public main later advanced to ee7c2e85b619189ffa61e87b8b056f16249b4df1. No evidence here validates that Pi delta or Mac execution. The branch intentionally excludes later Coordinator work.

ADR 0049 stores repository-keyed Manager authority, leases, and unsettled launch reservations under the canonical OS account's default Pi data authority namespace; recovery/session history stays profile-local. Its forward-only clarification means current code does not treat historical stores as authority, mixed-version operation is unsupported, and temporary HOME/profile changes do not isolate the OS-account-resolved authority store. POSIX path checks are not Windows ACL validation. This proposal carries no authority files or state and does not change the ADR's behavior.

Reuse, do not duplicate, the native session reservation and startup binding (extension/coordinator-session.ts, extension/coordinator-startup.ts), shared delegation/result/settlement paths (extension/agent-controller.ts, extension/managed-agent-runtime.ts, extension/mailbox.ts), and admission/activation claims (extension/lock.ts). For later Manager work, inspect extension/lead-runtime.ts, extension/lead/project.ts, extension/manager-git.ts, and extension/supervision.ts with ADR 0049. Do not add a second authority store, mailbox protocol, or provider-specific orchestration layer. The Linux process-birth check is the platform-specific boundary to replace; retain the shared identity and ownership policy.

## Copyable local review and offline validation

From the clone containing this local commit, create another detached checkout with:

git worktree add --detach ../812-core-mac-prototype <commit-sha>

To transfer the unpushed local commit from another clone first, use:

git fetch /path/to/source-clone <commit-sha>
git worktree add --detach /path/to/812-core-mac-prototype <commit-sha>

In that checkout, with the pinned lockfile and Node version supported by package.json:

npm ci
npm test -- extension/core-a3.test.ts extension/mailbox.test.ts extension/lock.test.ts extension/max-agent-depth.test.ts
npm run typecheck
npm run lint -- --deny-warnings
npm run check
npm run build

Use the repository pre-commit order if making any further changes: complete focused tests and checks first, then npm run format, followed only by npm run format:check and git diff --check. The current main OS account is for offline dependency/build/test checks only; do not run Core/Herdr runtime smoke or mutate live session, mailbox, or authority state here. Any runtime execution needs separately verified genuine isolation. In particular Manager work requires a disposable isolated OS account/VM with shared test authority/session/mailbox/worktree namespaces; a temporary HOME or Pi profile is insufficient.

## Post-port smoke entry points — not runnable as Mac/Core coverage before a port

Only after Mac process binding and the smoke harness actually target Core, the intended staged entry points are:

- Flexible ordinary Lead → managed Agent (then nested leaf): npm run smoke -- core --simulated
- Manager/assigned Lead supervision, after the Lead→Agent stage passes: npm run smoke -- chief-manager --simulated
- Manager recovery only after that lifecycle is separately implemented and isolated: npm run smoke -- manager-recovery (live-only; no --simulated)

These existing smoke names currently exercise the repository's configured Herdr integration, not this Linux-gated Core candidate. Do not run them before the Mac/Core port or describe them as validating Core until the harness is explicitly adapted. No Manager or authority-state execution is authorized by this proposal.
