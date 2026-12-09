import Anthropic from "@anthropic-ai/sdk";
import type { ChatMessage, Env } from "./types";

/**
 * AI teammates. Each one has its own name and user id, and replies when it's @mentioned:
 *   @ai / @claude -> Claude (Anthropic)    needs the ANTHROPIC_API_KEY secret
 *   @gemini       -> Gemini (Google)       needs the GEMINI_API_KEY secret
 *   @llama        -> Workers AI (Cloudflare, runs on Cloudflare's GPUs, no key needed)
 * They all read the same channel history, so they see each other's answers.
 */
export type Provider = "anthropic" | "gemini" | "workers-ai";

export interface AIAgent {
  provider: Provider;
  userId: string; // "ai" for Claude (kept from before), "ai:<provider>" for the others
  name: string;
  handles: string[]; // mention handles, without the @
}

/** Claude keeps the original "ai" user id so existing history still renders as AI. */
export const AI_USER_ID = "ai";

export function isAIUser(userId: string): boolean {
  return userId === AI_USER_ID || userId.startsWith("ai:");
}

export function aiAgents(env: Env): AIAgent[] {
  const claudeHandle = env.AI_NAME.replace(/[^a-z0-9_-]/gi, "").toLowerCase();
  return [
    { provider: "anthropic", userId: AI_USER_ID, name: env.AI_NAME, handles: ["ai", claudeHandle] },
    { provider: "gemini", userId: "ai:gemini", name: "Gemini", handles: ["gemini"] },
    { provider: "workers-ai", userId: "ai:llama", name: "Llama", handles: ["llama"] },
  ];
}

/** The AI teammates a message is addressed to, e.g. "@gemini and @claude, compare..." returns both. */
export function mentionedAgents(text: string, env: Env): AIAgent[] {
  return aiAgents(env).filter((a) =>
    a.handles.some((h) => new RegExp(`(^|\\s)@${h}\\b`, "i").test(text)),
  );
}

interface Turn {
  role: "user" | "assistant";
  content: string;
}

/**
 * Turns the channel transcript into alternating user/assistant turns for one agent.
 * Only that agent's own messages are "assistant"; people and the other AIs become "user"
 * lines prefixed with their name, so the model sees a shared, multi-person conversation.
 */
function toTurns(history: ChatMessage[], agent: AIAgent): Turn[] {
  const turns: Turn[] = [];
  for (const m of history) {
    const own = m.userId === agent.userId;
    let line: string;
    if (own) line = m.text;
    else if (m.alert) line = `[${m.alert.severity.toUpperCase()} alert from ${m.alert.source}] ${m.alert.title}${m.text ? `: ${m.text}` : ""}`;
    else
      line = `${m.userName}${isAIUser(m.userId) ? " (AI)" : ""}: ${m.text}${m.attachment ? ` [shared file: ${m.attachment.name}]` : ""}`;
    const role = own ? "assistant" : "user";
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.content += `\n${line}`;
    else turns.push({ role, content: line });
  }
  // The conversation must start with a user turn.
  while (turns.length && turns[0].role !== "user") turns.shift();
  return turns;
}

function systemPrompt(agent: AIAgent, channelName: string): string {
  return (
    `You are ${agent.name}, an AI teammate inside a team chat app, in the channel #${channelName}. ` +
    `Several people talk in this channel; each of their lines is prefixed with their name. ` +
    `Other AI teammates may be here too (marked "(AI)"); you can build on or disagree with what they said. ` +
    `Alerts from monitoring systems appear as [SEVERITY alert from source] lines. ` +
    `Reply to whoever mentioned you, using the rest of the conversation as context. ` +
    `Write like a helpful colleague in chat: concise, plain Markdown, no headings unless asked. ` +
    `Don't prefix your reply with your own name.`
  );
}

/**
 * Streams an AI reply to the channel. `onDelta` is called for each text chunk so the
 * Durable Object can broadcast it to every connected teammate as it arrives.
 */
export async function streamAIReply(
  env: Env,
  agent: AIAgent,
  channelName: string,
  history: ChatMessage[],
  onDelta: (text: string) => void,
): Promise<string> {
  const turns = toTurns(history, agent);
  const system = systemPrompt(agent, channelName);
  switch (agent.provider) {
    case "anthropic":
      return streamClaude(env, system, turns, onDelta);
    case "gemini":
      return streamGemini(env, system, turns, onDelta);
    case "workers-ai":
      return streamWorkersAI(env, system, turns, onDelta);
  }
}

