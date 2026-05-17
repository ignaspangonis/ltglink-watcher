# ltglink-watcher

Watches LTG Link train availability for a given route/date and fires a macOS
banner when a journey within the configured time window becomes bookable.
Designed to be run by `launchd` every 20 minutes.

## Configuration

`config.json` (copy from `config.example.json`) is a JSON **array** of watchers.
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

## Setup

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
| `pnpm run load`   | Register the LaunchAgent. First tick fires 20 min after load. |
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
- Notifications: one `osascript` banner per new matching journey (title is
  `oStop→dStop HH:mm — €PriceFrom`). If a tick produces any new matches for a
  watcher, the booking page for that watcher is opened in the default browser
  once.
- Auto-stop: once `today > oDate` (in `Europe/Vilnius`), the watcher is skipped
  without calling the API. The LaunchAgent stays loaded.
- Errors: non-2xx or network failure → log to stderr and exit non-zero. The
  next 20-minute tick is the retry.
