# Contributing

Contributions are welcome. Please keep changes focused and avoid unrelated refactors.

## Issues

Use the Bug Report, Improvement, or Investigation form when it fits; a blank
issue is also fine. Search existing issues and related pull requests first to
avoid duplicates.

Keep reports focused on an independently understandable problem or decision:

- **Bugs:** Expected versus observed behavior, impact, and available
  reproduction or source evidence.
- **Improvements:** Current limitation, motivation, and desired outcome,
  without prematurely prescribing an implementation.
- **Investigations:** The question, known facts and unknowns, and what
  evidence would enable a decision. No change may be the right outcome.

Include relevant versions, dates, commits, environment, related work, and
documentation when known. Distinguish user reports, independently reproduced
behavior, source-supported findings, and hypotheses. Do not invent evidence
or require logs, reproduction steps, or a proposed fix when unavailable.
Include acceptance criteria only when they clarify the intended outcome.
Conventional Commit formatting applies to commits and PR titles, not issues.

## AI-assisted issue creation

Agents creating or substantially revising issues for users should evaluate
the proposal, not merely reformat it. Inspect existing issues and PRs,
current behavior, relevant code and documentation, product boundaries, and
active ADRs to the extent needed to support the claims being made.

Explain material mistakes, duplicates, unsupported assumptions, and conflicts
with existing capabilities or decisions. Offer an evidence-supported,
appropriately scoped alternative. Correct minor inaccuracies without
unnecessary questions, but seek the user's decision before materially
changing the requested scope or outcome. An active ADR is relevant context,
not a ban on explicitly proposing a different architectural decision.

Create an issue when it faithfully represents the user's intent and known
evidence. Otherwise explain why an existing issue, investigation, or no new
issue is more appropriate. Do not claim checks or reproduction that were not
performed. Apply the public disclosure and private security reporting
requirements below.

## Before opening a pull request

Open an issue first for:

- New features
- Breaking changes
- Significant behavioral changes
- Substantial refactors

This allows the proposed direction to be discussed before implementation work begins.

Opening an issue starts a discussion, not an assignment to implement it. If you
plan to work on a proposed change (or already have work underway), mention it
in the issue. Maintainers should do the same. Check for overlapping work and
coordinate who will implement the change before proceeding; update the issue
if plans change.

Bug fixes, documentation changes, tests, and small maintenance improvements may be submitted directly as pull requests.

If an issue already exists, link it from the pull request using `Fixes #123` or `Closes #123`.

## Pull requests

- Keep each pull request focused on one change.
- Clearly describe the problem being solved and the approach taken.
- Include relevant tests when behavior changes.
- Run the repository's validation checks before submitting.
- Avoid unrelated formatting or cleanup changes.
- Use a Conventional Commit formatted pull request title.

Pull requests are squash-merged, so the pull request title becomes the squash commit subject on `main`. The release workflow reads the final commit, including its body.

Examples:

```text
feat: add delegated launch metadata
fix: preserve cleanup history
docs: clarify container setup
test: cover interrupted delegation
```

### Runtime dependency updates

Renovate proposes separate updates for Pi, Herdr, and each container-bundled
extension. Keep the three Pi SDK development pins, published runtime baseline,
lockfile, and per-archive Pi pins aligned: each `piArchives` entry carries the
`v`-prefixed release tag and that archive's SHA-256, updated together in the
grouped Pi runtime and SDK proposal; the installer tests enforce this invariant.

Herdr proposals update the version only. On a maintainer-owned adoption branch,
update all four SHA-256 pins using the corresponding named release assets from
`gh api repos/herdrdev/herdr/releases/tags/v<VERSION>`. CI verifies the entire
checksum set; binary download verification remains mandatory.

Review upstream changes and run relevant compatibility acceptance before
merging runtime updates. Keep the Node minimum support policy deliberate and
leave peer dependency ranges unchanged. Do not merge a partially updated runtime.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages.

Individual commits should follow the same convention, although the pull request title is particularly important because it becomes the squash commit subject.

## Documentation

Document verified current public behavior that helps a user or maintainer
complete meaningful work. Update its canonical home, not every nearby page.

- README demonstrates value and first use; guides complete workflows;
  references specify exact accepted behavior; [Coordination](docs/concepts/coordination.md)
  explains the mental model.
- [Product philosophy](docs/development/product-philosophy.md) expresses durable
  priorities. [AGENTS.md](AGENTS.md) and skills give operational instructions.
  Runtime source and contracts remain authoritative.
