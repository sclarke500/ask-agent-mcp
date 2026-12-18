// Ask-agent: third-party models (Grok, GPT, Gemini, whatever OpenRouter
// carries) as tools, with sticky chats. The OpenRouter key is passed in by the
// caller, so nobody without access to these tools can burn its credits.

import { z } from "zod";

const OR_BASE = "https://openrouter.ai/api/v1";

// ---------------------------------------------------------------- OpenRouter

function makeOrFetch(openrouterKey, appUrl) {
  return async function orFetch(path, options = {}) {
    const res = await fetch(`${OR_BASE}${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${openrouterKey}`,
        "Content-Type": "application/json",
        // Optional attribution headers OpenRouter likes:
        "HTTP-Referer": appUrl || "https://localhost",
        "X-Title": "openrouter-mcp",
        ...options.headers,
      },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = body?.error?.message || res.statusText;
      throw new Error(`OpenRouter ${res.status}: ${msg}`);
    }
    return body;
  };
}

// ---------------------------------------------------------------- chat store
//
// Sticky conversations, in memory. The MCP transport stays stateless (fresh
// server per request); this Map lives at module scope, so history survives
// across requests — but not restarts/redeploys. Fine for second opinions.

const MAX_CHATS = 100; // LRU-evicted beyond this
const MAX_MESSAGES = 200; // per chat; oldest turns trimmed

const chats = new Map(); // chat_id → { system, messages, createdAt, updatedAt, lastModel, cost }

function getOrCreateChat(id) {
  let c = chats.get(id);
  if (!c) {
    if (chats.size >= MAX_CHATS) {
      const lru = [...chats.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
      if (lru) chats.delete(lru[0]);
    }
    c = {
      system: null,
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastModel: null,
      cost: 0,
    };
    chats.set(id, c);
  }
  return c;
}

// ---------------------------------------------------------------- tools

export function registerAskAgentTools(server, { openrouterKey, appUrl }) {
  const orFetch = makeOrFetch(openrouterKey, appUrl);

  server.registerTool(
    "ask_model",
    {
      title: "Ask another model",
      description:
        "Send a prompt to a third-party model via OpenRouter and return its reply. " +
        "Use full OpenRouter model IDs, e.g. 'x-ai/grok-4', 'openai/gpt-5.1', " +
        "'google/gemini-2.5-pro'. If unsure of an ID, call list_models first. " +
        "Pass chat_id to make the conversation sticky: the server keeps the message " +
        "history and replays it each call, so the model remembers earlier turns.",
      inputSchema: {
        model: z.string().describe("OpenRouter model ID, e.g. x-ai/grok-4"),
        prompt: z.string().describe("The user-role message to send"),
        system: z.string().optional().describe("Optional system prompt"),
        temperature: z.number().min(0).max(2).optional(),
        max_tokens: z.number().int().positive().max(16000).default(2048),
        chat_id: z
          .string()
          .max(120)
          .optional()
          .describe(
            "Sticky conversation id, e.g. 'grok-db-templates'. Auto-created on first " +
            "use; lives in server memory until restart. Different calls on the same " +
            "chat may use different models (they share the transcript)."
          ),
      },
    },
    async ({ model, prompt, system, temperature, max_tokens, chat_id }) => {
      // Read history if the chat exists; only persist after a successful reply,
      // so failed calls never mint empty chats.
      const prior = chat_id ? chats.get(chat_id) : undefined;
      const effectiveSystem = system ?? prior?.system;
      const messages = [];
      if (effectiveSystem) messages.push({ role: "system", content: effectiveSystem });
      if (prior) messages.push(...prior.messages);
      messages.push({ role: "user", content: prompt });

      const data = await orFetch("/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model,
          messages,
          max_tokens,
          ...(temperature !== undefined ? { temperature } : {}),
          usage: { include: true },
        }),
      });

      const choice = data.choices?.[0];
      const text = choice?.message?.content ?? "(empty response)";
      const u = data.usage || {};
      const chat = chat_id ? getOrCreateChat(chat_id) : null;
      if (chat) {
        if (system) chat.system = system; // latest system wins for the whole chat
        chat.messages.push(
          { role: "user", content: prompt },
          { role: "assistant", content: text }
        );
        while (chat.messages.length > MAX_MESSAGES) chat.messages.splice(0, 2);
        chat.updatedAt = Date.now();
        chat.lastModel = data.model;
        if (typeof u.cost === "number") chat.cost += u.cost;
      }
      const meta =
        `\n\n---\nmodel: ${data.model} | finish: ${choice?.finish_reason}` +
        ` | tokens: ${u.prompt_tokens ?? "?"} in / ${u.completion_tokens ?? "?"} out` +
        (u.cost !== undefined ? ` | cost: $${u.cost}` : "") +
        (chat
          ? ` | chat: ${chat_id} (${chat.messages.length / 2} turns, $${chat.cost.toFixed(4)} total)`
          : "");

      return { content: [{ type: "text", text: text + meta }] };
    }
  );

  server.registerTool(
    "list_models",
    {
      title: "List available models",
      description:
        "Search OpenRouter's model catalog. Returns matching model IDs with " +
        "context length and pricing. Use to find the right ID for ask_model.",
      inputSchema: {
        search: z
          .string()
          .optional()
          .describe("Substring filter, e.g. 'grok', 'gpt', 'gemini'"),
        limit: z.number().int().positive().max(50).default(20),
      },
    },
    async ({ search, limit }) => {
      const data = await orFetch("/models");
      let models = data.data || [];
      if (search) {
        const q = search.toLowerCase();
        models = models.filter(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            (m.name || "").toLowerCase().includes(q)
        );
      }
      const lines = models.slice(0, limit).map((m) => {
        const p = m.pricing || {};
        const inPrice = p.prompt ? `$${(p.prompt * 1e6).toFixed(2)}/M in` : "n/a";
        const outPrice = p.completion
          ? `$${(p.completion * 1e6).toFixed(2)}/M out`
          : "n/a";
        return `${m.id} — ctx ${m.context_length} — ${inPrice}, ${outPrice}`;
      });
      return {
        content: [
          {
            type: "text",
            text: lines.length
              ? lines.join("\n")
              : `No models matching "${search}".`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "list_chats",
    {
      title: "List sticky chats",
      description:
        "List active sticky chat ids with turn count, last model, total cost, and " +
        "last activity. Chats live in server memory only — a restart clears them.",
      inputSchema: {},
    },
    async () => {
      const lines = [...chats.entries()]
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .map(
          ([id, c]) =>
            `${id} — ${c.messages.length / 2} turn(s) — last model ${c.lastModel ?? "?"}` +
            ` — $${c.cost.toFixed(4)} — updated ${new Date(c.updatedAt).toISOString()}`
        );
      return {
        content: [{ type: "text", text: lines.length ? lines.join("\n") : "No active chats." }],
      };
    }
  );

  server.registerTool(
    "get_chat",
    {
      title: "Read a chat transcript",
      description: "Return the full message history of one sticky chat (see list_chats).",
      inputSchema: {
        chat_id: z.string().describe("Chat id passed to ask_model"),
      },
    },
    async ({ chat_id }) => {
      const c = chats.get(chat_id);
      if (!c) {
        return { content: [{ type: "text", text: `No chat "${chat_id}".` }] };
      }
      const lines = [];
      if (c.system) lines.push(`[system] ${c.system}`);
      for (const m of c.messages) lines.push(`[${m.role}] ${m.content}`);
      return { content: [{ type: "text", text: lines.join("\n\n") }] };
    }
  );
}
