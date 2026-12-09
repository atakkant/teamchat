# Contributing to TeamChat

Thanks for helping! Bug reports, fixes, docs and features are all welcome.

## Before you start

- **Bugs:** open an issue with steps to reproduce, what you expected, and what happened.
- **Security problems:** don't open a public issue. See [SECURITY.md](SECURITY.md).
- **Bigger changes** (new features, new dependencies, changes to the database or the API):
  open an issue first, so we can agree on the approach before you spend time on it.

## Contributor License Agreement

Before your first pull request can be merged, you need to sign the
[Contributor License Agreement](CLA.md) once. A bot comments on your pull request with
instructions: you reply with the sentence it gives you. You keep the copyright to your work.
The CLA lets the project be offered as a hosted service and licensed under other terms in the
future, alongside the AGPL.

## Project layout

```
worker/   Cloudflare Worker: API, real-time channels (Durable Objects), AI, alerting, web client (public/)
mobile/   Expo (React Native) app for Android and iOS
```

The [README](README.md) explains the architecture and how to run everything locally.

## Development

```bash
cd worker
npm install
cp .dev.vars.example .dev.vars   # set JWT_SECRET
npm run db:migrate:local
npm run dev                      # http://localhost:8787
```

```bash
cd mobile
npm install
cp .env.example .env             # TEAMCHAT_SERVER_URL=http://<your LAN IP>:8787
npx expo start
```

## Checks

Pull requests run these in CI; please run them before you push:

```bash
cd worker && npm run typecheck && npm test
cd mobile && npx tsc --noEmit
```

- Add or update tests in `worker/test/` for behaviour changes in the Worker. The integration
  tests start a real local Worker and need no Cloudflare account.
- Database changes go in a new numbered file in `worker/migrations/`. Never edit a migration
  that has already been released.

## Style

- TypeScript, 2-space indentation, double quotes, no new runtime dependencies without a reason.
- Keep the web client dependency-free (plain HTML, CSS and ES modules in `worker/public/`).
- Write user-facing text in plain, short sentences.
- One topic per pull request, with a description of what changed and why.

## Code of conduct

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