- [Architecture decisions](docs/adr/README.md) consolidate consequential
  rationale by subject. Preserve historical records and rejected alternatives;
  update effective decisions rather than adding amendment chains.
- Keep prerequisites, limitations, destructive-operation safeguards and
  migration guidance where readers need them. Preserve release history.
- Delete obsolete and duplicate material. A feature does not automatically
  need a new document or README section.
- Use GitHub-native Markdown, descriptive headings and meaningful relative
  links. Verify examples, anchors, known external references and package
  contents; no additional documentation framework is required.

## Changelog ownership

`CHANGELOG.md` is maintained by **Release Please**, which generates release entries from Conventional Commit messages in the merged Git history.

- **Do not manually edit `CHANGELOG.md`** in ordinary feature, bug-fix, refactoring, or documentation PRs.
- Use accurate Conventional Commit titles (for example, `feat(agent): ...` or `fix(config): ...`) so Release Please can categorize changes correctly.
- Release Please release PRs are responsible for generating and updating changelog entries.
- Manual corrections to existing changelog content are permitted only as explicitly scoped maintenance, not as part of routine feature or fix documentation.

For user-facing breaking changes, include an actionable `BREAKING CHANGE:`
footer on one logical line in the approved final squash commit body. Describe
the previous and new behavior, who or what is affected, what users need to
change, and any important preservation constraints. A footer only in a branch
commit or PR description is not sufficient. Verify the resulting commit after
merge and check that Release Please retains the guidance in the packaged
changelog. Do not maintain a separate migration history.

## Maintainer releases

Release Please and the repository's [release workflow](.github/workflows/release.yml)
manage releases. Merging an eligible release PR into `main` can create a GitHub
Release and publish to npm and the GitHub Container Registry (GHCR), even if
the release notes are not updated.

Run [`/release`](.pi/prompts/release.md) from a trusted Pi Herdsman checkout
root in an eligible Herdsman Lead with an authenticated GitHub CLI (`gh`).
The project-local [release coordinator](.pi/agents/release-coordinator.md)
owns the procedure and must be able to delegate to the project
`release-drafter` and bundled `ship` Agents.

Review the complete proposal and reply `Approved` once. This authorizes the
displayed guarded squash merge and body-only update of the resulting GitHub
Release, and confirms no competing release writer is active. Invocation does
not authorize writes. Only an authorized human operator may approve a
workflow run when GitHub requires it. Project trust and Agent tool allowlists
do not isolate shell credentials.

The procedure finishes when the GitHub Release and approved notes are
verified; it does not wait for npm or GHCR. It returns a Discord draft
without posting it.

### Recover partial publication

Recovery is a separate human operation, not covered by `/release` approval.
Identify the exact published stable GitHub Release, its tag and the relevant
Actions run. Check npm and GHCR independently for the exact version and
relevant aliases. For example, using hypothetical version `1.2.3`:

```sh
npm view pi-herdsman@1.2.3 version
npm view pi-herdsman dist-tags --json
docker buildx imagetools inspect ghcr.io/boadij/pi-herdsman:1.2.3
docker buildx imagetools inspect ghcr.io/boadij/pi-herdsman:latest
```

If publication needs recovery, an authorized human can dispatch the existing
workflow for that exact tag (`gh workflow run release.yml --ref main -f
tag=v1.2.3`) and recheck the affected registry outcomes. The workflow evaluates
both channels, skips an already published npm version, and may rebuild the
container. It distinguishes the current stable release from historical
backfills and is not a general repair tool for registry alias inconsistencies.

## AI-assisted contributions

AI-assisted contributions are welcome, but contributors remain responsible for understanding, reviewing, and testing the code they submit.

## Public disclosure safety

Before publishing, review the actual outgoing changes, commit metadata, issue
and pull request text, logs, screenshots, and attachments. Omit secrets,
confidential content, and unnecessary private personal or infrastructure
information while preserving legitimate attribution and technical evidence.
Do not silently anonymize contributors, change Git identities, or rewrite
history merely because a person's identity is visible.

If a private detail cannot be omitted without altering an authoritative record,
withhold publication and resolve it privately. For accidental disclosures,
avoid repeating the material publicly and promptly revoke exposed credentials.
Agents follow the corresponding policy in `AGENTS.md`.

## Security issues

Please do not report security vulnerabilities in public issues.

Use GitHub's private vulnerability reporting or another private contact method instead.
