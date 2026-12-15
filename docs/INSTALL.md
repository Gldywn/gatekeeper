# Install

The fastest route is the `install-gatekeeper` skill (see the [README](../README.md#getting-started)).
This page is the manual route, step by step, and what to check when something does not show up.

Gatekeeper has three pieces, released together under one version:

| Piece | What it does | Where it runs |
|---|---|---|
| **Beekeeper Studio plugin** | Shows each proposed query, classifies its risk, runs Auto mode, executes the query on your connection once approved | Inside Beekeeper Studio |
| **MCP server** | The tools an agent calls to propose a query and collect its result | On your machine, started by your agent |
| **Agent skill** | Teaches an agent how to use those tools | In your agent's skills folder |

## Requirements

Beekeeper Studio 5.4 or later and Node 22 or later. There is no background service to install.
Your agent starts the server when its session opens, and the server exits when that session
ends.

Gatekeeper is developed and tested on macOS. Windows and Linux are not tested yet. Both are
expected to work, without desktop notifications. Reports from either platform are welcome.

## 1. The plugin

Gatekeeper is listed in Beekeeper's community plugin registry. How to reach it depends on your
Beekeeper Studio version.

| Beekeeper Studio | How to install Gatekeeper |
|---|---|
| 6.2 and later | Community plugins are off by default, so first turn on **Community Plugins** in **Tools > Manage Plugins > Configure**. Then open **Tools > Manage Plugins > Browse**, find Gatekeeper and click Install. |
| 5.7 to 6.1 | The plugin system ships turned off. Add the two settings under [If the plugin never shows up](#if-the-plugin-never-shows-up) to your user config, restart Beekeeper, then install from **Tools > Manage Plugins**. |
| 5.4 to 5.6 | Install from **Tools > Manage Plugins** if it lists Gatekeeper. Versions 5.4 and 5.5 only list Beekeeper's own plugins, so use the release zip there. |

To install from the release zip instead, download `gatekeeper-<version>.zip` from the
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

Register the server with your agent. This also installs it, since `npx` downloads and caches
it on first launch. npm 12 blocks dependency install scripts by default. Keep
`--allow-scripts=better-sqlite3` before the package name so npm can build the SQLite
driver. Older npm versions may warn that they don't recognize the flag. You can ignore
that warning.

```bash
# Claude Code
claude mcp add gatekeeper --scope user -- npx -y --allow-scripts=better-sqlite3 @gldywn/gatekeeper-mcp-server
```

```toml
# Codex CLI, in ~/.codex/config.toml
[mcp_servers.gatekeeper]
command = "npx"
args = ["-y", "--allow-scripts=better-sqlite3", "@gldywn/gatekeeper-mcp-server"]
```

For OpenCode, in `~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "gatekeeper": {
      "type": "local",
      "command": ["npx", "-y", "--allow-scripts=better-sqlite3", "@gldywn/gatekeeper-mcp-server"],
      "enabled": true
    }
  }
}
```

Any client that reads `.mcp.json` can use [`.mcp.json.example`](../.mcp.json.example) as is.
`pnpm dlx --allow-build=better-sqlite3 @gldywn/gatekeeper-mcp-server` works in place of `npx`,
with pnpm 10.14 or later. Keep the flag before the package name: pnpm 10 and later do not run a
dependency's build script unless it is allowed, and the server cannot start without that build.
Pin a version
(`@gldywn/gatekeeper-mcp-server@<version>`) if you want to control updates, once npm serves it:
`npm view @gldywn/gatekeeper-mcp-server@<version> version`, with the version number, prints it
back. Without a pin, a
later launch can pick up a new release.

If your client reports a closed connection, [check the server log](#if-npx-cannot-start-the-server).

## 3. The agent skill

```bash
npx skills add Gldywn/gatekeeper
```

The skills CLI needs Node 22.20 or later. It asks which agents to install for and whether to
install globally. It works with Claude Code, Codex, Cursor and others. It offers two skills,
`gatekeeper` (how to use the tools) and `install-gatekeeper`.

## 4. Pairing, once per machine

Start your agent and ask it for anything that needs the database. Until the plugin is paired,
your agent gives you a link to the pairing page. Open the link in your browser.
Type the 6-digit code from that page into the plugin
(Tools > Gatekeeper). The code is single-use and lasts about five minutes. While the plugin is
unpaired and your agent has started the server, `http://127.0.0.1:9999/pair` shows the current
code.

## 5. First query

Ask your agent for something that needs the database. The query appears in the plugin, you
approve it, and the result goes back to the agent. Reads can be approved in Read mode, the
default. A statement classified as a write needs Write or Destructive mode armed, and each
write still needs your approval. A statement Gatekeeper cannot read waits for your
confirmation in any mode, and can change data. To turn on Auto mode, use the lightning icon in
the plugin header or the switch in Settings.

On Beekeeper Studio 6.2 and later, the plugin manager also has a **Read-Only** box for each
plugin, ticked by default. While it is ticked, Beekeeper refuses every write Gatekeeper runs,
whatever mode you armed. To use Write or Destructive mode, untick Read-Only for Gatekeeper in
Tools > Manage Plugins.

## Updating

Each piece updates on its own. From 1.2 on, a plugin and a server one minor version apart keep
working. The plugin's Settings, under Version, shows which side is behind.

- **Plugin.** Update it in Beekeeper's plugin manager, Tools > Manage Plugins. A plugin
  installed from the release zip that the plugin manager does not list updates from the new
  zip: extract it into a new folder, check that `manifest.json` sits directly in it, then
  replace the `gatekeeper` folder with it. Restart Beekeeper.
- **MCP server.** If your `npx` entry lacks `--allow-scripts=better-sqlite3`, add it before
  the package name. Keep any version pin when adding the flag.
  Without a pinned version, `npx` can pick up a newer release when your agent
  next starts the server. With a pinned version, change it in your MCP config, but only once
  npm serves it: `npm view @gldywn/gatekeeper-mcp-server@<version> version`, with the new
  version number, prints it back. A release can show on GitHub a little before npm serves it,
  so keep the old pin until then. If your MCP entry runs a `gatekeeper-mcp-server` you
  installed globally, update that package instead. Then restart
  every agent session that uses Gatekeeper. They share the broker port, and the server of an
  old session keeps answering the plugin until it exits.

  With `pnpm dlx`, a new server reaches you later than the plugin. pnpm 11 and later wait
  24 hours before they use a newly published version (`minimumReleaseAge`, 1440 minutes by
  default). pnpm 12 can also keep starting the server it cached for up to another day
  (`dlxCacheMaxAge`). Beekeeper updates the plugin when it starts, unless Auto-update is
  unticked for Gatekeeper in Tools > Manage Plugins. A new major version, or a security release
  that says so, needs both updated together: keep Auto-update unticked for it and follow the
  order its release notes give. To skip the 24-hour wait, add
  `@gldywn/gatekeeper-mcp-server` to
  [`minimumReleaseAgeExclude`](https://pnpm.io/settings/dependency-resolution#minimumreleaseageexclude)
  in pnpm's [global `config.yaml`](https://pnpm.io/configuring#global-configuration).
  Release age settings in a project's own `pnpm-workspace.yaml` replace the global ones for
  agent sessions opened in that project.
- **Skills.** Run `npx skills update gatekeeper install-gatekeeper`. Naming them leaves your
  other skills alone.

An update keeps the pairing. The plugin keeps its token in Beekeeper's storage, not in its
folder.

**The host lease (1.2.0).** The version that lets one server serve several hosts, one at a time,
changes what the plugin and the server say to each other, with no compatibility either way.
Update the plugin and the server together, then restart every agent session that uses
Gatekeeper. A plugin from before it shows as connected with nothing to approve, and the server
logs that it refused it; a newer plugin cannot reach an older server. Every agent session's
server must run the new version, since an older one that takes the broker port over answers
the old way. On its first start after the update, the plugin waits until no request an older
plugin claimed is still held (at most 30 seconds); a query that older plugin was running then
ends as failed, `execution_unknown`. If Beekeeper cannot read the connection at that first
start, the plugin waits for its next connection read, a few seconds, before it serves its
queue.

An older install may still have the `update-gatekeeper` skill, which is retired.
Remove it with `npx skills remove update-gatekeeper`, adding `--global` for a global install.

## Removing

1. **Export what you want to keep.** Do it first, while an agent session still runs
   Gatekeeper: the export reads the history through the server. In the plugin's Audit Trail,
   export each connection and period you need (the period starts at the last seven days), and
   check the saved files before going on. They hold the decisions and their counts, never the
   result rows.
2. **MCP server.** If the entry sets `GATEKEEPER_DB`, note that path first: step 3 needs it.
   `claude mcp get gatekeeper` shows the scope of the Claude Code entry. Remove it at that
   scope with `claude mcp remove gatekeeper --scope <scope>`. For Codex,
   `codex mcp remove gatekeeper` removes the entry in `~/.codex/config.toml`. For other
   clients, and for a project entry, delete it from the config file that holds it. A project's
   `.mcp.json` may be shared with your team through the repository: removing the entry there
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

## If npx cannot start the server

If the client only says the connection closed, run the same `npx` command in a terminal
to see the server error. Look for `Could not locate the bindings file` and paths ending
in `better_sqlite3.node`. If you see both, check that the existing MCP entry includes
`--allow-scripts=better-sqlite3` before the package name. Add it if missing. Keep any
version pin.

If the paths include `_npx/<key>`, changing the flag alone leaves the broken copy
in the cache. With npm 12, find that key with `npm cache npx ls`. Run
`npm cache npx info <key>` to confirm it belongs to Gatekeeper. Remove only that
entry with `npm cache npx rm <key>`. Then restart the client to download a fresh copy.

## If the plugin never shows up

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

More cases (the server does not start, pairing refused, a lost pairing) are in the install
skill's [troubleshooting](../skills/install-gatekeeper/TROUBLESHOOTING.md).
