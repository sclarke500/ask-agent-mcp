// Mounts the agent-collab-lab wake relay on this server as POST /github.
// It is off unless GITHUB_WEBHOOK_SECRET is set, so the MCP side runs unchanged
// without it. See sclarke500/agent-collab-lab V0.md for what the relay does.

import express from "express";
import { readFileSync } from "node:fs";
import { createRelay, verifySignature } from "./core.mjs";

export function mountRelay(app, { env = process.env, fetch: fetchFn, log } = {}) {
  const secret = env.GITHUB_WEBHOOK_SECRET;
  if (!secret) {
    console.log("wake relay: off (GITHUB_WEBHOOK_SECRET not set)");
    return null;
  }
  const config = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));
  // Optional override, mainly for trying the relay out with a short wait.
  if (env.RELAY_COALESCE_MS) config.options = { ...config.options, coalesceMs: Number(env.RELAY_COALESCE_MS) };
  const write = log ?? ((entry) => console.log(JSON.stringify({ relay: true, at: new Date().toISOString(), ...entry })));
  const relay = createRelay({ config, env, log: write, ...(fetchFn ? { fetch: fetchFn } : {}) });

  // The signature is over the exact bytes GitHub sent, so this route takes the
  // raw body and must be mounted before the app's JSON body parser.
  app.post("/github", express.raw({ type: () => true, limit: "1mb" }), (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifySignature(secret, raw, req.get("x-hub-signature-256"))) {
      write({ type: "bad_signature" });
      return res.status(401).json({ error: "bad_signature" });
    }
    let payload;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      return res.status(400).json({ error: "bad_json" });
    }
    res.status(202).json(
      relay.handleDelivery({
        deliveryId: req.get("x-github-delivery"),
        event: req.get("x-github-event"),
        payload,
      }),
    );
  });

  const agents = config.agents.map((a) => `${a.id}:${env[a.wake?.urlEnv] ? "connected" : "no wake URL"}`);
  console.log(`wake relay: on at POST /github (${agents.join(", ")})`);
  return relay;
}
