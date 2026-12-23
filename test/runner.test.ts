import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
// @ts-expect-error plain JS script without types
import { isQuiet, tick, trim, waitMinutes } from "../scripts/runner.mjs";

const env = {
  SITE_URL: "https://site.test/",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://gh.test/token?api-version=2",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req",
};
const LTG = "https://bilietas.ltglink.lt/api/search?x=1";

function fake(jobs: string[], ltg: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchFn = async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith("https://gh.test/")) return Response.json({ value: "jwt" });
    if (url.endsWith("/api/runner/jobs")) return Response.json({ jobs: jobs.map((u) => ({ url: u })) });
    if (url.endsWith("/api/runner/results")) return Response.json({ checked: 1 });
    return ltg();
  };
  const posted = () => JSON.parse(String(calls.find((c) => c.url.endsWith("/results"))?.init?.body)).results;
  return { calls, fetchFn, posted };
}

const noon = () => new Date("2026-12-23T12:00:00Z");

describe("runner", () => {
  test("signs in, runs the searches and posts trimmed answers", async () => {
    const f = fake([LTG], () => Response.json({ Journeys: [{ Id: "1", IsForSale: true, PriceFrom: 9, Extra: "x" }] }));
    assert.deepEqual(await tick(env, f.fetchFn, noon), [200]);
    assert.match(f.calls[0].url, /audience=ltglink-watcher/);
    for (const c of f.calls.filter((c) => c.url.startsWith("https://site.test/api"))) {
      assert.equal(new Headers(c.init?.headers).get("Authorization"), "Bearer jwt");
    }
    const ltgCall = f.calls.find((c) => c.url === LTG)!;
    assert.equal(new Headers(ltgCall.init?.headers).get("Authorization"), null, "the token never goes to LTG Link");
    assert.equal(f.posted()[0].url, LTG);
    assert.doesNotMatch(f.posted()[0].body, /Extra/);
  });

  test("only ever calls LTG Link", async () => {
    const f = fake(["https://evil.test/x"], () => new Response("no"));
    assert.deepEqual(await tick(env, f.fetchFn, noon), []);
    assert.equal(f.calls.some((c) => c.url.includes("evil")), false);
  });

  test("reports refusals and network errors without the URL", async () => {
    const refused = fake([LTG], () => new Response("blocked", { status: 403 }));
    assert.deepEqual(await tick(env, refused.fetchFn, noon), [403]);
    assert.equal(refused.posted()[0].body, "blocked");
    const down = fake([LTG], () => Promise.reject(new TypeError(`failed: ${LTG}`)));
    assert.deepEqual(await tick(env, down.fetchFn, noon), [0]);
    assert.doesNotMatch(down.posted()[0].body, /ltglink/);
  });

  test("no checks from 23:00 to 8:00 in Vilnius, in winter and summer", () => {
    const quiet: Array<[string, boolean]> = [
      ["2026-12-23T20:59:00Z", false], // 22:59
      ["2026-12-23T21:00:00Z", true], // 23:00
      ["2026-12-24T05:59:00Z", true], // 07:59
      ["2026-12-24T06:00:00Z", false], // 08:00
      ["2026-07-01T19:59:00Z", false], // 22:59 in summer
      ["2026-07-01T20:00:00Z", true],
      ["2026-07-01T04:59:00Z", true],
      ["2026-07-01T05:00:00Z", false],
    ];
    for (const [at, expected] of quiet) assert.equal(isQuiet(new Date(at)), expected, at);
  });

  test("stops searching when the night starts in the middle of a run", async () => {
    const f = fake([LTG, `${LTG}&y=2`], () => Response.json({ Journeys: [] }));
    const times = ["2026-12-23T20:59:59Z", "2026-12-23T21:00:00Z"];
    assert.deepEqual(await tick(env, f.fetchFn, () => new Date(times.shift()!)), [200]);
    assert.equal(f.posted().length, 1, "what was already found is still sent");
  });

  test("waits 10 minutes by day, and in longer steps at night without passing 8:00", () => {
    assert.equal(waitMinutes(new Date("2026-12-23T12:00:00Z")), 10);
    assert.equal(waitMinutes(new Date("2026-12-23T21:05:00Z")), 60);
    assert.equal(waitMinutes(new Date("2026-12-23T22:30:00Z")), 60); // 00:30
    assert.equal(waitMinutes(new Date("2026-12-24T05:00:00Z")), 60); // 07:00
    assert.equal(waitMinutes(new Date("2026-12-24T05:01:00Z")), 10);
  });

  test("the public log never shows the site or the search", () => {
    const script = new URL("../scripts/runner.mjs", import.meta.url).href;
    const program = `import { main } from "${script}"; await main(new Date("2026-12-23T12:00:00Z"));`;
    const out = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
      env: { PATH: process.env.PATH, ...env, SITE_URL: "https://private-site.invalid", ACTIONS_ID_TOKEN_REQUEST_URL: "http://127.0.0.1:1/t" },
      encoding: "utf8",
    });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /"error"/);
    assert.doesNotMatch(out.stdout + out.stderr, /private-site|127\.0\.0\.1/);
  });

  test("an answer without a journey list is reported as a failure, not as no trains", async () => {
    for (const body of ["{}", "null", '{"Journeys":null}', "<html>"]) {
      const f = fake([LTG], () => new Response(body));
      assert.deepEqual(await tick(env, f.fetchFn, noon), [0]);
      assert.match(f.posted()[0].body, /no usable answer/);
    }
    assert.equal(trim('{"Journeys":[]}'), '{"Journeys":[]}');
  });

  test("does not follow redirects away from LTG Link", async () => {
    const f = fake([LTG], () => Response.json({ Journeys: [] }));
    await tick(env, f.fetchFn, noon);
    assert.equal(f.calls.find((c) => c.url === LTG)?.init?.redirect, "error");
  });
});
