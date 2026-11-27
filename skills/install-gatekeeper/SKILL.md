---
name: install-gatekeeper
description: Install Gatekeeper end to end and leave it working for the agent you run in. You register the MCP server and check the companion gatekeeper skill; the human installs the Beekeeper Studio plugin and types the one-time pairing code, from the exact steps you give them. Use when someone asks to install, set up, finish setting up, update, uninstall or repair Gatekeeper, when the Gatekeeper MCP tools are missing or the server will not connect, or when the plugin has never been installed or paired.
version: 1.0.0 # x-release-please-version
---

# Install Gatekeeper

Gatekeeper is the database harness for AI agents. The agent proposes SQL, which runs once a human approves it in Beekeeper Studio or Auto mode approves an eligible read, and the rows come back. The agent never holds the credentials.

Installing it means putting four pieces in place on one machine. Do your part, verify each piece against something you can observe, and finish with a short, exact list of what only the human can do.

| Piece | What it is | Who does it |
|---|---|---|
| Beekeeper Studio plugin | The approval UI, running inside Beekeeper | The human, from Beekeeper's plugin manager |
| MCP server | `@gldywn/gatekeeper-mcp-server`, launched by the agent's MCP client | You register it; its tools reach the agent in a fresh session |
| `gatekeeper` skill | Teaches an agent to drive the tools well | You check it is there, and add it if it is missing |
| Pairing | A 6-digit code that hands the plugin its capability token | The human types the code, once per machine |

## How to run this install

- **Change only the agent's own setup**: its MCP client config, and the `gatekeeper` skill if it is missing. Never download the plugin, never write into Beekeeper's folders or its config, never edit or delete anything under `~/.gatekeeper`. The plugin, updates and removal are steps for the human: tell them exactly what to do and let them do it.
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

Look for an existing entry first. If there is one, keep it as it is (it may pin a version on purpose) and go to step 3.

**Claude Code** has its own command. `claude mcp get gatekeeper` shows an existing entry. If there is none:

```bash
claude mcp add gatekeeper --scope user -- npx -y @gldywn/gatekeeper-mcp-server
```

`--scope user` makes it available in every project. Use `--scope project` instead if the human wants it only here, which writes a shared `.mcp.json` in the repo. **Check:** `claude mcp get gatekeeper` now shows the entry.

**Codex CLI** has its own command too. `codex mcp get gatekeeper` shows an existing entry, or answers that no server of that name exists. Only in that case, add it, since `add` replaces an entry of the same name:

```bash
codex mcp add gatekeeper -- npx -y @gldywn/gatekeeper-mcp-server
```

It writes the entry to `~/.codex/config.toml`. **Check:** `codex mcp get gatekeeper` now shows it.

**Clients without such a command** take one entry in a JSON file. Read the file first, add the `gatekeeper` key, write it back, then read it again: it must still parse and every server that was there must still be there. Never replace the file.

- **OpenCode**: `opencode.json` or `opencode.jsonc` in `~/.config/opencode/` for every project, or at the project root for one. Keep the file's format and comments. OpenCode 2 also reads this shape; if the file already has `mcp.servers.gatekeeper`, that is an existing entry.

  ```json
  {
    "mcp": {
      "gatekeeper": {
        "type": "local",
        "command": ["npx", "-y", "@gldywn/gatekeeper-mcp-server"],
        "enabled": true
      }
    }
  }
  ```

- **Cursor** (`~/.cursor/mcp.json` for every project, `.cursor/mcp.json` for one) and **anything else that reads a `.mcp.json`** at the project root:

  ```json
  {
    "mcpServers": {
      "gatekeeper": {
        "command": "npx",
        "args": ["-y", "@gldywn/gatekeeper-mcp-server"]
      }
    }
  }
  ```

**Pinning** is the human's choice, so ask. Unpinned, `npx` can pick up a newer release when the agent next starts the server. `@gldywn/gatekeeper-mcp-server@<version>` pins an exact version, so the human chooses when it changes. `pnpm dlx @gldywn/gatekeeper-mcp-server` works in place of `npx -y @gldywn/gatekeeper-mcp-server`.

Do not expect the tools to work yet: a server registered mid-session is not connected in that session.

## Step 3: the companion skill

The `gatekeeper` skill teaches an agent to use the tools well: name the session, wait properly for a human decision instead of ending the turn on a pending query, write an intent a reviewer can approve at a glance. Without it an agent has the tools and none of the protocol.

It probably arrived with this one, since `npx skills add Gldywn/gatekeeper` offers both. Check with `npx skills list`, which reports what is installed where. If it is missing:

```bash
npx skills add Gldywn/gatekeeper                  # interactive, for a human at a keyboard
npx skills add Gldywn/gatekeeper -s gatekeeper -a claude-code -g -y   # non-interactive
```

The agent id for `-a` is `claude-code`, `codex`, `opencode`, `cursor` or `gemini-cli`; `-g` installs for the user rather than the project, `-y` skips the prompts. Pick the id for the harness you are in, and never run the interactive form yourself: it waits for a keypress that never comes.

