import { sha256Hex } from "./alerts";
import { seal, unseal } from "./secrets";
import { base32, matchTotp, newTotpSecret } from "./totp";
import type { Env } from "./types";

/**
 * Two-step sign-in: each person can turn it on for their own account. After the password, a sign-in
 * then needs a code from an authenticator app, or one of ten single-use recovery codes.
 */
const RECOVERY_CODES = 10;

export async function twoStepStatus(env: Env, userId: string): Promise<{ enabled: boolean; recoveryCodesLeft: number }> {
  const row = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM two_step_codes c WHERE c.user_id = t.user_id AND c.used_at IS NULL) AS n
     FROM two_step t WHERE t.user_id = ? AND t.enabled_at IS NOT NULL`,
  )
    .bind(userId)
    .first<{ n: number }>();
  return { enabled: !!row, recoveryCodesLeft: row?.n ?? 0 };
}

/** Makes a new secret, waiting for its first code. Null if two-step sign-in is already on. */
export async function startTwoStep(env: Env, userId: string): Promise<string | null> {
  const secret = newTotpSecret();
  const r = await env.DB.prepare(
    `INSERT INTO two_step (user_id, secret, created_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(user_id) DO UPDATE SET secret = ?2, created_at = ?3, last_step = 0 WHERE enabled_at IS NULL`,
  )
    .bind(userId, await seal(env, secret), Date.now())
    .run();
  return r.meta.changes ? secret : null;
}

/** Turns it on once the app shows the right code. Returns the recovery codes, or null if the code is wrong. */
export async function enableTwoStep(env: Env, userId: string, code: string): Promise<string[] | null> {
  const row = await env.DB.prepare(`SELECT secret FROM two_step WHERE user_id = ? AND enabled_at IS NULL`)
    .bind(userId)
    .first<{ secret: string }>();
  const secret = row && (await unseal(env, row.secret));
  const step = secret ? await matchTotp(secret, cleanCode(code)) : null;
  if (!row || step === null) return null;

  const codes = Array.from({ length: RECOVERY_CODES }, () => base32(crypto.getRandomValues(new Uint8Array(10))));
  const hashes = await Promise.all(codes.map(sha256Hex));
  // Only the request that turns it on may store its codes; the secret must still be the one checked above.
  const on = await env.DB.prepare(`UPDATE two_step SET enabled_at = ?, last_step = ? WHERE user_id = ? AND enabled_at IS NULL AND secret = ?`)
    .bind(Date.now(), step, userId, row.secret)
    .run();
  if (!on.meta.changes) return null;
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM two_step_codes WHERE user_id = ?`).bind(userId),
    ...hashes.map((h) => env.DB.prepare(`INSERT INTO two_step_codes (user_id, code_hash) VALUES (?, ?)`).bind(userId, h)),
  ]);
  return codes.map((c) => c.match(/.{4}/g)!.join("-"));
}

/** Checks the second step and uses the code up. Each code works once, even in two requests at the same moment. */
export async function useTwoStepCode(env: Env, userId: string, input: string): Promise<"app" | "recovery" | null> {
  const code = cleanCode(input);
  if (/^\d{6}$/.test(code)) {
    const row = await env.DB.prepare(`SELECT secret FROM two_step WHERE user_id = ? AND enabled_at IS NOT NULL`)
      .bind(userId)
      .first<{ secret: string }>();
    // Null if JWT_SECRET changed: the app's codes stop working then, but recovery codes don't.
    const secret = row && (await unseal(env, row.secret));
    const step = secret ? await matchTotp(secret, code) : null;
    if (step === null) return null;
    const r = await env.DB.prepare(`UPDATE two_step SET last_step = ?1 WHERE user_id = ?2 AND enabled_at IS NOT NULL AND last_step < ?1`)
      .bind(step, userId)
      .run();
    return r.meta.changes ? "app" : null;
  }
  if (!/^[A-Z2-7]{16}$/.test(code)) return null;
  const r = await env.DB.prepare(`UPDATE two_step_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL`)
    .bind(Date.now(), userId, await sha256Hex(code))
    .run();
  return r.meta.changes ? "recovery" : null;
}

export async function disableTwoStep(env: Env, userId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM two_step_codes WHERE user_id = ?`).bind(userId),
    env.DB.prepare(`DELETE FROM two_step WHERE user_id = ?`).bind(userId),
  ]);
}

/** People type codes with spaces, dashes and small letters. */
function cleanCode(input: unknown): string {
  return typeof input === "string" ? input.replace(/[\s-]/g, "").toUpperCase().slice(0, 32) : "";
}
