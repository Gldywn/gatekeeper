# Gatekeeper design system

The rules the panel UI keeps, for anyone about to change it: the queue, detail, history and
result treatments of `packages/ui`, which the app window renders. They were drawn for the
Beekeeper Studio plugin, whose own surfaces (its Settings, the database notice, the Mac
invitation, the access menu) still appear below as the frozen plugin shows them. Amber on dark,
terse, every element there for a reason. Values live in `packages/shared/tokens.css` and
`packages/ui/src/style.css`; reuse them and the existing treatments before adding one. How to
render and check a change is in `AGENTS.md`.

## App execution controls

The app uses the following controls in place of the plugin's access menu
and feature hints below.

- Put the connection check on the hexagon. The name opens the result, its
  age, the next check and the connection action. Keep the check visible
  during periodic checks. Use amber for one or two failures, red for three.
  Count down retries on the badge. Show dots while connecting and an
  unplugged plug after Disconnect. Recovery goes straight to Connected.
- Offer import in its own card below Database type. Only show it when the
  source is present. Read the file on request and leave out connections
  the app cannot import. For an empty list or a file error, use the Queue
  vignette with the import icon and open the form from Add manually.
- Keep the imported color and Read-only connection setting. Focus the first
  detail to fix, otherwise Enter your password. After Save, mark the row
  Added, focus the next one and replace Close with Done in the header.
- Start manually added connections with Read-only connection off. Keep
  older profiles protected when the setting is missing.
- Start with TLS mode set to verify-full, including on loopback. Show a failed
  test under the fields that can fix it. Only a refused login replaces Password
  with the alert. Keep User editable. When Host, Port or User changes, keep
  only a password typed in this form. Offer “Turn off TLS and retry” only
  when the entered Host is local and the server has no TLS. This includes
  local tunnels. Keep typed and imported passwords for that retry. Never
  downgrade automatically.
- Show the current execution mode in a menu beside the connection and all
  three options in Settings. A locked Read opens the reason. Confirm raises
  and require the database name for Destructive. Lower immediately.
- Put the Auto mode switch to the right, with its bolt and help button.
  At 440 px put the label above the switch. Toggle in one click in both
  places. Show the dismissible Schema access suggestion under Agents.
- Keep the scroll check for every approval. Label changes Approve write or
  Approve destructive. Use the red alert for unreadable SQL and repeat the
  SQL, destination and armed mode in its confirmation. Keep account details
  off the card. Disable Stop while saving.
- Use the same receipt in Recently resolved and Audit Trail. Distinguish
  affected and returned rows, zero and absent counts, and a cut result.
  An unknown outcome asks the person to check the database without a retry.

## Core rules

- One fact, one place, one definition. Never show the same count twice with two meanings.
- Show only what was recorded. Unknown stays unknown: a count that was not recorded is left
  out, never shown as zero; no invented actor, time or delivery claim. A reason or an error is
  shown verbatim.
- Say it in one quick, clear sentence. More facts are not an improvement by default; prefer the
  clearer state.
