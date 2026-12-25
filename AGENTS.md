# AGENTS.md

How any coding agent works in this repository. Build steps, commands and the repo layout
are in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). This file only adds what an agent must
know on top of it.

## What this is

Gatekeeper runs SQL proposed by an agent. A person approves each query unless Auto mode approves an eligible read.

`packages/app` is the desktop app. Its service, transports and evaluations live in `packages/service`.
`packages/sql` holds the SQL analysis (parsing, risk classification, load and output checks)
and `packages/ui` the rendering, styles, fonts and design system of the window.
`packages/shared` holds the wire types and the design tokens.
`packages/executor` is a private reference executor for PostgreSQL, for a host that holds the
connection itself, with its conformance suite; nothing shipped imports it.
`skills/gatekeeper` covers database tasks. `skills/install-gatekeeper` covers setup.
`landing/` is the marketing site.

Keep the two setups separate. Check whether `submit_query` requires `target`. If you cannot
inspect the tool, ask which setup is in use before changing it.

**Desktop app.** `target` is required. The app holds the database connections, shows the
approvals and hosts one MCP service for all agents. Use **Connect an agent** and the
[installation guide](docs/INSTALL.md#desktop-app).

**Existing Beekeeper Studio installations.** The plugin’s `submit_query` has no `target`.
Each agent starts its own npm MCP server. Beekeeper Studio runs approved SQL.
The plugin and server are deprecated. Keep the frozen build in `legacy/beekeeper-plugin`
at 1.3.2 and the server and skills at 1.3.1. Do not publish new versions.
Keep the frozen plugin assets in each [app release](docs/RELEASING.md#the-beekeeper-studio-plugin-in-app-releases).
Follow the [plugin guide](docs/PLUGIN.md) and pin both skills to the frozen tag.

```bash
npx skills add https://github.com/Gldywn/gatekeeper/tree/v1.3.1
```

Read before changing:

- data flow or behaviour: `docs/ARCHITECTURE.md`
- the relay, the service or the store: `docs/ARCHITECTURE.md`, Compatibility. From the first
  public release on, a relay of the
  previous minor version must keep working with the next service.
- what PostgreSQL enforces on a read, and what survives rollback: `docs/APP-READS.md`
- trust boundaries and data handling: `SECURITY.md`
- any UI: `packages/ui/DESIGN.md`. Reuse its tokens and existing components
  before adding a new treatment.
- the executor or its conformance suite: `docs/EXECUTOR.md`.

## Toolchain

pnpm only (the version in `packageManager`), Node >= 22. Never npm, yarn or bun.
Dependencies are exact-pinned and quarantined for 7 days (`.npmrc`, `pnpm-workspace.yaml`).
Ask before adding or bumping one.
For `packages/app`, review every `Cargo.lock` change before building (`SECURITY.md`, Supply-chain policy).

## Checks before handing work back

```bash
pnpm typecheck
pnpm test        # Vitest, no database needed
pnpm lint        # Biome
```

For `packages/app`, also run the [native build and tests](docs/DEVELOPMENT.md#mac-app)
on macOS. The recursive scripts cover only the web assets for this package.
Use Node 24 for workspace tooling. The native build also needs the separate
Node 26 version pinned in `packages/app/src-tauri/service-node-version`.

One package at a time: `pnpm --filter @gatekeeper/sql test`, `pnpm --filter @gatekeeper/ui test`,
`pnpm --filter @gatekeeper/service test`, `pnpm --filter @gatekeeper/app test` or
`pnpm --filter @gatekeeper/executor test` (its conformance suite runs only with
`GATEKEEPER_TEST_PG_PORT` set, see `docs/EXECUTOR.md`).

## Proposing a UI change

A new element, style or presentation starts with how strong products present the same
information. Then propose several directions in a mock-up built on the real stylesheet
(`packages/ui/src/style.css`),
each in its real states (wide and narrow, empty and full), next to the current design rebuilt
from the same data, with a recommendation. The operator picks. Agree the implementation plan
with an agent of another model family before writing code, not only at the final cross-read,
and record the rules the operator sets in `packages/ui/DESIGN.md`.

## Seeing a UI change

The app draws its window in WebKit, under its own content policy. Only a WebKit capture proves
how a screen looks: another browser lays out, mixes colours and applies styles differently.

`pnpm --filter @gatekeeper/app capture` draws the screens listed in
`packages/app/captures/screens.json` with the app's own engine and policy, at 1200 x 800,
1000 x 760 and 440 x 760, and fails on what a program can judge (blocked styles, empty space,
clipped content, cut or off-centre marks). See
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#window-captures). It runs on macOS, opens no visible
window, starts no service and uses no network.

1. Work in the fixture preview: the app's real window code and stylesheets in a browser, over a
   fixture host fed with synthetic data (`packages/app/preview/`). Run
   `pnpm --filter @gatekeeper/app preview:fixtures`, then open
   `http://127.0.0.1:5199/preview/index.html`. A second worktree adds `--port <free port>`.
2. Before calling it done, capture the screens you changed, before and after, at the three
   sizes, and look at the images. A state the list does not hold gets its line in `screens.json`,
   and its synthetic fixture in `preview/fixtures.ts` if there is none.
3. Check alignment on the captures, enlarged, against the elements next to it: a count on its
   label's baseline, an icon centred in its button, row edges on one line.
4. Drive interactions in the preview (clicks, a narrow frame) and read the DOM state back.
   Check keyboard paths with real key presses and `document.activeElement`:
   a scripted click or Escape proves nothing about the keyboard.
5. For a substantive UI change, compare the behaviour with `origin/main` so nothing is lost
   (features, keyboard paths, live updates), and have an agent of another model family
   cross-read the diff before committing.

Neither shows what the native host draws (the window frame, the connection editor's native
fields, menus, alerts), and neither runs a service. The native pass (`pnpm run native-pass`,
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#native-read-proof)) checks the real app.

## Conventions

- English for code, comments, docs and commits. Comments explain why, not what.
- Keep messages in the app, its notifications and its agent replies
  version-neutral. Never tell people to upgrade to use a feature. If Gatekeeper components
  do not match, show one generic message and let the update and restart flow fix it.
- Conventional Commits: release-please derives the app's version and changelog from them
  (`docs/RELEASING.md`). A `feat` or `fix` anywhere outside `landing/` and `legacy/` counts
  toward the next app release, shared code included.
- `legacy/beekeeper-plugin` is the plugin build people install, checked in CI against its
  `SHA256SUMS`. Never edit, reformat or rebuild it.
- `packages/sql/src/classify.ts` is the risk classifier. A change there comes with a
  test for the new case and never relaxes an existing one.
- Credentials, access secrets and result rows never go to logs, fixtures or MCP payloads
  beyond what `SECURITY.md` allows.
- Throwaway experiments go in `.scratch/` (gitignored).

## Fix the foundation, not around it

When a feature fails because the thing it stands on cannot do what the feature needs (a
library, an engine, a vendor API, or one of our own core modules), do not add another
workaround on top: no input rewriting so the library accepts it, no special case for one more
shape, no shim over a shim. Name the limitation of the foundation as the root cause, say so
to the operator first, before any smaller fix, and propose correcting or replacing the
foundation itself, with its cost. A workaround is acceptable only as a stopgap the operator
chose, documented where it lives, with a tracked ticket to remove it.

Example: the plugin used to rewrite PostgreSQL (`sql/pg/syntax.ts`) so that node-sql-parser,
a third-party reconstruction of each SQL dialect, could read it. Each unsupported spelling
meant one more rewrite; the fix was to parse PostgreSQL with its own grammar (`packages/sql/src/pg/`).

## Rare cases: write the limit, do not build it

Before building for a particular case, in a feature, a fix or a review, estimate how many
users can meet it. This holds for every part of Gatekeeper and every database engine.

- Fewer than about one in ten: do not build it, add a line to [docs/LIMITS.md](docs/LIMITS.md).
  A review finding on such a case ends the same way, with a line and no code.
- Give the estimate with its source. Without a source, list the conditions that must all be
  true and say that it is an estimate.
- The exception: however rare it is, a case must not let a change run without approval, lose
  data or leak a credential. There, make the app refuse or wait for a person with one general
  rule, without supporting the case. Judge this on what the case does by itself in ordinary
  use, not on what someone with rights on the database could prepare on purpose: reading a
  foreign table changes nothing by itself, only a view that writes, set up on the other
  server, would.
- An issue from someone who needs the case reopens the question.

Example: Auto mode holds a read of a foreign table, a case that takes an extension, a server, a
user mapping and a foreign table to meet. Under this rule it would have been one line in the
document, and it stays only because it was already built.

## Solve it for everyone, not for the case in front of us

A real case shows a problem. It does not set the solution. Before proposing a fix, describe it without the tool, the provider or the setup where the problem was met. If it no longer makes sense that way, it is too specific. Do not propose it.

- Never build on what another tool prints, or on how its command is written.
- Between a clever guess and one clear choice for the person, take the choice.

Example: behind a tunnel, a certificate can carry several names. The app shows them and the person picks one. Looking for the right one in what the tunnel command prints was refused, because it depends on that command.

## No exception lists

Engine-specific lists of function names, argument positions or dialect spellings grow with
every new query shape. Do not build one, and do not extend one to answer a finding.

- Use one generic rule that holds across engines, read from the grammar or the live catalog,
  never from a name.
- Where that rule cannot decide, frame the limit instead of enumerating: fall back to the safe
  default (manual review in Auto mode, the untraced line on the reviewer's flags), document the
  limit where it lives, and pin it with a test. A rare case, as defined above, only gets its
  line in `docs/LIMITS.md`.
- Answer a review finding of the form "case X is not handled" with the estimate above first. A
  rare X gets that line, even where Auto mode runs the read, unless it breaks the exception
  above. For any other X, check that it lands on the safe default. If it does, X is the
  documented limit, not a bug. If it does not (a silent all-clear, an automatic run), fix the
  default path, never X alone.
- Not exception lists: the grammar's own finite facts (operators, statement kinds), decoding
  the AST a parser actually produces, and a short fail-closed allow-list at a security gate
  (`classify.ts`). That allow-list grows only by an operator decision, never as a review fix.
- Where this is heading: Auto mode is meant to generalize through learned risk scores (models
  per engine, or layers of small specialized models), not through longer rule lists. Keep the
  code ready for it: a few generic signals and a safe default, no catalogue to migrate.

Example: the reviewer's flags (`packages/sql/src/output.ts`) once classified JSON
functions by name and argument role; five review rounds each added another engine's family.
Now a JSON function is never interpreted and leaves what it returns untraced.
