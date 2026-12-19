// Starts the service and decides which tools each connection gets.
//
//   tools/        ask-agent (third-party models through OpenRouter) and market
//                 quotes (Finnhub, Bank of Canada, ECB)
//   quarkboard/   the shared space: its MCP tools, sign-in and website
//   site/         the Quantum Levers home page
//   relay/        the wake relay
//
// The OpenRouter and Finnhub keys live ONLY here (env vars). The one way in is
// the connector at /mcp, behind sign-in. It carries the shared-space tools, and
// the tools that spend those keys only for an account that is offered them and
// has switched them on (tools/switches.js).

import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mountRelay } from "./relay/route.js";
import { createToolSwitches } from "./tools/switches.js";
import { createSite } from "./site/index.js";
import { initSpace } from "./quarkboard/index.js";
import { createAuth } from "./quarkboard/auth.js";
import { createWeb } from "./quarkboard/web.js";

const PORT = process.env.PORT || 3100;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const FINNHUB_API_KEY = process.env.FINNHUB_API_KEY;

if (!OPENROUTER_API_KEY || !FINNHUB_API_KEY) {
  console.error("Missing OPENROUTER_API_KEY or FINNHUB_API_KEY env vars. Refusing to start.");
  process.exit(1);
}

// The keys the optional tools (ask-agent, market quotes) run on.
const toolKeys = { openrouterKey: OPENROUTER_API_KEY, finnhubKey: FINNHUB_API_KEY, appUrl: process.env.APP_URL };

// ---------------------------------------------------------------- transport

const app = express();
app.set("trust proxy", 1); // one proxy in front (Render), so rate limits see the real client address
// Wake relay (POST /github). Mounted first: it needs the raw body, before the JSON parser.
mountRelay(app);
app.use(express.json({ limit: "2mb" }));

app.get("/healthz", (_req, res) => res.json({ ok: true }));

// The company home page at "/".
const publicUrl = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
let web = null; // set once the website is built, below
const site = createSite({ publicUrl, userOf: (req) => web?.sessionOf(req) ?? null });
site.mount(app);

// Shared space (Atlas-backed tools). Null unless MONGODB_URI is set.
const space = await initSpace();
// Sign-in for the shared space. Null unless a public URL and a sign-in provider are set.
const auth = space?.db ? await createAuth({ db: space.db, core: space.core, store: space.store }) : null;
// Which optional tools each person has switched on; their agents get those through the same connector.
const toolSwitches = space?.db ? await createToolSwitches({ db: space.db, keys: toolKeys }) : null;
// The shared-space tools for one participant, plus any optional tools their person switched on.
async function buildSpaceServer(participant) {
  const server = space.buildServer(participant);
  await toolSwitches?.attach(server, participant);
  return server;
}
if (auth) {
  auth.mount(app);
  // The website: home page, privacy page, and each person's own hub page.
  web = await createWeb({ db: space.db, core: space.core, store: space.store, auth, blobs: space.blobs, tools: toolSwitches });
  web.mount(app);
}

async function serve(req, res, server) {
  try {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
    });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request failed:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
}

// The connector URL people add: /mcp, with sign-in. Each request gets a fresh
// server for the participant the signed-in person connected, so there are no
// sessions to lose on a restart.
if (auth) {
  app.post("/mcp", auth.bearer, async (req, res) => {
    let participant = null;
    try {
      participant = await auth.participantFor(req.auth);
    } catch (err) {
      console.error("Participant lookup failed:", err);
      return res.status(503).json({ error: "unavailable" });
    }
    if (!participant) return res.status(401).json({ error: "unauthorized" });
    let server;
    try {
      server = await buildSpaceServer(participant);
    } catch (err) {
      console.error("Building the tool list failed:", err);
      return res.status(503).json({ error: "unavailable" });
    }
    await serve(req, res, server);
  });
}

// Stateless server: GET (SSE resume) and DELETE (session teardown) are N/A.
const notAllowed = (_req, res) =>
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed in stateless mode" },
    id: null,
  });
app.get("/mcp", notAllowed);
app.delete("/mcp", notAllowed);

app.listen(PORT, () => {
  console.log(`quantum-levers listening on :${PORT}`);
});
