import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { macNotifier, ntfyNotifier } from "./notifiers.js";
import {
  parseState,
  parseWatchers,
  runWatcher,
  todayInVilnius,
  type Deps,
  type State,
} from "./watcher.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");
const CONFIG_PATH = resolve(PROJECT_ROOT, "config.json");
const STATE_PATH = resolve(PROJECT_ROOT, "state.json");

function log(obj: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...obj }));
}

function warn(obj: Record<string, unknown>): void {
  console.error(JSON.stringify({ ts: new Date().toISOString(), ...obj }));
}

function fail(msg: string): never {
  warn({ error: msg });
  process.exit(1);
}

function readConfigText(): string {
  const fromEnv = process.env.WATCHERS_JSON?.trim();
  if (fromEnv) return fromEnv;
  if (!existsSync(CONFIG_PATH)) fail(`set WATCHERS_JSON or create ${CONFIG_PATH}`);
  return readFileSync(CONFIG_PATH, "utf8");
}

function pickNotifier(): Deps["notify"] {
  const topic = process.env.NTFY_TOPIC?.trim();
  if (!topic) return macNotifier(warn);
  const server = process.env.NTFY_SERVER?.trim() || "https://ntfy.sh";
  return ntfyNotifier({ server, topic, fetch });
}

async function main(): Promise<void> {
  let watchers;
  try {
    watchers = parseWatchers(readConfigText());
  } catch (err) {
    fail((err as Error).message);
  }
  const today = todayInVilnius();
  const prevState = parseState(existsSync(STATE_PATH) ? readFileSync(STATE_PATH, "utf8") : undefined);
  const nextState: State = {};
  const deps: Deps = { fetch, notify: pickNotifier(), log, warn };

  let allOk = true;
  for (const w of watchers) {
    const ok = await runWatcher(w, today, prevState, nextState, deps);
    if (!ok) allOk = false;
  }

  writeFileSync(STATE_PATH, JSON.stringify(nextState, null, 2) + "\n");

  if (!allOk) process.exit(1);
}

main().catch((err) => fail(`uncaught: ${(err as Error).message}`));
