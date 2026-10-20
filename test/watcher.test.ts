import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  findMatches,
  journeyKey,
  parseState,
  parseWatchers,
  runWatcher,
  todayInVilnius,
  type Alert,
  type Deps,
  type Journey,
  type State,
  type Watcher,
} from "../src/watcher.js";

const watcher: Watcher = { oStop: "Vilnius", dStop: "Šiauliai", oDate: "2026-11-05", minTime: "10:00", maxTime: "18:00" };

function journey(time: string, opts: Partial<Journey> & { code?: string } = {}): Journey {
  return {
    Id: `id-${time}`,
    Origin: { PlannedDepartureDateTime: `2026-11-05T${time}:00` },
    Destination: { PlannedArrivalDateTime: `2026-11-05T${time}:00` },
    IsForSale: true,
    PriceFrom: 9.1,
    Legs: [{ Service: { Code: opts.code ?? time } }],
    ...opts,
  };
}

function fakeDeps(response: () => Promise<Response>) {
  const calls = { fetch: [] as string[], notify: [] as Array<{ alerts: Alert[]; url: string }>, warn: [] as unknown[] };
  const deps: Deps = {
    fetch: async (input) => {
      calls.fetch.push(String(input));
      return response();
    },
    notify: async (alerts, url) => {
      calls.notify.push({ alerts, url });
    },
    log: () => {},
    warn: (obj) => calls.warn.push(obj),
  };
  return { deps, calls };
}

const ok = (journeys: Journey[]) => async () => Response.json({ Journeys: journeys });

describe("parseWatchers", () => {
  test("accepts a valid config", () => {
    const text = JSON.stringify([watcher, { oStop: "Šiauliai", dStop: "Vilnius", oDate: "2026-11-07" }]);
    assert.equal(parseWatchers(text).length, 2);
  });

  const invalid: Array<[string, unknown, RegExp]> = [
    ["non-JSON", "{", /not valid JSON/],
    ["non-array", {}, /must be a JSON array/],
    ["empty array", [], /no watchers/],
    ["non-object entry", [1], /is not an object/],
    ["missing field", [{ oStop: "Vilnius", dStop: "Šiauliai" }], /oDate is required/],
    ["unknown stop", [{ ...watcher, oStop: "Kaunas" }], /unknown oStop "Kaunas"/],
    ["same stops", [{ ...watcher, dStop: "Vilnius" }], /must differ/],
    ["bad date", [{ ...watcher, oDate: "05-11-2026" }], /oDate must be YYYY-MM-DD/],
    ["bad minTime", [{ ...watcher, minTime: "9:00" }], /minTime must be HH:mm/],
    ["bad maxTime", [{ ...watcher, maxTime: "24:00" }], /maxTime must be HH:mm/],
    ["duplicate", [watcher, watcher], /duplicate watcher/],
  ];
  for (const [name, input, error] of invalid) {
    test(`rejects ${name}`, () => {
      const text = typeof input === "string" ? input : JSON.stringify(input);
      assert.throws(() => parseWatchers(text), error);
    });
  }
});

describe("parseState", () => {
  test("returns empty state for missing, invalid, or non-object input", () => {
    assert.deepEqual(parseState(undefined), {});
    assert.deepEqual(parseState("nope"), {});
    assert.deepEqual(parseState("[]"), {});
  });

  test("returns parsed state", () => {
    const state = { a: { availableIds: ["x"] } };
    assert.deepEqual(parseState(JSON.stringify(state)), state);
  });
});

describe("todayInVilnius", () => {
  test("uses Vilnius time, not UTC", () => {
    assert.equal(todayInVilnius(new Date("2026-11-04T22:30:00Z")), "2026-11-05");
  });
});