**Check:** `npx skills list` shows `gatekeeper` for this agent.

## Step 4: the plugin, the human's step

The plugin installs from Beekeeper's own plugin manager. If **Tools > Gatekeeper** already opens the plugin tab, it is in place: skip to step 5. Otherwise give the human the steps for the version from step 1:

- **6.2 and later.** Turn on **Community Plugins** in **Tools > Manage Plugins > Configure**. Then open **Tools > Manage Plugins > Browse**, find Gatekeeper and click Install.
- **5.4 to 6.1.** These versions need a setting or the release zip first. Point them to <https://github.com/Gldywn/gatekeeper/blob/main/docs/INSTALL.md#1-the-plugin>, which they follow themselves.

On 6.2 and later, Beekeeper also keeps a **Read-Only** box per plugin in Tools > Manage Plugins, ticked by default, and refuses every write the plugin runs while it is ticked. Mention it now if the human plans to use Write or Destructive mode: they untick it for Gatekeeper.

**Check:** the human opens **Tools > Gatekeeper** and the plugin tab appears. If it does not, they restart Beekeeper once. If it still does not, the plugin section of the install guide above covers every case.

## Step 5: restart the agent, then pair

The agent session must restart: the MCP client only spawns the server when a session opens, so in this session the Gatekeeper tools do not exist yet, whatever the config says.

Then pairing, which is a one-off per machine. In the new session, call any Gatekeeper tool (`get_connection_info` is the cheapest) or ask for something that needs the database. Until the plugin is paired, every tool answers with a 6-digit code. Give that code to the human and ask them to type it into the Gatekeeper tab in Beekeeper. It is single use, lasts about five minutes, and `http://127.0.0.1:9999/pair` always shows the current one. **Do not open that page yourself**: the code has to cross a channel a web page cannot observe, which is exactly what makes the pairing safe, and the human reading it with their own eyes is the point.

Nothing answers on port 9999 until an agent has started the server at least once, so the order matters: open the plugin before that and it says so, rather than showing a pairing field it cannot honour.

## Step 6: prove it works end to end

Pairing proves the channel. One approved query proves the whole loop, and it walks the human through the card they will be approving from now on. With the `gatekeeper` skill loaded:

1. `set_session_label` with something like `Gatekeeper install check`.
2. `get_connection_info`: expect `connected: true` and the connection the human has open in Beekeeper.
3. Propose `SELECT 1` with the intent `Confirm the Gatekeeper approval loop works end to end after the install.` It appears in the plugin, the human approves, one row comes back.

Then set expectations: reads are always allowed, a write only runs once the human arms Write mode in the plugin, and a destructive statement only under Destructive mode. Those modes are ephemeral and reset on a connection switch. On macOS the first pending query also raises a desktop notification, and macOS asks for permission the first time: allow it, or banners stop for good and the only symptom is a chime with nothing on screen.

## Always finish with the handoff

Whatever happened, close with a short report the human can act on without re-reading the session. Keep it to what you actually observed:

```
Gatekeeper install

Done
- MCP server registered with claude mcp add (user scope)
- gatekeeper skill present for Claude Code

Your turn, in this order
1. In Beekeeper Studio, turn on Community Plugins in Tools > Manage Plugins > Configure.
   Then open Tools > Manage Plugins > Browse, find Gatekeeper and click Install.
2. Open Tools > Gatekeeper. The tab should appear (restart Beekeeper once if it does not).
3. Restart this agent session.
4. Say "finish the Gatekeeper pairing" and I will get you the 6-digit code.

I could not do
- Nothing.
```

Anything you were blocked on goes under the last heading with the exact command, where to run it, and what success looks like.

## Updating and removing

These are the human's steps. Give them as written; do not run them yourself.

**Update.** Each piece updates on its own:

- **Plugin**: in Beekeeper's plugin manager, Tools > Manage Plugins. A plugin installed from the release zip that the plugin manager does not list updates the way it was installed, from the [install guide](https://github.com/Gldywn/gatekeeper/blob/main/docs/INSTALL.md#1-the-plugin). Then restart Beekeeper.
- **MCP server**: unpinned, `npx` can pick up a newer release when the agent next starts it. Pinned, change the version in the MCP config. Either way, restart every agent session that uses Gatekeeper, not only this one: they share the broker port, and the server of an old session keeps answering the plugin until it exits.
- **Skills**: `npx skills update`, which asks whether to update the project or the global install.

The pairing survives an update: the plugin keeps its token in Beekeeper's storage, not in its folder.

**Remove.**

- **Plugin**: uninstall Gatekeeper in Tools > Manage Plugins.
- **MCP server**: `claude mcp remove gatekeeper --scope user` for Claude Code, `codex mcp remove gatekeeper` for Codex, or delete the `gatekeeper` entry from the client's config.
- **Local state**: delete `~/.gatekeeper`, which holds the capability token and the request history.
- **Skills**: `npx skills remove gatekeeper install-gatekeeper --global` for a global install, without `--global` for a project one.
