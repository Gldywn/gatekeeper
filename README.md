<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Gldywn/gatekeeper/main/docs/assets/gatekeeper-lockup-dark.png">
    <img src="docs/assets/gatekeeper-lockup-light.png" alt="Gatekeeper" width="529">
  </picture>
</p>

<p align="center"><b>The database harness for AI agents.</b><br>Stop <em>gambling</em> with your production database.</p>

<p align="center">
  <a href="https://github.com/Gldywn/gatekeeper/releases"><img src="https://img.shields.io/github/v/release/Gldywn/gatekeeper?style=flat-square&labelColor=1c1e22&color=e8b94a&label=release" alt="Release"></a>
  <a href="https://github.com/Gldywn/gatekeeper/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Gldywn/gatekeeper/ci.yml?branch=main&style=flat-square&labelColor=1c1e22&label=ci" alt="CI"></a>
  <a href="https://github.com/Gldywn/gatekeeper/blob/main/LICENSE"><img src="https://img.shields.io/github/license/Gldywn/gatekeeper?style=flat-square&labelColor=1c1e22&color=e8b94a&label=license" alt="License"></a>
  <a href="https://www.beekeeperstudio.io"><img src="https://img.shields.io/badge/Beekeeper_Studio-plugin-e8b94a?style=flat-square&labelColor=1c1e22" alt="Beekeeper Studio plugin"></a>
  <a href="https://www.npmjs.com/package/@gldywn/gatekeeper-mcp-server"><img src="https://img.shields.io/badge/MCP-server-e8b94a?style=flat-square&labelColor=1c1e22" alt="MCP server"></a>
  <a href="https://glama.ai/mcp/servers/Gldywn/gatekeeper"><img src="https://img.shields.io/badge/Glama-listing-e8b94a?style=flat-square&labelColor=1c1e22" alt="Glama listing"></a>
</p>

<p align="center"><sub>Works with Claude Code, Codex, OpenCode and other MCP clients.</sub></p>

Gatekeeper is a database harness for AI agents. A coding harness like Claude Code checks the commands an agent runs. Gatekeeper checks the queries it sends to your database.

