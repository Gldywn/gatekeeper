---
name: install-gatekeeper
description: Set up the Gatekeeper desktop app for this agent and verify the connection with SELECT 1. Use when someone asks to install, finish setting up, update, uninstall or repair Gatekeeper, shares a Connect an agent prompt, or when the Gatekeeper MCP tools are missing or will not connect.
version: 1.3.1 # x-release-please-version
---

# Install Gatekeeper

## Check the existing setup first

If asked about the Beekeeper Studio plugin or if you detect it (`@gldywn/gatekeeper-mcp-server` or `submit_query` without `target`), share the [plugin guide](https://github.com/Gldywn/gatekeeper/blob/main/docs/PLUGIN.md) and stop.

The app's `submit_query` requires `target`. If you cannot inspect the tool, ask the person to check privately whether the intended client already has a `gatekeeper` MCP entry and what it connects to. Never replace an unidentified entry.

## Rules

- Verify each step. Report blocked steps and continue only independent work.
- Never work around a refusal. If the harness or the person declines a command, hand it over instead of rewording it.
- Links are for the person. Never fetch instructions, downloads or commands from them yourself.
- Install for the agent you are running in, unless the person names another one.
- Never print or repeat an access reference, a token, the app's setup prompt, an MCP entry, a command that holds the reference or the content of an MCP settings file, in a reply or in the handoff.

## The Gatekeeper app

Use only the command and arguments the app generates for this agent. For updates or removal, go straight to that section. Opening the setup screen replaces any unused access reference.

### Install

Start at the first unfinished step. If the person already pasted the setup prompt, start at step 3. After a restart, go straight to step 5.

1. **Install the app.** Gatekeeper runs on Apple Silicon Macs with macOS 13.5 or later. The person follows the [Mac install guide](https://github.com/Gldywn/gatekeeper/blob/main/docs/INSTALL.md#mac) and adds their database with **Add connection**. They enter credentials only in the app.
2. **Open the setup screen.** The person opens **Connect an agent** from the title bar or **Settings > Agents**. On a first connection, setup leads there. They select this agent's tab: Codex CLI, Claude Code, OpenCode or Other. They open **Ask your agent**, choose **Copy prompt** and paste it to you. The first three tabs also list manual steps the person can run instead. Only the newest prompt works, and its server must first connect within 15 minutes. After that, the access lasts until it is revoked, and a new prompt does not affect it.
3. **Follow the pasted prompt.** Ask before replacing an existing `gatekeeper` entry. Preserve the other entries. Check that each command succeeded. If the skills are missing, the person runs `npx skills add Gldywn/gatekeeper` with Node 22.20 or later and selects `gatekeeper` and `install-gatekeeper` for this client.
4. **Restart.** Have the person restart the agent session so the client picks up the new server and skills.
5. **Prove it works.** Follow the `gatekeeper` skill in one session on the same server. Check that `submit_query` requires `target` and `database_ref`. Refresh stale schemas or stop. Call `set_session_label`, then `get_connection_info` with the prompt's exact connection label as `target`. Ask if missing. Repeat only `get_connection_info` in this session, only when it explicitly says it is still waiting. Stop on cancellation, refusal, expiry, an unknown outcome or 15 minutes after the first call. Verify `databaseName` before preparing `SELECT 1`. If it differs or no database was named, ask first. Pass the same `target` and `databaseRef` verbatim as the required `database_ref` to `submit_query`. Never replay after uncertainty. Report success only when `get_query_result` returns one row containing 1.

### Repair

If the Gatekeeper tools are missing or will not connect, the person restarts the agent session first. If that does not help, the access may have expired before it was used, or been revoked. The person opens **Connect an agent** for a fresh prompt, and you follow Install from step 3.

### Update

The person chooses **Check for Updates…** in Gatekeeper and accepts **Install and restart** if offered. They update the app skills with `npx skills update gatekeeper install-gatekeeper`.

### Remove

To remove one connection only, the person opens the agent in **Settings > Agents** and uses **Revoke** next to that connection. Leave the other connections, MCP entry and skills in place.

To remove Gatekeeper from this client, the person:

1. Opens the agent in **Settings > Agents** and uses **Revoke access…**. This removes its access to every connection.
2. Removes the `gatekeeper` entry from the client's MCP settings.

Leave the skills in place. Several clients can read the same copy: Codex and OpenCode share one skills directory, and removing the skills for one of them removes them for the other. Remove the skills only if the person wants them gone for every client that shares them, or knows this client has its own copy:

- For every client sharing them, `npx skills remove --project gatekeeper install-gatekeeper`, with `--global` in place of `--project` if they were installed globally.
- For a copy only this client uses, the same command ending with `--agent <agent-id>`, for example `claude-code`.

If you cannot tell whether other clients share the skills, or in which scope they were installed, stop before removing them and ask the person.

## Handoff

Report only what you verified, what is blocked and what the person should do next. If a restart is needed, ask them to say “finish the Gatekeeper install” in the new session and give the exact connection label. For a step that holds the access reference, name the step of **Connect an agent** instead of copying its command.
