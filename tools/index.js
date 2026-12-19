// The optional tools: ask-agent and market quotes. Each registers itself on
// whatever MCP server it is given. tools/switches.js decides who gets them.

export { registerAskAgentTools } from "./ask-agent.js";
export { registerQuoteTools } from "./quotes.js";
