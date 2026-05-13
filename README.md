# ltglink-watcher

Watches LTG Link train availability for a given route/date and fires a macOS
banner when a journey within the configured time window becomes bookable.
Designed to be run by `launchd` every 20 minutes.

## Configuration

`config.json` (copy from `config.example.json`):

| Field     | Required | Default | Description |
|-----------|----------|---------|-------------|
| `oStop`   | yes      | —       | Departure stop name. Supported: `"Vilnius"`, `"Šiauliai"`. |
| `dStop`   | yes      | —       | Destination stop name. Same set as `oStop`; must differ from `oStop`. |
| `oDate`   | yes      | —       | Departure date in `YYYY-MM-DD`. Once `today > oDate` (in `Europe/Vilnius`), the watcher exits without calling the API. |
| `minTime` | no       | `10:00` | Earliest departure time of day to alert on, `HH:mm` 24h. Inclusive. |
| `maxTime` | no       | `23:00` | Latest departure time of day to alert on, `HH:mm` 24h. Inclusive. |

Example:

```json
{
  "oStop": "Vilnius",
  "dStop": "Šiauliai",
  "oDate": "2026-05-20",
  "minTime": "10:00",
  "maxTime": "23:00"
}
```

Hardcoded (not configurable): fare class `BONUS_SCHEME_GROUP.ADULT × 1`, currency
`EUR`, outbound one-way, locale `lt-lt`.

## Setup

```sh
brew install terminal-notifier
cd ~/Documents/Projects/Personal/ltglink-watcher
npm install
cp config.example.json config.json
# edit config.json
```

## Run once

```sh
npm start
```

Writes a JSON log line to stdout and updates `state.json`.

## Activate the LaunchAgent

The plist is installed at
`~/Library/LaunchAgents/com.ignas.ltglink-watcher.plist` with a 20-minute
interval.

```sh
launchctl load ~/Library/LaunchAgents/com.ignas.ltglink-watcher.plist
launchctl list | grep ltglink         # confirm it's registered
tail -f ~/Library/Logs/ltglink-watcher.log
```

To stop:

```sh
launchctl unload ~/Library/LaunchAgents/com.ignas.ltglink-watcher.plist
```

## Behavior

- Filter: `IsForSale && PriceFrom > 0 && minTime ≤ departure HH:mm ≤ maxTime`
  (both ends inclusive). Defaults: `minTime=10:00`, `maxTime=23:00`.
- Dedup: `state.json` tracks IDs that matched on the previous tick. A journey
  re-notifies if it sells out and reappears.
- Auto-stop: once `today > oDate` (in `Europe/Vilnius`), the script exits 0
  without calling the API. The LaunchAgent stays loaded.
- Errors: non-2xx or network failure → log to stderr and exit non-zero. The
  next 20-minute tick is the retry.
