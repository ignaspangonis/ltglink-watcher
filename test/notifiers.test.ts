import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { ntfyNotifier } from "../src/notifiers.js";

describe("ntfyNotifier", () => {
  test("posts one JSON message per alert with a click URL", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const notify = ntfyNotifier({
      server: "https://ntfy.example",
      topic: "secret-topic",
      fetch: async (url, init) => {
        requests.push({ url: String(url), init: init! });
        return new Response("{}");
      },
    });

    await notify(
      [
        { title: "Vilnius→Šiauliai 12:00 — €9.10", message: "m1" },
        { title: "Vilnius→Šiauliai 14:00 — €9.10", message: "m2" },
      ],
      "https://book.example",
    );

    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, "https://ntfy.example");
    assert.equal(requests[0].init.method, "POST");
    assert.deepEqual(JSON.parse(String(requests[0].init.body)), {
      topic: "secret-topic",
      title: "Vilnius→Šiauliai 12:00 — €9.10",
      message: "m1",
      click: "https://book.example",
      priority: 5,
      tags: ["train"],
    });
  });

  test("throws on a non-2xx response", async () => {
    const notify = ntfyNotifier({
      server: "https://ntfy.example",
      topic: "t",
      fetch: async () => new Response("rate limited", { status: 429 }),
    });
    await assert.rejects(notify([{ title: "t", message: "m" }], "u"), /ntfy 429: rate limited/);
  });
});
