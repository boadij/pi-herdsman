# Documentation and knowledge architecture

[Architecture decisions](README.md)

## Effective decision

Keep GitHub-native Markdown. Design around complete reader tasks rather than
requiring separate concept, guide and reference pages for every feature.
Maintain one authoritative explanation of each public contract; contextual
summaries may appear where they make a workflow understandable or safe.

The root README demonstrates product value and first use. Practical guides own
workflows; references own precise public behavior; Coordination owns the
mental model. Principles express durable priorities, while AGENTS.md and skills
serve operational guidance. Runtime source and contracts remain authoritative.

Consolidate architectural rationale by subject instead of requiring readers
to reconstruct decisions from amendment chains. Preserve original decisions,
rejected alternatives and provenance at their existing paths or through
reviewed immutable Git references. Update effective records when an
architectural choice changes; do not write new ADRs for ordinary implementation
details.

Ship public documentation, skills and required assets with the package;
maintainer guidance and ADR history belong in the repository. Preserve
actionable migration in release history.

**Why:** Progressive disclosure and single ownership from ADR 0011 remain
essential. A task-oriented reading path and consolidated decisions reduce
context switching, duplicated explanations and historical reconstruction.
A dedicated documentation framework, redirect system or parallel audience
trees adds maintenance without demonstrated need.

## Original decision

[ADR 0011](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0011-use-progressive-disclosure-and-single-owner-documentation.md)
established progressive disclosure and canonical ownership. This record
retains those principles while replacing the fragmented active decision and
documentation navigation structure.
