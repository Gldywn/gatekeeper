# Gatekeeper in Beekeeper Studio

The Beekeeper Studio plugin and its npm MCP server are deprecated.
The plugin manager installs version 1.3.1. Use the same version of the MCP server and both skills.

[Reinstall the plugin](#1-the-plugin) · [Check the server](#2-the-mcp-server) · [Restore the skills](#3-the-agent-skills) · [Troubleshooting](#troubleshooting) · [Remove the plugin](#removing)

## Requirements

The plugin requires Beekeeper Studio 5.4 or later and Node 22 or later. The skills CLI needs Node 22.20 or later. We tested the plugin on macOS only.

## 1. The plugin

To reinstall Gatekeeper, follow the steps for your version of Beekeeper Studio.

| Beekeeper Studio | How to install Gatekeeper |
|---|---|
| 6.2 and later | Community plugins are off by default, so first turn on **Community Plugins** in **Tools > Manage Plugins > Configure**. Then open **Tools > Manage Plugins > Browse**, find Gatekeeper and click Install. |
| 5.7 to 6.1 | The plugin system ships turned off. Add the two settings under [If the plugin never shows up](#if-the-plugin-never-shows-up) to your user config, restart Beekeeper, then install from **Tools > Manage Plugins**. |
| 5.4 to 5.6 | Install from **Tools > Manage Plugins** if it lists Gatekeeper. Versions 5.4 and 5.5 only list Beekeeper's own plugins, so use the release zip there. |

To install from the release zip instead, download `gatekeeper-1.3.1.zip` from the
[latest release](https://github.com/Gldywn/gatekeeper/releases/latest). Extract its contents
into a folder named exactly `gatekeeper` inside Beekeeper's plugins folder, so that
`manifest.json` sits directly in `gatekeeper/`. Then restart Beekeeper.

| OS | Plugins folder |
|---|---|
| macOS | `~/Library/Application Support/beekeeper-studio/plugins/` |
| Linux | `~/.config/beekeeper-studio/plugins/` |
| Windows | `%APPDATA%\beekeeper-studio\plugins\` |

Beekeeper skips a folder whose name differs from the plugin id, without any error. If Finder
creates an outer `gatekeeper-<version>/` folder when you open the zip, rename it to
`gatekeeper`.

On 6.2 and later, Beekeeper treats a hand-installed Gatekeeper as a community plugin once it can
match the folder to its registry entry, which needs Community Plugins on and a restart. Until
then the plugin manager lists it as unlisted. If it is still unlisted after that restart,
Beekeeper could not reach its registry, and turning on **Unlisted Plugins** lets it load. On
5.7 to 6.1, this route needs only `disabled = false` from the settings below.

## 2. The MCP server

Check the `gatekeeper` entry in your agent’s MCP settings. Use version 1.3.1 of the server.
If the entry is missing, add it using the example for your client. `npx` downloads and caches
the server on first launch. npm 12 blocks dependency install scripts by default. Keep
`--allow-scripts=better-sqlite3` before the package name so npm can build the SQLite
driver. Older npm versions may warn that they don't recognize the flag. You can ignore
that warning.

```bash
# Claude Code
claude mcp add gatekeeper --scope user -- npx -y --allow-scripts=better-sqlite3 @gldywn/gatekeeper-mcp-server@1.3.1
```

```toml
# Codex CLI, in ~/.codex/config.toml
[mcp_servers.gatekeeper]
command = "npx"
args = ["-y", "--allow-scripts=better-sqlite3", "@gldywn/gatekeeper-mcp-server@1.3.1"]
```

For OpenCode, add the entry to `~/.config/opencode/opencode.json`.

```json
{
  "mcp": {
    "gatekeeper": {
      "type": "local",
      "command": ["npx", "-y", "--allow-scripts=better-sqlite3", "@gldywn/gatekeeper-mcp-server@1.3.1"],
      "enabled": true
    }
  }
}
```

Any client that reads `.mcp.json` can use [`.mcp.json.example`](../.mcp.json.example) as is.
`pnpm dlx --allow-build=better-sqlite3 @gldywn/gatekeeper-mcp-server@1.3.1` works in place of `npx`,
with pnpm 10.14 or later. Keep the flag before the package name.
The server needs permission to build its SQLite driver.

If your client reports a closed connection, [check the server log](#if-npx-cannot-start-the-server).

## 3. The agent skills

```bash
npx skills add https://github.com/Gldywn/gatekeeper/tree/v1.3.1
```

Select both `gatekeeper` and `install-gatekeeper` for your agent. If you installed the skills without a version, select the same scope again. Restart your agent session and check that both skills describe the Beekeeper Studio plugin.

## 4. Pairing, once per machine

If the plugin is already paired, skip to [the first query](#5-first-query).
Otherwise, start your agent and ask it to connect to Gatekeeper. Open the pairing link it gives you.
Type the 6-digit code from that page into the plugin
(Tools > Gatekeeper). The code is single-use and lasts about five minutes. While the plugin is
unpaired and your agent has started the server, `http://127.0.0.1:9999/pair` shows the current
code.

## 5. First query

Open the Gatekeeper tab on the connection you want to test. Ask the agent to run `SELECT 1`
through Gatekeeper. Approve the read if prompted. The agent should get one row containing `1`.

The plugin starts in Read mode. Arm Write or Destructive mode as needed for a change.
Each change still needs your approval. A statement Gatekeeper cannot read waits for your
confirmation in any mode, and can change data. To turn on Auto mode, use the lightning icon in
the plugin header or the switch in Settings.

On Beekeeper Studio 6.2 and later, the plugin manager also has a **Read-Only** box for each
plugin, ticked by default. While it is ticked, Beekeeper refuses every write Gatekeeper runs,
whatever mode you armed. To use Write or Destructive mode, untick Read-Only for Gatekeeper in
Tools > Manage Plugins.

## Updating

Use Beekeeper’s plugin manager to update older installations to 1.3.1. Pairing survives the update.

If you installed from the release zip and the plugin manager does not list Gatekeeper,
extract the [new zip](#1-the-plugin) into a new folder. Check that `manifest.json` sits
directly in it. Replace the old `gatekeeper` folder with the new one, name it `gatekeeper`
and restart Beekeeper Studio.

Keep the npm server at 1.3.1. Restart every agent session after changing the MCP entry.

For the plugin skills, repeat the pinned command in [step 3](#3-the-agent-skills) instead of `npx skills update`. An unpinned install can replace both with incompatible versions.

An older install may still have the `update-gatekeeper` skill, which is retired.
Remove it with `npx skills remove update-gatekeeper`, adding `--global` for a global install.

## Removing

1. **Export what you want to keep.** Do it first, while an agent session still runs
   Gatekeeper. The export reads the history through the server. In the plugin's Audit Trail,
   export each connection and period you need (the period starts at the last seven days), and
   check the saved files before going on. They hold the decisions and their counts, never the
   result rows.
2. **MCP server.** If the entry sets `GATEKEEPER_DB`, save that path for step 3.
   `claude mcp get gatekeeper` shows the scope of the Claude Code entry. Remove it at that
   scope with `claude mcp remove gatekeeper --scope <scope>`. For Codex,
   `codex mcp remove gatekeeper` removes the entry in `~/.codex/config.toml`. For other
   clients, and for a project entry, delete it from the config file that holds it. A project's
   `.mcp.json` may be shared with your team through the repository. Removing it there
   removes it for them too. Check each client again, in each project where you used
   Gatekeeper, since an entry in another scope or project can remain. Then close every agent
   session that uses Gatekeeper.
3. **Local state, optional.** Deleting `~/.gatekeeper` removes the capability token and the
   request history for good, kept results included. If you set `GATEKEEPER_DB`, delete that
   database too, with its `-wal` and `-shm` files.
4. **Plugin.** If you saved a key for a Custom server, clear it first with **Remove key** in
   the plugin's Auto mode settings, for each Custom server URL you used. Revoke with its
   provider any key you created only for Gatekeeper. Then uninstall Gatekeeper in
   Tools > Manage Plugins, or delete the `gatekeeper` folder from the plugins folder.
5. **Skills.** Run `npx skills remove gatekeeper install-gatekeeper`, adding `--global` for a
   global install. Add `update-gatekeeper` if an older install still has it.

## Troubleshooting

### If npx cannot start the server

If the client only says the connection closed, run the same `npx` command in a terminal
to see the server error. Look for `Could not locate the bindings file` and paths ending
in `better_sqlite3.node`. If you see both, check that the existing MCP entry includes
`--allow-scripts=better-sqlite3` before the package name. Add it if missing. Keep any
version pin.

If the paths include `_npx/<key>`, changing the flag alone leaves the broken copy
in the cache. With npm 12, find that key with `npm cache npx ls`. Run
`npm cache npx info <key>` to confirm it belongs to Gatekeeper. Remove only that
entry with `npm cache npx rm <key>`. Then restart the client to download a fresh copy.

### If the plugin never shows up

Check the folder name first if you installed from the zip. Then check your Beekeeper Studio
version.

- **6.2 and later.** Turn on **Community Plugins** in Tools > Manage Plugins > Configure, then
  restart. If a hand-installed Gatekeeper still shows as an unlisted plugin after the restart,
  Beekeeper could not reach its registry, so turn on **Unlisted Plugins** too. Without an
  Ultimate licence, these versions allow at most two plugins besides the two bundled with
  Beekeeper, and a plugin you turned off still counts. If Install refuses because that limit is
  reached, or Gatekeeper shows as disabled for that reason, uninstall another plugin first.
- **5.7 to 6.1.** The plugin system and community plugins ship turned off. Add both settings to
  your user config, then restart Beekeeper. A hand-installed Gatekeeper needs only
  `disabled = false`.
- **5.4 and 5.5.** Their plugin manager only lists Beekeeper's own plugins. Install from the
  release zip.

```ini
[pluginSystem]
disabled = false
communityDisabled = false
```

| OS | User config file |
|---|---|
| macOS | `~/Library/Application Support/beekeeper-studio/user.config.ini` |
| Linux | `~/.config/beekeeper-studio/user.config.ini` |
| Windows | `%APPDATA%\beekeeper-studio\user.config.ini` |

### If the agent cannot reach the plugin

Restart the agent session. Check that the `gatekeeper` entry is enabled in the right project or user settings.
If the plugin reports an older server, restart every agent session that uses Gatekeeper.
If `get_connection_info` returns `connected: false`, open the Gatekeeper tab on the intended connection in Beekeeper Studio.

### If pairing fails

A pairing code works once and expires in about five minutes. Reload the pairing page for a fresh code.
If you changed Beekeeper profiles, close the Gatekeeper tab in the previous profile and wait two minutes.
In the new profile, open Gatekeeper and choose **No code yet? Show me one**. Keep the existing data.
