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

type Config = {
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

function journeyKey(j: Journey): string {
  const codes = (j.Legs ?? []).map((l) => l.Service?.Code ?? "").join("+");
  return `${j.Origin.PlannedDepartureDateTime}|${codes}`;
}

type ApiResponse = { Journeys: Journey[] };
type State = { availableIds: string[] };

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");
const CONFIG_PATH = resolve(PROJECT_ROOT, "config.json");
const STATE_PATH = resolve(PROJECT_ROOT, "state.json");

function log(obj: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...obj }));
}

function fail(msg: string, extra: Record<string, unknown> = {}): never {
  console.error(JSON.stringify({ ts: new Date().toISOString(), error: msg, ...extra }));
  process.exit(1);
}

function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) fail(`config.json not found at ${CONFIG_PATH}`);
  const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Config;
  for (const field of ["oStop", "dStop", "oDate"] as const) {
    if (!cfg[field]) fail(`config.${field} is required`);
  }
  if (!(cfg.oStop in STOPS)) fail(`unknown oStop "${cfg.oStop}"`, { known: Object.keys(STOPS) });
  if (!(cfg.dStop in STOPS)) fail(`unknown dStop "${cfg.dStop}"`, { known: Object.keys(STOPS) });
  if (cfg.oStop === cfg.dStop) fail(`oStop and dStop must differ`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cfg.oDate)) fail(`oDate must be YYYY-MM-DD`);
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (cfg.minTime && !timeRe.test(cfg.minTime)) fail(`minTime must be HH:mm`);
  if (cfg.maxTime && !timeRe.test(cfg.maxTime)) fail(`maxTime must be HH:mm`);
  return cfg;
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
  if (!existsSync(STATE_PATH)) return { availableIds: [] };
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
    return { availableIds: parsed.availableIds ?? [] };
  } catch {
    return { availableIds: [] };
  }
}

function saveState(state: State): void {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
}

function buildApiUrl(cfg: Config, oStopId: number, dStopId: number): string {
  const params = new URLSearchParams({
    departureDate: cfg.oDate,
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

function buildSiteUrl(cfg: Config, oStopId: number, dStopId: number): string {
  const params = new URLSearchParams({
    oStop: String(oStopId),
    dStop: String(dStopId),
    oDate: cfg.oDate,
    fareClasses: "BONUS_SCHEME_GROUP.ADULT,1",
  });
  return `${SITE_URL}?${params.toString()}`;
}

function timeOf(iso: string): string {
  return iso.slice(11, 16);
}

function notify(title: string, subtitle: string, url: string): void {
  const result = spawnSync(
    "terminal-notifier",
    [
      "-title", title,
      "-subtitle", subtitle,
      "-message", "Click to open LTG Link",
      "-open", url,
      "-sound", "default",
      "-group", "ltglink-watcher",
    ],
    { stdio: "ignore" },
  );
  if (result.error || result.status !== 0) {
    console.error(JSON.stringify({
      ts: new Date().toISOString(),
      warn: "terminal-notifier failed",
      status: result.status,
      err: result.error?.message,
    }));
  }
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const today = todayInVilnius();

  if (today > cfg.oDate) {
    log({ event: "skip_past_date", oDate: cfg.oDate, today });
    return;
  }

  const minTime = cfg.minTime ?? "10:00";
  const maxTime = cfg.maxTime ?? "23:00";
  const oStopId = STOPS[cfg.oStop];
  const dStopId = STOPS[cfg.dStop];

  const apiUrl = buildApiUrl(cfg, oStopId, dStopId);
  let data: ApiResponse;
  try {
    const res = await fetch(apiUrl, { headers: { Accept: "application/json" } });
    if (!res.ok) fail(`API ${res.status}`, { url: apiUrl });
    data = (await res.json()) as ApiResponse;
  } catch (err) {
    fail(`fetch failed`, { url: apiUrl, err: (err as Error).message });
  }

  const journeys = data.Journeys ?? [];
  const matches = journeys.filter((j) => {
    if (!j.IsForSale) return false;
    if (!(j.PriceFrom > 0)) return false;
    const t = timeOf(j.Origin.PlannedDepartureDateTime);
    return t >= minTime && t <= maxTime;
  });

  const state = loadState();
  const previousIds = new Set(state.availableIds);
  const currentIds = matches.map(journeyKey);
  const newMatches = matches.filter((m) => !previousIds.has(journeyKey(m)));

  const siteUrl = buildSiteUrl(cfg, oStopId, dStopId);
  for (const m of newMatches) {
    const t = timeOf(m.Origin.PlannedDepartureDateTime);
    const title = `${STOP_NAME_BY_ID[oStopId]}→${STOP_NAME_BY_ID[dStopId]} ${t} — €${m.PriceFrom.toFixed(2)}`;
    notify(title, `oDate ${cfg.oDate}`, siteUrl);
  }

  saveState({ availableIds: currentIds });

  log({
    event: "tick",
    returned: journeys.length,
    matched: matches.length,
    new: newMatches.length,
    oDate: cfg.oDate,
  });
}

main().catch((err) => fail(`uncaught`, { err: (err as Error).message }));
