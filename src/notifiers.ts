import { spawnSync } from "node:child_process";
import type { Notifier } from "./watcher.js";

type Warn = (obj: Record<string, unknown>) => void;

function escapeAppleScriptString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function macNotifier(warn: Warn): Notifier {
  return async (alerts, url) => {
    for (const a of alerts) {
      const script =
        `display notification "${escapeAppleScriptString(a.message)}"` +
        ` with title "${escapeAppleScriptString(a.title)}"` +
        ` sound name "default"`;
      const result = spawnSync("osascript", ["-e", script], { stdio: "ignore" });
      if (result.error || result.status !== 0) {
        warn({ warn: "osascript failed", status: result.status, err: result.error?.message });
      }
    }
    const result = spawnSync("open", [url], { stdio: "ignore" });
    if (result.error || result.status !== 0) {
      warn({ warn: "open url failed", url, status: result.status, err: result.error?.message });
    }
  };
}

export function ntfyNotifier(opts: { server: string; topic: string; fetch: typeof fetch }): Notifier {
  return async (alerts, url) => {
    for (const a of alerts) {
      const res = await opts.fetch(opts.server, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topic: opts.topic,
          title: a.title,
          message: a.message,
          click: url,
          priority: 5,
          tags: ["train"],
        }),
      });
      if (!res.ok) throw new Error(`ntfy ${res.status}: ${await res.text()}`);
    }
  };
}
