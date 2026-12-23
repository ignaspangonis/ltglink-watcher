// Runs LTG Link searches for a private site and posts the answers back.
//
// The site says which searches to run. This script signs in with the short-lived token that
// GitHub issues to the workflow, so there is no shared key. This repo's logs are public, so
// it prints only counts and statuses: never a URL, route, date or response.

const AUDIENCE = "ltglink-watcher";
const LTG_PREFIX = "https://bilietas.ltglink.lt/api/";
const USER_AGENT = "ltglink-watcher/1.0 (personal seat alerts)";
const TIMEOUT_MS = 20_000;

export async function oidcToken(env, fetchFn = fetch) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set("audience", AUDIENCE);
  const res = await fetchFn(url, {
    headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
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

async function search(url, fetchFn) {
  try {
    const res = await fetchFn(url, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    return { url, status: res.status, body: res.ok ? trim(text) : text.slice(0, 200) };
  } catch (err) {
    // The name only: a message could contain the URL.
    return { url, status: 0, body: `no usable answer (${err.name})` };
  }
}

/** One round. Returns the LTG Link statuses, which are safe to print. */
export async function tick(env, fetchFn = fetch) {
  const site = env.SITE_URL.replace(/\/+$/, "");
  const auth = { Authorization: `Bearer ${await oidcToken(env, fetchFn)}` };
  const list = await fetchFn(`${site}/api/runner/jobs`, { headers: auth, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!list.ok) throw new Error(`site returned ${list.status} for the job list`);
  const { jobs } = await list.json();

  const results = [];
  for (const { url } of jobs) {
    if (url.startsWith(LTG_PREFIX)) results.push(await search(url, fetchFn));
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

async function main() {
  const loopMs = Number(process.env.LOOP_SECONDS || 19800) * 1000;
  const tickMs = Number(process.env.TICK_SECONDS || 60) * 1000;
  const end = Date.now() + loopMs;
  let ok = 0;
  let failed = 0;
  for (;;) {
    const started = Date.now();
    try {
      const statuses = await tick(process.env);
      ok++;
      console.log(JSON.stringify({ ts: new Date().toISOString(), searches: statuses.length, statuses }));
    } catch (err) {
      failed++;
      const safe = /^(token request|site) returned/.test(err.message) ? err.message : err.name;
      console.error(JSON.stringify({ ts: new Date().toISOString(), error: safe }));
    }
    if (started + tickMs >= end) break;
    await new Promise((r) => setTimeout(r, Math.max(0, started + tickMs - Date.now())));
  }
  console.log(JSON.stringify({ event: "loop_done", ok, failed }));
  if (ok === 0) process.exit(1);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
