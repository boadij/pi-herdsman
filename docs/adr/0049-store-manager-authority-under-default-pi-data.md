# Store account-wide Manager authority under default Pi data

## Status

Accepted. Supersedes the account store placement in
[ADR 0044](0044-recover-managers-by-exact-pi-session.md), and complements
the profile-scoped storage decision in
[ADR 0007](0007-store-durable-state-under-pi-agent-data.md). The old-store
refusal and transition gate are superseded by the clarification below.

## Context

The separate account store preserved Manager exclusivity across local Pi
profiles and Herdr sockets, but rejected an otherwise safe owned directory
with mode `0755` ([#1229](https://github.com/boadij/pi-herdsman/issues/1229)).
Some launch inventory reads also bypassed the store's path validation.

## Decision

Keep the repository-keyed authority records, locks, and unsettled launch
reservations under `<canonical OS account home>/.pi/agent/pi-herdsman/account/`,
in the `manager-authority-v1/managers` subdirectory. This path does not depend
on the active profile, shell home, or Herdr socket. Recovery references and
session history stay profile-local, as do other profile data and settings.

Use one validated path for authority reads, acquisition, and launch inventory.
Reject redirects, non-directories, and inspection failures. On POSIX, require
account ownership and no group or other write bits rather than requiring
private modes on existing directories. Create new store components privately;
read-only access does not create or repair the store. POSIX checks do not
constitute Windows ACL validation.

## Trade-offs and consequences

Using the active profile's data directory would split authority and permit
competing Managers. Retaining the separate top-level store would retain an
extra persistence root. The default namespace consolidates placement without
giving the default profile cross-profile supervision or recovery authority.
Resetting default Pi data now affects Manager authority for custom profiles.

Old builds cannot cooperate with the new locks. Reject access if the old
store exists or its absence cannot be verified; do not copy, merge, or delete
state automatically. The supported transition requires account-wide
quiescence and an explicitly authorized offline transfer, preserving retained
launch evidence. The guard cannot prevent a later old process from writing
to the old location, so mixed-version operation is unsupported.

## Subsequent clarification (2026-12-03): forward-only authority

[#1255](https://github.com/boadij/pi-herdsman/issues/1255) removes the old-store
refusal and historical authority detection, following
[Forward-only runtime, agent-assisted migration](../development/product-philosophy.md#forward-only-runtime-agent-assisted-migration).
Only `<canonical OS account home>/.pi/agent/pi-herdsman/account/manager-authority-v1/managers/`
is live Manager authority. Normal runtime neither checks nor modifies historical
stores. Current path integrity, record validation, locking and unresolved launch
protections are unchanged. Mixed-version operation remains unsupported. Use the
[upgrade skill](../../skills/herdsman-upgrade/SKILL.md) and release history for
user-requested migration.

## Subsequent clarification (2026-12-08): validated Pi root aliases

[#1312](https://github.com/boadij/pi-herdsman/issues/1312) narrows the redirect
prohibition on POSIX: only the account home's `.pi` entry may be an owned
symlink, and its target must be a real directory strictly inside the canonical
account home. Validate each literal target component before confirming native
resolution; reject `..` components and additional links. Target directories
must meet the existing ownership and write-permission checks. The authority
suffix remains redirect-free, and Windows still rejects symlinks and junctions.

The logical store is unchanged. Operations bind to its validated physical path
and reject an observed relocation rather than switching stores mid-operation.
This does not detect arbitrary same-path replacement or historical locations.
Relocation is offline only: verify account-wide quiescence and preserve retained
launch evidence. No additional store, fallback, or automatic migration is added.
