/**
 * What the push services' answers mean, and when to try again. Shared by Expo pushes, web push, ntfy
 * and Telegram.
 */

/**
 * ok: accepted. gone: the subscription no longer exists, delete it.
 * temporary: a network error, a timeout or an answer that asks to try later. permanent: trying again won't help.
 */
export type SendResult = "ok" | "gone" | "temporary" | "permanent";

/** Waits before each new attempt, so about 18 minutes in all. */
export const RETRY_DELAYS_SECONDS = [10, 30, 120, 300, 600];

/** One service that doesn't answer mustn't hold up everyone else's notifications. */
const TIMEOUT_MS = 10_000;

export function resultOf(status: number): SendResult {
  if (status >= 200 && status < 300) return "ok";
  return status === 408 || status === 425 || status === 429 || status >= 500 ? "temporary" : "permanent";
}

/** fetch with a time limit. Throws only for network errors and timeouts, which are temporary. */
export function send(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
}
