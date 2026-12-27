import { num } from "./limits";
import type { Env } from "./types";

/** An unacknowledged critical alert is pushed again this often… */
export const REMIND_EVERY_MS = 5 * 60 * 1000;
/** …this many times: one hour. After that, only if its alerts keep coming (renotifyMs below). */
export const MAX_REMINDERS = 12;

/** How open incidents behave over time (vars in wrangler.jsonc). */
export function alertTiming(env: Env) {
  const minutes = (v: string | undefined, fallback: number) => Math.max(num(v, fallback), 1) * 60_000;
  return {
    /** No alert for this long, and the next one notifies again instead of folding in silently. */
    quietMs: minutes(env.ALERT_QUIET_MINUTES, 60),
    /** A critical incident nobody acknowledged that never goes quiet notifies this often once its reminders end. */
    renotifyMs: minutes(env.ALERT_RENOTIFY_MINUTES, 60),
    /** Webhook incidents with no alert for this long are resolved; 0 = never. */
    autoResolveMs: Math.max(num(env.INCIDENT_AUTO_RESOLVE_HOURS, 24), 0) * 3600_000,
  };
}
