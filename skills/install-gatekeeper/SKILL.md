---
name: install-gatekeeper
description: Install Gatekeeper end to end and leave it working for the agent you run in. You register the MCP server through the client's own command, or give the human the entry to paste, and check the companion gatekeeper skill; the human installs the Beekeeper Studio plugin and types the one-time pairing code, from the exact steps you give them. Use when someone asks to install, set up, finish setting up, update, uninstall or repair Gatekeeper, when the Gatekeeper MCP tools are missing or the server will not connect, or when the plugin has never been installed or paired.
version: 1.2.0 # x-release-please-version
---

# Install Gatekeeper

Gatekeeper is the database harness for AI agents. The agent proposes SQL, which runs once a human approves it in Beekeeper Studio or Auto mode approves an eligible read, and the rows come back. The agent never holds the credentials.

Installing it means putting four pieces in place on one machine. Do your part, verify each piece against something you can observe, and finish with a short, exact list of what only the human can do.

| Piece | What it is | Who does it |
|---|---|---|
| Beekeeper Studio plugin | The approval UI, running inside Beekeeper | The human, from Beekeeper's plugin manager |
| MCP server | `@gldywn/gatekeeper-mcp-server`, launched by the agent's MCP client | You register it with the client's own command, or the human pastes the entry; its tools reach the agent in a fresh session |
| `gatekeeper` skill | Teaches an agent to drive the tools well | You check it is there; the human adds it if it is missing |
| Pairing | A 6-digit code that hands the plugin its capability token | The human reads it on the pairing page and types it, once per machine |

## How to run this install

