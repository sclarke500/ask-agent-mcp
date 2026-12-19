// Starts the service and decides which tools each connection gets.
//
//   tools/        ask-agent (third-party models through OpenRouter) and market
//                 quotes (Finnhub, Bank of Canada, ECB)
//   quarkboard/   the shared space: its MCP tools, sign-in and website
//   site/         the Quantum Levers home page, on the company's own addresses
//   relay/        the wake relay
//
// The OpenRouter and Finnhub keys live ONLY here (env vars). The owner connects
// to the original tools via a secret path segment: https://your-host/mcp/<AUTH_TOKEN>
// Nobody without the token can burn the credits.

import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mountRelay } from "./relay/route.js";
import { buildToolsServer } from "./tools/index.js";
import { createToolSwitches } from "./tools/switches.js";
import { createSite, redirectOldHosts } from "./site/index.js";
import { initSpace } from "./quarkboard/index.js";
import { createAuth } from "./quarkboard/auth.js";
import { createWeb } from "./quarkboard/web.js";

const PORT = process.env.PORT || 3100;
const AUTH_TOKEN = process.env.AUTH_TOKEN;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const FINNHUB_API_KEY = process.env.FINNHUB_API_KEY;

if (!AUTH_TOKEN || !OPENROUTER_API_KEY || !FINNHUB_API_KEY) {
  console.error("Missing AUTH_TOKEN, OPENROUTER_API_KEY or FINNHUB_API_KEY env vars. Refusing to start.");
  process.exit(1);
}

// The original tools (ask-agent, market quotes), with the owner's keys.
const toolKeys = { openrouterKey: OPENROUTER_API_KEY, finnhubKey: FINNHUB_API_KEY, appUrl: process.env.APP_URL };
const buildOwnerServer = () => buildToolsServer(toolKeys);

// ---------------------------------------------------------------- transport

const app = express();
app.set("trust proxy", 1); // one proxy in front (Render), so rate limits see the real client address
// Wake relay (POST /github). Mounted first: it needs the raw body, before the JSON parser.
mountRelay(app);
app.use(express.json({ limit: "2mb" }));

app.get("/healthz", (_req, res) => res.json({ ok: true }));

// The company home page, on the company's own addresses only. Before the shared
// space, so those addresses never show its pages.
const publicUrl = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
const site = createSite({
  quarkboardUrl: (process.env.QUARKBOARD_URL || publicUrl).replace(/\/+$/, ""),
  // CONNECTOR_URL may put the connector on a company address.
  connectorHost: process.env.CONNECTOR_URL ? new URL(process.env.CONNECTOR_URL).hostname.toLowerCase() : "",
});
site.mount(app);
console.log(`company site: on for ${site.hosts.join(", ")}`);
// Pages at a retired address go to the same page at the current one.
const oldHosts = redirectOldHosts({ to: publicUrl });
oldHosts.mount(app);
if (oldHosts.hosts.length) console.log(`old addresses: ${oldHosts.hosts.join(", ")} send pages to ${publicUrl}`);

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
  (await createWeb({ db: space.db, core: space.core, store: space.store, auth, blobs: space.blobs, tools: toolSwitches })).mount(app);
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

// The connector URL people add: /mcp, with sign-in. Shared-space tools only,
// as the participant the signed-in person connected.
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

// Stateless mode: fresh server + transport per request. No session bookkeeping,
// survives Render restarts and your Starlink dropping mid-conversation.
app.post("/mcp/:token", async (req, res) => {
  // AUTH_TOKEN gets the original tools. A participant's own token (added by
  // script, for development) gets the shared-space tools as that participant.
  const isOwner = req.params.token === AUTH_TOKEN;
  let participant = null;
  try {
    if (!isOwner && space) participant = await space.resolve(req.params.token);
  } catch (err) {
    console.error("Participant lookup failed:", err);
    return res.status(503).json({ error: "unavailable" });
  }
  if (!isOwner && !participant) {
    return res.status(401).json({ error: "unauthorized" });
  }
  let server;
  try {
    server = isOwner ? buildOwnerServer() : await buildSpaceServer(participant);
  } catch (err) {
    console.error("Building the tool list failed:", err);
    return res.status(503).json({ error: "unavailable" });
  }
  await serve(req, res, server);
});

// Stateless server: GET (SSE resume) and DELETE (session teardown) are N/A.
const notAllowed = (_req, res) =>
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed in stateless mode" },
    id: null,
  });
app.get("/mcp", notAllowed);
app.delete("/mcp", notAllowed);
app.get("/mcp/:token", notAllowed);
app.delete("/mcp/:token", notAllowed);

app.listen(PORT, () => {
  console.log(`openrouter-mcp listening on :${PORT}`);
});
