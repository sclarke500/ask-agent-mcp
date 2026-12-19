// Which optional tools each person has switched on.
//
// The optional tools run on the service's own keys, which belong to its owner.
// So for now only the owner's account can switch them on: TOOLS_OWNER names
// that person's id. Everyone else is never offered them. When people can add
// keys of their own, `offered` is the one place that changes.

import { registerAskAgentTools } from "./ask-agent.js";
import { registerQuoteTools } from "./quotes.js";

// key: stored in the database and sent by the settings form. names: the MCP
// tools it adds, shown on the settings page.
export const OPTIONAL_TOOLS = [
  {
    key: "ask_agent",
    title: "Ask another model",
    about: "Lets your agents put a question to another AI model (Grok, GPT, Gemini and others) and read its reply. Each question costs a little on the OpenRouter key.",
    names: ["ask_model", "list_models", "list_chats", "get_chat"],
    ready: (keys) => Boolean(keys.openrouterKey),
    register: (server, keys) => registerAskAgentTools(server, { openrouterKey: keys.openrouterKey, appUrl: keys.appUrl }),
  },
  {
    key: "quotes",
    title: "Market quotes",
    about: "Lets your agents look up prices for US shares and funds, and currency exchange rates.",
    names: ["get_quotes"],
    ready: (keys) => Boolean(keys.finnhubKey),
    register: (server, keys) => registerQuoteTools(server, { finnhubKey: keys.finnhubKey }),
  },
];

export async function createToolSwitches({ db, keys = {}, env = process.env }) {
  const switches = db.collection("tool_switches"); // _id: person id, on: [tool key]
  const owners = new Set(
    String(env.TOOLS_OWNER ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  console.log(owners.size ? `optional tools: on for ${owners.size} account(s)` : "optional tools: off (TOOLS_OWNER not set)");

  // The tools this person may switch on.
  const offered = (personId) => (owners.has(String(personId)) ? OPTIONAL_TOOLS.filter((t) => t.ready(keys)) : []);

  // The tools this person has on: only ever ones they are offered.
  async function on(personId) {
    const can = offered(personId);
    if (!can.length) return [];
    const doc = await switches.findOne({ _id: String(personId) });
    return can.filter((t) => (doc?.on ?? []).includes(t.key));
  }

  return {
    offered,
    on,
    // For the settings page: each offered tool and whether it is on.
    async list(personId) {
      const isOn = new Set((await on(personId)).map((t) => t.key));
      return offered(personId).map((t) => ({ key: t.key, title: t.title, about: t.about, names: t.names, on: isOn.has(t.key) }));
    },
    // Returns false if this person is not offered that tool.
    async set(personId, key, value) {
      if (!offered(personId).some((t) => t.key === key)) return false;
      await switches.updateOne({ _id: String(personId) }, value ? { $addToSet: { on: key } } : { $pull: { on: key } }, { upsert: true });
      return true;
    },
    // Adds the switched-on tools to an MCP server built for this participant.
    // A person's agents get what that person switched on.
    async attach(server, participant) {
      const tools = await on(participant.person ?? participant.id);
      for (const t of tools) t.register(server, keys);
      return tools.map((t) => t.key);
    },
  };
}
