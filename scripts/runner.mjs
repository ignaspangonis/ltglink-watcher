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

/** With many searches failing, stop retrying, so the results are posted before the job's time limit. */
const RETRY_FOR_MS = 5 * 60_000;

/**
 * Up to two more tries after a server error or a lost connection. Other answers count as
 * answers: a refusal (403, 429) means no, so it waits for the next run. `request` returns
 * the status and the whole body, so a connection lost half-way through is retried too.
 */
async function withRetries(request, sleep, mayRetry = () => true) {
  for (let attempt = 0; ; attempt++) {
    let answer, error;
    try {
      answer = await request();
    } catch (err) {
      error = err;
    }
    let retry = (error || answer.status >= 500) && attempt < RETRY_PAUSES_MS.length && mayRetry();
    if (retry) {
      await sleep(RETRY_PAUSES_MS[attempt]);
      retry = mayRetry(); // the night may have started
    }
    if (retry) continue;
    if (error) throw error;
    return answer;
  }
}

async function read(res) {
  // A refusal stays a refusal even if its text breaks off.
  const text = res.ok ? await res.text() : await res.text().catch(() => "");
  return { status: res.status, ok: res.ok, text };
}

export async function oidcToken(env, fetchFn = fetch, sleep = realSleep) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set("audience", AUDIENCE);
  const headers = { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` };
  const get = async () => read(await fetchFn(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }));
  const res = await withRetries(get, sleep);
  if (!res.ok) throw new Error(`token request returned ${res.status}`);
  return JSON.parse(res.text).value;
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

async function search(url, fetchFn, clock, sleep, retryUntil) {
  let startedAt; // of the last try, so the site can tell which answer is newer
  try {
    const request = async () => {
      startedAt = clock().toISOString();
      const res = await fetchFn(url, {
        headers: { Accept: "application/json", "User-Agent": USER_AGENT },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return read(res);
    };
    const res = await withRetries(request, sleep, () => !isQuiet(clock()) && clock().getTime() < retryUntil);
    return { url, startedAt, status: res.status, body: res.ok ? trim(res.text) : res.text.slice(0, 200) };
  } catch (err) {
    // The name only: a message could contain the URL.
    return { url, startedAt, status: 0, body: `no usable answer (${err.name})` };
  }
}

/** One round. Returns the LTG Link statuses, which are safe to print. */
export async function tick(env, fetchFn = fetch, clock = () => new Date(), sleep = realSleep) {
  const site = env.SITE_URL.replace(/\/+$/, "");
  const auth = { Authorization: `Bearer ${await oidcToken(env, fetchFn, sleep)}` };
  const getJobs = async () =>
    read(await fetchFn(`${site}/api/runner/jobs`, { headers: auth, signal: AbortSignal.timeout(TIMEOUT_MS) }));
  const list = await withRetries(getJobs, sleep);
  if (!list.ok) throw new Error(`site returned ${list.status} for the job list`);
  const { jobs } = JSON.parse(list.text);

  const results = [];
  const retryUntil = clock().getTime() + RETRY_FOR_MS;
  for (const { url } of jobs) {
    if (isQuiet(clock())) break;
    if (url.startsWith(LTG_PREFIX)) results.push(await search(url, fetchFn, clock, sleep, retryUntil));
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
