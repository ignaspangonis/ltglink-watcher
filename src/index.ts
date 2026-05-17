import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const STOPS: Record<string, number> = {
  Vilnius: 17,
  "Šiauliai": 22,
};

const STOP_NAME_BY_ID: Record<number, string> = Object.fromEntries(
  Object.entries(STOPS).map(([name, id]) => [id, name]),
);

const API_URL = "https://bilietas.ltglink.lt/api/v2021/lt-lt/journeys/search";
const SITE_URL = "https://bilietas.ltglink.lt/journeys";
const TZ = "Europe/Vilnius";
const DEFAULT_MIN_TIME = "10:00";
const DEFAULT_MAX_TIME = "23:00";

type Watcher = {
  oStop: string;
  dStop: string;
  oDate: string;
  minTime?: string;
  maxTime?: string;
};

type Journey = {
  Id: string;
  Origin: { PlannedDepartureDateTime: string };
  Destination: { PlannedArrivalDateTime: string };
  IsForSale: boolean;
  PriceFrom: number;
  Legs?: Array<{ Service?: { Code?: string } }>;
};

type ApiResponse = { Journeys: Journey[] };
type State = Record<string, { availableIds: string[] }>;

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");
const CONFIG_PATH = resolve(PROJECT_ROOT, "config.json");
const STATE_PATH = resolve(PROJECT_ROOT, "state.json");

function log(obj: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...obj }));
}

function warn(obj: Record<string, unknown>): void {
  console.error(JSON.stringify({ ts: new Date().toISOString(), ...obj }));
}

function fail(msg: string, extra: Record<string, unknown> = {}): never {
  console.error(JSON.stringify({ ts: new Date().toISOString(), error: msg, ...extra }));
  process.exit(1);
}

function watcherKey(w: Watcher): string {
  return `${w.oStop}->${w.dStop}@${w.oDate}`;
}