- **Asked to update or remove Gatekeeper?** That is not an install. Go straight to [Updating and removing](#updating-and-removing) and stop there.
- **Change only the agent's MCP client config, and only through the client's own command.** A config held in a JSON file is the human's to edit: never open it yourself. Never download the plugin or a skill, never write into Beekeeper's folders or its config, never edit or delete anything under `~/.gatekeeper`. The plugin, updates and removal are steps for the human: tell them exactly what to do and let them do it.
- **Never fake a step.** Every step below ends with a check. If the check fails or the step is blocked (no network, a sandbox, a refused permission), stop that step, keep going with the ones that do not depend on it, and record the blocked one for the handoff with the exact command and what success looks like.
- **Never work around a refusal.** If the harness or the human declines a command, hand it over instead of rewording it.
- **Install for the agent you are running in**, unless the human names another one. If you cannot tell which harness you are in, ask rather than assume; step 2 depends on the answer.
- **When something misbehaves, read [TROUBLESHOOTING.md](TROUBLESHOOTING.md)**, next to this file: the server that will not start, missing tools, pairing codes that come back refused, approval prompts on every poll. The normal path never needs it.

## Step 1: prerequisites

**Platform.** `uname -s` gives `Darwin` (macOS), `Linux`, or a `MINGW`/`MSYS` string under Git Bash on Windows. Say the matching line to the human now:

- **macOS**: supported. This is where Gatekeeper is developed and tested.
- **Linux** and **Windows**: **not tested.** Nothing in the code is macOS-specific, so they are expected to work, but that is not verified. Say so, install anyway, and ask them to report back either way. Off macOS there is no desktop notification, so the plugin tab is the only sign of a pending query.

**Node 22 or newer**, because the MCP server runs on it: `node -v`. If it is missing or older, that is the human's to fix.

**Beekeeper Studio 5.4 or newer.** On macOS, read the version:

```bash
defaults read "/Applications/Beekeeper Studio.app/Contents/Info" CFBundleShortVersionString
```

Elsewhere, or if that finds nothing, ask the human (Help > About in the app). If Beekeeper is not installed, say so and stop the install there: it holds the database connection, so nothing else is useful without it. Point them at <https://www.beekeeperstudio.io/get> or <https://github.com/beekeeper-studio/beekeeper-studio/releases>.

## Step 2: register the MCP server with the agent

There is no service to install and nothing to start by hand. `npx` fetches and caches the server on first launch, and the agent's MCP client starts it when a session opens and stops it when the session ends.

Look for an existing entry first, in every scope the client reads (for a JSON file, the human looks). If there is one, do not change it. Note its scope and its command for the handoff (the executable and the package with its pin, never its environment or credentials). If it does not run `@gldywn/gatekeeper-mcp-server`, is disabled, or sits only in this project while the human wants Gatekeeper everywhere, ask them what to do. Do the same if you cannot tell where it is defined. If the existing `npx` entry lacks `--allow-scripts=better-sqlite3`, ask the human in the handoff to add it before the package name and keep any version pin. Then go to step 3.

For new `npx` entries, keep `--allow-scripts=better-sqlite3` before the package name. npm 12 needs it to build the SQLite driver. Older npm versions may warn that they don't recognize the flag. You can ignore that warning.

**Claude Code** has its own command. `claude mcp get gatekeeper` shows an existing entry. If there is none:

```bash
claude mcp add gatekeeper --scope user -- npx -y --allow-scripts=better-sqlite3 @gldywn/gatekeeper-mcp-server
```

`--scope user` makes it available in every project. Use `--scope project` instead if the human wants it only here, which writes a shared `.mcp.json` in the repo. **Check:** `claude mcp get gatekeeper` now shows the entry.

**Codex CLI** has its own command too. `codex mcp get gatekeeper` shows an existing entry, or answers that no server of that name exists. Only in that case, add it, since `add` replaces an entry of the same name:

```bash
codex mcp add gatekeeper -- npx -y --allow-scripts=better-sqlite3 @gldywn/gatekeeper-mcp-server
```

It writes the entry to `~/.codex/config.toml`. **Check:** `codex mcp get gatekeeper` now shows it.

**Clients configured by a JSON file**, with no such command, are the human's to edit. Never open or edit that file yourself: other entries in it can hold tokens. Give the human the entry below for their client and the exact file path, and ask them to paste the `gatekeeper` key under the key shown, keeping every other entry, unless the file already has a `gatekeeper` entry. **Check:** the Gatekeeper tools are there after the restart in step 5.

- **OpenCode**: `opencode.json` or `opencode.jsonc` in `~/.config/opencode/` for every project, or at the project root for one, under `mcp`. The human uses the file they already have rather than creating a second one. OpenCode 2 also reads this shape; an existing `mcp.servers.gatekeeper` counts as an entry.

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

- **Cursor** (`~/.cursor/mcp.json` for every project, `.cursor/mcp.json` for one) and **anything else that reads a `.mcp.json`** at the project root, under `mcpServers`:

  ```json
  {
    "mcpServers": {
      "gatekeeper": {
        "command": "npx",
        "args": ["-y", "--allow-scripts=better-sqlite3", "@gldywn/gatekeeper-mcp-server"]
      }
    }
  }
  ```

Register it unpinned, as above, without asking about a version. A human who wants to pin one follows <https://github.com/Gldywn/gatekeeper/blob/main/docs/INSTALL.md#2-the-mcp-server>. With pnpm 10.14 or later, `pnpm dlx --allow-build=better-sqlite3 @gldywn/gatekeeper-mcp-server` works in place of the full `npx` command. Keep `--allow-build=better-sqlite3` before the package name so pnpm can build the SQLite driver.

Do not expect the tools to work yet: a server registered mid-session is not connected in that session.

## Step 3: the companion skill

The `gatekeeper` skill teaches an agent to use the tools well: name the session, wait properly for a human decision instead of ending the turn on a pending query, write an intent a reviewer can approve at a glance. Without it an agent has the tools and none of the protocol.

It probably arrived with this one, since `npx skills add Gldywn/gatekeeper` offers both. **Check:** `gatekeeper` is among the skills available to you.

If it is missing, installing it is the human's step. Give them this command for a terminal, with the agent id of the harness you are in (`claude-code`, `codex`, `opencode`, `cursor` or `gemini-cli`):

```bash
npx skills add Gldywn/gatekeeper -s gatekeeper -a <agent-id> -g
```

`-g` installs it for the user rather than the project, and the CLI asks them to confirm. It needs Node 22.20 or newer. The skill becomes available to you after the restart in step 5: check it then.

## Step 4: the plugin, the human's step

The plugin installs from Beekeeper's own plugin manager. If **Tools > Gatekeeper** already opens the plugin tab, it is in place: skip to step 5. Otherwise give the human the steps for the version from step 1:

- **6.2 and later.** Turn on **Community Plugins** in **Tools > Manage Plugins > Configure**. Then open **Tools > Manage Plugins > Browse**, find Gatekeeper and click Install.
- **5.4 to 6.1.** These versions need a setting or the release zip first. Point them to <https://github.com/Gldywn/gatekeeper/blob/main/docs/INSTALL.md#1-the-plugin>, which they follow themselves.

On 6.2 and later, Beekeeper also keeps a **Read-Only** box per plugin in Tools > Manage Plugins, ticked by default, and refuses every write the plugin runs while it is ticked. Mention it now if the human plans to use Write or Destructive mode: they untick it for Gatekeeper.

**Check:** the human opens **Tools > Gatekeeper** and the plugin tab appears. If it does not, they restart Beekeeper once. If it still does not, <https://github.com/Gldywn/gatekeeper/blob/main/docs/INSTALL.md#if-the-plugin-never-shows-up> covers every case.

## Step 5: restart the agent, then pair

The agent session must restart: the MCP client only spawns the server when a session opens, so in this session the Gatekeeper tools do not exist yet, whatever the config says.

Then pairing, which is a one-off per machine. In the new session, call any Gatekeeper tool (`get_connection_info` is the cheapest) or ask for something that needs the database. Until the plugin is paired, every tool answers with a link to the pairing page. Reply with only that link and wait for confirmation. **Never open or fetch that page yourself.** The human opens it and types the 6-digit code into the Gatekeeper tab in Beekeeper. The code is single-use and lasts about five minutes.

Nothing answers on port 9999 until an agent has started the server at least once, so the order matters: open the plugin before that and it says so, rather than showing a pairing field it cannot honour.

## Step 6: prove it works end to end

Pairing proves the channel. One approved query proves the whole loop, and it walks the human through the card they will be approving from now on. With the `gatekeeper` skill loaded:

1. `set_session_label` with something like `Gatekeeper install check`.
2. `get_connection_info`: expect the connection the human has open in Beekeeper, not `connected: false`.
3. Propose `SELECT 1` with the intent `Confirm the Gatekeeper approval loop works end to end after the install.` It appears in the plugin, the human approves, one row comes back.

Then set expectations: reads are always allowed, a statement Gatekeeper classifies as a write only runs once the human arms Write mode in the plugin, and a destructive one only under Destructive mode. Those modes are ephemeral and reset on a connection switch. A statement Gatekeeper cannot read waits for the human to confirm it in any mode, and can change data, so the human reads its SQL before running it. On macOS the first pending query also raises a desktop notification, and macOS asks for permission the first time: allow it, or banners stop for good and the only symptom is a chime with nothing on screen.

## Always finish with the handoff

Whatever happened, close with a short report the human can act on without re-reading the session. Keep it to what you actually observed:

```
Gatekeeper install

Done
- MCP server registered with claude mcp add (user scope): npx -y --allow-scripts=better-sqlite3 @gldywn/gatekeeper-mcp-server
- gatekeeper skill available to this agent

Your turn, in this order
1. In Beekeeper Studio, turn on Community Plugins in Tools > Manage Plugins > Configure.
   Then open Tools > Manage Plugins > Browse, find Gatekeeper and click Install.
2. Open Tools > Gatekeeper. The tab should appear (restart Beekeeper once if it does not).
3. Restart this agent session.
4. Say "finish the Gatekeeper pairing" and I will give you the pairing link.

I could not do
- Nothing.
```

Anything you were blocked on goes under the last heading with the exact command, where to run it, and what success looks like.

## Updating and removing

These are the human's steps. Do not run them yourself: give the human the guide's section and answer their questions about it.

- **Update**: <https://github.com/Gldywn/gatekeeper/blob/main/docs/INSTALL.md#updating>. The plugin updates in Beekeeper's plugin manager, the MCP server through its MCP entry, and the skills through the skills CLI; the guide has the exact steps. Every agent session that uses Gatekeeper restarts afterwards. The pairing survives an update.
- **Remove**: <https://github.com/Gldywn/gatekeeper/blob/main/docs/INSTALL.md#removing>. Its first step, exporting the Audit Trail, needs an agent session that still runs Gatekeeper, so the human does it before anything else.
