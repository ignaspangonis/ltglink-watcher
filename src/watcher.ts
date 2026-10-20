export const STOPS: Record<string, number> = {
  Vilnius: 17,
  "Šiauliai": 22,
};

const API_URL = "https://bilietas.ltglink.lt/api/v2021/lt-lt/journeys/search";
const SITE_URL = "https://bilietas.ltglink.lt/journeys";
const TZ = "Europe/Vilnius";
const DEFAULT_MIN_TIME = "10:00";
const DEFAULT_MAX_TIME = "23:00";

export type Watcher = {
  oStop: string;
  dStop: string;
  oDate: string;
  minTime?: string;
  maxTime?: string;
};

export type Journey = {
  Id: string;
  Origin: { PlannedDepartureDateTime: string };
  Destination: { PlannedArrivalDateTime: string };
  IsForSale: boolean;
  PriceFrom: number;
  Legs?: Array<{ Service?: { Code?: string } }>;
};

type ApiResponse = { Journeys: Journey[] };
export type State = Record<string, { availableIds: string[] }>;

export type Alert = { title: string; message: string };

export type Notifier = (alerts: Alert[], url: string) => Promise<void>;

export type Deps = {
  fetch: typeof fetch;
  notify: Notifier;
  log: (obj: Record<string, unknown>) => void;
  warn: (obj: Record<string, unknown>) => void;
};

export function watcherKey(w: Watcher): string {
  return `${w.oStop}->${w.dStop}@${w.oDate}`;
}

export function parseWatchers(text: string): Watcher[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`config is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`config must be a JSON array of watcher objects`);
  if (parsed.length === 0) throw new Error(`config has no watchers`);
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  const known = Object.keys(STOPS).join(", ");
  const seen = new Set<string>();
  parsed.forEach((w, i) => {
    if (typeof w !== "object" || w === null) throw new Error(`watcher[${i}] is not an object`);
    const watcher = w as Watcher;
    for (const field of ["oStop", "dStop", "oDate"] as const) {
      if (!watcher[field]) throw new Error(`watcher[${i}].${field} is required`);
    }
    if (!(watcher.oStop in STOPS)) {
      throw new Error(`watcher[${i}]: unknown oStop "${watcher.oStop}" (known: ${known})`);
    }
    if (!(watcher.dStop in STOPS)) {
      throw new Error(`watcher[${i}]: unknown dStop "${watcher.dStop}" (known: ${known})`);
    }
    if (watcher.oStop === watcher.dStop) throw new Error(`watcher[${i}]: oStop and dStop must differ`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(watcher.oDate)) throw new Error(`watcher[${i}]: oDate must be YYYY-MM-DD`);
    if (watcher.minTime && !timeRe.test(watcher.minTime)) throw new Error(`watcher[${i}]: minTime must be HH:mm`);
    if (watcher.maxTime && !timeRe.test(watcher.maxTime)) throw new Error(`watcher[${i}]: maxTime must be HH:mm`);
    const key = watcherKey(watcher);
    if (seen.has(key)) throw new Error(`watcher[${i}]: duplicate watcher (${key})`);
    seen.add(key);
  });
  return parsed as Watcher[];
}

export function todayInVilnius(now: Date = new Date()): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(now);
}

export function parseState(text: string | undefined): State {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as State;
    return {};
  } catch {
    return {};
  }
}

export function buildApiUrl(w: Watcher): string {
  const params = new URLSearchParams({
    departureDate: w.oDate,
    OriginStopId: String(STOPS[w.oStop]),
    DestinationStopId: String(STOPS[w.dStop]),
    Passengers: "BONUS_SCHEME_GROUP.ADULT,1",
    IsOutbound: "true",
    currencyId: "CURRENCY.EUR",
    IsGroupTicket: "false",
    CheckPassengerSoldTogetherRules: "true",
    isPartOfRoundtrip: "false",
  });
  return `${API_URL}?${params.toString()}`;
}

export function buildSiteUrl(w: Watcher): string {
  const params = new URLSearchParams({
    oStop: String(STOPS[w.oStop]),
    dStop: String(STOPS[w.dStop]),
    oDate: w.oDate,
    fareClasses: "BONUS_SCHEME_GROUP.ADULT,1",
  });
  return `${SITE_URL}?${params.toString()}`;
}

function timeOf(iso: string): string {
  return iso.slice(11, 16);
}

export function journeyKey(j: Journey): string {
  const codes = (j.Legs ?? []).map((l) => l.Service?.Code ?? "").join("+");
  return `${j.Origin.PlannedDepartureDateTime}|${codes}`;
}

export function findMatches(journeys: Journey[], w: Watcher): Journey[] {
  const minTime = w.minTime ?? DEFAULT_MIN_TIME;
  const maxTime = w.maxTime ?? DEFAULT_MAX_TIME;
  return journeys.filter((j) => {
    if (!j.IsForSale) return false;
    if (!(j.PriceFrom > 0)) return false;
    const t = timeOf(j.Origin.PlannedDepartureDateTime);
    return t >= minTime && t <= maxTime;
  });
}

function toAlert(w: Watcher, j: Journey): Alert {
  const t = timeOf(j.Origin.PlannedDepartureDateTime);
  return {
    title: `${w.oStop}→${w.dStop} ${t} — €${j.PriceFrom.toFixed(2)}`,
    message: `Seats available on ${w.oDate}. Tap to book.`,
  };
}

export async function runWatcher(
  w: Watcher,
  today: string,
  prevState: State,
  nextState: State,
  deps: Deps,
): Promise<boolean> {
  const key = watcherKey(w);

  if (today > w.oDate) {
    deps.log({ event: "skip_past_date", watcher: key });
    return true;
  }

  const keepPrevious = () => {
    if (prevState[key]) nextState[key] = prevState[key];
  };

  let data: ApiResponse;
  try {
    const res = await deps.fetch(buildApiUrl(w), { headers: { Accept: "application/json" } });
    if (!res.ok) {
      deps.warn({ error: `API ${res.status}`, watcher: key });
      keepPrevious();
      return false;
    }
    data = (await res.json()) as ApiResponse;
  } catch (err) {
    deps.warn({ error: "fetch failed", watcher: key, err: (err as Error).message });
    keepPrevious();
    return false;
  }

  const journeys = data.Journeys ?? [];
  const matches = findMatches(journeys, w);
  const previousIds = new Set(prevState[key]?.availableIds ?? []);
  const newMatches = matches.filter((m) => !previousIds.has(journeyKey(m)));

  if (newMatches.length > 0) {
    try {
      await deps.notify(newMatches.map((m) => toAlert(w, m)), buildSiteUrl(w));
    } catch (err) {
      deps.warn({ error: "notify failed", watcher: key, err: (err as Error).message });
      keepPrevious();
      return false;
    }
  }

  nextState[key] = { availableIds: matches.map(journeyKey) };

  deps.log({
    event: "tick",
    watcher: key,
    returned: journeys.length,
    matched: matches.length,
    new: newMatches.length,
  });
  return true;
}
