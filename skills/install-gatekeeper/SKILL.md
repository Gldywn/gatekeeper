---
name: install-gatekeeper
description: Install Gatekeeper end to end and leave it working for the agent you run in. Gatekeeper runs either as the Gatekeeper app or as the lighter Beekeeper Studio plugin, never both. You first find out which one the person uses, then follow only that one's steps. Use when someone asks to install, set up, finish setting up, update, uninstall or repair Gatekeeper, or when the Gatekeeper MCP tools are missing or will not connect.
version: 1.3.1 # x-release-please-version
---

# Install Gatekeeper

Gatekeeper lets an agent propose SQL that runs only once a person approves it, or once Auto mode approves an eligible read. The agent never holds the database credentials.

Gatekeeper has two separate modes. A person uses one or the other, never both.

- **The Gatekeeper app.** A Mac app that holds the database connections, shows the approvals and hosts one MCP service for every agent.
- **The Beekeeper Studio plugin.** A lighter mode. Each agent starts its own MCP server from npm, and approved SQL runs in Beekeeper Studio. This mode is frozen: its MCP server and its skills stay at 1.3.1, and the plugin build at 1.3.2.

## Rules

- Never fake a step. Each step ends with a check. If a check fails or a step is blocked, go on with the steps that do not depend on it and list the blocked one in the handoff.
- Never work around a refusal. If the harness or the person declines a command, hand it over instead of rewording it.
- Links are for the person. Never fetch instructions, downloads or commands from them yourself.
- Install for the agent you are running in, unless the person names another one.
- Never print or repeat an access reference, a token, the app's setup prompt, an MCP entry, a command that holds the reference or the content of an MCP settings file, in a reply or in the handoff.

## Step 1: find out the mode

If the Gatekeeper tools are available to you, look at `submit_query`. If it requires `target`, the person uses the app. If it does not, they use the plugin. Otherwise ask the person which one they use. If they use neither yet, ask which one they want: the Gatekeeper app, or the lighter plugin for Beekeeper Studio.

Follow only the section for that mode. Never mix servers, skills or steps from the two modes.

## The Gatekeeper app

The app writes the setup for each agent itself, with an access reference that belongs to that agent. Never build the MCP entry yourself. Asked to update or remove Gatekeeper, go straight to that part below: opening the setup screen again is not needed, and it replaces any unused access reference.

### Install

1. **Install the app.** Gatekeeper runs on macOS 13.5 or later. If it is not installed, the person downloads it from <https://github.com/Gldywn/gatekeeper/releases/latest>. In Gatekeeper, they add their database with **Add connection**.
2. **Open the setup screen.** The person opens **Connect an agent** in Gatekeeper, from the connection or from **Settings > Agents**, and selects this agent's tab: Codex CLI, Claude Code, OpenCode or Other. They copy **Ask your agent** and paste it to you. The first three tabs also list manual steps the person can run instead. Only the newest prompt's access reference works, and the new server must first connect within 15 minutes of the screen showing it. Once it has connected, the reference keeps working until it is revoked, and a new prompt does not affect it.
3. **Follow the pasted prompt as written.** It adds the MCP server and asks for `SELECT 1` on the connection. Check that each command succeeded. If the client already has a `gatekeeper` entry, ask the person before replacing it. If the prompt did not install the `gatekeeper` skill and you don't have it, the person installs it with `npx skills add Gldywn/gatekeeper`.
4. **Restart.** A server added during a session connects only in a new session. The person restarts the agent session.
5. **Prove it works.** In the new session, load the `gatekeeper` skill, set a session label and propose `SELECT 1` with the connection's exact name as `target`. The person allows the agent in Gatekeeper. The query then waits for their approval, unless Auto mode approves it. Report success only once the result holds one row with 1.

### Repair

If the Gatekeeper tools are missing or will not connect, the person restarts the agent session first. If that does not help, the access may have expired before it was used, or been revoked. The person opens **Connect an agent** for a fresh prompt, and you follow Install from step 3.

### Update

Gatekeeper updates itself. The person updates the skills with `npx skills update gatekeeper install-gatekeeper`.

### Remove

To remove one connection only, the person opens the agent in **Settings > Agents** and uses **Revoke** next to that connection. Leave the other connections, MCP entry and skills in place.

To remove Gatekeeper from this client, the person:

1. Opens the agent in **Settings > Agents** and uses **Revoke access…**. This removes its access to every connection.
2. Removes the `gatekeeper` entry from the client's MCP settings.

Leave the skills in place. Several clients can read the same copy: Codex and OpenCode share one skills directory, and removing the skills for one of them removes them for the other. Remove the skills only if the person wants them gone for every client that shares them, or knows this client has its own copy:

- For every client sharing them, `npx skills remove --project gatekeeper install-gatekeeper`, with `--global` in place of `--project` if they were installed globally.
- For a copy only this client uses, the same command ending with `--agent <agent-id>`, for example `claude-code`.

If you cannot tell whether other clients share the skills, or in which scope they were installed, stop before removing them and ask the person.

## The Beekeeper Studio plugin

The plugin works only with its own skills, pinned to version 1.3.1. The skills you are reading serve the app, so the plugin's skills replace them.

1. **Install the plugin's skills.** Give the person this command. Only the person runs it. They select both skills, `gatekeeper` and `install-gatekeeper`, for this agent and in the same scope as the current ones. The skills CLI asks for confirmation and needs Node 22.20 or later.

   ```bash
   npx skills add https://github.com/Gldywn/gatekeeper/tree/v1.3.1
   ```

2. **Restart.** The person restarts the agent session and asks again to install, update, remove or repair Gatekeeper. **Check:** both skills now describe the Beekeeper Studio plugin and its pairing. If either still describes the app, stop there: the person runs the command again and selects both skills for this agent in the same scope. Once both are in place, the plugin's `install-gatekeeper` covers the plugin, the MCP server and pairing.

To do it by hand instead, the person follows the plugin's [install guide](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/INSTALL.md), with the command above in place of its skills command.

## Always finish with the handoff

Close with a short report the person can act on without rereading the session. Keep to what you observed:

```
Gatekeeper install (app)

Done
- MCP server added from the Connect an agent prompt
- gatekeeper skill installed

Your turn
1. Restart this agent session.
2. Say "finish the Gatekeeper install" and I will run the SELECT 1 test.

I could not do
- Nothing.
```

List anything you were blocked on under the last heading, with what to run, where and what success looks like. For a step that holds the access reference, name the step of **Connect an agent** instead of copying its command.
