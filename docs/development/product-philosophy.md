# Product philosophy

[Documentation index](../README.md)

Herdsman is a thin orchestration layer. These principles guide product and
interface decisions; [architecture decisions](../adr/README.md) explain their
consequential applications.

## Own orchestration, not ecosystems

Own delegation, identity, ownership, supervision, delivery and lifecycle.
Leave provider, model, tool, memory, extension and service semantics with the
systems responsible for them. Transport external state opaquely when practical.

## Compose before implementing

Prefer native Pi, Herdr, Git and platform contracts. Generalize from concrete
use cases to the smallest useful primitive. Do not introduce speculative
abstractions, wrappers, integrations or compatibility paths. Optional
capabilities must not affect unrelated behavior.

## Define boundaries, not workflows

Specialize responsibility and compose execution capabilities. Agents and
Coordinators choose a strategy within verified authority and ownership.
A replaceable definition describes strategy and expected outcomes, not
operational semantics. Tool and extension policies are not a security sandbox;
enforce actual isolation at the responsible execution boundary.

## Make power progressive and native

Be useful before users understand Herdsman. Preserve familiar workflows and
defaults, then reveal advanced capabilities in context. Beginner and expert
paths should compose the same contracts, not parallel products.

## Keep execution independent

Resolve coordination at the lowest appropriate authority. Continue independent
work; defer only real prerequisites. Use normal event delivery for internal
coordination and legitimate monitoring for external dependencies. Separate
human approval from unrelated execution; intent is not authorization.

## Prefer current architecture

Favor intentional improvements over preserving obsolete interfaces. Preserve
data, customizations, exact identity, ownership and recoverability. Document
actionable migration in release history and use agent-assisted upgrades.
Support compatibility only when justified by a concrete requirement.

## Make correct behavior natural

Minimize unnecessary decisions, concepts, exposed identifiers and alternatives.
Derive known values and use structural constraints, schemas, tool availability,
strong defaults and validated state before relying on model instructions.
Fix ambiguity at its source. Use semantic references where reliable, without
inventing aliases or weakening exact identity or authorization. Prefer native
direct tool composition where safe; preserve required turn isolation.

## Keep one coherent contract

Design runtime behavior, prompts, tools, schemas, state, errors, tests, skills
and documentation together. One invariant has one meaning. Reinforce only
where local context or salience materially improves reliability, and remove
obsolete defensive guidance. Shared instructions should not assume particular
Agent definitions. Prefer positive steering except for true prohibitions.

Compose new model context deterministically: preserve provenance, precedence
and stable previously sent content; keep the current decision and constraints
salient. See [Native orchestration](../adr/native-orchestration.md) for prompt
cache and interface rationale.

## Keep the core small and correct

Prefer eliminating work over adding caches, infrastructure or more instructions.
Reduce latency, attention, inference, I/O and maintenance cost without trading
away correctness, security, identity or recovery. Never invent successful
execution or authority when evidence is missing. Keep only the complexity
needed for a coherent, hard-to-misuse system.

## Decision test

Does Herdsman own this problem? Is it demonstrated? Can native capabilities
already solve it? What is the smallest durable change that preserves real
authority and safety while making correct behavior the natural path?