- No speculative controls: nothing is added for a problem that has not happened yet.
- No colour is the only sign of anything: a state is a glyph, a word and its facts.
- A WebKit capture proves a screen, not a browser: the app draws in WebKit
  ([Window captures](../../docs/DEVELOPMENT.md#window-captures)).
- No inline style: the app's policy blocks it. A step or a colour comes from a class or a
  selector.

## Palette

Mix colours in `oklab`, never in `oklch`. Our greys have almost no hue, and engines disagree on
what to do with it: the same mix turns blue in one and stays green in the other.

The palette is pinned and dark-committed (`tokens.css`, `color-scheme: dark`): it does not
follow Beekeeper's theme, so the plugin reads the same on any of them.
Keep the plugin palette and typography on the plugin surface. The standalone app imports
this stylesheet for the embedded panel and uses the shared defaults for its own controls.
The landing demo uses the same panel palette. Keep SQL identifiers in the primary text
tone and Settings notes in the metadata tone.

| Token | Role |
| --- | --- |
| `--ground`, `--surface`, `--sunken` | page, cards and panes, wells (SQL, inputs) |
| `--text`, `--muted`, `--faint` | primary text, secondary text, hints and metadata |
| `--edge`, `--edge-strong`, `--hi` | translucent edges and the top highlight |
| `--amber` | the accent (see below) |
| `--ok`, `--danger` | approved and passing, destructive and failing |
| `--exec` | executing |
| `--client` | client-confidential data, a violet kept apart from the red of PII |
| `--auto` | Auto mode, and nothing else |

Colour always means something, read in its context. Amber marks the active tab and row, the held
state, SQL keywords, the write class, an open Audit Trail day, a declined outcome and a reason
you typed yourself; it is never decoration. Red marks the destructive class, failures and
possible PII; a value in the SQL is never marked, since the agent wrote it. `--auto` reuses the existing shapes (the armed
chip, the hint, the note, the row bolt) and adds only what evaluation needs: the evaluating row
dot and the ring around the SQL. Versions follow the same rule: amber only when the plugin and
the server are outside each other's compatibility window (another major version, or two minor
versions or more apart), on the side that has to act; a newer release, or a peer ahead inside
the window, is green, with the same "is available" lead. A lagging server's row ends, in both
tones, with "With pnpm dlx, the update can take up to two days." in the note voice (operator
decision, 2026-12-09).

## Signatures

- **SQL corner frame**: two 12px brackets at the top-left and bottom-right of every SQL block
  (`.sql::before/::after`), neutral by default. On a pending card and in the run confirm they
  take the class (amber for a write, red for a destructive query, neutral for a statement no
  parser read); on an executing card they
  turn blue, then amber past 45 seconds; a decided request keeps them neutral. A bespoke
  bracket, never an accent bar.
- **Honeycomb**: Beekeeper's hexagon motif, kept faint, on its own clipped layer that never
  takes a pointer or clips a popover. It sits behind the header content (the header shows no
  logo and no wordmark: inside Beekeeper the tab already names the plugin) and carries the
  empty lists.
- **Tonal edges**: a container gets a self-coloured 1px edge at low opacity and a faint top
  highlight (`inset 0 1px 0`), never a hard contrasting hairline. Overlay windows are the
  exception (see Overlays).

## Type

- **Geist carries prose** including intents, labels, buttons and notes. Labels such as
  Read, Write and Delete are prose.
- **Geist Mono carries data** including SQL, clocks, ids, counts, table and column names. Mono is never
  the voice of a label.
- Headings are roman, never italic.
- Bundle the normal Latin variable fonts with the plugin. Fall back to the system fonts
  for other scripts. Keep the font licences in `public/THIRD-PARTY-NOTICES.txt`.

Inside prose, things are named in their own style:

- **SQL keywords** (`code.kw`): uppercase, mono, amber, as in "Eligible `SELECT` reads". Not the
  query block, which has its own highlighter.
- **Names** (`code.name`): table and column names in plain mono.
- **Agent tools and skills** (`code.tool`): a neutral mono chip, never amber, so
  a tool name never reads as SQL.
- **The connection** (`connectionName` and `mention`): keep its outlined hexagon, letter and
  name together in the saved colour. Leave 3px between the mark and name and 6px to adjacent
  words. Before a question mark leave 3px, before other punctuation none. Quotes enclose the
  whole token. Punctuation keeps the sentence colour. The mark is decorative and never copied.
  Keep the database separate in mono, with the cylinder in full identities. Queue shows the
  database below the name and Settings beside it. In the native access alert the question starts
  in the title and ends in the accessory, with one accessible question.

## Words

- A setting says what it does in one sentence ("Which statements can run once you
  approve."). Anything secondary (a default, a scope, a consequence) goes on its own line under
  it in `.set-note`: italic, faint, a full sentence ("Resets to read-only on load or a
  connection switch."), or a two-word tail ("Off by default.").
- Never make "Gatekeeper" the subject of a sentence. State the fact ("This statement could not
  be parsed."); name the product only where it identifies something (the server, the skill).
- A blocker states the requirement it misses ("Write mode is required to approve this query.",
  "PostgreSQL 10 or later is required to stop a query."), never a statement of fact about the
  connection. When a Gatekeeper version mismatch blocks an action, use `VERSION_MISMATCH`
  from `src/render/version.ts`. Leave update and restart instructions to Settings.
- A note states its reason as the sentence, never a generic lead plus a chip. A hold or review
  note that hands a decision back ends with "Waiting for your review." No lecturing.
- Counts are numbers, zero included ("returning 0 rows"). A write reports rows affected, the
  database's count, never rows "changed".
- A limit is stated affirmatively with its purpose ("Only the first 10,000 rows were sent to
  the agent to avoid context pollution.").
- On a card or a detail, timers say what they measure ("Expires in 4:26", "Requested 40s
  ago"). A list row keeps its compact clock, which its place in the row explains.
- Auto mode's evaluator gets one generic label per field and one generic sentence per
  situation, the same for every provider and model, with only the model id filled in ("API
  key", "The evaluator refused this API key.", "jev-1.13.0 did not clear this read: ..."). The
  one sentence that names the recipient is the sharing disclosure, since enabling Auto mode
  consents to it. A server the user points Auto mode at is a "Custom server"; cutoffs read
  "Built-in cutoffs", "Your cutoffs" or "Cutoffs needed". A message never repeats a state the
  screen already shows (operator decisions, 2026-11-12).

## Shell and context

The shell (`.gk`) fills the available width and height. Its three rows hold the header and
agents strip, the Inbox and the status line. Only the Inbox panes scroll.

- **Header**: the connection chip (database glyph, connection name, dialect, database; the
  database spelled out whenever it is known, never invented; no schema, since a proposal can
  target any), the server glyph, then the settings. Statuses sit on the left, settings on the
  right. At 540px or less, when the first row cannot hold the connection chip and the server
  glyph, the chip's dialect tag hides if that alone keeps the glyph beside the chip (the name
  keeps the dialect as its title); otherwise the tag stays and the glyph wraps (operator
  decisions, 2026-12-09 and 2026-12-10). The gear opens
  Settings itself, with no menu in between (operator decision, 2026-12-09); Settings already
  holds every toggle the gear's old menu carried. The glyphs carry a status dot and a popover
  with the detail, hung under its glyph with the pointer on it at every width, slid only as far
  as the header's edges require, above the header rows it covers (operator decision,
  2026-12-09). Both open on hover after 250ms, so a pointer only crossing a glyph leaves the rows
  under it free, and at once on keyboard focus; once open they stay while hovered (operator
  decision, 2026-12-09). The header shows no other check or read-only word. Each read-only
  layer's help is the same outline mark as the legend's (`helpCircleIcon`, 15px, faint,
  brighter on hover, an amber focus ring), drawn rather than a font "?" so it is centred
  whatever the system font.
- **Feature hints** (Auto mode, Schema access) share one shape: an icon with a pulsing dot
  while off, a popover on hover or keyboard focus with one direct action (filled to enable,
  tinted to disable), and the icon itself opening its Settings section.
- **Access selector**, after the two hints, before the divider and the gear: the hints' 28px
  button, its glyph and tone naming the armed mode (shield, green, at Read-only; pencil, amber,
  tinted, for Write; triangle, red, tinted, for Destructive), its name and tooltip "Access
  mode: <mode>". A click opens the modes under an "Access" eyebrow, the same items as Settings'
  Execution mode, and Double confirmation once a mode is armed. It is the header's only mode
  control (operator decision, 2026-12-09). The items are buttons: the arrows move between them,
  Enter or Space picks one, Escape closes onto the button, and a raise opens the arm confirm,
  which hands the focus back to the button. The menu
  hangs 9px under the button with the popover pointer centred on it; its rows keep 2px apart,
  as in Settings' Execution mode, so a hovered row's highlight never meets the selected one's;
  Double confirmation keeps the menu's inset, with air above and below its divider.
- **Access cue** (operator decision, 2026-12-09): while a request a human can decide now needs a
  mode above the armed one, the access button wears a badge on its corner, the glyph of the
  mode to arm in that mode's colour (Write's pencil on amber, Destructive's triangle on red). It
  names the smallest mode that unblocks something, so it never points past what is needed; the
  menu marks every mode a waiting query requires with the same glyph in the check's slot and
  "Required by a pending query." (or "Required by 2 pending queries.") under its description.
  The button keeps its name; its description, and the second line of its tooltip, says the
  requirement as a blocker does: "Write mode is required to approve a pending query.", "...
  2 pending queries.", "Destructive mode is required to approve a pending query.", or "Pending
  queries require Write or Destructive mode." when both wait. An unknown statement never counts
  (it needs a confirmation, not a mode), nor a blocked one (no mode approves it), nor anything
  on a connection known to be unwritable. The cue leaves as soon as nothing waits above the
  armed mode: armed, approved, declined, expired or withdrawn. A queue update patches it in
  place, so an open menu, the focus and the badge's motion survive it.
- **Armed chips**, after the server glyph: AUTO MODE, then the armed Write or Destructive chip to
  its right, each with an X that turns off only its own. Both can show at once; around 900px the
  right cluster then wraps under them, accepted (operator decision, 2026-12-09). At 540px or
  less the chips keep the buttons' row: when side by side they would push the buttons onto a row
  of their own, the armed mode's chip drops under AUTO MODE and both take the room left of the
  buttons at one width, labels left and the X on the right edge; past that, the buttons wrap
  under the chips. At 400px or less, if the server glyph still wraps, the chips share its row and
  the buttons wrap under them. Nothing runs past the header's edge (operator decisions,
  2026-12-09).
- **Agents strip**: one line of chips (presence dot, tool icon, project, active or idle). No
  count of what waits: the Queue owns that. Chips that do not fit fold into "+N more", whose
  popover shows the same facts; the session task shows on hover in both.
- **Inbox**: the list pane and the open item side by side. The list grows to 380px and the
  detail takes the remaining width. The list has two tabs, Queue
  (Pending approval, then Recently resolved) and Audit Trail, each with its own selection.
  Recently resolved is the newest end of the Audit Trail's own history, the same decisions
  however many tabs or sessions made them, not a list kept by this tab. A
  pending row opens its card, a decided row its detail, the same detail in both tabs. The
  Queue never selects by itself; the Audit Trail opens on its newest decision when nothing is
  selected there, without taking the focus or leaving a narrow list. When a human approval
  starts running or a decline is recorded, open the next request waiting for a human
  (below it, else from the top). Start at the top of its statement. If the running
  request is open when it succeeds, check again for waiting requests. Show its
  outcome when none are waiting.
  A background result leaves the open request, scroll and draft alone.
  Failures, expiries, Auto mode approvals and the load check's own rejections
  never move the selection, and nor does a decision landing after the human went back to a
  narrow list, or one the server did not acknowledge (its open outcome is the only place it
  shows until the server's record arrives).
- **Status line**: the version on the left, star and feedback on the right. Keep the
  version borderless. A green check marks the installed version and a green up arrow
  marks an available update. Both numbers use `--muted`. In Beekeeper
  the 28px app invitation button comes before the star. The `gk-status` container drops
  “Coming soon” and then the name as space runs out. On a narrow tab, expanding either
  neighbouring button leaves only the app icon. Keep the accessible name in every state.
  Hide the button while Settings is open.

Container queries own the layout tiers, never a resize listener: `gk-inbox` (size, on
`.inbox`) makes the panes take turns at 640px or less, the list or the item with "Back to the
list". `.gk` itself gets no `container-type`: layout containment would trap the fixed overlays.
One exception, measured on resize: whether hiding the connection chip's dialect tag keeps the
server glyph beside it in a narrow header (operator decision, 2026-12-10).

Layering and scrolling hold a few invariants a change can break:

- The Inbox is isolated (`isolation: isolate`), so nothing inside it, a grid header or a
  scroll thumb included, can cover a header menu.
- Panes scroll with a thin overlay thumb over a hidden native bar, so rows and bands reach the
  pane's edge; wheel, trackpad and keyboard scrolling stay native.
- A pane body is positioned: its absolutely positioned descendants (every `.sr-only` word)
  must scroll and clip with it, or they stretch the page below the Inbox.
- The pending card's decision bar stays reachable at the pane's foot while the SQL scrolls.
- The open item's sections and decision controls use the pane body's full content width; only
  the first line gives way to the floated X, and the decision bar's band runs on to the pane's
  inner edges. The open item's containers (`#queue`, `#detail`) stay plain blocks: a flex or
  grid box beside the float would give up the X's width for its whole height.

## Lists and rows

- A row carries a closed set of facts; the detail carries everything else. No free text
  (reasons, errors) in a row, no middle-dot chains, no decorative side markers.
- Recently resolved and the Audit Trail share one anatomy: the status glyph and title, then
  the marks and the time on the right of line 1; the project bottom left and one fact bottom
  right. Under an Audit Trail session head, rows do not repeat the agent or project, and the
  fact takes that slot.
- Row outcomes: Completed (shown as its fact), Declined, Not run (the gate refused to run an
  approved statement), Failed, Unconfirmed (a question-mark glyph), Expired, Cancelled.
- Marks: a pencil for a write, a trash for a destructive query, the PII and Client flags, and
  Value on a decision recorded before literals stopped being flagged (its stored flags are never
  rewritten). The class icon and the flags show only where the query ran (Completed, Unconfirmed); a
  pending row keeps its icon. Auto mode shows as one bolt, never twice; a decline by the load
  check takes its gauge as the row's glyph.
- The open row is marked by tone, never by a coloured bar. Rows span the pane's full width.
- Under a request title, the agent icon and project share `--faint`, even on the open row.
- Keep 10px above and below pending requests. Only Recently resolved and Audit Trail entries
  use 7px. Day and session headers retain their own spacing.
- Pending approval carries the count awaiting a decision; Recently resolved has no count.
- The Audit Trail shows the current month day by day and folds earlier months. Each day is a
  calendar tile with its query and session totals, amber while open; Today opens when there is
  one, otherwise the newest day. Month and session heads carry no count and no export: the
  whole trail exports from one icon in the list pane's head, shown on the Audit Trail tab
  unless the trail has loaded empty.

## The pending card

Flat sections, read top to bottom: who asked, the intent with the risk badge centred on its
first line, the tables, what the SQL marks, the SQL, then the decision.
Read and unknown approvals use a light neutral fill, writes use amber and destructive
operations use red. Keep the decision bar aligned with the SQL when it sticks to the pane.

In the desktop app, keep Heavy query, Permissions, Functions or Views, the decision model and
Columns together in that order between the tables and the SQL. Align each source with
the first line of its finding. Show the gauge and Heavy query once, beside the reasons.
Use the neutral tone of Columns for the gauge and label. Keep SQL keywords neutral
in these reasons. A heavy query alone never holds a read for review.
Keep the badge in the Audit Trail and the gauge in the queue.

Use the same monospace background and stronger last part for every name, including
the table list. Show each table in full with a muted schema. Wrap at dots and underscores
and align the role marks with the first line. Reserve hover and focus for the row estimate.
In findings, keep a name and its punctuation on one line. Shorten the qualifier from
the left first. Keep its ellipsis and last few characters visible even if the final
name also needs to shorten. Keep the full name on hover and for screen
readers. Group settings on the same name. Lead with their coloured icons, each with
its label on hover and for screen readers, without a plus or minus. Say what the query
may read when Permissions cannot tell.

Group possible disclosures in one sentence. Give risky actions and unclear context
their own lines and icons. Use the same wording across providers. Functions and Views
explain why the read needs review even when the model flags no concerns.
Keep the Columns warning under the counts and leave Adjust in place.

The plugin retains the following treatments for the legend, load and Auto mode.

- **Tables**: an access matrix, one row per table, Read, Write and Delete columns. Delete is
  only for what removes data (DELETE, DROP, TRUNCATE); any other change is Write.
- **Sensitive data**: a legend just above the SQL flagging only what the statement returns to
  the agent, never a column it filters, joins or sorts on, nor a value it carries. A JSON key
  read in a filter counts when a document of the same table column is returned, unchanged or
  wrapped, since the key may reach the agent inside it (operator decision, 2026-10-29); a key
  read through a column that cannot be told apart from another counts for every candidate.
  That over-reports but misses nothing, so it adds no untraced line. Each category
  is written as it is marked in the query, with its count (Possible PII, Client data), then the
  outline help mark (`helpCircleIcon`, 12px, faint, its category's colour on hover and focus,
  centred one pixel below the line box, between the cap and lowercase middles). Hover or focus
  opens the exact names and nothing else, no heading, above that entry itself: from its left
  edge, slid left only as far as the pane requires (`placeLegendPop`). No list that repeats
  what the SQL shows. The legend sits 16px under the tables and 10px above the SQL it explains.
- When part of what a statement returns cannot be traced (a table function, recursion, `SHOW`,
  a star over columns that could not be read, a JSON key a column or a parameter supplies, a
  JSON function, whose literals are never read: operator decision, 2026-10-30), so that a flag
  may be missing, one standing line heads the legend in the
  analysis-limit box: "Gatekeeper cannot tell every column this statement returns. The flags
  may be incomplete." Such a decision records the flags found and nothing else; with none found
  it records nothing, so a row never shows an all-clear the analysis could not vouch for.
- A returned name is tinted wherever it appears in the SQL, a filter included: the tint is
  name-based, so a same-name column of another relation is tinted too. A known limit.
- A limit of the analysis sits just above the SQL it qualifies; the state of Auto mode just
  above the decision it hands back. No catch-all findings table.
- **Unknown** (operator decision, 2026-12-04): a statement no parser read carries the neutral
  Unknown badge and one standing note in the analysis-limit box: "Gatekeeper cannot read this
  statement. Its tables, sensitive data and load were not checked. Waiting for your review." Its
  Approve opens the run confirm titled "Run this statement?", in every mode, and its "Run
  statement" runs it. Two clicks, nothing to type (operator decision, 2026-12-04). No mode
  bounds it, so the confirm says so before the database: "Gatekeeper cannot read this
  statement. It can change data. It runs on <db>, once, when you confirm." It takes the
  neutral tone of the badge, never red: a plain heading, "Run statement" in the card's neutral
  Approve fill, neutral brackets (operator decision, 2026-12-04). No class colour would be
  true. Its SQL shows as written, never reflowed or coloured, on the card and in the confirm, except that two or
  more blank lines in a row show as one marked line, "[300 blank lines]" (operator decision,
  2026-12-04). The copy keeps the text as sent. In the confirm no box of its own cuts it. Run
  follows the whole statement, as Approve does on the card, so other padding (characters that
  draw nothing) shows as space before it, never as a hidden scroll. It opens at its top with
  the focus on the dialog, so the reading starts at the statement's first line. Tab then
  reaches Copy SQL, Cancel and Run. A row marks it with the shield and question mark, titled
  Unknown, where Write's pencil would be.
- **Heavy query**: the load check is a second assessment, never the operation's class. Its badge
  follows Write or Destructive on the intent line (alone on a read), solid amber with its ink
  and a gauge where the class badges are tinted, so it leads the line without reading as a
  class. Its reason sits just above the SQL, before the legend, on a faint warm surface drawn
  from the badge's amber: one sentence, or one point per finding when there are several. There,
  tables and columns stand out on the faint ground of tool names, unlike plain `code.name`. A
  table's estimated rows open on hover or focus of its name in the matrix, or in the reason when
  the card has no matrix. What the check could not establish is not shown: no estimate, no claim.
- **Heavy query once decided** (operator decision, 2026-11-11): a decided row, in Recently
  resolved and the Audit Trail alike, shows the load check's gauge in amber right after the
  class icon (Write's pencil, Destructive's bin), titled "Heavy query", only where the query
  ran, like the class and sensitivity marks. Not a chip beside PII and Client: those say what
  the query returned, the gauge what it cost. A row the load check declined keeps its gauge as
  the row's glyph instead. The detail adds "Flagged heavy by the load check" under who decided,
  except when the load check is who declined it, and its request line carries the card's Heavy
  query badge. No reason or estimate: they never leave the plugin.
- An Auto mode hold says where it happened and why, in its sentence, then "Waiting for your
  review." (operator's direction B, 2026-11-13). The same sentence on the card and in the
  history (`autoOutcome` in `render/auto.ts`). No reason chips.
  - Refused by its cutoffs: "jev-1.13.0 did not clear this read: it may reveal personal
    data." One fixed phrase per question went over, never a number on the card: "it may
    reveal personal data", "it may reveal a client company", "it may reveal access secrets",
    "the meaning of a returned value is unclear". The evaluator answers with probabilities
    only, so these are Gatekeeper's own four questions, not the model's words.
  - No verdict, named by the model asked: "did not answer in time", "could not be reached",
    "answered with an error (HTTP 503)", "returned an invalid answer"; otherwise "The
    evaluation did not finish." A failure is never called a refusal, and a keyless Custom
    server is never told about a key.
  - Cleared, then held: "jev-1.13.0 cleared this read, then it was held: <reason>."
  - On this machine: "Held on this machine before evaluation: <reason>." then "Nothing was
    sent to the evaluator." A reason stops at its first colon, where a source name would start.
- A decided Auto mode trace names who evaluated it ("Evaluated by jev-1.13.0 on TypeSafe."),
  from the record, never from today's settings, and grades each probability against the
  cutoffs the record carries, under the evaluator page's labels: `Personal data 0.91 > 0.2`
  in amber, `Company identity 0.06 ≤ 0.15` plain, the number alone when no cutoff is on record.
- A blocking reason sits above the actions, tied to the disabled action it blocks
  (`aria-describedby`), not only in a tooltip. Nothing ever says "nothing blocks".
- When Auto mode will decide this read, disable only Approve at once. After 160ms the
  row's dot turns `--auto`. Only the selected dot pulses. The model line shows
  “Evaluating…” beside the honeycomb and bolt. Two one-pixel lines extend from the
  SQL corners and fade towards the centre. Reduced motion keeps all three marks still.
  An automatic run keeps the blue corners and shows “Approved automatically” with a small
  check. When a person needs to decide, restore the usual controls and show any finding
  in place. A check without automatic approval keeps the quiet rings.
- Opening Request changes returns only that read to the person. Wait for the host to
  confirm before focusing the field. The model still reports its finding. Escape closes
  the field and the decision stays with the person.
- The detection toggles (PII, client data) are display preferences for the
  requests still to decide, applied live. Settings shows each with a sample
  of what it surfaces, in that detection's own accent.

**Running.** Once execution starts, Stop takes Approve's place, beside "Running" and the
elapsed clock; the expiry clock leaves, since it no longer means anything. Executing is blue on
the button and the SQL frame; from 45 seconds the clock, the button and the frame turn amber
and the button breathes. An auto-stop limit is a quiet countdown after the clock. A failed
Stop gets its own boxed note under the controls: the error glyph, one short sentence ("Stop
could not be confirmed."), then the database's raw error on its own mono line. A Stop the
database cannot offer stays disabled, with its requirement in an amber popover
(`.approve-pop.warn`).

## The decided detail

The outcome comes first, then what was asked.

- **Status**: the outcome word with its glyph (Completed, Declined, Failed, Not run, Expired,
  Cancelled, Result delivery unconfirmed, Execution outcome unknown), then who decided and
  when, as the record states it ("Approved by you", "Declined by you" only where the record
  says a person declined; a decline from before that was recorded names no one). A cancelled request reads "Withdrawn by the agent"; an expired one "Not decided in
  time", or its approver when it had been approved. No count there.
- **Receipt**: a completed query gets one sentence, reads and writes alike: the operation in
  SQL style, its tables, then what it reported, numbers and verbs in bold ("`SELECT` on
  invoices completed, returning **39** rows.", "`UPDATE` on invoices completed, affecting **2**
  rows."). A DDL's conventional zero and a write's empty result are left out. This is the one
  place for the outcome's count; counts that were not recorded add no sentence of their own.
- Set field names in uppercase Geist Mono and reserve space alongside for the sort arrow.
  In the app, use muted italic “Column N” for a confirmed unnamed expression.
  Keep its original position in the grid and row reader. Preserve aliases and uncertain
  names, and always use the original fields for copy and export.
- **Rows**: only a real table of rows gets a framed surface. Its top bar holds Copy and Export
  on the left, on the data they act on (the rows kept for this request, exactly what the agent
  was sent), then Enlarge, the position in those rows ("1–50 of 2,000", "11 of 11") and the pages
  on the right; no footer. Values keep their type: a real null is not the string NULL, numbers
  align right. While kept rows open, the same frame shows with its tools (Enlarge included)
  dimmed and inert and three breathing bars, so the grid lands without moving anything.
- **Enlarge** is an icon-only square at the height of Copy and Export, with their fill and
  edge, named on hover and to readers ("Enlarge", "Enlarge the results"). Its icon is the
  outward arrows, never a magnifier: in a table's bar a magnifier reads as searching the rows.
  It shows wherever rows show, and opens them in the results dialog (see Overlays).
- **Rows that cannot show** get one quiet sentence in their place, whatever the cause (decided
  before rows were kept, a key Beekeeper no longer holds, rows not sealed at execution, a read
  that failed): "These rows are not available." No cause-specific wording: the reader can do
  nothing different about any of them. It shows where rows are owed (a count above zero, or a
  read whose count was never recorded), never for a known zero or a write's empty result.
- **Message**: every outcome that did not complete explains itself in one box headed
  "Message", whose tone carries the difference: neutral for an automatic explanation, the error
  tone for an execution error, amber for a reason a person typed (as the record says). A
  statement the gate refused to run reads "Not run" with the gate's own sentence, neutral. A
  completed query has its receipt instead.
- **Request**: folded under one thin line, "Show request" or "Hide request" followed by the
  intent cut to one line. It starts closed on each item, keeps its state while that item
  updates, and opens in place without touching the grid's page or sort. Open, it shows the same
  matrix, legend and SQL as the pending card.
- A decided request shows every detection, whatever the display toggles say now; its row flags
  are the ones recorded at decision time.

## Overlays

The app keeps feedback in the status line. With no agent drafts,
hover or focus reveals Give feedback. A count keeps the bubble expanded.
One draft still opens the list so the person can start a separate one.
Show the title, kind and agent on each row. Keep feedback out of Settings
and the SQL counts. Close and Escape keep edits. Discard removes the draft.
Only Bug report offers Include versions, on by default. Keep Continue to
GitHub as the primary action even when the link is too long or opening
failed. Show the warning or error above the buttons. Copy text never opens
the browser.

Every overlay window (Settings, the export, the confirms, the database notice, the enlarged
rows) is a modal dialog: `role="dialog"`, `aria-modal`, the visible elements beside it inert
while open, the focus inside, then back on the control that opened
it, or on a fallback when that control is gone (the gear for Settings, the
open tab for the notice, which opens on its own, and for the export). Every action in it is a real
button, reachable by keyboard. The database notice opens on Continue and stays until one of its
own buttons: Escape does not dismiss it. The frame uses a translucent edge, a light inner
line and a shadow over the dimmed Inbox (`.detail > .detail-card`).

Escape removes one layer per press: an open confirm first, then the export, then an open menu or
popover, then the enlarged rows, then Settings' evaluator page (back to Settings), then
Settings, then the Queue's open item.

**Desktop sheets.** Keep first setup full screen until a dashboard exists. After that,
keep the dashboard mounted under a dim, translucent veil. Center sheets horizontally at
80px from the top, even as tabs change. Allow 640px for a full sheet and 480px for a
short question, with 12px clear at either side. Scroll the body below its heading.
A confirmation dims the sheet it covers. Escape and a click outside follow the same
dismissal path, one level at a time. Respect reduced motion. The expanded result
viewer keeps its own dimensions over the same veil. A second veil covers only
the first sheet, including its controls.

Use the same 86px header row for every sheet. Center a 38px mark, title and
30px close control on it. Put Back before the mark and the connection or engine
on a dark label before Close. When the label wraps, keep the controls on their
original line. Give each side 24px of space, 18px in a narrow window. Separate
sections by 20px or 16px respectively, labels from fields by 6px and row icons
from text by 12px. A connection mark has a 12px gap before a two-line name and
7px in running text or a compact label.

In connection settings, slide a single marker between Read, Write and Destructive.
Use the header colours and keep the destructive glyph red even before selection.
Show only enabled modes in the expanded connection list. Inset its highlights and
leave room for names. On hover, change tab text, icon buttons and rows without
moving or filtering the glyphs. The version opens General. Mark an available
update with the green up arrow.

**App invitation in the frozen plugin** (operator decision, 2026-12-16). In Beekeeper,
place the card after Version and before Danger zone on the main Settings page only.
The card and the status line button keep the local app icon and the frozen build’s
original announcement. Only a person's click or keyboard activation opens the site in
their browser.

**The evaluator page** (operator's direction C, 2026-11-12). Settings' Auto mode box keeps its
switch and one evaluator line instead of a key field: a sunken well, the whole of it a button,
with the model id in mono, "on" its provider, the header's hairline divider (`.dsep`), the state
of the cutoffs ("Built-in cutoffs", "Your cutoffs", or "Cutoffs needed" in amber) and "Change"
at the right. Under 340px the facts stack and the divider leaves, so Change never wraps alone.
Change replaces Settings' content in the same dialog with the evaluator page: a back arrow
before the title, then the provider as the export dialog's rows (TypeSafe "Hosted", Custom
server "Self-hosted"), the model, the provider's own fields, the API key, Test
connection with its answer on the status line, and the cutoffs. jev-1.13.0 shows "Use the
built-in cutoffs", checked by default, its fields filled and disabled; any other model shows
"No built-in cutoffs for this model.", empty fields, one note and "Copy prompt for your agent".
Back or Escape returns to Settings with the focus on the evaluator line. A redraw after a change
waits for the focus to land, and a later key update touches only the key's own controls.

**Enlarged rows.** Enlarge moves the decided request's own result bar and grid into a dialog
over the whole tab. The grid keeps its sort, page, page size and
column order both ways, uses the height left under its bar up to its last row, and refits its
column widths to the room; its scroll may start again at the top. The head names the request
as its fold does, then the Queue's own label and amber count while something waits (the tab is
under the veil; the button closes the dialog onto the Queue tab and selects nothing), then the
X. It opens with the focus on the rows, so the arrows and Page Down scroll at once, and closes
back to Enlarge. A new selection, a reset or the database notice puts the rows back first.

**Confirms.** An arm confirm says what the mode lets you approve and opens on its action; a
typed challenge (Destructive) opens on its input. With Auto mode on, one plain line under the
text, led by the bolt, says who decides what ("Writes always wait for you. Auto mode only
approves reads.", "Destructive statements always wait for you. Auto mode only approves reads.";
operator decision, 2026-12-09), never an alert box. The run confirm (the double confirmation)
is titled by the operation ("Run this UPDATE?"), says what it does where in one sentence ("It
changes rows of invoices on <db>, once, when you confirm."), then shows the table matrix and
the SQL, its button naming the operation ("Run UPDATE"). A plain INSERT "adds rows to" the
table. An upsert or REPLACE "adds or changes rows of" the table. Use the same wording when
only the INSERT and its target are known or the parser and the engine disagree. Only UPDATE
uses "changes rows of". Unread statements keep the Unknown confirmation.
It opens on Cancel, so Enter twice from Approve never runs a write, and it closes itself when its
request expires or goes away.

Its SQL box is capped at 40vh and scrolls on its own, and blank lines kept inside a comment or a
value can push the rest of a statement below it. While the box overflows (operator decision,
2026-12-09): its bottom edge fades under "More below" with a chevron, centred inside the box in
the primary text colour, until the last line is on screen; the box is a tab stop named "SQL
statement" with the amber focus ring, kept while it holds the focus; and Run waits until the last
line of the statement has been on screen once. A line counts once its glyphs show: its half-leading
and the box's bottom padding may stay hidden, by the box's own scroll or by the dialog's around it.
"Scroll to the end of the statement to run it." says why, in the card's blocker style, beside the
buttons, or on its own line above them on a narrower tab, and describes Run and the box to a
screen reader. Released, it keeps its room, so no button moves. The confirm then opens on the box,
where the arrows and End scroll at once; Tab goes on to Copy SQL, Cancel and Run. Scrolling, End or
a taller window releases Run for good. A statement that fits shows none of this and opens on
Cancel.

On the pending card, Approve waits the same way when it runs the statement directly. That
covers reads and, with Double confirmation off, writes and destructive statements. The pane
scrolls as a whole. Its decision bar can hide the last line even when the SQL box itself fits.
The same cue sits above the bar, with the same explanation above the buttons. Once seen, the
end counts for that request even if the person scrolls back up or reopens the card.

Copy SQL and the top corner stay in sight while the statement scrolls. The bottom corner
marks the end on a card. In the capped run confirm both corners stay on the frame.

**Export.** The Audit Trail export picks a period first, each with its dates (Today, Last 7
days by default, This month, Everything, Choose days), then a format, then names what it saves
("Export 31 queries"). The service counts queries and distinct sessions for the period
independently of the days loaded in the list. Choose days lists whole days in the trail's
anatomy, month by month. A tick selects the whole month. A dash means some of its days
are selected. Period radios and day checkboxes use a muted fill. The format uses the
app's segmented control. The scope stays beside the actions, or above them at narrow
widths. The note says what the file holds and excludes result rows.
Cancel, Close and Escape stop a write and leave the destination untouched.

**SQL formatting** is for display only: SET, RETURNING and each top-level AND or OR of a
condition start a line; subqueries and parenthesised groups stay on one. It moves only the
whitespace between the tokens of PostgreSQL's own scanner, so a string, a quoted name, a
dollar-quoted body or a comment always reads as written; a layout that does not scan back to the
same tokens, kind and text alike, falls back to the statement as written. Colour, marks and the
right-to-left runs below follow the scanner's own cut, never a guess: where a value or a comment
is left open, the statement shows plain. A statement a parser read, shown as written, marks two
or more blank lines in a row as one line, "[3 blank lines]", only between tokens, never inside a
value (operator decision, 2026-12-07). A statement no parser read keeps its own rule (uncoloured, every run
marked; see the unread statement above), since its tokens are not known.

**Hidden characters** show as a marker, `[U+00A0]`: every control but tab, LF and CR, every Unicode
space separator but U+0020, the line and paragraph separators, and every default-ignorable code
point, by Unicode property, values included. A short list adds what draws nothing or a blank with
neither property: U+2800, U+FFF9 to U+FFFC, U+13430 to U+13442, U+16FE4 and U+1D159. A statement
holding one shows as written, never laid out or coloured, as a statement no parser read does: the
marker's own brackets would split the name it sits in, and the colouring would find a keyword
there. The names the panel takes from the SQL (the table matrix, the legend, the load notes, the
run confirm, the receipt) show the same markers, and so do the SQL of the Markdown and CSV
exports, which also fold every run of two or more blank lines, values included. In both exports
a lone CR and a CRLF stay line breaks.
The markers are for reading only: Copy SQL and the JSON export carry the statement exactly as it runs,
hidden characters included, the JSON writing each as its `\u` escape (operator decisions,
2026-12-07). A lone CR the cut places inside a comment shows as `[U+000D]`, without a break: the
comment reads on past it, and a break would draw its tail as a line that runs. Elsewhere the break
stays, as a CR may end a comment (operator decision, 2026-12-10).

**Right-to-left text** in SQL never reorders the tokens around it: the SQL block and the one-line
title run left to right, and each token holding a character beyond ASCII (a value, a quoted or
bare name, a comment) is its own left-to-right isolate (`<bdi dir="ltr">`), coloured or not, from
the engine's own cut. An ASCII token holds no right-to-left letter, so it needs none. Copy SQL and
the exports get no direction mark. Without a cut the display can trust, each run of characters
beyond ASCII is its own isolate instead: nothing moves across an ASCII character, though a value
of several right-to-left words then reads word by word.

## Query settings

Place Auto-stop long queries under Execution mode for each connection. Count
down beside Running. Show database errors in Message in the request detail.
In Settings > General, place Alert sound below Gatekeeper service and above Usage
statistics. Center the version in muted text below the last card.
When macOS blocks notifications or sound, show a warning in the
card. Show the switch off and disabled until permission returns. Preserve
the person's choice.

## Empty states

The app asks about usage statistics once, after the person closes a successful read
they approved in Queue. Keep Recently resolved visible. Use the empty right pane, or the
space below the recent rows on a narrow window. Never focus either choice. A new request
dismisses the question. Use equal buttons, grey Turn off and gold Turn on.
Keep the switch off until the person opts in. In Settings > General, place the card below
Alert sound, even while stopped. Both places open What we send. Explain the daily ping
and link to its command there alone. Give each optional event one help button.

A Beekeeper installation that was already paired can show one app invitation
after the update. Wait for the active host to recover its leases and find an empty
Queue. Use the empty right pane, or the list on a narrow panel. Keep resolved rows
available. Hide the status line shortcut while the invitation is visible. A new request,
review or Audit Trail takes priority immediately. Never use a notification or take focus.
Close dismisses it for good. Only a person's activation opens the questions in the browser.
Keep this invitation out of the landing demo and standalone app.

An empty list draws the honeycomb under a plain title ("Queue is empty", "Audit Trail is
empty"); an empty Pending approval above resolved rows takes its compact form. The Queue's
right pane shows three steps while no agent is connected, and the waiting mark with "N agents
connected" otherwise. The empty Audit Trail's right pane says what it keeps for the
connection. The no-server screen (an unpaired tab while no server answers) adds three checks
on the agent after 15 s, in the same steps list, the last one linking to the install
troubleshooting (operator decision, 2026-12-03). While another host holds the server's host
lease, the tab shows the same `.standby` card as another tab owning the slot, titled "Open
somewhere else", with no button: it takes over by itself once the other closes (operator
decision, 2026-12-04).

## Keyboard and focus

- A rebuild that removes the focused control (Approve, Stop, a sent reason) hands the focus to
  the open item's row, now its outcome row; to Back in a narrow tab, where the list is hidden;
  to the open tab when the row is gone or folded away. When a human decision opens the next
  request, the focus follows to its row (to Back, narrow) if it was on the decided request or
  nowhere; anywhere else, an overlay or another row, it stays. A decision made in the
  background never moves the focus. An Escape from the page body still reaches the Inbox.
- The Queue's open item closes with its X (on the item's first line, never sticky; wide only)
  or Escape, with the same focus fallbacks. The Audit Trail has no close.
- In a narrow tab, opening an item focuses "Back to the list"; Back returns to the row, or to
  the open tab when the row is gone.
- Polling and the request fold never remount a decided result, so its grid keeps its page and
  sort.

## Motion

Motion serves a purpose and respects `prefers-reduced-motion`; content is visible by default
and never waits on an animation.

- Durations and easings come from `tokens.css` (`--ease-out` in, `--ease-in` out,
  `--ease-in-out` toggles, `--dur-micro/short/long`).
- JS entrances stagger the panel at mount, bring in a fresh row and drive the waiting mark
  from the same tokens. CSS keyframes handle the rest (the
  executing spinner, the overlay entrance, the evaluating dot, skeletons, a decided row leaving
  Pending approval).
- The selected tab underline expands and fades in over 160ms. An unselected row changes
  background colour on hover over 120ms. Both require `prefers-reduced-motion: no-preference`.
- Animate `transform` and `opacity` by default.
- Infinite loops are for liveness and waiting: an active agent, a connecting or failing status,
  an evaluation, the waiting mark. Keep the release arrow and star still.
  A green dot holds still. Data never pulses.
  An exception for the plugin’s app invitation button (operator decision, 2026-12-16)
  allows one soft gold reflection over 3.2 seconds every 10 seconds, only under `prefers-reduced-motion: no-preference`.
- The access cue does not loop: its badge pops in and pings twice, then holds still. It plays
  again only for news (a new level, one more request waiting), never for a rebuild or a request
  leaving. Under reduced motion it is a still badge from the start.
- A wait of more than about half a second shows `.spin`, the running query’s mark, beside the
  text or control it concerns, or a progress bar. It adds no sentence and moves nothing, stands
  still under reduced motion and is hidden from screen readers. A wait that can also end at
  once adds `.late`, which holds the mark back 160ms.
- A layout tier change never retriggers an entrance.

## Anti-slop

After `pols.dev/slop.md`:

- One solid action (Approve) with quiet text actions beside it; never the filled-plus-outlined
  pair.
- No gratuitous pills: the risk and heavy query badges, agent chips and tool chips each carry a
  meaning; a status needs no chip.
- No accent bar down a card edge, no coloured rail as the only signal.
- No middle-dot separators chaining facts; separate them by position and alignment.
- No new glow and no new colour for emphasis. Terse copy. Buttons do not move on hover.

## Extending the panel

Add state through the existing tokens, styles and signatures. If something needs emphasis, use
weight, tone or the amber accent sparingly, not a new colour, a chip, a glow or a hairline.
When in doubt, run the change through `pols.dev/slop.md`.