function notConfigured(onDelta: (t: string) => void, msg: string): string {
  onDelta(msg);
  return msg;
}

// ---------- Claude (Anthropic) ----------

async function streamClaude(env: Env, system: string, turns: Turn[], onDelta: (t: string) => void): Promise<string> {
  if (!env.ANTHROPIC_API_KEY) {
    return notConfigured(onDelta, "Claude isn't configured yet. Set the ANTHROPIC_API_KEY secret on the Worker.");
  }
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const stream = client.beta.messages.stream({
    model: env.AI_MODEL,
    max_tokens: 4096, // chat-sized replies; also caps the cost of a single request
    system,
    messages: turns,
    output_config: { effort: env.AI_EFFORT as "low" | "medium" | "high" },
    // If the model declines on safety grounds, the API retries on a fallback model in the same call.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  });

  let full = "";
  for await (const event of stream) {
    if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      full += event.delta.text;
      onDelta(event.delta.text);
    }
  }
  const final = await stream.finalMessage();
  if (final.stop_reason === "refusal" && !full) {
    full = "Sorry, I can't help with that one.";
    onDelta(full);
  }
  return full;
}

// ---------- Shared: read a server-sent-events stream ----------

/** Yields the JSON payload of each `data:` line in an SSE stream (stops at `data: [DONE]`). */
async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (value) buf += value;
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        yield JSON.parse(data);
      } catch {
        /* partial or non-JSON line: skip */
      }
    }
    if (done) return;
  }
}

// ---------- Gemini (Google) ----------

interface GeminiChunk {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  error?: { message?: string };
}

async function streamGemini(env: Env, system: string, turns: Turn[], onDelta: (t: string) => void): Promise<string> {
  if (!env.GEMINI_API_KEY) {
    return notConfigured(onDelta, "Gemini isn't configured yet. Set the GEMINI_API_KEY secret on the Worker.");
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.GEMINI_MODEL)}:streamGenerateContent?alt=sse`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: turns.map((t) => ({ role: t.role === "assistant" ? "model" : "user", parts: [{ text: t.content }] })),
      generationConfig: { maxOutputTokens: 8192 },
    }),
  });
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Gemini API ${res.status}: ${detail.slice(0, 500)}`);
  }

  let full = "";
  let blocked: string | undefined;
  for await (const ev of sseEvents(res.body)) {
    const chunk = ev as GeminiChunk;
    if (chunk.error) throw new Error(`Gemini API: ${chunk.error.message}`);
    blocked ??= chunk.promptFeedback?.blockReason;
    for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (part.text && !part.thought) {
        full += part.text;
        onDelta(part.text);
      }
    }
  }
  if (!full) {
    full = blocked ? "Sorry, I can't help with that one." : "(Gemini returned an empty reply.)";
    onDelta(full);
  }
  return full;
}

// ---------- Workers AI (Cloudflare) ----------

async function streamWorkersAI(env: Env, system: string, turns: Turn[], onDelta: (t: string) => void): Promise<string> {
  if (!env.AI) {
    return notConfigured(onDelta, "Workers AI isn't configured. Add the `ai` binding in wrangler.jsonc.");
  }
  const messages = [{ role: "system", content: system }, ...turns];
  // Keep the prompt within smaller models' context windows: drop the oldest turns first.
  while (messages.length > 2 && JSON.stringify(messages).length > 24_000) messages.splice(1, 1);

  const stream = (await env.AI.run(env.WORKERS_AI_MODEL as Parameters<Ai["run"]>[0], {
    messages,
    stream: true,
    max_tokens: 2048,
  } as never)) as unknown as ReadableStream<Uint8Array>;

  let full = "";
  for await (const ev of sseEvents(stream)) {
    // Classic Workers AI format is {response: "..."}; OpenAI-style models send choices[0].delta.content.
    const e = ev as { response?: string; choices?: { delta?: { content?: string } }[] };
    const text = e.response ?? e.choices?.[0]?.delta?.content ?? "";
    if (text) {
      full += text;
      onDelta(text);
    }
  }
  if (!full) {
    full = "(Workers AI returned an empty reply.)";
    onDelta(full);
  }
  return full;
}
