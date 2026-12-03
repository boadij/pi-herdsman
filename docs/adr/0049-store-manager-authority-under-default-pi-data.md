# Store account-wide Manager authority under default Pi data

## Status

Accepted. Supersedes the account store placement in
[ADR 0044](0044-recover-managers-by-exact-pi-session.md), and complements
the profile-scoped storage decision in
[ADR 0007](0007-store-durable-state-under-pi-agent-data.md).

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
to the old location, so mixed-version operation is unsupported. See
[the recovery procedure](../guides/recovery.md#offline-manager-authority-transition).