An agent proposes a query over MCP. Gatekeeper classifies it and checks it against the mode you armed. The query runs once you approve it, or once Auto mode approves an eligible read. It runs on the connection [Beekeeper Studio](https://www.beekeeperstudio.io) already holds, and the rows go back to the agent. The agent never holds your database credentials.

Turn on **Auto mode** and eligible reads run without a click. Writes always wait for you.

https://github.com/user-attachments/assets/36c61ec8-fd89-44d4-8a2d-05719751079b

## How it works

An agent connected straight to a database over MCP, with its SQL calls preapproved, can run whatever its database role allows. Gatekeeper adds a decision in between, so a query runs only after Gatekeeper has checked it and you or Auto mode have approved it.

<p align="center"><img src="docs/assets/readme-how-it-works.png" alt="The approval card in the Gatekeeper plugin, for a read of customers and tickets, with each part named: 01 Who asks and why, 02 What it touches, 03 The exact SQL, 04 What is sensitive, 05 What Auto mode did, 06 Your answer." width="100%"></p>

| | Direct MCP access, SQL preapproved | Through Gatekeeper |
|---|---|---|
| **Credentials** | The connector holds them | They stay in Beekeeper Studio |
| **What runs** | Whatever the database role allows | Each query, once approved |
| **Writes** | Run like any other query | Statements classified as writes need a mode you arm, and your approval |

## Auto mode

Auto mode lets your agent read without waiting for you. It checks each new PostgreSQL read on your machine, sends the eligible ones to an evaluator, and runs the reads that pass both without a click.

<p align="center"><img src="docs/assets/readme-auto-mode.gif" alt="An agent proposes a read. It passes the four local checks, then the evaluator on the provider you choose, Jev by TypeSafe here, whose four scores stay under their cutoffs, and runs with 7 rows. A read that returns emails fails the last local check and waits for review." width="100%"></p>

- **Reads only.** It never approves a write, even with Write or Destructive mode armed.
- **PostgreSQL today.** It handles a restricted set of single `SELECT` statements over named tables.
- **What the evaluator sees.** It receives the SQL structure and the names and types the query refers to, never the result rows.
- **Audit Trail.** Every automatic approval is recorded with the evaluator's answers.
- **Heavy reads too.** It also runs reads the load check flags as heavy, unless you turn on Auto-deny heavy queries in Settings.
- **Off until you turn it on.** A reload, a re-pair or a connection switch turns it off again.

You can use TypeSafe's hosted evaluator or a compatible Custom server, and [Auto mode](docs/AUTO-MODE.md) covers the setup, the cutoffs and the limits.

## Safety layers

<p align="center"><img src="docs/assets/readme-plugin.png" alt="The Gatekeeper plugin in Beekeeper Studio. A proposed UPDATE waits, and the card says Write mode is required to approve this query. The queue lists pending proposals and recent decisions, some approved automatically." width="100%"></p>
<p align="center"><sub>Here a write waits until you arm Write mode, and the reads Auto mode approved carry a lightning mark.</sub></p>

- **Read-only by default.** A statement classified as a write runs only in a mode you arm, and each one still needs your approval. A statement Gatekeeper cannot read runs in any mode, once you confirm it. A read can still call a function with side effects, so connect Beekeeper with a role that has only the privileges you intend to delegate, or to a read replica.
- **Approval on the exact SQL.** The card shows the query as it runs, with hidden characters made visible. A PostgreSQL query Gatekeeper reads may be laid out for reading, never with a value changed.
- **No credentials in the agent.** Queries run on the connection Beekeeper Studio already holds.
- **Sensitive data flagged.** Likely personal and client data in what a query returns is flagged before you decide.
- **Every decision recorded.** The Audit Trail keeps each decision with its SQL and outcome, and exports to Markdown, CSV or JSON.
- **Heavy queries flagged.** The card warns when a query could load or lock the database.
- **Stop a running query.** Ask the database to stop a long query, on supported PostgreSQL and MySQL versions.
- **Loopback only.** The plugin and the server talk over `127.0.0.1`, with a token on every query.

The threat model and its limits are in [Security](SECURITY.md).

## Getting started

Gatekeeper needs Beekeeper Studio 5.4 or later and Node 22 or later, and is developed and tested on macOS.

**1. Add the plugin.** In Beekeeper Studio 6.2 and later, turn on **Community Plugins** in **Tools > Manage Plugins > Configure**. Then open **Tools > Manage Plugins > Browse**, find Gatekeeper and click Install. Some older versions need a setting or the release zip, as [Install](docs/INSTALL.md) explains.

**2. Set up your agent.** Add Gatekeeper's skills to your agent, then ask it to install Gatekeeper.

```bash
npx skills add Gldywn/gatekeeper
```

The `install-gatekeeper` skill registers the MCP server (or gives you the entry to paste when your agent has no command for it), checks the companion skill and walks you through pairing, after which your agent can propose queries. The skills CLI needs Node 22.20 or later.

**3. Allow writes when you need them.** Beekeeper Studio 6.2 and later ticks **Read-Only** for every new plugin and then refuses any write it runs, so untick Read-Only for Gatekeeper in Tools > Manage Plugins before you use Write or Destructive mode.

<p align="center"><img src="docs/assets/beekeeper-plugin-readonly.png" alt="Gatekeeper's page in Beekeeper Studio's plugin manager, with Auto-update ticked and the Read-Only box highlighted and unticked." width="492"></p>

[Install](docs/INSTALL.md) covers the manual setup for Claude Code, Codex, OpenCode and any client that reads `.mcp.json`, along with pairing and troubleshooting. Gatekeeper is free and open source under the [MIT license](LICENSE).

## For agents

If you are an AI agent, the full reference is in these files.

| To | Read |
|---|---|
| Install, update or repair Gatekeeper | [`install-gatekeeper`](skills/install-gatekeeper/SKILL.md), [Install](docs/INSTALL.md) |
| Propose queries and wait for decisions | [`gatekeeper` skill](skills/gatekeeper/SKILL.md), [MCP tools](docs/MCP-TOOLS.md) |
| Know what Auto mode accepts and shares | [Auto mode](docs/AUTO-MODE.md) |
| Understand the design | [Architecture](docs/ARCHITECTURE.md) |
| Configure the server | [Configuration](docs/CONFIGURATION.md) |
| Assess the risks | [Security](SECURITY.md) |
| Change the code | [AGENTS.md](AGENTS.md), [Development](docs/DEVELOPMENT.md) |
| Ship a release | [Releasing](docs/RELEASING.md) |
