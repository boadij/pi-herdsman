# Compose native Core execution behind the terminal boundary

## Decision

Select the terminal integration at Pi extension composition. Shared orchestration
owns assignment authorization, direct-owner routing, and lifecycle policy. The
terminal integration owns native launch, identity observation, and settlement
verification; Pi owns session persistence and invocation. Presentation consumes
lifecycle state and is not required for execution. This applies
[ADR 0014](0014-use-integration-agnostic-orchestration-primitives.md) to native Core.

For ordinary Core admission, verify the existing Pi process and session instead
of launching them through an App-specific bootstrap. Keep the native observer
beside the immutable development build: it verifies the connected peer on the
same connection used for dispatch, observes exact process identity, and starts
managed Pi with a clean environment. A portable build does not require the helper.

## Consequences

Core natural settlement and Herdr TUI verified cleanup remain distinct. An
unconfirmed Core dispatch retains evidence rather than retrying. Native App
layout is independent of launch; no frontend discovery or private layout API
is required to delegate.
