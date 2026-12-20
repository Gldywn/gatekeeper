<!--
PR title: Conventional Commits, e.g. fix(app): ... or feat(sql): ...
It becomes the squash commit and drives the release changelog.
-->

## What and why

<!-- The problem, the approach, and any tradeoff a reviewer should weigh.
Link the issue if one exists: Closes #123. -->

## How you verified it

<!-- `pnpm ci` runs the same typecheck, build, and tests as CI. Beyond that,
say what you exercised by hand: for window changes, what you checked in the
fixture preview (AGENTS.md, "Seeing a UI change"); for app changes, the native
read proof (`pnpm run native-pass`); for service changes, which agent drove it.
Note your OS if not macOS. -->

- [ ] Any behavior or setup change is reflected in the docs and the agent skill (`README`, `docs/`, `skills/gatekeeper/SKILL.md`); tick if nothing user-facing changed.
