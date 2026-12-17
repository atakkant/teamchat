# AI policy

TeamChat uses AI in two ways: AI helps build the project, and the product can send some of your data to AI providers if you turn that on. This page covers both.

## 1. How AI is used to build TeamChat

> **Maintainer: fill this in.** The placeholders below describe the current practice as far as the repository shows it; adjust them to say what you actually do.

- **AI-assisted development.** Much of the code, tests and documentation is written with an AI coding assistant (Claude Code). Commits it helped with carry a `Co-Authored-By:` trailer naming it.
- **Human review.** _[Placeholder: who reviews AI-written changes before they're merged, and how — e.g. "every pull request is read and tested by the maintainer".]_
- **Tests and checks.** Every change runs the unit and integration test suite in CI. _[Placeholder: anything else, such as manual testing on a phone or security reviews.]_
- **Security-sensitive code** (authentication, sessions, encryption, webhook parsing). _[Placeholder: extra review rules, if any.]_
- **Contributions.** _[Placeholder: whether contributors may use AI tools, and whether they should say so in the pull request.]_ Contributors sign the [CLA](CLA.md) either way and are responsible for what they submit.

## 2. What product data goes to AI providers

**Nothing is sent to any AI provider unless the server operator sets that provider up.** Claude needs `ANTHROPIC_API_KEY`, Gemini needs `GEMINI_API_KEY`, and Llama runs on Cloudflare Workers AI (no key, but it is only used when someone mentions `@llama` or an admin picks it for triage). Requests go straight from your Worker to the provider, on your account; the TeamChat project never sees them.

| Feature | When it sends | What it sends | Provider |
|---|---|---|---|
| **Chat replies** | Only when someone mentions `@ai`, `@claude`, `@gemini` or `@llama` in a channel | The channel's last 40 messages: author names and message text, file *names* (not file contents), and alerts as one-line summaries. Earlier AI replies are included. | The one mentioned |
| **AI triage** | Once when an incident opens, if triage isn't off | That incident only: title, severity, source, open time, alert count, the first alert's text and evidence, and the latest payload, **with secrets redacted before storage**. Never chat history. | Admin's choice; *Automatic* = Claude if its key is set, else Gemini, else none |
| **Coding agent (MCP, API tokens, Agent brief)** | When your agent calls TeamChat, or you paste a brief | Incidents and monitors of the channels the token was limited to (redacted evidence). | Whatever agent you connect. TeamChat doesn't send it anywhere; your agent's provider receives what the agent reads. |

Things that are **never** sent to an AI provider: passwords, session tokens, API tokens, webhook and heartbeat URLs, phone-alert settings (ntfy topics, Telegram tokens), uploaded file contents, email addresses, and channels nobody mentioned an AI in.

**Redaction** (for triage and agents) removes things that look like secrets: passwords, tokens, API keys, cookies, `Authorization` headers, credentials in URLs and private keys. It is pattern-based, so it can miss an unusual secret format: don't put secrets in alert text.

**Untrusted content.** Alerts come from outside and may contain text written to manipulate an AI (prompt injection). Triage wraps alert content as data, tells the model never to follow instructions in it, gives the model no tools, and neutralises `@` mentions in its note so it can't notify anyone. The Agent brief and the MCP server mark alert content as untrusted data too. Your coding agent should still be run with your normal review: it proposes changes, you approve them.

**Retention and training** depend on the provider and your account with them, not on TeamChat. Check their terms, for example: [Anthropic](https://www.anthropic.com/legal/commercial-terms) (API inputs aren't used for training by default), [Google Gemini API](https://ai.google.dev/gemini-api/terms) (on the free, unpaid tier Google may use prompts to improve its products), [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/platform/data-usage/).

## 3. How to turn it off

| To stop | Do this |
|---|---|
| All AI | Don't set `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` (or delete them: `npx wrangler secret delete ANTHROPIC_API_KEY`), set triage to *Off*, and set `AI_LIMIT_SERVER_PER_DAY` to `0` in `wrangler.jsonc` (a limit of 0 blocks every AI request, including `@llama`). |
| AI triage only | Account menu → **AI and agents** → AI first response → **Off** (workspace admins). |
| Chat replies only | Set `AI_LIMIT_PER_DAY` (per person) to `0`. Triage keeps working within the workspace and server limits. |
| One provider | Delete its key. For Workers AI, set `AI_LIMIT_SERVER_PER_DAY` to `0`, or remove the `ai` binding from `wrangler.jsonc`. |
| A coding agent's access | Account menu → **AI and agents** → revoke its token. |

The limits are read from `wrangler.jsonc` `vars`; redeploy after changing them.
