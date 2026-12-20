# AGENTS.md

How any coding agent works in this repository. Build steps, commands and the repo layout
are in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). This file only adds what an agent must
know on top of it.

## What this is

Gatekeeper lets an AI agent propose SQL that a human approves and runs.
`packages/app` is the Mac app, the product, not published yet. Its service transports and
tests live in `packages/server/app-only`.
`packages/server/src` is the MCP server and loopback broker of the deprecated plugin route.
The app's service reuses its store, MCP and policy code.
`packages/sql` holds the SQL analysis (parsing, risk classification, load and output checks)
and `packages/ui` the rendering, styles, fonts and design system the app shares.
`packages/plugin` is the deprecated Beekeeper Studio plugin, built on both.
`packages/shared` holds the wire types and the design tokens.
`packages/executor` is a private reference executor for PostgreSQL, for a host that holds the
connection itself, with its conformance suite; nothing shipped imports it.
`skills/gatekeeper` is the agent skill. `landing/` is the marketing site, not the product.
`legacy/beekeeper-plugin` is the frozen Beekeeper Studio plugin: the 1.3.1 release, patched once
and numbered 1.3.2.

The Beekeeper Studio plugin and the npm MCP server are deprecated. Neither ships another
release, not even a fix: release tooling no longer bumps or publishes them
(`docs/RELEASING.md`). Everyone moves to the Mac app. The app keeps reusing the shared code in
`packages/sql`, `packages/ui` and `packages/server`, so that code still changes and its tests
still run.
Build nothing for the plugin route. Do not remove plugin-only code: that is a separate cleanup
item. Do not announce the deprecation anywhere public (npm, the Beekeeper registry entry, the
README, the landing) before the app launches: there is nothing to move to yet.

Read before changing:

- data flow or behaviour: `docs/ARCHITECTURE.md`
- the relay, the service or the store: `docs/ARCHITECTURE.md`, Compatibility. A relay of the
  previous minor version must keep working with the next service.
- risk classification, pairing, access modes, data handling: `SECURITY.md`
- anything the plugin asks of Beekeeper (queries, schema, storage, the broker dialogue):
  `docs/HOST-CONTRACT.md`. The core imports `#host`, never the SDK.
- any UI: `packages/ui/DESIGN.md`. Reuse its tokens and existing components
  before adding a new treatment.
- the executor or its conformance suite: `docs/EXECUTOR.md`.

## Toolchain

pnpm only (the version in `packageManager`), Node >= 22. Never npm, yarn or bun.
Dependencies are exact-pinned and quarantined for 7 days (`.npmrc`, `pnpm-workspace.yaml`).
Ask before adding or bumping one.
For the Mac app, review every `Cargo.lock` change before building (`SECURITY.md`, Supply-chain policy).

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
`pnpm --filter @gatekeeper/plugin test` or
`pnpm --filter @gldywn/gatekeeper-mcp-server test` (the server keeps its npm name, so
`@gatekeeper/server` matches nothing and exits 0 without running a test), or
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

Agents judge UI work in the fixture preview: the app's real window code and stylesheets in a
browser, over a fixture host that stands in for the native host and its service, fed with
synthetic data (`packages/app/preview/`, see [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)). It
starts no service and touches none of the machine-wide state below. It listens on port 5199 and
refuses a taken port, so a second worktree adds `--port 5200` (any free port) and uses that
port in its URLs.

1. `pnpm --filter @gatekeeper/app preview:fixtures`, then open
   `http://127.0.0.1:5199/preview/index.html` in a browser you can capture.
2. Render before calling it done. Capture the change in `preview/frame.html?w=1000&h=760` and
   `preview/frame.html?w=440&h=760`, the native proof's sizes, with the scenario that
   exercises it (`agents=20`, `queue=0`, `history=0`, `profiles=0`, `open=settings`...).
   Capture once the rows are in and the reveal animation is over; a capture right after a load
   can show the page still fading in. A case the fixtures do not cover gets its own synthetic
   fixture in `preview/fixtures.ts`.
3. Check alignment on a magnified capture (a CSS transform on the page), against the
   elements next to it: a count on its label's baseline, an icon centred in its button, row
   edges on one line. Magnifying shows alignment; it does not test browser zoom or reflow.
4. Drive interactions in the page (clicks, a narrow frame) and read the DOM state back.
   Check keyboard paths with real key presses and `document.activeElement`:
   a scripted click or Escape proves nothing about the keyboard.
5. For a substantive UI change, compare the behaviour with `origin/main` so nothing is lost
   (features, keyboard paths, live updates), and have an agent of another model family
   cross-read the diff before committing.

