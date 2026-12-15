# Native orchestration boundaries and interfaces

[Architecture decisions](README.md)

## Effective decision

Herdsman owns coordination: managed execution, delegation, ownership, assignment
delivery, continuation and supervision. Pi owns model conversations and its
native tool and context contracts; Herdr owns terminal and workspace lifecycle.
Compose with their supported interfaces instead of maintaining parallel wrappers.
Validate required evidence strictly and fail closed on ambiguity.

Expose operation-specific, action-first model tools with only their accepted
inputs. Share dispatch and validation internally. Obsolete model-facing
interfaces do not require aliases by default.

Integrations participate through the smallest demonstrated generic primitive.
External state remains opaque where possible; its owner controls semantics,
validation, persistence and compatibility. Optional integration capabilities
must not change unrelated work.

Preserve reusable request prefixes where semantics permit. Prefer stable
instructions and append-only context over rewriting previously sent content.
Caching is an efficiency constraint, never a correctness mechanism.

**Why:** Native composition prevents competing authorities and compatibility
burdens. Narrow tools reduce invalid combinations and model decision cost.
Stable context avoids needless request processing without requiring cache hits.

**Rejected:** multiplexed action schemas, speculative compatibility wrappers,
provider-specific orchestration, and rewriting conversation history solely to
present mutable state.

## Original decisions

- [0006-use-operation-specific-semantic-tools](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0006-use-operation-specific-semantic-tools.md)
- [0008-prefer-native-pi-and-herdr-contracts](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0008-prefer-native-pi-and-herdr-contracts.md)
- [0009-preserve-prompt-cache-continuity](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0009-preserve-prompt-cache-continuity.md)
- [0014-use-integration-agnostic-orchestration-primitives](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0014-use-integration-agnostic-orchestration-primitives.md)

The original records preserve their full historical rationale and supersession
notes. Public documentation and runtime source describe current behavior.
