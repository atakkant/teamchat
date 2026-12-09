# Security policy

TeamChat handles sign-ins, private messages and alert webhooks, so we take security reports
seriously.

## Reporting a vulnerability

Please **don't open a public issue**. Report it privately instead:

- Use GitHub's **[Report a vulnerability](../../security/advisories/new)** button on this
  repository's Security tab.

Include what's affected, how to reproduce it, and the impact you expect. You'll get a reply
within 7 days. We'll keep you updated while we work on a fix, and credit you in the release
notes unless you'd rather stay anonymous.

## Supported versions

Security fixes go into the latest release. If you host TeamChat yourself, keep your deployment
up to date with `main` or the newest release.

## Scope

In scope: the Worker (`worker/`), the web client (`worker/public/`), the mobile app
(`mobile/`) and the server agent (`worker/public/agent/`).

Out of scope: denial of service by sending very large amounts of traffic, problems in
Cloudflare, Expo or Firebase themselves, and findings that need an already-compromised
device or account.
