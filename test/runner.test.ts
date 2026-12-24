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

const noSleep = async () => {};
const noon = () => new Date("2026-12-23T12:00:00Z");

describe("runner", () => {
  test("signs in, runs the searches and posts trimmed answers", async () => {
    const f = fake([LTG], () => Response.json({ Journeys: [{ Id: "1", IsForSale: true, PriceFrom: 9, Extra: "x" }] }));
    assert.deepEqual(await tick(env, f.fetchFn, noon, noSleep), [200]);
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
    assert.deepEqual(await tick(env, f.fetchFn, noon, noSleep), []);
    assert.equal(f.calls.some((c) => c.url.includes("evil")), false);
  });

  test("reports refusals and network errors without the URL", async () => {
    const refused = fake([LTG], () => new Response("blocked", { status: 403 }));
    assert.deepEqual(await tick(env, refused.fetchFn, noon, noSleep), [403]);
    assert.equal(refused.posted()[0].body, "blocked");
    const down = fake([LTG], () => Promise.reject(new TypeError(`failed: ${LTG}`)));
    assert.deepEqual(await tick(env, down.fetchFn, noon, noSleep), [0]);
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

  describe("retries", () => {
    const pauses: number[] = [];
    const sleep = async (ms: number) => void pauses.push(ms);
    const run = async (answers: Array<() => Response>, clock = noon) => {
      pauses.length = 0;
      let n = 0;
      const f = fake([LTG], () => answers[Math.min(n++, answers.length - 1)]());
      return { statuses: await tick(env, f.fetchFn, clock, sleep), tries: () => n };
    };
    const ok = () => Response.json({ Journeys: [] });
    const status = (code: number) => () => new Response("no", { status: code });
    const lost = () => {
      throw new TypeError("connection lost");
    };

    test("a server error or lost connection gets up to two more tries", async () => {
      const recovered = await run([status(503), lost, ok]);
      assert.deepEqual(recovered.statuses, [200]);
      assert.deepEqual(pauses, [10_000, 20_000]);
      const down = await run([status(503)]);
      assert.deepEqual(down.statuses, [503]);
      assert.equal(down.tries(), 3);
    });

    test("a connection lost while reading the answer is retried", async () => {
      const cut = () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError("cut off")) }));
      const r = await run([cut, ok]);
      assert.deepEqual(r.statuses, [200]);
      assert.equal(r.tries(), 2);
    });

    test("stops retrying after 5 minutes, but still tries each search and posts the results", async () => {
      let ms = noon().getTime();
      const urls = Array.from({ length: 15 }, (_, i) => `${LTG}&n=${i}`);
      const f = fake(urls, status(503));
      const statuses = await tick(env, f.fetchFn, () => new Date(ms), async (p: number) => void (ms += p));
      assert.equal(statuses.length, 15);
      assert.equal(f.posted().length, 15);
      assert.ok(ms - noon().getTime() <= 330_000, String(ms - noon().getTime()));
    });

    test("says when each answered try started", async () => {
      let ms = noon().getTime();
      let n = 0;
      const f = fake([LTG], () => (n++ ? ok() : status(503)()));
      await tick(env, f.fetchFn, () => new Date(ms), async (p: number) => void (ms += p));
      assert.equal(f.posted()[0].startedAt, "2026-12-23T12:00:10.000Z");
    });

    test("a refusal is not retried", async () => {
      for (const code of [403, 429]) assert.equal((await run([status(code), ok])).tries(), 1);
    });

    test("a refusal whose text breaks off is still a refusal", async () => {
      const cut = () =>
        new Response(new ReadableStream({ start: (c) => c.error(new TypeError("cut off")) }), { status: 403 });
      const r = await run([cut, ok]);
      assert.deepEqual(r.statuses, [403]);
      assert.equal(r.tries(), 1);
    });

    test("does not retry into the night", async () => {
      const start = Date.parse("2026-12-23T20:59:55Z");
      const r = await run([status(503), ok], () => new Date(start + pauses.reduce((a, b) => a + b, 0)));
      assert.deepEqual(r.statuses, [503]);
      assert.equal(r.tries(), 1);
    });

    test("the site gets another try for the job list, but not for the results", async () => {
      let lists = 0;
      let posts = 0;
      const f = fake([LTG], ok);
      const flaky = async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith("/jobs") && ++lists === 1) return new Response("down", { status: 502 });
        if (String(input).endsWith("/results")) {
          posts++;
          return new Response("down", { status: 502 });
        }
        return f.fetchFn(input, init);
      };
      await assert.rejects(tick(env, flaky, noon, sleep), /site returned 502 for the results/);
      assert.deepEqual([lists, posts], [2, 1]);
    });
  });

  test("stops searching when the night starts in the middle of a run", async () => {
    const f = fake([LTG, `${LTG}&y=2`], () => Response.json({ Journeys: [] }));
    const now = () => new Date(f.calls.some((c) => c.url === LTG) ? "2026-12-23T21:00:00Z" : "2026-12-23T20:59:59Z");
    assert.deepEqual(await tick(env, f.fetchFn, now), [200]);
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
    const program = `import { main } from "${script}"; await main(new Date("2026-12-23T12:00:00Z"), async () => {});`;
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
      assert.deepEqual(await tick(env, f.fetchFn, noon, noSleep), [0]);
      assert.match(f.posted()[0].body, /no usable answer/);
    }
    assert.equal(trim('{"Journeys":[]}'), '{"Journeys":[]}');
  });

  test("does not follow redirects away from LTG Link", async () => {
    const f = fake([LTG], () => Response.json({ Journeys: [] }));
    await tick(env, f.fetchFn, noon, noSleep);
    assert.equal(f.calls.find((c) => c.url === LTG)?.init?.redirect, "error");
  });
});
