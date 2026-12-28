# M1. README and live guide for the one-command install

This is PR 7 of the [install plan](2026-12-22-one-command-install.md). README.md and the live guide still start from a checkout. Now `npx consent-layer up` comes first, and the checkout steps move to CONTRIBUTING.md.

## Steps

1. Test first: every `consent-layer <command>` in the docs and in the guide exists in `packages/cli/src/commands.ts`, and the guide's quickstart shows the commands of `docs/up.md`.
2. README.md: the demo, then the quickstart with `up`, `enroll` and `init`. A short table says what each decision does.
3. The live guide (`docs/site/index.html`): the same quickstart, then approvals, updates, backups and removal. The demo keeps its own section.
4. CONTRIBUTING.md gets "Run it from a checkout". The installer guide and the Claude Code guide link to it.
5. The npm description that Shivanshu gave (2026-12-27).

## The day of the release

A merge into `main` puts the guide online. So v0.2.0 must be on npm first. The texts are true before and after that day: they say that the command needs v0.2.0, and how to see the newest version. Only the box "Publish the package" in PLAN.md stays open until then.

Release v0.2.0 from `main` as it is now, before `next` goes into `main`. Then the release holds only what its reviews and its tests cover.
