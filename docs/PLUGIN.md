# Gatekeeper in Beekeeper Studio

The Beekeeper Studio plugin and its npm MCP server are deprecated. They get no new version.
Existing installations keep working. For anything new, use the [desktop app](INSTALL.md).

The [1.3.1 guide](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/INSTALL.md) stays the
full reference for setup, pairing and use. This page covers what has changed since.

## 1. The plugin

Install or reinstall it as the
[1.3.1 guide](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/INSTALL.md#1-the-plugin)
describes. Its zip is still in the
[latest release](https://github.com/Gldywn/gatekeeper/releases/latest).

## 2. The MCP server

The last version is 1.3.1. Pin it in your agent's MCP settings.

```bash
npx -y --allow-scripts=better-sqlite3 @gldywn/gatekeeper-mcp-server@1.3.1
```

The [1.3.1 guide](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/INSTALL.md#2-the-mcp-server)
has the entry for each client. If the server does not start, see
[If npx cannot start the server](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/INSTALL.md#if-npx-cannot-start-the-server).

## 3. The agent skills

The skills on `main` are for the desktop app and do not work with the plugin. Install the two
that do from the frozen tag, then restart your agent session.

```bash
npx skills add https://github.com/Gldywn/gatekeeper/tree/v1.3.1
```

## Updating

Let Beekeeper Studio's plugin manager update the plugin. Keep the MCP server at 1.3.1. For the
skills, repeat the command [above](#3-the-agent-skills). `npx skills update` can replace a skill
installed without a version with the one for the desktop app. Then restart every agent session
that uses Gatekeeper. Pairing survives the update.

If you installed from the zip, replace the `gatekeeper` folder with the contents of the
[new zip](https://github.com/Gldywn/gatekeeper/releases/latest) and restart Beekeeper Studio.

## Removing

Export the Audit Trail first, while an agent session still runs Gatekeeper. The export needs the
server. Then follow the
[1.3.1 guide](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/INSTALL.md#removing).

## If the plugin never shows up

It depends on your version of Beekeeper Studio, a setting and, for a zip, the folder name. The
[1.3.1 guide](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/INSTALL.md#if-the-plugin-never-shows-up)
covers each case.
