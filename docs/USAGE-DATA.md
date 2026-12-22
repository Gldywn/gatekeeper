# Usage data

Gatekeeper counts active installations with a daily ping. Sharing usage statistics
is a separate choice. It starts off. Both requests come from the native host in
Developer ID builds only. Development, ad hoc and proof builds send neither.
The same applies to [local installs](RELEASING.md#run-the-latest-main-before-a-release)
and [local disk images](RELEASING.md#build-a-disk-image-for-this-mac-only).

## Daily ping

At launch and every ten minutes while running, Gatekeeper checks the UTC date.
If it has no successful ping for today, it makes this request, using the installed
app version in place of `0.1.0`.

```http
POST /v1/ping HTTP/1.1
Host: usage.trygatekeeper.dev
Content-Type: application/json
User-Agent: Gatekeeper
Accept-Language: *

{"kind":"install","version":"0.1.0"}
```

The first successful ping is `install`. The first in each later calendar month is
`month`. Every other day of use is `day`. For example, an installation first used
on January 30, January 31 and February 2 sends `install`, `day` and `month`.

Only the last successful UTC date is saved in `daily-ping` in the app data folder.
It stays on the device. If the clock moves back, a future date resets to today.
The running app stops trying for the day after a 204 or a 4xx response, even
if it cannot save the date. A 4xx does not count as a success. Network failures
and server errors retry at the next check. There is no queue or catch-up. Deleting the file makes
the next ping count as an install. GitHub counts release downloads separately.

## Stop the daily ping

Quit Gatekeeper. Run this in Terminal, then reopen the app.

```sh
defaults write dev.trygatekeeper.desktop DailyPing -bool false
```

To restore the default, quit the app and run
`defaults delete dev.trygatekeeper.desktop DailyPing`. This setting has no effect
on optional statistics. Blocking `usage.trygatekeeper.dev` stops both requests
without blocking updates or database connections.

## Optional usage statistics

After you close a successful result you approved, Gatekeeper asks once when
the queue is empty. Choose **Turn on** to share statistics. You can change
your choice in **Settings > General > Usage statistics** at any time.
**What we send** describes both kinds of requests.

Each event is a separate HTTPS POST to `https://usage.trygatekeeper.dev/v1/events`.
For example, four requests on the third day after installation give this body.

```json
{"name":"day","props":{"requests":"1-9","age":"week-1"}}
```

All values are strings. The app builds these properties from fixed choices.
The endpoint checks the same choices and rejects extra fields.

| Event | When | Properties and possible values |
| --- | --- | --- |
| `day` | Once per day of use | `requests` = `0`, `1-9`, `10-49`, `50+` · `age` = `week-1`, `weeks-2-4`, `months-2-3`, `later` |
| `review` | Once per day with requests | `auto` = `off`, `none`, `some`, `most` · `denied` = `none`, `some`, `most` |
| `setup_step` | Once per step | `step` = `connection`, `agent`, `first_request`, `first_decision` |
| `agent` | Once per client type | `client` = `claude-code`, `codex-cli`, `opencode`, `other` |
| `model` | Monthly | `choice` = `jev-1.13.0`, `gemini-decision-2`, `none` · `auto_mode` = `on`, `off` |
| `platform` | Monthly | `app` = major.minor (for example `0.1`) · `macos` = `13`, `14`, `15`, `26`, `other` |
| `failure` | At most once per step per day | `step` = `service_start`, `update_download`, `update_verify`, `update_install`, `model_download`, `model_check`, `connection_test` |

The age bands start at 0, 7, 28 and 90 days since installation. For automatic
approvals and human declines, `none` means zero, `some` means fewer than half
and `most` means at least half of all requests. `off` means Auto mode was off.

Gatekeeper counts requests by the UTC day they arrived. It reads totals from
the local audit trail on the next day you use the service, once that day of
requests is complete. If you opt in midway through a day, the totals include
earlier requests that day. Setup and agent events can include steps already
completed. The local file `usage.json` holds your choice and progress to avoid
repeats. If the file cannot be read or parsed, sharing stays off and the app
does not ask again.

The first collection waits one minute after startup to separate it from the
launch ping. Each event gets its own random delay of zero to 60 minutes.
Only the running app holds these events. Quitting discards unsent events.
Turning sharing off also discards the pending day and cancels unsent events,
even if the preference cannot be saved. If saving fails, check the setting
again after restarting. Failed events are not retried.

## What stays private

Neither request includes SQL, results, schema, connection details, credentials,
file paths, free text, error messages or codes, exact counts, dates or times.
There is no user, device, session or installation ID to join events.
Spreading sends reduces timing correlations. The host still sees the IP
address and arrival time of each request.
The ping includes no macOS version. Neither request includes a language preference.
The app uses an ephemeral HTTPS session without cookies, cache or stored credentials.
It rejects redirects.

## Hosting and retention

Vercel hosts [the endpoint](../usage/) at `https://usage.trygatekeeper.dev`.
The functions run in [Paris, France (`cdg1`)](https://vercel.com/docs/regions).
This region applies to function execution. Vercel sees the source IP and request
time as the host. The planned Vercel Pro configuration has a
[one-day runtime log window](https://vercel.com/docs/logs/runtime).
The handlers write no request logs. The analytics SDK can log delivery errors.

The functions accept only JSON POST bodies up to 512 bytes. Each number in
`version` and `app` has at most four digits. A 400 response
means rejection. A 204 means the endpoint accepted the request. Delivery to
Vercel Web Analytics is best effort. The server calls `track()` with a fixed
User-Agent and empty IP and cookie headers. The SDK adds the request URL and
server time. The [Web Analytics reporting window](https://vercel.com/docs/analytics/limits-and-pricing)
is 12 months on Pro. A reporting window does not guarantee deletion at its end.

Keep the production routes public. If Deployment Protection covers the deployment
URL, configure [Protection Bypass for Automation](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation)
for the server's analytics call (`VERCEL_AUTOMATION_BYPASS_SECRET`), or set
`VERCEL_WEB_ANALYTICS_ENDPOINT` to the public
`https://usage.trygatekeeper.dev/_vercel/insights/event`. Never ship a secret in the app.

## Verify ingestion

Rate limit `/v1/*` and the underlying `/api/*` routes in Vercel Firewall.
On the first preview deployment, verify that custom events sent directly to
`/_vercel/insights/event` are rejected and that validated events still reach
Web Analytics. Check the dashboard as well as the HTTP responses.

If direct events appear, restrict ingestion to the server's analytics calls
and repeat both checks. If the deployment cannot enforce that restriction,
tell dashboard readers that counts may include unvalidated events. Do not
rely on those totals as verified app usage.

## Contact

Questions about usage data? Email [hello@trygatekeeper.dev](mailto:hello@trygatekeeper.dev).
