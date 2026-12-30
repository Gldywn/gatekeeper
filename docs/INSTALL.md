# Install Gatekeeper

<!-- The skills at v1.3.1 still link to these four anchors on main. -->
<a name="2-the-mcp-server"></a><a name="if-the-plugin-never-shows-up"></a><a name="updating"></a><a name="removing"></a>
Already using the Beekeeper Studio plugin? See the [plugin guide](PLUGIN.md) for [MCP setup](PLUGIN.md#2-the-mcp-server), [troubleshooting](PLUGIN.md#if-the-plugin-never-shows-up), [updates](PLUGIN.md#updating) and [removal](PLUGIN.md#removing).

## Desktop app

### Mac

[Download Gatekeeper.](https://github.com/Gldywn/gatekeeper/releases/latest) Choose the Mac disk image in GitHub Releases. The app is signed and notarized for Apple Silicon Macs running macOS 13.5 or later.

1. Drag Gatekeeper to Applications and open it. Choose **Add connection** and enter your database connection details. After **Save**, choose **Enable** or **Disable** for **Schema access** and select **Continue**.
2. On your first connection, select **Continue** to keep the default permissions. Choose a time limit and select **Continue** again. If setup is closed, select **Connect an agent** in the title bar or under **Settings > Agents**. Choose **Codex CLI**, **Claude Code**, **OpenCode**, or **Other**.
3. Copy the **Ask your agent** prompt into that agent’s chat. Keep it private. If a `gatekeeper` entry already exists, check what it connects to before replacing it. Close the prompt. During first setup, select **Done** to return to the **Queue**.
4. Restart the agent session. Ask it to run `SELECT 1` through Gatekeeper on the saved connection. Allow the agent on that connection, then approve the query in the **Queue**. The result should be one row containing `1`.

When you import several connections, choose **Schema access** for each one. On your first import, the extra connections come first. The first connection then goes through all four setup steps.

If you close setup before **Done**, **Connect an agent** in the title bar resumes it on that connection until an agent connects.

The app includes its MCP service. If your client needs the skills separately, run `npx skills add Gldywn/gatekeeper` and select `gatekeeper` and `install-gatekeeper`. The skills CLI needs Node 22.20 or later.

#### Control access

If a pooler signs in under another user, choose **Test connection**. Check
the name beside **Connected** before you choose **Save**. Repeat the test
after changing the destination, setup commands or password. Without a saved
test result, changes require the name you entered in **User**.

Select a connection name to check its status. Each starts in **Read**. Arm **Write** for an `INSERT` or `UPDATE`, or **Destructive** for other changes, including `DELETE`. The mode stays armed after approval. Each change still needs your approval.

Turn on **Schema access** to let an authorized agent inspect tables, columns, allowed values and keys without proposing SQL. Opening a new conversation in Ask can then send table and column names to the agent shown in the field and its provider to suggest questions, before you send a message. With Ask as the **First tab**, choosing a connection is enough.

Ask uses the last agent you chose in the menu since you opened the app. Otherwise it uses the last agent used on this connection. If neither applies, Ask uses the first installed agent in the menu (Codex when both are installed). A draft keeps its agent.

In **Permissions**, mark a table or column as **Personal data** or **Company data**, or turn on **Always ask**. Review suggestions from your agent in **Pending changes**.

New connections start with a five-minute limit for reads and changes. Set **Auto-stop long queries** to **Never** to leave timing to the database. For one long query, open the arrow beside **Approve** and choose the option ending in **without auto-stop**.

To delegate eligible reads, select a model under **Settings > Decision model**, then turn on **Auto mode** for the connection. The selected model checks reads across connections even when Auto mode is off. Review [what the model sees](APP-READS.md#auto-mode) before choosing one.

When the questions change, Gatekeeper keeps your key and shows the new default cutoffs. Select the model again, then turn on **Auto mode** for each connection you want it to cover.

#### Behind a tunnel

In `verify-full`, leave **Server name** empty and choose **Test connection**. If the certificate
doesn’t match `localhost`, Gatekeeper can suggest a name. If it lists several,
choose the address your tunnel leads to. A reader and a writer can share a
certificate. Check the address with your provider. **Check and trust** fills
in **Server name** when the server proves it recognizes your password.
Choose **Save** to keep it. If the check is unavailable, enter the exact
address from your provider yourself.

#### If the server certificate isn't trusted

A new connection starts in `verify-full`, including when the URL has no TLS option.
A URL with `sslmode=require` alone
starts in `require`. When the form can't follow an option as written,
it lists it above the fields.

At the same host and port, switching to `require` keeps your saved CA file
or trusted signer and **Server name**. The app ignores them until you switch
back to `verify-full`.

Many servers need no CA file. A public certificate authority (CA) signs them, or the app ships the CA their provider publishes. It does for Supabase, and for Amazon RDS and Aurora except in [a few regions](LIMITS.md#connecting). If **Host** is the IP address of the server, enter the name your provider gave your database in **Server name**.

Other providers sign with a CA of their own, often one for each project. If the server sends its CA, **Test connection** can offer **Check and trust**. **Certificate details** shows the CA the server presented. The server must prove that it recognizes your password. Gatekeeper then trusts that signer for this connection only. Choose **Save** to keep it.

The CA file from your provider is the safest choice. Pick it under **CA certificate** at any time. If the signer is missing, choose the file first, then test again. You also need it when the app doesn't know the signer and a pooler such as PgBouncer stands in front of the server, and in [a few other cases](LIMITS.md#connecting). See [what the check proves](../SECURITY.md#desktop-app).

On a new connection, **Use require instead** in a verification error retries immediately.
`require` encrypts the connection but [leaves the server unchecked](../SECURITY.md#desktop-app).
The server can receive your password. **Save** keeps the mode shown in **TLS mode**.

#### If the agent cannot connect

Restart its session first. If the tools are still missing, reopen **Connect an agent** and use the newest prompt. The agent must connect within 15 minutes. Use **Settings > Agents** to check which connections the agent can use.

If something else does not work as you expect, check the [known limits](LIMITS.md).

#### App updates and access removal

Gatekeeper checks GitHub Releases for updates when it opens and once a day. Choose **Check for Updates…** to check manually. To update the app skills, run `npx skills update gatekeeper install-gatekeeper`.

In **Settings > Agents**, select the agent. Choose **Revoke** beside one connection or **Revoke access…** for all of them. To disconnect the client entirely, remove its `gatekeeper` MCP entry too. Other clients can share the same skills. Check before removing them.

Usage statistics are off by default. A separate [daily ping](USAGE-DATA.md#daily-ping) counts active installations. An agent can propose a feedback draft. Only you can publish it on GitHub.

### Windows

Coming soon
