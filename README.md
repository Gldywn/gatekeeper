<p align="center">
  <img src="docs/assets/readme-how-it-works.png" width="100%" alt="Gatekeeper. The database harness for AI agents. Stop gambling with your production database. An agent wants to void two duplicate invoices. Gatekeeper blocks the UPDATE until you enable Write mode and approve it.">
</p>

<p align="center">
  <a href="https://github.com/Gldywn/gatekeeper/releases"><img src="https://img.shields.io/github/v/release/Gldywn/gatekeeper?style=flat-square&labelColor=1c1e22&color=e8b94a&label=Release" alt="Latest release"></a>
  <a href="https://github.com/Gldywn/gatekeeper/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Gldywn/gatekeeper/ci.yml?branch=main&event=push&style=flat-square&labelColor=1c1e22&label=CI" alt="CI status on main"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Gldywn/gatekeeper?style=flat-square&labelColor=1c1e22&color=e8b94a&label=License" alt="MIT license"></a>
  <!-- The Glama directory of MCP servers requires this link. -->
  <a href="https://glama.ai/mcp/servers/Gldywn/gatekeeper"><img src="https://glama.ai/mcp/servers/Gldywn/gatekeeper/badges/score.svg" alt="Gatekeeper score on Glama"></a>
</p>

<p align="center">
  <a href="https://github.com/Gldywn/gatekeeper/releases/latest"><strong>Download for Mac</strong></a> &nbsp;·&nbsp;
  <a href="https://www.trygatekeeper.dev/#demo">Try it with sample data</a> &nbsp;·&nbsp;
  <a href="https://github.com/Gldywn/gatekeeper#getting-started">Get started</a> &nbsp;·&nbsp;
  <a href="docs/APP-READS.md#auto-mode">Auto mode</a> &nbsp;·&nbsp;
  <a href="SECURITY.md">Security</a>
</p>

Ask your agent how many invoices are overdue. With **Auto mode** on, it can get the count without waiting for you. Mark the billing email as **Personal data** and a request for those addresses waits for your review.

**Gatekeeper** runs approved SQL on your database connection. Your agent proposes queries over MCP and gets the results without seeing your database credentials.

### Supported databases

| PostgreSQL | MySQL | SQLite |
| :--- | :--- | :--- |
| Supported | Coming soon | Coming soon |

[![Gatekeeper shows a request to check two invoices in the Queue and highlights billing_email before you approve the read.](docs/assets/readme-mac.png)](https://www.trygatekeeper.dev/#demo)

## What needs your approval

You review every query by default. In the **Queue**, you can approve the SQL, reject it, or ask for a change. For the two invoices above, you could ask the agent to leave out the email addresses.

With [Auto mode](docs/APP-READS.md#auto-mode) on, a read runs automatically only if it passes local checks and your decision model clears it. A selected model sees SQL structure and identifiers even when Auto mode is off. It never receives literal values or result rows.

Each connection starts in **Read**. To void two duplicate invoices, switch that connection to **Write** and approve the `UPDATE`. Deleting them requires **Destructive**. Every change needs its own approval, and the **Audit Trail** records the outcome.

## Getting started

### Desktop app

#### Mac

[Download Gatekeeper.](https://github.com/Gldywn/gatekeeper/releases/latest) The app is signed and notarized for Apple Silicon Macs running macOS 13.5 or later.

1. Drag Gatekeeper to Applications, open it, and choose **Add connection**.
2. Open **Connect an agent**, choose your client, and paste the **Ask your agent** prompt into its chat.
3. Restart the agent session and ask it to run `SELECT 1` through Gatekeeper. Allow access to the connection, then approve the query in the Queue.

The [setup guide](docs/INSTALL.md#desktop-app) covers access, updates, and troubleshooting.

#### Windows

Coming soon

## For agents

Use the app instructions only when `submit_query` requires `target`. Otherwise, ask the user to check the connection.

| Task | Reference |
| --- | --- |
| Set up the Mac app | [Install](docs/INSTALL.md#desktop-app) · [`install-gatekeeper`](skills/install-gatekeeper/SKILL.md) |
| Propose SQL and collect results | [`gatekeeper`](skills/gatekeeper/SKILL.md) · [Targeted requests](packages/service/SERVICE.md#targeted-requests) |
| Check Auto mode and Permissions | [PostgreSQL reads](docs/APP-READS.md) · [Security](SECURITY.md) |
| Check what is not supported yet | [Known limits](docs/LIMITS.md) |
| Trace a query or a connection | [Architecture](docs/ARCHITECTURE.md) · [Service](packages/service/SERVICE.md) |
| Check usage statistics and the daily ping | [Usage data](docs/USAGE-DATA.md) |
| Develop, test, or release | [AGENTS.md](AGENTS.md) · [Development](docs/DEVELOPMENT.md) · [Executor](docs/EXECUTOR.md) · [Releasing](docs/RELEASING.md) |