function loadConfig(): Watcher[] {
  if (!existsSync(CONFIG_PATH)) fail(`config.json not found at ${CONFIG_PATH}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch (err) {
    fail(`config.json is not valid JSON`, { err: (err as Error).message });
  }
  if (!Array.isArray(parsed)) {
    fail(`config.json must be a JSON array of watcher objects`);
  }
  if (parsed.length === 0) fail(`config.json has no watchers`);
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  const seen = new Set<string>();
  parsed.forEach((w, i) => {
    if (typeof w !== "object" || w === null) fail(`watcher[${i}] is not an object`);
    const watcher = w as Watcher;
    for (const field of ["oStop", "dStop", "oDate"] as const) {
      if (!watcher[field]) fail(`watcher[${i}].${field} is required`);
    }
    if (!(watcher.oStop in STOPS)) {
      fail(`watcher[${i}]: unknown oStop "${watcher.oStop}"`, { known: Object.keys(STOPS) });
    }
    if (!(watcher.dStop in STOPS)) {
      fail(`watcher[${i}]: unknown dStop "${watcher.dStop}"`, { known: Object.keys(STOPS) });
    }
    if (watcher.oStop === watcher.dStop) fail(`watcher[${i}]: oStop and dStop must differ`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(watcher.oDate)) fail(`watcher[${i}]: oDate must be YYYY-MM-DD`);
    if (watcher.minTime && !timeRe.test(watcher.minTime)) fail(`watcher[${i}]: minTime must be HH:mm`);
    if (watcher.maxTime && !timeRe.test(watcher.maxTime)) fail(`watcher[${i}]: maxTime must be HH:mm`);
    const key = watcherKey(watcher);
    if (seen.has(key)) fail(`watcher[${i}]: duplicate watcher (${key})`);
    seen.add(key);
  });
  return parsed as Watcher[];
}

function todayInVilnius(): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(new Date());
}

function loadState(): State {
  if (!existsSync(STATE_PATH)) return {};
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as State;
    return {};
  } catch {
    return {};
  }
}

function saveState(state: State): void {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
}

function buildApiUrl(w: Watcher, oStopId: number, dStopId: number): string {
  const params = new URLSearchParams({
    departureDate: w.oDate,
    OriginStopId: String(oStopId),
    DestinationStopId: String(dStopId),
    Passengers: "BONUS_SCHEME_GROUP.ADULT,1",
    IsOutbound: "true",
    currencyId: "CURRENCY.EUR",
    IsGroupTicket: "false",
    CheckPassengerSoldTogetherRules: "true",
    isPartOfRoundtrip: "false",
  });
  return `${API_URL}?${params.toString()}`;
}

function buildSiteUrl(w: Watcher, oStopId: number, dStopId: number): string {
  const params = new URLSearchParams({
    oStop: String(oStopId),
    dStop: String(dStopId),
    oDate: w.oDate,
    fareClasses: "BONUS_SCHEME_GROUP.ADULT,1",
  });
  return `${SITE_URL}?${params.toString()}`;
}

function timeOf(iso: string): string {
  return iso.slice(11, 16);
}

function journeyKey(j: Journey): string {
  const codes = (j.Legs ?? []).map((l) => l.Service?.Code ?? "").join("+");
  return `${j.Origin.PlannedDepartureDateTime}|${codes}`;
}

function escapeAppleScriptString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function notify(title: string, subtitle: string, message: string): void {
  const script =
    `display notification "${escapeAppleScriptString(message)}"` +
    ` with title "${escapeAppleScriptString(title)}"` +
    ` subtitle "${escapeAppleScriptString(subtitle)}"` +
    ` sound name "default"`;
  const result = spawnSync("osascript", ["-e", script], { stdio: "ignore" });
  if (result.error || result.status !== 0) {
    warn({ warn: "osascript failed", status: result.status, err: result.error?.message });
  }
}

function openUrl(url: string): void {
  const result = spawnSync("open", [url], { stdio: "ignore" });
  if (result.error || result.status !== 0) {
    warn({ warn: "open url failed", url, status: result.status, err: result.error?.message });
  }
}

async function runWatcher(
  w: Watcher,
  today: string,
  prevState: State,
  nextState: State,
): Promise<boolean> {
  const key = watcherKey(w);

  if (today > w.oDate) {
    log({ event: "skip_past_date", watcher: key });
    return true;
  }

  const minTime = w.minTime ?? DEFAULT_MIN_TIME;
  const maxTime = w.maxTime ?? DEFAULT_MAX_TIME;
  const oStopId = STOPS[w.oStop];
  const dStopId = STOPS[w.dStop];
  const apiUrl = buildApiUrl(w, oStopId, dStopId);

  let data: ApiResponse;
  try {
    const res = await fetch(apiUrl, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      warn({ error: `API ${res.status}`, watcher: key });
      if (prevState[key]) nextState[key] = prevState[key];
      return false;
    }
    data = (await res.json()) as ApiResponse;
  } catch (err) {
    warn({ error: "fetch failed", watcher: key, err: (err as Error).message });
    if (prevState[key]) nextState[key] = prevState[key];
    return false;
  }

  const journeys = data.Journeys ?? [];
  const matches = journeys.filter((j) => {
    if (!j.IsForSale) return false;
    if (!(j.PriceFrom > 0)) return false;
    const t = timeOf(j.Origin.PlannedDepartureDateTime);
    return t >= minTime && t <= maxTime;
  });

  const previousIds = new Set(prevState[key]?.availableIds ?? []);
  const currentIds = matches.map(journeyKey);
  const newMatches = matches.filter((m) => !previousIds.has(journeyKey(m)));

  const siteUrl = buildSiteUrl(w, oStopId, dStopId);
  for (const m of newMatches) {
    const t = timeOf(m.Origin.PlannedDepartureDateTime);
    const title = `${STOP_NAME_BY_ID[oStopId]}→${STOP_NAME_BY_ID[dStopId]} ${t} — €${m.PriceFrom.toFixed(2)}`;
    notify(title, `oDate ${w.oDate}`, "Opening LTG Link…");
  }
  if (newMatches.length > 0) openUrl(siteUrl);

  nextState[key] = { availableIds: currentIds };

  log({
    event: "tick",
    watcher: key,
    returned: journeys.length,
    matched: matches.length,
    new: newMatches.length,
  });
  return true;
}

async function main(): Promise<void> {
  const watchers = loadConfig();
  const today = todayInVilnius();
  const prevState = loadState();
  const nextState: State = {};

  let allOk = true;
  for (const w of watchers) {
    const ok = await runWatcher(w, today, prevState, nextState);
    if (!ok) allOk = false;
  }

  saveState(nextState);

  if (!allOk) process.exit(1);
}

main().catch((err) => fail(`uncaught`, { err: (err as Error).message }));
