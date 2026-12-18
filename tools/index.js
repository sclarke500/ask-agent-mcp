// The optional tools: ask-agent and market quotes. Each registers itself on
// whatever MCP server it is given, so they can be offered on their own (as
// here) or alongside other tools.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAskAgentTools } from "./ask-agent.js";
import { registerQuoteTools } from "./quotes.js";

export { registerAskAgentTools, registerQuoteTools };

// A server with every optional tool, for the owner's secret URL.
export function buildToolsServer({ openrouterKey, finnhubKey, appUrl }) {
  const server = new McpServer({ name: "openrouter-mcp", version: "1.1.0" });
  registerAskAgentTools(server, { openrouterKey, appUrl });
  registerQuoteTools(server, { finnhubKey });
  return server;
}
