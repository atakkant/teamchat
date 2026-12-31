#!/usr/bin/env node
// Locked out of your own TeamChat server? This makes a one-time link to set a new password for an
// owner account. It talks to your D1 database through Wrangler, so it only works for someone who
// can already reach your Cloudflare account (the same trust as deploying).
//
//   npm run reset-owner-password                       # the only owner, on the deployed server
//   npm run reset-owner-password -- --email you@x.com  # when there are several owners
//   npm run reset-owner-password -- --url https://teamchat.example.com
//   npm run reset-owner-password -- --local            # your local `wrangler dev` database
//
//   npm run reset-owner-password -- --turn-off-two-step --email mia@x.com
//     for anyone who lost both their phone and their recovery codes, owner or not
//
// Open the link it prints and choose a new password. If the account has two-step sign-in, sign in
// with a code as usual (or with --turn-off-two-step, using the link turns it off). Every other session of
// that account is signed out. The link works once, for an hour. Only its SHA-256 is stored.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const local = args.includes("--local");
const clearTwoStep = args.includes("--turn-off-two-step");
const email = flag("email")?.trim().toLowerCase();
const passthrough = [];
for (const name of ["config", "persist-to"]) if (flag(name)) passthrough.push(`--${name}`, flag(name));

function d1(sql) {
  const out = execFileSync(
    "npx",
    ["wrangler", "d1", "execute", "DB", local ? "--local" : "--remote", "--json", "--command", sql, ...passthrough],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } },
  );
  const parsed = JSON.parse(out.slice(out.indexOf("[")));
  return parsed[0]?.results ?? [];
}
const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;

const owners = d1(
  `SELECT DISTINCT u.id, u.email, u.name FROM users u JOIN workspace_members wm ON wm.user_id = u.id
   WHERE wm.role = 'owner' ORDER BY u.created_at`,
);
let target;
if (email) {
  target = owners.find((o) => o.email === email);
  if (!target && clearTwoStep) {
    target = d1(`SELECT id, email, name FROM users WHERE email = ${quote(email)}`)[0];
    if (!target) {
      console.error(`Nobody has the email ${email}.`);
      process.exit(1);
    }
  }
  if (!target) {
    console.error(`No owner has the email ${email}. Owners: ${owners.map((o) => o.email).join(", ") || "none"}`);
    process.exit(1);
  }
} else if (owners.length === 1) {
  target = owners[0];
} else {
  console.error(owners.length ? `There are several owners. Choose one with --email:\n${owners.map((o) => `  ${o.email} (${o.name})`).join("\n")}` : "This server has no owner account yet: open it and sign up.");
  process.exit(1);
}
if (!/^[\w-]+$/.test(target.id)) throw new Error("Unexpected user id");

const token = randomBytes(32).toString("hex");
const hash = createHash("sha256").update(token).digest("hex");
const now = Date.now();
d1(
  `INSERT INTO password_resets (token_hash, user_id, created_at, expires_at, clear_two_step)
   VALUES (${quote(hash)}, ${quote(target.id)}, ${now}, ${now + 3600_000}, ${clearTwoStep ? 1 : 0})`,
);

let base = flag("url")?.replace(/\/+$/, "");
if (!base) {
  const origin = d1(`SELECT value FROM server_keys WHERE name = 'origin'`)[0]?.value;
  const host = origin ? null : d1(`SELECT server_host FROM monitors WHERE server_host IS NOT NULL LIMIT 1`)[0]?.server_host;
  base = origin ?? (host ? `https://${host}` : null);
}
const path = `/#reset=${token}`;
console.log(`\nReset link for ${target.name} <${target.email}>, valid for one hour and one use:\n`);
console.log(base ? `  ${base}${path}\n` : `  https://YOUR-TEAMCHAT${path}\n  (replace YOUR-TEAMCHAT with your server's address, or pass --url)\n`);
if (clearTwoStep) console.log("Using it also turns off two-step sign-in for this account. Turn it on again afterwards.");
console.log("Anyone with this link can take over the account until it's used, so don't share it.");
