import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// @ts-expect-error plain JS script without types
import { tick, trim } from "../scripts/runner.mjs";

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

describe("runner", () => {
  test("signs in, runs the searches and posts trimmed answers", async () => {
    const f = fake([LTG], () => Response.json({ Journeys: [{ Id: "1", IsForSale: true, PriceFrom: 9, Extra: "x" }] }));
    assert.deepEqual(await tick(env, f.fetchFn), [200]);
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
    assert.deepEqual(await tick(env, f.fetchFn), []);
    assert.equal(f.calls.some((c) => c.url.includes("evil")), false);
  });

  test("reports refusals and network errors without the URL", async () => {
    const refused = fake([LTG], () => new Response("blocked", { status: 403 }));
    assert.deepEqual(await tick(env, refused.fetchFn), [403]);
    assert.equal(refused.posted()[0].body, "blocked");
    const down = fake([LTG], () => Promise.reject(new TypeError(`failed: ${LTG}`)));
    assert.deepEqual(await tick(env, down.fetchFn), [0]);
    assert.doesNotMatch(down.posted()[0].body, /ltglink/);
  });

  test("the public log never shows the site or the search", () => {
    const script = fileURLToPath(new URL("../scripts/runner.mjs", import.meta.url));
    const out = spawnSync(process.execPath, [script], {
      env: { PATH: process.env.PATH, ...env, SITE_URL: "https://private-site.invalid", ACTIONS_ID_TOKEN_REQUEST_URL: "http://127.0.0.1:1/t", LOOP_SECONDS: "0" },
      encoding: "utf8",
    });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /"error"/);
    assert.doesNotMatch(out.stdout + out.stderr, /private-site|127\.0\.0\.1/);
  });

  test("an answer without a journey list is reported as a failure, not as no trains", async () => {
    for (const body of ["{}", "null", '{"Journeys":null}', "<html>"]) {
      const f = fake([LTG], () => new Response(body));
      assert.deepEqual(await tick(env, f.fetchFn), [0]);
      assert.match(f.posted()[0].body, /no usable answer/);
    }
    assert.equal(trim('{"Journeys":[]}'), '{"Journeys":[]}');
  });

  test("does not follow redirects away from LTG Link", async () => {
    const f = fake([LTG], () => Response.json({ Journeys: [] }));
    await tick(env, f.fetchFn);
    assert.equal(f.calls.find((c) => c.url === LTG)?.init?.redirect, "error");
  });
});
