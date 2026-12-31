# Gatekeeper app design

## Before changing a screen

1. Find the rule here, then find the existing component and its styles.
   Start with [the app](../app/src/), [shared renderers](src/render/),
   [icons](src/icons.ts) and [tokens](../shared/tokens.css).
   Reuse a control with the same meaning, including its keyboard behavior.
2. Build the change in the [fixture preview](../app/preview/). For a substantial
   style change, show the current design beside the proposals on identical data.
   Get the design approved before implementing it. Compare wide and narrow windows,
   empty and full lists, hover and keyboard focus.
3. Prove the result with [WebKit captures](../../docs/DEVELOPMENT.md#window-captures).
   Add a missing state to [screens.json](../app/captures/screens.json). Look at
   the images at every size. Try real keystrokes, late updates and a long name.
   The preview helps with interaction. Only WebKit draws under the app's policy.
4. Update this document in the same pull request. Put a dimension in one named
   CSS value and refer to it here. Add a check to [rules.ts](../app/captures/rules.ts)
   when a measurement can catch the regression. Verify it against a broken example.

## Choose a window

Keep the first connection full screen. Once a dashboard exists, leave it mounted.
Opening a window preserves the connection, selection, scroll, draft and result grid.
Incoming requests, expiry and running queries keep their normal behavior.

| Intent | Component | Placement and dismissal |
| --- | --- | --- |
| Complete a task, inspect or edit several facts | Sheet, `showSheet` | Over the dashboard, center horizontally at `--sheet-top`. Keep that top when content or tabs change. Close returns to the opener. Back goes up one level. |
| Confirm one consequential action | Confirmation, `showConfirmation` | Center on the visible parent sheet, otherwise on the dashboard. Respect `--confirm-inset` on resize. Cancel returns to the question's source. |
| Inspect or choose something at a control | Hanging panel, `popup` or `showDialog` | Place against the trigger, with `--panel-gap` between them. Keep it on screen. No veil. Escape or a click outside dismisses it. |

Use [sheet.ts](../app/src/sheet.ts) and [sheet.css](../app/src/sheet.css).
When one window covers another, center it on its immediate parent. Recalculate
when either window or the available space changes. Respect `--confirm-inset`
and scroll inside the child. Keep menus attached to their controls.

Add and edit, import, Connect an agent, Settings, permissions, Agent access,
Issue draft and Audit Trail export use `--sheet-width`. Ask your agent and
What we send use `--compact-width`. Respect the side gutters and `--limit`.
Keep the header and actions reachable while the body scrolls. A dialog itself
must stay out of grid layout because WebKit can stretch its tracks.

Remove, Revoke and a higher execution mode use `--confirm-width`. Keep the
question short, identify the exact destination and name the action. Keep Cancel
safe to focus. Never let closing, a repeated click or a stale answer count as
confirmation. If the destination or authority changes, invalidate the question.

The mode menu, connection status, Auto mode help and Feedback drafts share the
opaque surface, hairline and shadow in [modes.css](../app/src/modes.css).
Text behind a panel or tooltip must never show through. Feedback drafts opens
above Review drafts, even with one draft. Include title, kind and agent. Opening
a draft brings up Issue draft. Close and Escape keep edits. Discard removes them.
Keep failures beside Continue to GitHub. Copy text never opens a browser.

Keep the health badge, connection name, tag and active database together
in the header. Open one menu with the pencil beside the name, the last check,
next check or problem, the database list and Connect or Disconnect. Keep the
trigger compact. Mark the active database with a check and the saved one
with Default. Show search from seven choices, counted before filtering.
Let long names wrap. Show a failed switch beside the choices. In Add
connection and Edit connection, label the saved field Default database.

### What stays visible

The dashboard gets one veil, even with two windows open. Apply `--veil` to the
title bar, connection list and request area separately. A filter on their parent
would move fixed controls in the narrow demo. Apply `--veil-focus` only to `.gk`, which holds requests
and their detail. Keep the connections and title bar sharp. The expanded result
viewer keeps its gutters below the native controls. Reserve the full
`--titlebar-height` above it. A window on top of a sheet
applies `--veil-covered` to the entire covered sheet, including Close.
The front window stays sharp. Hanging panels add no veil.
During first setup, dim Database type only when Request another database
to the left of Continue opens Issue draft.

Filter the content itself. A backdrop filter can disappear in a WebKit capture.
Use classes and stylesheet rules. The policy blocks inline style attributes.
Batch clock updates once a second
and skip unchanged text. Keep approval and expiry checks independent of painting.

## Align the content

Use [heading](../app/src/appearance.ts) for every sheet. Center the mark
(`--sheet-mark`), title and round Close (`--close-size`) on the same line of
`--sheet-header`. Back goes before the mark. The connection mark or engine goes on
a separate label before Close. If that label wraps, keep the first line fixed.
Use the same close size in request details and enlarged results. Its right edge
meets the right edge of the content. Center it on the first line, even when that
line identifies the agent and the title comes below it.

Use the spacing scale in [tokens.css](../shared/tokens.css) and the responsive
values in [appearance.css](../app/src/appearance.css).

| Relationship | Value |
| --- | --- |
| Name above its detail | `--s1` |
| Label above its field | `--field-gap` |
| Closely related controls | `--s2` |
| Row icon beside its text | `--s3` |
| Card edge to contents | `--card-inset` |
| Separate groups of cards | `--section-gap` |
| Sheet sides and below the final section | `--pad` |

Group related rows in one card. Separate them with `--hair`. Align labels and
controls across rows. Keep the same inset for the first and last item. Put
secondary facts under a name on its text edge. Keep one primary action and
quiet alternatives. Use tone and spacing to group content. Avoid extra badges,
accent bars and strings of facts joined by dots.

### Page foreword

Reserve the [foreword](../app/src/appearance.ts) for the main pages of Settings.
Place it directly below the tabs when one
or two sentences explain the whole page, as in Decision model and Permissions.
Emphasize the key words. The crystal can hold a single icon for the page.
Keep actions, alerts, field instructions and individual section details out.
On a cloud model without a saved key, go straight from the heading to the key
card. Pair the field label with the provider link. Test and save in one action.
Show Use and Cutoffs only after saving. Choosing the model stays a separate action.
Keep key requirements on the model page. Show In use in the list and beside
Turn off on the page. Ask for confirmation only if Auto mode is on somewhere.
When the questions change, keep the saved key, show the new defaults and
offer Use again. Leave Auto mode off on every connection.

Use a plain paragraph under Cloud and Local in the list. On model sheets,
including the key form and Replace, put a small information icon beside the
privacy title. Name where the model runs, then say what data leaves the Mac.
Use the connection form’s plain `set-note` for Keychain under the field.

### Names and marks

Use [connectionName and mention](src/render/connection.ts) and
[identity.css](../app/src/identity.css). Pair the tag color and initial with
the name. Keep the database or address in mono. Leave `--connection-gap` before
a two-line name and `--label-gap` in a sentence or compact label. Use normal
word spaces around a mention. Quotes enclose the whole name. Punctuation keeps
the sentence color. The decorative initial stays out of copied text and speech.
In a mention, keep the mark beside the first line of the name. Use a 16 × 18 px
frame when the line allows it, scaling down for shorter lines and up for headings.
Give the lock its own space before the mark. Reserve that space across the
connection menu when any option has a lock.

Do not show connection names in hover tooltips, even when truncated.
When a connection is secondary to a sheet title, use the same hexagon and
distinct letters as the rail. Show its full name and database on focus
and include both in its accessible name. Let long table names wrap.
Keep names visible when the person is choosing or confirming a connection.

Center the ink of the initials, including accents, within half a point on both
axes. Keep the same cap height across a row. Fit wide initials horizontally
on one line, clear of the status badge and the hexagon stroke.
Center a brand logo by its outer edges and an icon by the weight of its
drawing within the frame. Leave room inside the SVG for the full stroke
when the frame falls between pixels. Correct the shared drawing once.
Use whole pixels for frames and offsets. Keep honeycomb artwork subtle, clipped
on its own layer and clear of labels and pointer targets.

## Color, type and words

Use the dark surfaces in `tokens.css` with the app overrides in `appearance.css`.
Use `--ground` behind panes, `--surface` for cards and `--sunken` for inputs and
SQL. Keep borders quiet with `--edge` and `--hi`. Mix in `oklab`. With a near
gray, a hue in `oklch` can turn an accent blue in WebKit.

- Use honey (`--honey`, `--amber`) sparingly for selection, primary actions,
  SQL keywords, Write and attention. Keep a reason supplied by the person distinct
  from an automatic explanation.
- Use `--ok` for Read and success, `--danger` for Destructive, failure and
  possible personal data, `--client` for company data, `--exec` for execution and `--auto`
  only for Auto mode. A state always has a word or mark as well as color.
- Geist (`--font-ui`) carries headings, labels, intent and prose. Geist Mono
  (`--font-mono`) carries SQL, identifiers, times and counts. Keep headings upright.
  Use `--ink` for primary text, `--sub` for descriptions and `--faint` for metadata.
  In prose use `code.kw` for keywords and `code.name` for names.
- State one fact per short sentence. Reuse wording for the same situation across
  providers and models. Give a blocked action its missing requirement in context,
  linked with `aria-describedby`. Keep raw database errors with their request.
  Never guess an actor, time, count or delivery. Unknown and zero are different.

Keep the same text and controls in local builds. When an action is
unavailable, explain it beside that control when the person tries it.

## Dashboard and connections

The title bar gear opens app settings. The sliders beside the connection
open that connection's settings.

In Tables and columns, keep the search, schema selector and legend in view.
Scroll the alphabetical list. With rules includes column overrides. Show
rules on their rows and leave the default in the legend.
When the list is empty, replace the count in place with a small table icon
and No tables found. Use No matches instead when a search, a schema filter
or With rules is active.

First setup has four steps in one sheet. Show the position beside Close.
Start with Schema access, then Permissions (including Edit permissions),
Time limit and Connect an agent. Keep Continue in the same place.
Use the central shield and compact choices for Schema access.
Name the connection. Recommend Enable without selecting Enable or Disable.
Keep Continue disabled until the person chooses. Back restores the saved answer.
Explain why names help agents write queries, what Disable limits and that no rows are shared.
For other new connections, ask the same question without a step number.

Use the same tables and agent instructions as Settings. Only Save and continue
is gold when a draft is open. Done finishes setup with or without an agent.

Until an agent outside Ask registers, show the honey Connect an agent button
beside the Settings gear. Once registered, show only the gear with the Settings
label, even without an active session. Restore the invitation when the last
registration outside Ask is removed. Manage agents in Settings > Agents.
When the current connection has no sessions to show, the Agents strip reads
No agent connected, whether or not an agent has registered.
Keep the version in Settings, General, under Usage
statistics. The dashboard corner stays empty until Later leaves an update
pending. Only then show the green arrow, which opens General.

In Settings > Agents, show Codex CLI in Ask and Claude Code in Ask above
the connected agents in a separate group. In this list and the Agent access
identity, put “in Ask” in a small honey badge beside the full product name.
In Agent access, show the version only for agents outside Ask.
Keep the host's order within each group. End the second group with Connect an agent,
even when it is the only row. Omit the first group when Ask has no registrations.

- In the connection's Agents row and the Sessions list in Agent access,
  show each session with its own status. Keep the row scrollable.
- In every session view, put the agent mark before the session label,
  even for a single session. Give the mark the registered agent name on
  hover and for screen readers. Use that name when the label is missing.
  Keep the label from the host's claim through approval. On the open
  request, show the registered agent name and full session ID when the
  person hovers over the label. Decisions show the last recorded label.
  Number matching names for the same client across registrations. Keep
  any number already shown on a pending request through the decision,
  even across a temporary service interruption within the window.
  Use the same type and colour for the name and number, one space apart.
  Put the number after the name, including on hover and for screen readers.
  Truncate only the name. Keep the full name on hover.
- Expand Connections on hover or focus. Inset the row highlight, give long names
  room and show only active modes. Keep the check on the hexagon between probes.
  Use amber for early failures and red for repeated failure. Show retries,
  connecting and disconnected states distinctly. The name opens status and actions.
- Drag a connection by its row or mark. Leave the pencil for Edit connection.
  After 6 px, raise the row and show a rounded 3 px honey line at the insertion
  edge. Escape or dropping outside the list cancels. Shift with Up or Down
  moves the focused connection one place. Keep focus on the same connection
  through updates. Moving a row changes only the sidebar order. On launch,
  select the last connection shown, even if it moved or was renamed.
- Offer import below Database type only for an available source. Keep imported
  read-only protection. Focus the first detail to fix, otherwise the
  password. After Save, mark the row Added and focus the next one.
- New manual connections start with Read-only connection off. Protect older
  profiles with a missing setting. Place a failed test by the fields that
  can fix it. Only a refused login replaces Password
  with the alert. Keep User editable. Offer an explicit retry without TLS only
  for a local host with no TLS support. Never downgrade automatically.
- When a test finds a different user for changes, show “Changes will run as
  `lino`.” beside Connected, even with Read-only connection on. Keep the
  check mark on Connected and the full name in plain text above Save.
  Save is the only confirmation. When the names match, add nothing.
  On a refused change, compare the two names only in the private Message
  when both can be shown in full.
- List TLS modes in order, verify-full, require, disable. Start a new connection
  and a URL without TLS options in verify-full. A pasted URL sets the
  mode it asks for, or the closest one that is never weaker. The note of left
  out options then names the option, never its value. An import with TLS takes
  require, or verify-full when it had a CA file. Add no warning, step or question
  because of the default. Keep the lock and use a set-note for the missing identity
  check. Show CA certificate, Server name and Check and trust only in verify-full.
  On new connections only, place Use require instead inside the red server
  verification error, including after a failed Check and trust. Keep it out of
  the offer. One press sets require, retries once and returns focus to TLS mode.
  Saved connections change mode only by hand in Edit connection.
- Show a rejected connection field’s error directly below its row. Focus the
  field and link the message with `aria-describedby`. Keep both in view.
  Never repeat a password, certificate or connection URL in an error.
- A click anywhere inside a Before connecting field, including the icon and
  padding, edits that command. Keep the text and caret in the native editor.
- When a certificate has an unknown signer, put the check under CA certificate and
  keep Choose… right above it. Focus Certificate details, then Check and trust.
  Say what is sent before the click. Never put a check mark beside a name the
  server chose, and never call a signer verified. Offer nothing when trust would
  not help. A failed check keeps the previous choice and names the CA file to look
  for. Keep the sheet's height and its footer still while the answer changes.
- For a tunnel, put the suggested Server name in the same offer. Show several
  names in certificate order with none selected. Focus the list before
  Certificate details. Keep Check and trust disabled until a name is chosen.
  Repeat the full chosen name in the question. Fill Server name only after the
  proof. Show a missing signer and a wrong name in one message by Choose….
  Keep manual hints by Server name and ask for the provider's exact address.
  If the proof fails, remove the server names. Keep the CA certificate to look for.
- The header menu and the single sliding marker in connection settings use
  the same Read, Write and Destructive tones. Keep the bin red before selection.
  Explain a locked Read with a lock and one sentence on one line. Keep the title
  for Auto mode help. Lower immediately. Confirm a raise before moving the
  marker. Require the exact database name for Destructive.
- Keep Auto-stop long queries under Execution mode. Keep Auto mode a single
  switch with its bolt and help. In a narrow window put the label above it.
  Keep the database and agent strip within the available width. Show the
  dismissible Schema access suggestion below Agents.

## Queue, Ask, Schema and Audit Trail

Keep one tab bar above both panes, even on narrow windows. Show the pending count on
Queue. Open the tab chosen in General, Queue by default. This choice swaps Queue and
Ask until the person sets an order. Drag anywhere on a tab or press Shift with a
horizontal arrow to reorder Queue, Ask and Schema. Remember the order independently
of what opens first. A move keeps the open view, focus, selection, draft and scroll.
Arrows, Home and End select tabs in their displayed order. Explicitly activating
the selected Queue tab returns to the list. Keep the text and selection of Request
changes in memory for the same pending request, even across a mode or connection
change. A draft never carries an approval.

Keep Audit Trail against the right edge, separated by a fine line and tinted for the
full height. Use gold for its selected state. Only the movable tabs have an underline.

Schema shows the local connection's readable catalog. Group tables by schema. Search
tables and columns together. Selecting a schema name immediately maps all its readable
tables. Double-clicking it also folds or unfolds its list. The chevron only folds or
unfolds the list. Keep the name in place for the second click. In the narrow drawer,
wait for that click before closing on a pointer selection. Close immediately for the
keyboard. Group connected tables, keep isolated tables visible and count links to
other schemas separately. Show all columns on first opening if they fit at reading
size. Otherwise start with names only. Put a chevron in the top right of each group
and each table, including isolated tables. Use `--s2` (8 px) above and to the right
of the group button. A chevron changes only the columns it controls. Link to the actual
field when visible and to the title when folded. Preserve disclosure and keep a
nearby table visible when the map reflows. Fit to view shows the whole map. The percentage
button and 0 restore readable names. Keep the standard loading shield outside the
zoomed map.

Selecting a table shows its columns. Keep large neighborhoods compact by showing only
the linked columns on nearby tables. Show types, PK and FK on the map. Draw links between
the actual columns. Gold points out from the selection and blue points in. Keep
a single status line below the map. Prioritize the selected name and key role or
direction. Label the gold arrow References and the blue arrow Referenced by.
Show a destination for one link and put the number of foreign keys in parentheses
for several. Group repeated table destinations separately in each direction.
Use full words in the status line and Details. Group clickable names there by
direction, with the column's position in each composite foreign key.
Only Details at the right opens the panel. Keep its 82 × 38 px button unframed.
Place a 17 px panel icon 6 px before the label. Fill its lower section when open
and show the icon and label in gold. Trace path searches
all visible relationships. Show the endpoints and ordered table steps without
implying a foreign key direction. Leave the map's size unchanged. Mark partial coverage. Keep the collapse handle on the
divider. On narrow windows, open Tables in a drawer below the tabs and show direct
neighbors around the selection. Keep the search and selection when the drawer closes.

Keep the agent bar in place across tabs. In Ask,
keep the field and the conversation’s sharing switch available while requests wait. Use
the same SQL card, approval rules and results grid as Queue. Leave each request in its turn.
Point to pending requests outside the visible pane. Follow a reply only while the
person is at the end. Keep their place and draft when they switch conversations.
Name the agent of the conversation wherever it matters: the field, the sharing switch, a result and a
failure. It never changes in a conversation, so the menu in the field opens a new one, and it exists
only when two agents are found. Use Codex CLI and Claude Code throughout Ask.
Append “in Ask” when identifying a registration. Use the same mark for both
registrations of each product, including the Claude Code pixel mascot.
Never name two agents side by side.

In Ask, set the conversation on a darker background. Put the person's questions on the
right in honey. Leave agent replies on the background with the agent's mark and space
between messages. Frame a pending request as one block through the decision bar. Start
each result with its title. Show the execution outcome and the recorded decision
together, once each, without relying on colour. Keep reasons and errors in view.
Put the row count in plain text beside the grid tools. Keep the range and pager
in the enlarged view. Allow for the horizontal scrollbar in the preview height
with `--scrollbar` so all three rows stay readable. Put SQL last with the arrow
beside the label and an inset hover target. Start open for review and folded
for results. Folding never counts as seeing the end.

Only an agent’s reply can use bold for emphasis and inline mono for field names and
short examples. Keep both on the same baseline as the prose. Leave other markup
as text. Never turn a reply into a link, a control or a SQL card.

Keep **New text below** on its own line, clear of the last visible text. Separate a
new reply block with a thin line, including below a result. For a continuation in the
same paragraph, the bar alone signals new text. A jump shows the first unread word
and reaches the end if the rest fits. Move instantly while an approval waits.

Only the person moves a conversation. One function writes its scroll, and follows this order:

1. What they click or unfold stays where it is. Unfolded SQL shows from its first line, and folding it
   returns to the place they were at. Glide only when motion is allowed.
2. A request that waits stays in place, whatever is written, checked or redrawn around it.
3. A decided request becomes its result in place, whole in view. The reply follows below, in the room
   the card left, and stops before it takes the result away.
4. Without either, a reply is followed from the end only. Elsewhere, the first message in view stays.
5. Leaving and coming back returns to the same place.

A request has no scroll of its own. It grows in the conversation, and its actions stay at the foot of
the pane while it is in view. **Approve** comes once the end of the statement was shown and
the request has been there for 800 ms. After that only something new to read, or a card that
moves by itself, holds it again, once. A check that finds nothing new never does. Show the Columns line only
with a mark to see or to correct.

In Ask, open **Share this result** from **Not shared with** its agent on the saved
grid or private error. After sharing, replace that control with **Shared with** the agent
and keep focus there. Keep the grid and the conversation's switch in place.
Audit Trail shows the sharing time with the decision and offers no action.

Show three suggested questions below the sharing switch when available. Keep the
field usable and name the agent preparing the questions in the status. If the
person switches agents, the first one finishes the preparation. With Schema access off,
use the first question's space for a single button with a honey sparkle. Keep
the preparation message in the same place. Show the banner below Agents only
outside Ask. A click on a question sends it and preserves any draft. Put one next
question to the left of Try again. A status message takes its place.

The person who comes back finds a waiting request in front of them. After a minute
without mouse or keyboard in Ask, open the oldest one in Queue, once. A draft, a
selected text, an open dialog or a reply being written holds Ask in place. While the
person is there, only the counter changes. If the oldest request belongs to the open
conversation, stay there and bring its card into view. Hold **Approve** after any such move.

Keep independent selections. Queue starts with Pending approval and its count,
then Recently resolved without a count. Audit Trail groups by month, day and
session. Open the newest day. Export from the Audit Trail panel, with period, format
and the scope beside the action. The service counts the whole period.
Exported requests exclude result rows. Cancellation leaves the destination intact.

Keep the panes independently scrollable. Keep menus above the isolated Inbox.
Use `gk-inbox` container queries for the switch to a single pane. Leave `.gk`
free of layout containment so fixed elements can reach the window edges.

- Start a row with status and intent. Align time and marks at the right.
  Show the session and one outcome fact below. Omit repeated session facts in a
  session group. Leave reasons and errors to the detail. Use tone for selection.
- Distinguish an operation from its load, disclosures and outcome. Show the Auto
  mode bolt once. Keep the Heavy query gauge on the row. Show one icon per
  recorded category on successful or uncertain runs. Name all sources on hover
  and in the accessible label. Keyboard focus outlines the icons as a group.
  Enter opens the detail. Keep older flags without guessing their source.
- A human decision can advance to the next waiting request. Start at the top
  of its SQL. A background change must preserve the open selection, scroll, draft
  and focus. Do not reopen an item someone left on a narrow window.
- When the Queue advances by itself, keep Approve disabled for 800 ms. After a
  human decision, do so only for a change or unreadable SQL.

### Pending and running requests

Read from the session to intent, tables, findings, SQL and decision.
When the connection has a time limit, keep Approve in place and add
the arrow used for Reject. Both menu choices follow the same checks.
Show Auto-stop off in place of the countdown for an unlimited run.
Only an explicit exception gets the note in Audit Trail.

Center risk on the first intent line. Keep the decision bar aligned with the SQL
and reachable at the foot of the pane. In Queue, keep it opaque through the bottom
inset (`--detail-pad`), even without More below. Scroll through the statement before any
approval. Keep the SQL corner brackets and the operation tones. Writes and
destructive operations name the action on the button.

Keep Heavy query, Permissions, Functions or Views, the decision model and
Columns together in that order. Align each source to its first finding.
Show the gauge once beside the reasons. Heavy query alone never holds a read.
Use neutral SQL keywords in reasons. Keep the Columns warning under the counts.
Show Adjust only when it has a column to change. In its menu, give each flagged
column its own entry: its name first, its table below, then its two questions.
Never list a column the card does not flag. Leave a name out of the Columns count
when it only stands for a column the person excluded from that kind of data.

Permissions and Adjust ask about a column with the same rows
([dataRule](../app/src/permissions.ts)): Personal data, then Company data, each with
Ask the model, Yes and No in that order. Under the choice, say what it does, and on
the right where it comes from. On a marked table, put Same as table under Yes. Always
ask stays a checkbox above them. Permissions waits for Save. Adjust saves at once and
keeps Undo in the row while the menu is open, then on the card. A pending read keeps
its alerts and still needs a decision. In Pending changes and Remember mode, show the
answer a change leads to. Never show No for a mark that goes off: that is Ask the model.

Show full tables with muted schema and wrap at dots and underscores. Put the
row estimate on hover and focus. In findings, emphasize the last part of a name.
Shorten the qualifier from the left first. Keep punctuation with the name.
Expose the full name on hover and to screen readers. Group settings on the same
name, each with a labeled icon. Say what the query may read if Permissions
cannot tell. Give each model alert one icon and one sentence. Use a badge
for Identity, a wallet for Finances and ID, a shop for Company data, a mask
for Secrets and a question bubble for Unknown content. Permissions keeps the
person for Personal data and shares the shop. Older decisions keep their
original icons and labels. Use 15 px in findings and 16 px in model settings.
Functions and Views can require review even when the model
reports no concern.

- For unreadable SQL, show the red alert. Repeat the statement, destination
  and armed mode in the confirmation. Keep account details off the card.
- During evaluation, disable only Approve. Show the evaluating dot, honeycomb,
  bolt and traces. Return findings in place without replacing a selection or
  draft. Request changes returns that read to the person. Wait for acknowledgment
  before focusing the field. Escape closes the field and keeps manual review.
- Once running, replace expiry with elapsed time and the optional Auto-stop
  countdown. Stop replaces Approve. Use the long-running tone after
  `LONG_RUN_MS`. Disable Stop while saving. Show an unconfirmed stop by its control.

### SQL and resolved requests

Preserve SQL exactly for execution and copy. Format only between tokens from
the engine scanner. Fall back to the original if tokens would change. Leave
unreadable SQL plain. Keep hidden character and blank-line markers visible.
Isolate right-to-left text within tokens so it cannot reorder neighboring SQL.
Preserve the original statement in JSON. Keep visible markers in human-readable
exports. Use the existing [renderer](src/render/queue.ts).

Show the outcome first, with its glyph, recorded actor and time. Share the
receipt across Recently resolved and Audit Trail. Distinguish rows affected,
rows returned and truncated results. Keep zero when meaningful. Show failures
in Message. If execution is uncertain, ask the person to check the database
without proposing a retry. Keep the original request folded and its state stable.
In its detail, separate Permissions from the recorded model check. Never
reconstruct flags from SQL or current settings.

Keep Copy, Export, Enlarge, position and paging with the retained rows.
Use `--result-action-size` for the height of all three buttons.
Enlarge moves the same grid so its page and sort survive. Double-click a data
cell in the preview or click once in the enlarged grid to read that row with
the field in view. Keep drag selection and the Open row button available.
Use uppercase mono headings with room for sorting.
Size columns to their names up to the limit
in [grid.ts](src/render/grid.ts), then scroll horizontally. In the narrow row
reader, stack names above values. In Ask, show three rows and every column,
and keep the last one cut when others follow. Keep a real null distinct from the string
NULL. For a confirmed unnamed column use muted italic Column N at the original
position. Preserve ambiguous labels and original fields in copy and export.

## Empty states

When an action needs a connection, keep usable content in place and show
Connect beside the action. Reserve Retry for a read that failed.

Use the existing vignette and one short line in an empty list. Center the
16 px icon with whole-pixel insets. Above Recently resolved, keep Nothing
pending on one line. Center the 14 px clock (`--pending-size`) in its
36 px frame (`--pending-frame`). Fade five honey cells toward the label.
Align the left edge of the main hexagon with the left edge of the decision
card below. Keep `--s2` above and below so the decisions stay in place.
In the right pane, name the next action or what the app is waiting for.
Point to a selectable item when the list has one. Keep the warm corner motif
quieter than the header. Leave the conversation background plain. Inset
New conversation like a list row.

Ask once about usage statistics after the person closes a successful read they
approved in Queue. Keep recent rows visible. Use the empty pane or the space
below the rows. Leave focus alone and yield to an incoming request. Default to
off. Both the prompt and General open What we send. Keep the daily ping and
its command there. Put First tab and Alert sound between Gatekeeper service and Usage
statistics. If the system blocks sound, show the warning there and keep the
saved preference while the switch is disabled.

## Interaction

- Show Back only when another sheet led here. Restore its tab, values,
  scroll position and keyboard focus. Use a right chevron to go deeper
  and an arrow pointing up and right to open a window over the current one.
- Hover changes a tab's text, an icon button's fill or a row's background.
  Leave the selected underline in place. Reserve `--tab-inset` on both sides
  of every tab for its focus ring. Never move or filter an icon on hover.
  Disabled controls remain legible and have no hover, halo or action.
- Use real buttons, labels and native selects. Keep the shared chevron and
  room for its full width. Keyboard focus draws one 2 px honey ring on the
  control or its visible wrapper. Follow the corners of the group on its
  first and last rows. Keep close buttons round. Use the shared ring and
  adjust only its offset and corners. A pointer press hides the ring,
  including when opening or closing a dialog. Typing and moving the caret
  keep it hidden until the keyboard moves focus. Pointer motion alone
  leaves keyboard focus visible. Keep focus visible in forced colors.
  Arrow keys move among modes. Enter or Space chooses. Provide focus
  access to information available on hover.
- Keep focus inside the front modal. Escape or a press and release outside
  dismisses one level through the cancellation path. A selection dragged out
  is not a dismissal. Respect busy states. Escape closes a row reader before
  its result viewer. Restore the opener or the nearest surviving control.
- On the wide Queue, Close and Escape dismiss the item. On narrow windows,
  focus Back to the list on entry. Return to the row or the active tab when
  the row disappears. Do not let a background refresh steal focus.

## Motion

Show the final text, icon, colour and actions in the first frame. Move one detail
per change. Use `--dur-micro` (120 ms) for a switch or check, `--dur-short`
(220 ms) for labels or the returning dashboard, `--dur-long` (420 ms) for an
underline or header relief. Double the last for faint light, twice for the
first background or a history boundary. Use `--ease` for direction, ease-out
for a short response and ease-in-out for light. Prefer opacity and transform.

Keep actions, mode controls, SQL, results, errors, losses, refusals and holds
still. Never wait for an effect. Compare the same identifier before and after
a state change. Initial data, refresh, reordering, scrolling and uncovering
never replay it. Loop only one real wait in view. Until an agent connects, a double
outline expands around Connect an agent for 1.68 seconds, then rests for
2.52 seconds. Keep the button fixed and its outline still on keyboard
focus or with reduced motion. Stop motion behind a window and
while hidden. Put keyframes and their uses inside
`@media (prefers-reduced-motion: no-preference)`. The resting state stands alone.
While Ask prepares a reply, SQL or questions, light the six cells around a steady centre
at even intervals over 1.68 seconds. Keep the moving light distinct from the dim cells.
Keep the words visible and stop the light behind other windows.

Check both ends in WebKit at 1200, 1000 and 440 px, also with reduced motion.
Watch two refreshes, cover and uncover, try pointer and keyboard, then check
`document.getAnimations()` at rest. Test large lists without per-frame layout.

## Connection identity

Keep the tag beside the connection name. Its first letter is uppercase.
A connection takes its color only from its shared tag. Use Graphite without
a tag. Offer the six colors in the tag picker in the connection header.
Take the rail letters from the name and tag together. A lock means Read-only
connection, independent of Read mode. In the rail and two-line destinations,
place it on the upper left corner of the hexagon. Keep the whole tag visible
in the bar above a request, even if the controls need another line. Leave
the approval card unchanged.