describe("findMatches", () => {
  test("keeps only bookable journeys inside the inclusive time window", () => {
    const journeys = [
      journey("09:59"),
      journey("10:00"),
      journey("12:00", { IsForSale: false }),
      journey("13:00", { PriceFrom: 0 }),
      journey("18:00"),
      journey("18:01"),
    ];
    const times = findMatches(journeys, watcher).map((j) => j.Origin.PlannedDepartureDateTime.slice(11, 16));
    assert.deepEqual(times, ["10:00", "18:00"]);
  });

  test("uses 10:00-23:00 by default", () => {
    const journeys = [journey("09:59"), journey("10:00"), journey("23:00"), journey("23:01")];
    const w = { oStop: "Vilnius", dStop: "Šiauliai", oDate: "2026-11-05" };
    assert.equal(findMatches(journeys, w).length, 2);
  });
});

describe("runWatcher", () => {
  test("skips past dates without calling the API", async () => {
    const { deps, calls } = fakeDeps(ok([]));
    const next: State = {};
    assert.equal(await runWatcher(watcher, "2026-11-06", {}, next, deps), true);
    assert.equal(calls.fetch.length, 0);
    assert.deepEqual(next, {});
  });

  test("notifies new matches once and records them", async () => {
    const j = journey("12:00");
    const { deps, calls } = fakeDeps(ok([j, journey("08:00")]));
    const next: State = {};
    assert.equal(await runWatcher(watcher, "2026-11-05", {}, next, deps), true);

    assert.equal(calls.notify.length, 1);
    assert.equal(calls.notify[0].alerts[0].title, "Vilnius→Šiauliai 12:00 — €9.10");
    assert.match(calls.notify[0].url, /oStop=17&dStop=22&oDate=2026-11-05/);
    assert.match(calls.fetch[0], /OriginStopId=17&DestinationStopId=22/);
    assert.deepEqual(next["Vilnius->Šiauliai@2026-11-05"], { availableIds: [journeyKey(j)] });
  });

  test("does not notify journeys already seen", async () => {
    const j = journey("12:00");
    const prev: State = { "Vilnius->Šiauliai@2026-11-05": { availableIds: [journeyKey(j)] } };
    const { deps, calls } = fakeDeps(ok([j]));
    await runWatcher(watcher, "2026-11-05", prev, {}, deps);
    assert.equal(calls.notify.length, 0);
  });

  test("notifies again after a journey sells out and comes back", async () => {
    const j = journey("12:00");
    const soldOut = fakeDeps(ok([{ ...j, IsForSale: false }]));
    const afterSoldOut: State = {};
    await runWatcher(watcher, "2026-11-05", { "Vilnius->Šiauliai@2026-11-05": { availableIds: [journeyKey(j)] } }, afterSoldOut, soldOut.deps);
    assert.deepEqual(afterSoldOut["Vilnius->Šiauliai@2026-11-05"], { availableIds: [] });

    const back = fakeDeps(ok([j]));
    await runWatcher(watcher, "2026-11-05", afterSoldOut, {}, back.deps);
    assert.equal(back.calls.notify.length, 1);
  });

  test("keeps previous state on API error", async () => {
    const prev: State = { "Vilnius->Šiauliai@2026-11-05": { availableIds: ["x"] } };
    const { deps, calls } = fakeDeps(async () => new Response("nope", { status: 503 }));
    const next: State = {};
    assert.equal(await runWatcher(watcher, "2026-11-05", prev, next, deps), false);
    assert.deepEqual(next, prev);
    assert.equal(calls.notify.length, 0);
  });

  test("keeps previous state on network error", async () => {
    const prev: State = { "Vilnius->Šiauliai@2026-11-05": { availableIds: ["x"] } };
    const { deps } = fakeDeps(async () => {
      throw new Error("ECONNRESET");
    });
    const next: State = {};
    assert.equal(await runWatcher(watcher, "2026-11-05", prev, next, deps), false);
    assert.deepEqual(next, prev);
  });

  test("keeps previous state when notify fails so the alert retries next tick", async () => {
    const { deps } = fakeDeps(ok([journey("12:00")]));
    deps.notify = async () => {
      throw new Error("ntfy 500");
    };
    const next: State = {};
    assert.equal(await runWatcher(watcher, "2026-11-05", {}, next, deps), false);
    assert.deepEqual(next, {});
  });
});
