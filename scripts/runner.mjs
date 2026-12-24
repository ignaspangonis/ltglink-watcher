// Runs LTG Link searches for a private site and posts the answers back.
//
// The site says which searches to run. This script signs in with the short-lived token that
// GitHub issues to the workflow, so there is no shared key. This repo's logs are public, so
// it prints only counts and statuses: never a URL, route, date or response.

import { appendFileSync } from "node:fs";

const AUDIENCE = "ltglink-watcher";
const LTG_PREFIX = "https://bilietas.ltglink.lt/api/";
const USER_AGENT = "ltglink-watcher/1.0 (personal seat alerts)";
const TIMEOUT_MS = 20_000;

const RETRY_PAUSES_MS = [10_000, 20_000];
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Up to two more tries after a server error or a lost connection. Other answers count as
 * answers: a refusal (403, 429) means no, so it waits for the next run.
 */
async function withRetries(request, sleep, mayRetry = () => true) {
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= RETRY_PAUSES_MS.length;
    try {
      const res = await request();
      if (res.status < 500 || last) return res;
      await sleep(RETRY_PAUSES_MS[attempt]);
      if (!mayRetry()) return res;
    } catch (err) {
      if (last) throw err;
      await sleep(RETRY_PAUSES_MS[attempt]);
      if (!mayRetry()) throw err;
    }
  }
}

export async function oidcToken(env, fetchFn = fetch, sleep = realSleep) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set("audience", AUDIENCE);
  const headers = { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` };
  const res = await withRetries(() => fetchFn(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }), sleep);
  if (!res.ok) throw new Error(`token request returned ${res.status}`);
  return (await res.json()).value;
}

/** Only the fields the site reads, to keep its work small. */
export function trim(text) {
  const data = JSON.parse(text);
  // Not the same as "no trains", so don't send it on as an empty list.
  if (!Array.isArray(data?.Journeys)) throw new TypeError("no journey list");
  return JSON.stringify({
    Journeys: data.Journeys.map((j) => ({
      Id: j.Id,
      Origin: { PlannedDepartureDateTime: j.Origin?.PlannedDepartureDateTime },
      Destination: { PlannedArrivalDateTime: j.Destination?.PlannedArrivalDateTime },
      IsForSale: j.IsForSale,
      PriceFrom: j.PriceFrom,
      Legs: (j.Legs ?? []).map((l) => ({ Service: { Code: l.Service?.Code } })),
    })),
  });
}

async function search(url, fetchFn, clock, sleep) {
  try {
    const request = () =>
      fetchFn(url, {
        headers: { Accept: "application/json", "User-Agent": USER_AGENT },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    const res = await withRetries(request, sleep, () => !isQuiet(clock()));
    const text = await res.text();
    return { url, status: res.status, body: res.ok ? trim(text) : text.slice(0, 200) };
  } catch (err) {
    // The name only: a message could contain the URL.
    return { url, status: 0, body: `no usable answer (${err.name})` };
  }
}

/** One round. Returns the LTG Link statuses, which are safe to print. */
export async function tick(env, fetchFn = fetch, clock = () => new Date(), sleep = realSleep) {
  const site = env.SITE_URL.replace(/\/+$/, "");
  const auth = { Authorization: `Bearer ${await oidcToken(env, fetchFn, sleep)}` };
  const list = await withRetries(
    () => fetchFn(`${site}/api/runner/jobs`, { headers: auth, signal: AbortSignal.timeout(TIMEOUT_MS) }),
    sleep,
  );
  if (!list.ok) throw new Error(`site returned ${list.status} for the job list`);
  const { jobs } = await list.json();

  const results = [];
  for (const { url } of jobs) {
    if (isQuiet(clock())) break;
    if (url.startsWith(LTG_PREFIX)) results.push(await search(url, fetchFn, clock, sleep));
  }
  if (results.length > 0) {
    const post = await fetchFn(`${site}/api/runner/results`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ results }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!post.ok) throw new Error(`site returned ${post.status} for the results`);
  }
  return results.map((r) => r.status);
}

/** Minutes since midnight in Vilnius. */
function vilniusMinutes(now) {
  const [h, m] = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Vilnius",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(now)
    .split(":")
    .map(Number);
  return h * 60 + m;
}

const DAY_STARTS = 8 * 60;
const DAY_ENDS = 23 * 60;

/** No checks at night. */
export function isQuiet(now) {
  const m = vilniusMinutes(now);
  return m < DAY_STARTS || m >= DAY_ENDS;
}

/** How long to wait before the next run. Matches the workflow's two waiting environments. */
export function waitMinutes(now) {
  const untilDay = (DAY_STARTS - vilniusMinutes(now) + 1440) % 1440;
  return isQuiet(now) && untilDay >= 60 ? 60 : 10;
}

export async function main(now = new Date(), sleep = realSleep) {
  const ts = now.toISOString();
  const wait = waitMinutes(now);
  if (process.env.GITHUB_OUTPUT) {
    const nextAt = Math.floor(now.getTime() / 1000) + wait * 60;
    appendFileSync(process.env.GITHUB_OUTPUT, `wait=${wait}\nnext_at=${nextAt}\n`);
  }
  if (isQuiet(now)) {
    console.log(JSON.stringify({ ts, skipped: "night" }));
    return;
  }
  try {
    const statuses = await tick(process.env, fetch, undefined, sleep);
    console.log(JSON.stringify({ ts, searches: statuses.length, statuses }));
  } catch (err) {
    const safe = /^(token request|site) returned/.test(err.message) ? err.message : err.name;
    console.error(JSON.stringify({ ts, error: safe }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
