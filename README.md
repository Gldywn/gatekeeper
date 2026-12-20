<p align="center">
  <img src="docs/assets/readme-how-it-works.png" width="100%" alt="Gatekeeper. The database harness for AI agents. Stop gambling with your production database. An agent wants to void two duplicate invoices. Gatekeeper blocks the UPDATE until you enable Write mode and approve it.">
</p>

<p align="center">
  <a href="https://github.com/Gldywn/gatekeeper/releases"><img src="https://img.shields.io/github/v/release/Gldywn/gatekeeper?style=flat-square&labelColor=1c1e22&color=e8b94a&label=Release" alt="Latest release"></a>
  <a href="https://github.com/Gldywn/gatekeeper/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Gldywn/gatekeeper/ci.yml?branch=main&event=push&style=flat-square&labelColor=1c1e22&label=CI" alt="CI status on main"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Gldywn/gatekeeper?style=flat-square&labelColor=1c1e22&color=e8b94a&label=License" alt="MIT license"></a>
  <a href="https://www.npmjs.com/package/@gldywn/gatekeeper-mcp-server"><img src="https://img.shields.io/badge/MCP_Server-npm-e8b94a?style=flat-square&labelColor=1c1e22" alt="MCP Server on npm"></a>
  <a href="https://glama.ai/mcp/servers/Gldywn/gatekeeper"><img src="https://glama.ai/mcp/servers/Gldywn/gatekeeper/badges/score.svg" alt="Gatekeeper score on Glama"></a>
</p>

<p align="center">
  <a href="https://github.com/Gldywn/gatekeeper#getting-started"><strong>Get started</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/AUTO-MODE.md">Auto mode</a> &nbsp;·&nbsp;
  <a href="https://github.com/Gldywn/gatekeeper/blob/v1.3.1/SECURITY.md">Security</a>
</p>

Ask your agent how many invoices are overdue. With **Auto mode** on, it can get the count without waiting for you. If it asks for the customers’ email addresses too, Gatekeeper holds the query for your review.

Your agent proposes SQL over MCP. Gatekeeper runs approved queries on your existing [Beekeeper Studio](https://www.beekeeperstudio.io) connection, so the agent gets the results without ever seeing your database credentials.

> **Gatekeeper for Mac is coming.** [Join the waitlist](https://www.trygatekeeper.dev/mac) for the standalone app.

https://github.com/user-attachments/assets/36c61ec8-fd89-44d4-8a2d-05719751079b

## Auto mode

Auto mode currently supports a subset of PostgreSQL `SELECT` queries. Gatekeeper checks each read on your machine, then sends eligible queries to an evaluator you choose. The evaluator sees the query structure and the names and types it references, but never the result rows.

<img src="docs/assets/readme-auto-mode.gif" alt="A read passes the local checks and the evaluator, then returns seven rows. A request for email addresses stops at the local checks." width="100%">

Reads that pass both checks run automatically, and the **Audit Trail** records each decision along with the evaluator’s answers. You can [set up Auto mode](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/AUTO-MODE.md) with TypeSafe or a compatible server.

## What needs your approval

You review every query by default, or just the ones Auto mode leaves for you. Gatekeeper shows you which agent proposed the query, what it wants to do and which fields may contain sensitive data.

<img src="docs/assets/readme-plugin.png" alt="Gatekeeper highlights the customer email address in red and three account fields in purple. The reviewer can approve, reject or request changes." width="100%">

Here, the query would return email addresses and contract values. You can approve it, reject it or ask the agent to return just a count.

**Writes always need your approval.** On Beekeeper Studio 6.2 and later, first clear **Read-Only** for Gatekeeper in **Tools > Manage Plugins**. To void two duplicate invoices, you enable **Write** mode and then approve that specific `UPDATE`. Even a `SELECT` can call a function that changes data, so [limit the database role’s permissions](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/SECURITY.md#read-mode-is-not-a-zero-side-effect-guarantee).

## Getting started

Gatekeeper ships as a Beekeeper Studio plugin and an [MCP server on npm](https://www.npmjs.com/package/@gldywn/gatekeeper-mcp-server). It works with Claude Code, Codex, OpenCode and other MCP clients.

1. In Beekeeper Studio 6.2 or later, open **Tools > Manage Plugins > Configure** and enable **Community Plugins**. Find **Gatekeeper** under **Browse** and click **Install**.
2. With Node 22.20 or later, add both skills to your agent.

   ```bash
   npx skills add Gldywn/gatekeeper
   ```

3. Ask your agent to install Gatekeeper. The `install-gatekeeper` skill guides you through MCP setup and pairing.

The [installation guide](docs/INSTALL.md) covers earlier Beekeeper Studio versions, manual setup and enabling writes.

Version 1.3.0 is the final feature release for the plugin and its MCP server. Later releases will contain fixes only.

## For agents

| Task | Reference |
| --- | --- |
| Install, pair or troubleshoot | [Install](docs/INSTALL.md) · [`install-gatekeeper`](skills/install-gatekeeper/SKILL.md) |
| Propose SQL and collect results | [`gatekeeper`](skills/gatekeeper/SKILL.md) · [MCP tools](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/MCP-TOOLS.md) |
| Trace a query through the system | [Architecture](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/ARCHITECTURE.md) · [Host contract](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/HOST-CONTRACT.md) |
| Configure the server and evaluator | [Configuration](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/CONFIGURATION.md) · [Auto mode](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/AUTO-MODE.md) |
| Check permissions and data handling | [Security](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/SECURITY.md) |
| Inspect Mac app usage requests or stop the daily ping | [Usage data](docs/USAGE-DATA.md) |
| Develop and test | [AGENTS.md](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/AGENTS.md) · [Development](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/DEVELOPMENT.md) · [Executor](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/EXECUTOR.md) |
| Publish a release | [Releasing](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/RELEASING.md) |
