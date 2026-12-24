# ltglink-watcher

Watches LTG Link train availability for a given route/date and alerts you
when a journey within the configured time window becomes bookable.

Two ways to run it:

- **GitHub Actions** (recommended): checks every minute in the cloud and
  sends a phone push via [ntfy](https://ntfy.sh). Works while your Mac is off.
- **launchd** on macOS: checks every minute while the Mac is awake, shows a
  macOS banner, and opens the booking page.

## Run on GitHub Actions

1. Install the ntfy app ([iOS](https://apps.apple.com/app/ntfy/id1625396347),
   [Android](https://play.google.com/store/apps/details?id=io.heckel.ntfy)) and
   subscribe to a random topic, e.g. `ltg-$(openssl rand -hex 8)`. Anyone who
   knows the topic can read your alerts, so keep it secret.
2. Save the topic as a repo secret:
   `gh secret set NTFY_TOPIC --body <topic>`
3. Save the watchers as a repo variable (same format as `config.json`):
   `gh variable set WATCHERS_JSON < config.json`
4. Run it once by hand to check: `gh workflow run watch.yml`, then
   `gh run watch`.

GitHub often runs schedules hours late, so the workflow does not rely on them.
Each run of `.github/workflows/watch.yml` loops for 5.5 hours and checks every
minute (`scripts/watch-loop.sh`). Then it starts the next run itself. The
schedule at minutes 7 and 37 is only a backup that restarts the chain if it
breaks. Runs never overlap. Seen journeys are kept in `state.json` through the
Actions cache, so you get one alert per journey.

To stop: `gh variable delete WATCHERS_JSON`, then cancel the running loop with
`gh run cancel <id>`. Runs are skipped while the variable is missing. A
cancelled run does not start a new one.

Notes:

- Logs in a public repo are public. They show the route and date of each
  watcher.
- A failed check (API down, ntfy down) is retried a minute later. A failed
  alert is sent again on the next check. A run fails, and GitHub emails you,
  only if every check in it failed.
- GitHub turns off scheduled workflows after 60 days with no commits.

## Runner for a private site

`.github/workflows/runner.yml` is separate from the watcher above. It asks a
private site which LTG Link searches to run, runs them about every 10 minutes, and posts
the answers back (`scripts/runner.mjs`). It signs in with GitHub's OIDC token,
so there is no shared key. It needs one repo secret, `SITE_URL`, and does
nothing without it. Its logs show only counts and HTTP statuses.

Each run checks once and starts the next one about 10 minutes later. There are
no checks from 23:00 to 8:00 in Vilnius. Server errors and lost connections get
up to two more tries. A refusal (403) waits for the next run. The wait uses two environments with a
wait timer, `wait-10-minutes` (10) and `wait-1-hour` (60, at night), so no
machine sits idle. Without the timers it still works, but the machine waits.

To stop it: `gh secret delete SITE_URL`, then `gh run cancel <id>`.

## Configuration

Config comes from the `WATCHERS_JSON` env var if set, otherwise from
`config.json` (copy from `config.example.json`). It is a JSON **array** of watchers.
Each tick calls the API once per watcher. State is keyed per watcher, so they
don't interfere. Each watcher object has these fields:

| Field     | Required | Default | Description |
|-----------|----------|---------|-------------|
| `oStop`   | yes      | —       | Departure stop name. Supported: `"Vilnius"`, `"Šiauliai"`. |
| `dStop`   | yes      | —       | Destination stop name. Same set as `oStop`; must differ from `oStop`. |
| `oDate`   | yes      | —       | Departure date in `YYYY-MM-DD`. Once `today > oDate` (in `Europe/Vilnius`), this watcher is skipped on every subsequent tick. |
| `minTime` | no       | `10:00` | Earliest departure time of day to alert on, `HH:mm` 24h. Inclusive. |
| `maxTime` | no       | `23:00` | Latest departure time of day to alert on, `HH:mm` 24h. Inclusive. |

Example with two watchers:

```json
[
  {
    "oStop": "Vilnius",
    "dStop": "Šiauliai",
    "oDate": "2026-05-20",
    "minTime": "10:00",
    "maxTime": "23:00"
  },
  {
    "oStop": "Šiauliai",
    "dStop": "Vilnius",
    "oDate": "2026-05-22"
  }
]
```

Watchers are identified by `oStop->dStop@oDate`. Two watchers with the same key
are rejected. Removing a watcher from the config drops its `state.json` entry on
the next tick.

Per-watcher failure isolation: if one watcher's API call fails, the others still
run. The script's exit code is non-zero if any watcher failed.

Hardcoded (not configurable): fare class `BONUS_SCHEME_GROUP.ADULT × 1`, currency
`EUR`, outbound one-way, locale `lt-lt`.

## Run locally (launchd)

```sh
cd ~/Documents/Projects/Personal/ltglink-watcher
pnpm install
cp config.example.json config.json
# edit config.json
```

No external notification tool is required — banners are dispatched via
`osascript` (built into macOS) and the booking page is opened via `open`.

## Commands

All ops are pnpm scripts (run from the project directory):

| Command           | Action |
|-------------------|--------|
| `pnpm start`      | Run one tick in the foreground (writes a JSON log line, updates `state.json`). |
| `pnpm test`       | Run unit tests. |
| `pnpm typecheck`  | Type-check `src/` and `test/`. |
| `pnpm run load`   | Register the LaunchAgent. |
| `pnpm run stop`   | Unregister the LaunchAgent. Stops future ticks. |
| `pnpm run kick`   | Fire one tick immediately (only works if the agent is loaded). |
| `pnpm run log`    | `tail -F` the log file. |
| `pnpm run status` | Show launchctl status, or `not loaded`. |

Use `pnpm run log` (which uses `tail -F`, capital `F`) rather than `tail -f` —
`-F` waits for the file to appear if missing and reattaches on rotation.
`-f` errors out with "No such file or directory" when the log doesn't exist
yet (the case immediately after `load` and before the first tick).

## Behavior

- Filter: `IsForSale && PriceFrom > 0 && minTime ≤ departure HH:mm ≤ maxTime`
  (both ends inclusive). Defaults: `minTime=10:00`, `maxTime=23:00`.
- Dedup: `state.json` tracks IDs that matched on the previous tick. A journey
  re-notifies if it sells out and reappears.
- Notifications: one alert per new matching journey (title is
  `oStop→dStop HH:mm — €PriceFrom`).
  - `NTFY_TOPIC` set: an ntfy push to `NTFY_SERVER` (default
    `https://ntfy.sh`). Tapping it opens the booking page.
  - `NTFY_TOPIC` not set: an `osascript` banner, then the booking page opens in
    the default browser once per watcher.
- Failed alerts: if ntfy fails, the watcher keeps its previous state, so the
  alert is sent again on the next tick.
- Auto-stop: once `today > oDate` (in `Europe/Vilnius`), the watcher is skipped
  without calling the API. The LaunchAgent stays loaded.
- Errors: non-2xx or network failure → log to stderr and exit non-zero. The
  next tick is the retry.
