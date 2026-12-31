# Security

Gatekeeper requires a person's approval by default for the SQL an AI agent proposes,
and runs an approved statement on a connection the app holds, so the agent never holds database
credentials. This document states what that guarantees, where the trust boundaries are, and
the limitations worth knowing before you rely on it. The Beekeeper Studio plugin and the npm
MCP server 1.3.1 are described in the
[1.3.1 security document](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/SECURITY.md).

## Threat model

Gatekeeper treats agent input as untrusted. External agents propose SQL through the relay
over a private Unix socket. The service checks the relay credential on every message.
An internal Ask registration has no credential. Only the native host can grant it access.
Each tool call checks that the grant still covers the conversation's destination and generation.
Agents see results, never credentials. Unless the connection uses `verify-full`, a
program that takes the place of the server can [receive the password](#desktop-app).
Auto mode delegates eligible reads on one connection. Everything else waits for the person. PostgreSQL enforces a
[read-only transaction](docs/APP-READS.md) for reads. Limit the login's privileges.
Gatekeeper does not defend against a compromised
app, a malicious approver, or another process running as the same OS user with access to the
app's private files and sockets.

## Desktop app

The app stores connection details, profile identities, destination revisions,
passwords, custom roots and Before connecting commands in Keychain.
Renaming, changing a tag and switching read-only protection preserve access.
They change the label agents must send. A pending query stays on its original profile. Changing the destination or any command, its
position or its wait choice rotates the revision and withdraws access. An
older build cannot open a directory with setup, a separate TLS identity,
`require` or an underscore in Host or Server name.
The database menu uses the saved account, route and TLS settings. It cannot
change the server or run setup commands. PostgreSQL must report the exact
database name on every connection. Only the native host lists databases.
Agents learn the current name only after the person grants access to it.

Each database on a saved connection has its own destination revision, grants,
Schema access, permissions, conversations and history. Agent access lists
and can revoke grants on inactive databases. Only the active database can
use its grant to release a request. Switching preserves
the default database and starts in Read with Auto mode off. A switch cannot
interrupt a dispatched query. Once the service accepts the switch it refuses
unsent requests on the previous database. External sessions must check the
current database and present the reference from that check before proposing
SQL, requesting a schema or proposing permissions. A reference grants no
privilege. The service can check the reference, but cannot tell where an
agent wrote free text.

Saved passwords cannot be reused to test a different endpoint. The database
driver starts with explicit parameters and an empty environment apart from
the OpenSSL configuration override. Host and Port determine the route.

A new connection starts in `verify-full`. If the certificate or name check
fails, the test stops before sending the user, database or password.
The refusal means the app could not verify the server's identity.
It never switches to `require` automatically.

`require` encrypts the connection but does not check the server's certificate
or its name. Someone between the
app and the server can pose as the server, read and change queries and results,
and receive your password. On a loopback Host whose tunnel is down, that can be
any local program, an agent included. Disabling TLS exposes traffic to interception.

A pasted URL sets the mode it asks for, or the closest one that is never
weaker. `verify-ca` and unknown values become `verify-full`. `allow` and
`prefer` become `require`. A URL that names a CA file with `sslrootcert` gets
`verify-full`, unless it turns TLS off. A URL that says nothing about TLS takes
`verify-full`. An explicit `sslmode=require` alone uses `require` from the first test.
The app never
changes the mode of a saved connection. Only you can.

The form lists each URL option it did not follow as written. One of them is
`channel_binding=require`. An ordinary login uses channel binding when the
server offers it, but never insists on it. In `require`, someone in between
can avoid it.

`verify-full` checks the certificate against Server name when set and Host
otherwise. Without a CA file, it trusts the public roots that ship with the app's service
runtime. For a name under a provider's own domain, it also trusts the private
roots [that provider publishes](docs/RELEASING.md#roots-a-provider-publishes),
which ship in the app. Amazon RDS and Supabase are the only ones today. Nothing
in such a root limits the names it can sign, so whoever stole its key could
pass for any database. That is why the app ignores these roots for every other
name. A CA file, or a signer you trusted, replaces all of the roots.
A server the app trusts can ask for the password itself, inside TLS.

Use a least-privileged login. Read-only connection prevents arming Write or Destructive. It starts off for a new
connection. An older profile without a stored value stays protected. The PostgreSQL
adapter also checks for recovery on the server. A missing or lost check prevents
a raise. The first three failed checks after a success are warnings. The fourth
marks the connection lost and resets the mode to Read.

In `verify-full`, a test in the connection form can read a refused certificate to find its
signer. For a loopback Host with an empty Server name it can also suggest exact
DNS names from the certificate. These connections may send a TLS server name
but close before sending the user, database or password. An agent cannot
request this check.

Anyone answering the tunnel can choose the names to show. The app checks each
with the roots for that name alone. It never uses a name from the certificate
to resolve the address or choose the port. A proxy can route by TLS server name.
When several names are possible, the person must choose one.

**Check and trust** needs a real click on that offer. It counts once, for the
draft and name selected. Before login, the app checks that name again with
the same roots or the offered signer alone. The server must complete
SCRAM-SHA-256 with channel binding to the certificate on that connection. The app refuses any other login, so the
password itself is never sent. A relay fails because the exchange is tied to
the certificate the app received. The server does learn the user name and the
database name. It also gets an answer to test guesses against, offline and at a
cost it chooses, so a short or common password can fall in seconds. If the name
leads to several servers, more than one can get that answer.

If **Check and trust** fails, the server has not proved that it knows your
password. The form drops the suggested names but can still tell you which CA
certificate to look for. Confirm the address with your provider before typing
it yourself. On a new connection, **Use require instead** in a verification
error immediately retries with an ordinary login. After a failed check, this
can send your password itself to an unverified server.

A success proves that the server holds what PostgreSQL stores for this
password. It does not prove who runs the signer, that the server is healthy or
that it is the same database. Someone who knows the password, or has a copy of
what PostgreSQL stores for it, passes too. A CA file from your provider
resists both. That is why the app never offers to replace a file you chose.
The signer follows the address, not the Before connecting commands that lead
there. Anyone can copy the name, organization and dates of a certificate. Only its
fingerprint can be compared with your provider's.

Only Save keeps the name and signer for that connection. It asks for the password
again and withdraws access, like a CA file. Later connections in `verify-full` check the
certificate and the name with that signer. They accept the login methods any
connection accepts. An older build shows the signer as a chosen file.

Add connection checks whether Beekeeper Studio's `app.db` exists on this Mac and
opens nothing. If the person asks for the list, the app opens that file
read-only and closes it before showing anything. It takes the name, address,
user and protection of each saved connection. Settings that can hold a
certificate path or a cloud key only give a yes or no.
If Beekeeper Studio changes how it writes the file at that very moment, SQLite
can still update a temporary file beside it.
It never asks for a password, a stored URL or an SSH secret, and never opens the
key file or a certificate. SQLite reads whole pages, so secrets stored there can
pass through the app's memory. Only PostgreSQL connections over TCP without an
SSH tunnel or cloud login are offered. The form keeps the saved read-only
setting. The app checks each value like typed text. Nothing
is saved, tested or sent to agents until the person does it in the form.

Only use commands you trust. When a granted request needs a closed
connection, the app can run the saved list even with its window hidden.
A new authorized request can start a new opening after failure or Disconnect.
An agent can trigger these side effects repeatedly while it has access.
It cannot supply or override any command, argument, path or environment
variable. Native controls own the lines. Import and renderer IPC cannot
supply them. Saving runs nothing. Test connection runs the current draft.

Each row starts a fresh interactive login shell with closed input, a minimal
environment, a private working directory and a separate private `TMPDIR`.
The app tries to remove both directories when the command group ends and
retries at launch. It leaves them in place if macOS reports a mount in
either directory or the mount list is unavailable. The configured zsh or bash,
its startup files and the tools they load run with the person's privileges.
Changing them can change what runs without withdrawing access. Avoid
secrets in command lines. Other local processes may see arguments. Only a
local action reveals the bounded in-memory output. The app never sends
that output to the service, renderer, agents, logs or history.

Disconnect ends pending work and lets a sent read settle. It also pauses
new catalog reads by the window until you choose Connect or quit Gatekeeper,
even if a granted agent opens the connection again. The host discards outstanding catalog
replies and stops Ask from preparing suggestions. The app
stops retained groups in reverse order. A separate process in each group
watches a private socket for owner loss. Detached children, external
browsers and provider logins can outlive the group. A loopback listener
may be reachable by other local users. Check the expected server with `verify-full`.

The local view is trusted to display the original SQL and label its controls honestly.
An isolated WebKit script reports trusted clicks on enabled controls in the main
document. Native code checks the visible, focused window and consumes the matching
action once within one second. The script also accepts Enter in the Request
changes field, in the Ask message field or on the sharing switch, outside
composition. It reads the note, question or sharing choice from the controls
at that gesture. A click on a suggestion sends the text on that button
through the same check as Send. Try again reads the last question from the conversation
or, after a refused Send, the draft still in the field. The page supplies
the conversation and destination identifiers. The host checks the current
destination and the service checks the conversation and agent. Neither can
prove which connection the page showed. The script ignores activations during
scripted click and key events that reach the window.
For its buttons and the Auto mode switches, the view also drops a click whose
press began on another control, on a disabled one or before the control declared
another action. The later clicks of a double click and the repeats of a held key
keep that first target. Stop alone takes a new press at once.
The debug proof bundle alone accepts synthetic clicks. These checks cannot prove
intent if a compromised view misrepresents a control. The view supplies no SQL
or access class for execution. The service classifies the original SQL at
submission, at claim and again at reservation. When the grammar is available,
the service refuses several statements at submission. Without it, they can
appear together on an unknown statement card. Even after confirmation,
PostgreSQL's extended protocol rejects them before any statement runs.

A change needs the person's approval in an armed mode that
covers it. A statement the classifier cannot read needs the person's
second action with a single-use token for that review. It runs with the armed
access. In Read, on a protected connection too, it runs read-only. No change
or unknown statement goes to a model. Only a read can be approved automatically. The reservation
binds the statement, lease, owner, approval source, attempt, registration,
grant generation, profile and revision, with the verdict, the bound access
and, for a change or an unparsed statement, the mode generation.

Auto mode delegates eligible reads for one connection to the app. It covers
new proposals from all agents granted access, including agents allowed later.
The host and service check the delegation and decision again before dispatch.
Auto mode requires a faithful value-free rewrite, a complete in-budget
model decision and catalog evidence for direct calls in the execution
session. It never plans the proposed SQL to obtain that evidence. An
unverified direct call or a model concern requires human approval. Every
direct call must also resolve only to parallel-safe built-ins that are
neither volatile nor set-returning. PostgreSQL 16 marks built-ins that
interpret masked arguments as SQL or relation names as parallel restricted
or unsafe. A test pins those markings.
A type created in the database holds a read that names it or uses a column of it,
if a value of that type can run added code through its output function, an operator
class, a cast or a domain check. An enum alone does not. An added operator or
function holds the read unless it takes an added base type the read cannot supply.
Auto mode runs a read only if every relation it names is of a kind stored in
the connected database: an ordinary or partitioned table, a materialized view
or a sequence. Partitions and inheritance children count too. Any other kind
waits for review, such as a foreign table, or a view, since the checks cannot
see what its definition runs. The kind does not show an extension that keeps
the rows of an ordinary table elsewhere. Row security policies, operator
classes and the expressions of indexes, constraints, extended statistics and
partition keys can still conceal calls, and a read they hide can escape Always
ask or a data mark. A policy can also read a view or a foreign table. A type
named in a masked argument can also run user code during
conversion. A projected stable ordinary function with at least one argument
requires review if every argument is a hidden value, even through casts.
This covers server settings and file metadata looked up by a literal name.
An argument supplied by a column falls outside this check.
For direct references the driver checks names in the same session
before automatic dispatch. A matching permission, unknown relation or
unsupported statement requires human review. If only column resolution
fails, any mark on a referenced table or dependency requires review. The service
rechecks the settings revision at dispatch. A model check that left out an
excluded column counts only under the settings it started with. In the session that
runs the read, every name left out must still show only columns excluded from that
question. Only the window can save such a No. The proposal tool refuses it. Both
modes return at most 10,000 rows and 8 MiB and report truncation. Quitting or
changing the destination ends the delegation. Each delegation is tied to the active model's revision.
Turning off the model ends all delegations. So does switching models or
changing the active model's key or cutoffs. Saving, replacing or deleting a key for another model leaves
the revision, delegations and pending checks unchanged.
See [PostgreSQL reads](docs/APP-READS.md) for the limits of these checks.

The private service database stores permission settings and pending proposals,
including the agent's reason. The app reads table and column names for the
person even with Schema access off. The local Schema tab also reads types,
primary keys and foreign keys. A key appears only if every column at both
ends is readable. This tab never changes a grant or calls an agent. The
window receives the catalog directly from the native host. It sends neither that catalog nor the
settings to agents through the proposal tool. Only the focused local view
can accept a batch. Withdrawing the grant removes its pending proposals.

With Schema access on, an agent allowed on the connection gets the structure
the login can read: tables, columns, types, keys, the labels of an enum and the
values a `CHECK` lists for one column. None of them is read from a row. Whoever
designed the database wrote these labels and values, so they can still be
private. The app leaves out a `CHECK` with a single value, and those of a
partition or a table that inherits from another. Both can name the customers
whose rows a table holds.

Opening Ask to start a conversation with Schema access on, or enabling
it there, can send table and column names **without clicking Send**.
The agent shown in the field when preparation starts and its model
provider receive the names. With Ask as the first tab, opening the app
or choosing a connection opens Ask. The
field uses the last agent chosen in the menu since the app opened, then
the last one used on this connection, then the first available in the
menu (Codex when both are installed). A draft keeps its agent.
Even with two agents and no previous choice, names can leave as soon
as Ask opens. Choosing another agent does not restart a preparation.
The first agent can still receive the names after the switch. This can use the
person's quota. Schema access alone allows this, even before a first
conversation or after withdrawing an agent's query access. Turn it off
to stop automatic suggestions. Names already sent cannot be recalled.

The host reads only the catalog for this login. The prompt contains fixed
instructions and unqualified table and column names, which can themselves
be sensitive. It includes no connection details, types, keys, comments,
rows, conversation or draft. The agent starts under the same lock with
no tools, no grant and no query session. This run cannot request SQL.
The app seals the questions locally and keeps a keyed fingerprint of the
names for this connection. Matching names reuse the questions or the
agent's choice to suggest none. After a failed attempt, both agents wait
24 hours before trying again for the same names on this connection.
A next question comes in the ordinary reply itself.

Remember mode keeps local destination and column identifiers, the setting
and its count or mute state. A marker on the request prevents repeat
counting after a correction or a repeated decision. Only the native host
reports resolved targets and whether the driver held automatic execution.
The model receives no feedback. A correction changes one setting, leaves
the request pending and prevents automatic dispatch on that request.

The app stores the model key in its Keychain vault. Saving the first key
does not activate the model. Only selecting the model lets the private
service send reads for evaluation. The connection test never sends a proposed read.
It asks Google for model metadata. It sends TypeSafe the masked form of `SELECT 1`
with the same five questions as a read. The test reports only success or a fixed
failure reason. A 401 or Google's explicit `API_KEY_INVALID` detail on a 400
indicates a rejected key. DNS and connection failures indicate an unreachable
provider. Other failures leave the reason unknown.
The host opens the model's fixed key page only on a matching foreground gesture.
The window sends the model ID alone, never an address or credential for that link.
The selected model checks reads across connections, even when Auto mode is
off. A cloud provider receives SQL structure and identifiers, including
aliases, routine names and unknown names. Identifiers themselves can be
sensitive, including text mistakenly written in double quotes. The app
withholds literals, comments, intent, catalog metadata and result rows.
For a renamed output column, the provider can also receive a shorter SELECT
using the same names. It makes the source of the renamed column clearer.
If you answered No for a column in Permissions, the question about that kind of
data gets the statement without the column's name, in up to two more requests.
The other questions still name it. If the app confirms a Yes before the check
starts, nothing is sent. If the database takes more than 15 seconds to describe the
read, or cannot, the provider gets the whole statement, still without literals.
All requests must fit before any is sent. They share a deadline and
cancellation. Each question takes the higher score. Any failure requires review.
If an identifier uses Unicode escape syntax, exceeds 63 bytes or contains
control or invisible characters, the app sends nothing to the model.
The read requires human approval. A change of question policy keeps saved
keys but requires the person to select the model again with new cutoffs.
The model can miss sensitive data. It excludes health and private life.
Mark those columns in Permissions to require approval.

Gemini Decision uses Google's Decisions endpoint at
`generativelanguage.googleapis.com`. It authenticates with a request header
and refuses redirects. The app requests `gemini-decision-2` and rejects a
different model identifier if returned. The endpoint can omit that identifier.
Review the [Gemini API terms](https://aistudio.google.com/docs/terms) before
sharing identifiers. Google can use unpaid inputs to improve products and
human reviewers may see them. Paid services have different data terms,
including limited retention for abuse monitoring. The paid data terms also
apply to unpaid use in the EEA, Switzerland and the UK. Clients offered to
users in those regions require paid services.

The app ships without a local decision model. It cannot download or run Kev-4B because no
helper is pinned. Kev-4B has no calibrated cutoffs and cannot be selected. Only an
explicit download can contact a model repository. The app pins the URL, size and SHA-256
digest of each model file. Hugging Face redirects must use HTTPS on `huggingface.co` or a
subdomain of `hf.co`. The helper ZIP can only come from this project's GitHub releases and
redirect to `release-assets.githubusercontent.com` over HTTPS. The app unpacks it only if its
digest matches. Before publishing an installation and before every start, the app checks the
helper's whole bundle against a pinned code hash, its identifier and a Developer ID signature
from the app's team. Debug builds accept an ad hoc helper with the pinned hash. Release builds
do not contain that code, the local test sources or the test cutoffs, and `check-bundle.mjs`
fails if they appear.

The Kev helper is signed to run in the App Sandbox with no network entitlement. Its launcher
refuses child processes before Python starts, with a limit the process cannot raise again, so
nothing is left of a helper the app has stopped. The launcher also ends the process when the app
is gone, even if Python is stuck.

It shares one application group with the app, prefixed with the signing team. The group holds
the model files, but the helper can write there, so the app treats everything in it as
untrusted. A download is written, unpacked and checked in the app's own folder. One rename then
moves the finished models into the group. It works on a single volume only, and fails otherwise.
A removal renames them back before it deletes anything. A rename follows no link, so the app
never writes or deletes through a name the helper controls. It takes back only what its own
folder says it installed, and leaves anything else in the group alone. When it reads the group,
it refuses links and pipes in place of files and any unexpected entry, and digests every file
before the first load of each launch and again whenever a file's identity or change time
differs. The record of what is installed and the helper itself stay in the
app's own folder. The app checks the running process against the pinned hash before sending it
anything. macOS starts the helper's executables only from code signed as the
app its bundle identifier names (`dev.trygatekeeper.desktop` for the released helper) with a
Developer ID of the same team, so no other program can run a copied launcher with
other Python code under this signature. A child of the app itself, such as a Before connecting
command, still satisfies that rule. Only someone who can already set those commands can use
it. The app passes the helper one end of a private socket on descriptor 3.
`kev:check --signed` proves on a signed build that the helper answers over that socket and
reads the group, and that macOS refuses to start it from another parent. It also proves that the
helper cannot read or change an ordinary file of the host, start a process, connect, send or
listen, reach a Unix socket like the app's, or read the secret of a Keychain item like the app's
without a prompt. The host makes that socket and that item for the check and removes them.

The App Sandbox leaves some things open to every process in it, and no entitlement of ours closes
them. A sandboxed process can ask the system to open a URL in another app. Apple's sandbox
profile also lets it read and write in `~/Library/Keychains`. So hostile code in the pinned
helper could list the names of Keychain items, though not their secrets, and damage or delete the
login keychain. The check never writes there.

One atomic record names both directories. Missing or invalid files never
trigger a transfer. Activation requires a separate choice after initialization, and
changed files need that choice again. Listing the models starts nothing. Only a download, a press on
Use, a read to check or an agent that Auto mode covers does. A request made before the model is
deselected or removed cannot start it afterwards.

Scoring needs no network request. The service sends the masked SQL and the questions that
still need an answer through the app, which owns the helper process. The app counts the
tokens first. A read longer than 2,048 tokens with its question goes to a person, because a longer one could outlast its
review. The input is never truncated. A lost, slow or invalid answer also leaves the read to a
person. The process ends after five idle minutes, under critical memory pressure, and when the
model is deselected or removed.

Updates come only through this repository's GitHub Releases. A Developer ID build reads
`latest.json` from the latest release at launch, once a day and on Check for Updates….
The requests carry the updater's User-Agent and nothing about the installation. The app
fetches no archive announced outside this repository's release downloads, and gives up on
the manifest after a minute and on a download after 15 minutes. An update must be newer
than the running version. Its archive must carry a minisign signature from
the release key that names the announced version. The app verifies it with the public key
in `plugins.updater.pubkey`. The app then unpacks those same bytes
into a private folder, as the updater will, and refuses an entry that could leave the
bundle. The bundle must have the app's identifier and a Developer ID signature from its
team. Only then does the service drain as for a restart, and the updater install the
bytes. Pending requests are declined only once the person agrees, and quitting waits for
the installer. A stolen release key alone cannot ship code. Checks require a team identifier
in the running app's signature, even in development. Proof builds and copies on read-only
volumes never check.

The driver checks its signed parent and uses a fresh connection. It sends
one statement through the extended query protocol. Auto-stop applies to
reads and changes. Only the person's approval can waive it for one request.
That choice requires its own click and the same confirmation as an ordinary
approval. Auto mode always uses the connection setting. A shorter database
limit still applies. A read runs in a read-only transaction and rolls back. A
bound change uses a read-write transaction. The parent decides whether to
commit before reporting success. Stop is unavailable during commit. Lost
confirmation leaves the outcome unknown. Check the database before trying
again. Before a change, both `session_user` and `current_user` must match **User**
or, if saved, the single name shown by **Test connection** instead. The host
binds that name to the tested destination, commands and password. A mismatch
can name both users in the sealed receipt only. This check cannot detect a
change in privileges under the same name. SQL can change the active role
within the session user's rights. Limit that user, including
its memberships and access to privileged routines. Server-side `COPY` can
still write a file or run a program with sufficient privileges. An
unconfirmed execution is never dispatched again automatically.

The app seals the capped result with gzip and AES-256-GCM using a random
key in its own Keychain item and authenticates the request ID. The service stores the sealed
copy with the decision. A missing key or failed seal leaves no readable
archive. Copy and export send plaintext to the clipboard or the file chosen
in the system save panel.

For Ask, the service freezes the sharing choice just before dispatch. With sharing
off, the host sends only the sealed copy, status and counts. The agent learns that
the request settled, without rows, counts, SQLSTATE or a database message.
An unknown execution outcome remains explicit. With sharing on, the agent can
also read PostgreSQL's primary error message. It can quote a value from a row.
The detail and the Stop note stay private. If the host cannot seal a result or
confirm the sharing choice, it withholds the result from Ask.

**Share this result** requires its own trusted activation, bound to the conversation,
request, connection and revision. The host opens the sealed copy for that request.
The window cannot supply the result. The service checks the original grant and destination
before returning the sealed copy and again before accepting the rows or primary message.
Only that conversation's `get_query_result` can read the delivery, for ten minutes
from the click. It stays in memory. Restarting the service ends access to it.
This changes neither the sharing switch nor any other request.

Ask starts an agent installed on this Mac, with the sign-in and the environment the person's own
terminal gives it. During a conversation it can only call Gatekeeper's six tools.
Nothing it calls approves, sends or shares anything: a change always
needs the person, and only a click or Enter checked by native code can send a question, send a
change request or start sharing results. The service refuses every permission. If the agent names a
tool that is not ours, even once, its process ends with everything it started. This check is the
lock, not a version number. It cannot prove what a program under the same account does outside that
protocol.

- **Codex.** At each start the service requires it to confirm an isolated session, with no
  environment, no web search and no personal instruction file.
- **Claude.** The service asks for a session with our tools alone, no personal settings, memory,
  skills or instructions, and no saved transcript. A policy that Claude reads before any other
  settings allows no hook but those of an organization, and turns off Remote Control and the
  connectors of claude.ai. It holds even if the `claude` found in the `PATH` is a launcher that adds
  settings of its own. At each question Claude must say that it has exactly our tools, our server, no
  plugin but the parts of Claude Code itself, and the mode that approves nothing by itself. Until it
  does, our tools do not answer. If it says anything else, or changes its mode, its process ends.
- **Messages from elsewhere.** Another Claude session of the same person can write to this one, and
  no setting we can impose prevents it. The first message that Claude says is not from the person
  ends the process and the reply. It can never approve, send or share.
- **Organizations.** What one imposes on Claude Code or Codex, such as its hooks, still applies and
  can see what they see. Its own policy replaces ours.

The service speaks to Claude through
[Zed's adapter](https://github.com/agentclientprotocol/claude-agent-acp), one script sealed in the
service's own signed executable, which runs it in a separate process. That process gets the person's
environment, like Claude, but no key, no connection and no channel to the host. The host accepts
neither its signature nor its path where it expects the relay or itself. It is third-party code
under the person's account, reviewed at each update. It does the following beyond carrying messages:

- It starts the person's own `claude`, never a copy of ours, and opens no sign-in file. It asks
  `claude auth status` who is signed in and passes the e-mail address and the organization to the
  service, which drops them as it reads them.
- It reads the whole settings file of Claude Code (`~/.claude/settings.json`, or the folder that
  `CLAUDE_CONFIG_DIR` names) and the settings of the organization, for which macOS can start
  `plutil`. What can change a reply is the preferred model, the effort and the starting mode. The
  service then sets the mode itself. It receives the names of the model and the mode, and ignores
  them. Nothing in the file is stored or logged.
- It listens on a random port of `127.0.0.1` while it runs, because Claude Code reaches our tools
  that way, never through a proxy. Each session has its own key, given to Claude on its input, never
  on a command line. A call must also name a tool use of the conversation, so another program is
  refused.
- It asks Claude for a title of the conversation, a second small request with the question to the
  same provider. Gatekeeper ignores it.

A value in a result can still influence what the agent says or proposes. With Auto mode on, that
includes reads Auto mode accepts, 20 at most for one question.

The questions and replies are sealed with AES-256-GCM before they reach the local store, each bound
to its conversation and its place. The key is random, separate from the one that seals results, and
kept in the app's Keychain item. The host gives the service the conversation key.
Only the host can open saved results. Titles, SQL and the goal of a request stay readable in the
store, as for every agent. The agent's words, the prompts, its error output and the person's
environment never go to a log.

The decision records data mark categories and the model's name, ID, policy
and alert IDs. An unavailable check records a reason only if the statement
was too long. Audit Trail exports
label each recorded mark and alert with its source when known. They include
statements, intent, session information, outcomes and counts from the selected
days for the active database and destination revision. They
exclude result rows. SQL and free
text can themselves contain sensitive data. Check the file before sharing it.

## Network

Feedback drafts contain free text. Check the title and description for private
details before continuing. On Continue to GitHub the app opens this repository's
new issue form in your browser. A prefilled link contains the reviewed text
and can appear in browser history even if you never publish. A bug report
includes the displayed app and macOS versions unless you turn them off.
When the form cannot be prefilled, continuing copies the full text to the
clipboard and opens a blank form. The app holds no GitHub token.

The app makes the following outbound requests.

| Destination | When |
| --- | --- |
| The configured database server | Connection tests, schema and catalog reads, and approved queries. Before connecting commands you configure can also open their own connections. |
| `api.typesafe.ai` | Testing a TypeSafe key or evaluating reads with TypeSafe Jev selected, as described above. |
| `console.typesafe.ai` and `aistudio.google.com` | Opening the selected provider's key page in your browser on request. |
| `generativelanguage.googleapis.com` | Testing a Gemini key or evaluating reads with Gemini Decision selected, as described above. |
| Hugging Face and GitHub Releases | Explicit downloads of local models and helpers, including the redirects listed above. |
| This repository's GitHub Releases | Update checks and installation. The app can also open the repository, releases page and usage instructions in your browser on request. |
| `https://usage.trygatekeeper.dev/v1/ping` | Daily version ping in Developer ID builds. [Stop the daily ping](docs/USAGE-DATA.md#stop-the-daily-ping). |
| `https://usage.trygatekeeper.dev/v1/events` | Only if you turn on [usage statistics](docs/USAGE-DATA.md#optional-usage-statistics) in a Developer ID build. |

[Local installs](docs/RELEASING.md#run-the-latest-main-before-a-release) and
[local disk images](docs/RELEASING.md#build-a-disk-image-for-this-mac-only) send neither usage request.

The native host sends both [usage requests](docs/USAGE-DATA.md) without
cookies, credentials or redirects. The webview has no permission to contact
the endpoint. Neither request contains database information or identifiers
for users, devices or sessions.

## Supply-chain policy

- **pnpm quarantine window.** No dependency version published less than 7 days ago is installed
  (`minimumReleaseAge`), so a freshly published malicious version cannot land immediately.
  pnpm picks the newest release that is old enough, for transitive dependencies too.
- **pnpm install scripts.** Post-install and build scripts are blocked by default. Only
  a short, audited allowlist of native builds (`esbuild`, `better-sqlite3`) may run.
- **Pinned package manager.** `pnpm` is version-pinned via `packageManager`, and the lockfile is
  committed, so every install resolves the same audited tree.
- **Desktop app.** Pin direct crates exactly and build with `--locked`. Cargo can run
  build scripts and procedural macros. Before building any changed `Cargo.lock`, manually
  verify the seven-day minimum age, checksums, licenses, build code and native binaries
  for all new versions, including transitive dependencies. Rust has a minimum version in
  `Cargo.toml`. CI uses the runner's compiler. The service runtime is pinned in
  `packages/app/src-tauri/service-node-version`. The build verifies the Node.js
  Developer ID signature before embedding the runtime.
- **The Kev helper.** Every input is pinned by URL, size and SHA-256 in
  `packages/app/kev/helper.json`: CPython, uv, Kev's sources at a fixed commit, each wheel and
  missing licence texts. The Rust crate archives that supply licence files, and nothing else,
  are pinned by the digests in the SBOMs those wheels ship. Wheel versions come from Kev's
  lockfile and respect the seven-day minimum age. The build installs only binary wheels with
  required hashes, offline, without resolution or source builds, and fails on any unlisted
  input. The launcher starts an isolated interpreter that refuses arguments and ignores Python
  environment variables, user site directories and the working directory. Review every
  `helper.json` change like a `Cargo.lock` change, including the native libraries each new
  wheel carries, the `code` list of Mach-O files that the build and the signing script accept,
  and every pinned crate licence.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through this repository's GitHub
Security Advisories ("Report a vulnerability"), rather than opening a public issue.