The preview does not draw what the native host draws (the window frame, the connection
editor's native fields, menus, alerts) and runs no service. The native pass (`pnpm run
native-pass`, [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#native-read-proof)) checks the real app.

## Seeing a plugin change in Beekeeper Studio

The human checks the real plugin inside Beekeeper Studio once before merging:

1. `pnpm dev:link` builds, then points Beekeeper's plugin slot and the agents' user-level
   `gatekeeper` MCP entries (Claude Code, Codex) at this checkout, stops the published servers
   and lists the agent sessions to restart. The installed release and the original entries are
   set aside and `pnpm dev:unlink` puts them back. `pnpm dev:status` shows what points where
   and warns when the broker or an agent runs something else than the plugin's checkout.
2. `pnpm --filter @gatekeeper/plugin dev` starts Vite with hot reload inside Beekeeper
   (`pnpm dev` also starts the Docker test databases first). Restart Beekeeper once after
   linking. `pnpm dev` stops every other Gatekeeper server, so start it before restarting the
   agent sessions `dev:link` listed. From a linked worktree, check with an agent session
   started outside the repo: Claude Code, OpenCode and Codex sessions inside it stay isolated
   (see below).
3. Connect Beekeeper to the test databases from `pnpm db:up` (synthetic data), never to a
   real database.

Never set `BKS_FORCE_INSTALL=1`: the Beekeeper Vite plugin then deletes whatever sits in the
slot, installed release included, with no backup. When Vite stops, `dist/index.html` is still
the dev shim, so run `pnpm build` before testing a real install.

## The MCP server and the shared queue

`.mcp.json`, `opencode.jsonc` and `.codex/config.toml` start this checkout's
`packages/server/dist/index.js`, through `scripts/mcp-server.mjs`, whenever an agent session
opens in the repo (Codex: only in a project it trusts, started at the checkout root). In the
primary checkout (a standalone clone with its `.git` folder inside counts as one) it takes over
nothing: while the human's `pnpm dev` holds the broker port it runs MCP-only and shares
`~/.gatekeeper/requests.db` with it. In a linked worktree, or any checkout whose `.git` is a
file, it gets its own database and token (state in the checkout's gitignored `.gatekeeper/`)
and no broker, never touches the shared ones, and every tool answers `ISOLATED`. Your MCP tools
are therefore this branch's last build, not its current sources: an MCP change reaches you only
after `pnpm --filter @gldywn/gatekeeper-mcp-server build` and a reconnect, so tell the user
before reconnecting. A worktree with no build has no Gatekeeper tools.

`pnpm dev` and `pnpm dev:server` run `scripts/dev-server.mjs`, which kills every other
Gatekeeper server on the machine, then keeps the broker port until it stops. Never run them,
nor the script, yourself.

## Conventions

- English for code, comments, docs and commits. Comments explain why, not what.
- Keep messages in the Beekeeper plugin, standalone app, notifications and pairing page
  version-neutral. Never tell people to upgrade to use a feature. If Gatekeeper components
  do not match, show one generic message and let the update and restart flow fix it.
- Conventional Commits: release-please derives the app's version and changelog from them
  (`docs/RELEASING.md`). A `feat` or `fix` anywhere outside `landing/` and `legacy/` counts
  toward the next app release, shared code included.
- `legacy/beekeeper-plugin` is the plugin build people install, checked in CI against its
  `SHA256SUMS`. Never edit, reformat or rebuild it.
- `packages/sql/src/classify.ts` is the execution gate. A change there comes with a
  test for the new case and never relaxes an existing one.
- Credentials, pairing tokens and result rows never go to logs, fixtures or MCP payloads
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
meant one more rewrite; the fix was to parse PostgreSQL with its own grammar (`sql/pg/`).

## No exception lists

Gatekeeper serves several engines, so a list of engine-specific cases (function names,
argument positions, dialect spellings, one patch per query shape) never ends: every review
round finds the next entry. Do not build one, and do not extend one to answer a finding.

- Use one generic rule that holds across engines, read from the grammar or the live catalog,
  never from a name.
- Where that rule cannot decide, frame the limit instead of enumerating: fall back to the safe
  default (manual review in Auto mode, the untraced line on the reviewer's flags), document the
  limit where it lives, and pin it with a test.
- Answer a review finding of the form "case X is not handled" by checking that X lands on the
  safe default. If it does, X is the documented limit, not a bug. If it does not (a silent
  all-clear, an automatic run), fix the default path, never X alone.
- Not exception lists: the grammar's own finite facts (operators, statement kinds), decoding
  the AST a parser actually produces, and a short fail-closed allow-list at a security gate
  (`classify.ts`). That allow-list grows only by an operator decision, never as a review fix.
- Where this is heading: Auto mode is meant to generalize through learned risk scores (models
  per engine, or layers of small specialized models), not through longer rule lists. Keep the
  code ready for it: a few generic signals and a safe default, no catalogue to migrate.

Example: the reviewer's flags (`packages/sql/src/output.ts`) once classified JSON
functions by name and argument role; five review rounds each added another engine's family.
Now a JSON function is never interpreted and leaves what it returns untraced.
