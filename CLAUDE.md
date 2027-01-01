# Agents in niyam (formerly process-rules)

@node_modules/@veda-hq/sarathi/skills/working-rules/SKILL.md

## Work

A change here is planned in the owner's private repository, and the owner's
approval there is the only one it needs: this repository asks for no issue,
proposal, 👍 or **Guards:** section of its own. This repository is public, so
nothing written here names the private one, its issue numbers or its pages.

`.github/niyam.json` lists `identity` alone, so niyam's own checks and the
Guard do not run here. What the README says of them is for the repositories
that turn them on.

## Pages

`.claude/settings.json` denies the built-in `Artifact` tool, so sessions here
start without the claude-artifacts tools. Publish, read and answer the page
an ask to the owner links with `pnpm exec sarathi page` (its usage is in
`node_modules/@veda-hq/sarathi/README.md`, "Pages").

## Merging

Right after `gh pr create`, turn on auto-merge: `gh pr merge --auto --squash`
(in the Claude app, the pull request tools' auto-merge does the same). The
`main` ruleset holds the merge until CI, the secret scans, the mutation check,
`veda-checks / Checks` and Cubic's review pass, and every review thread is
resolved.

A pull request that changes a file `.github/CODEOWNERS` lists also waits for
the owner's approval, which GitHub cancels at the next push. Open it as a
draft, and mark it ready and ask once nothing in sight can still force a push.

Leave auto-merge off only for a pull request that needs the owner's yes for a
reason no check sees: a new dependency, vendored third-party code, or a major
release. Say why in it. Merging a version bump releases it; no other merge
publishes anything.
