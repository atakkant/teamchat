import type { Env } from "./types";

/**
 * Seals small secrets (alert route tokens, the VAPID private key) before they're stored in D1.
 * AES-256-GCM with a key derived from JWT_SECRET by HKDF, so a copy of the database alone doesn't
 * reveal them. Changing JWT_SECRET makes sealed values unreadable: routes then need re-adding.
 */
const enc = new TextEncoder();

function b64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export { b64url, fromB64url };

const keys = new Map<string, Promise<CryptoKey>>();
function sealingKey(secret: string): Promise<CryptoKey> {
  let k = keys.get(secret);
  if (!k) {
    k = (async () => {
      const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: enc.encode("teamchat"), info: enc.encode("sealed-secrets-v1") },
        base,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    })();
    keys.set(secret, k);
  }
  return k;
}

export async function seal(env: Pick<Env, "JWT_SECRET">, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealingKey(env.JWT_SECRET), enc.encode(plaintext));
  return `v1.${b64url(iv)}.${b64url(ct)}`;
}

/** Null if the value can't be opened (tampered with, or JWT_SECRET changed). */
export async function unseal(env: Pick<Env, "JWT_SECRET">, sealed: string): Promise<string | null> {
  const [v, iv, ct] = sealed.split(".");
  if (v !== "v1" || !iv || !ct) return null;
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv) }, await sealingKey(env.JWT_SECRET), fromB64url(ct));
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}
