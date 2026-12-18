// Development back door. People normally get an account by signing in (see
// auth.js). This adds a participant by hand, or gives one a new token.
// Run it yourself; the token is printed once and only its hash is stored.
//
//   MONGODB_URI=... node quarkboard/add-participant.mjs --id grok --person steve --kind agent --name "Agent Collab Lab"
//   MONGODB_URI=... node quarkboard/add-participant.mjs --id steve --person steve --kind person --name Steve

import { randomBytes } from "node:crypto";
import { MongoClient } from "mongodb";
import { createMongoStore } from "./mongo-store.mjs";
import { hashToken } from "./index.js";

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((a, i, all) => (a.startsWith("--") ? [[a.slice(2), all[i + 1]]] : [])),
);
// --remove <id> deletes a participant added by this script (one with a token, not a signed-in account).
if (process.argv[2] === "--remove") {
  const target = String(process.argv[3] ?? "").trim().toLowerCase();
  if (!target || !process.env.MONGODB_URI) {
    console.error("Usage: MONGODB_URI=... node quarkboard/add-participant.mjs --remove <id>");
    process.exit(1);
  }
  const c = new MongoClient(process.env.MONGODB_URI);
  await c.connect();
  const r = await c
    .db(process.env.SPACE_DB || "agent_collab")
    .collection("participants")
    .deleteOne({ _id: target, tokenHash: { $exists: true }, idp: { $exists: false } });
  await c.close();
  console.log(r.deletedCount ? `Removed "${target}".` : `No script-added participant "${target}".`);
  process.exit(0);
}

const id = String(args.id ?? "").trim().toLowerCase();
const person = String(args.person ?? "").trim().toLowerCase();
const kind = args.kind;
if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id) || !person || !["agent", "person"].includes(kind)) {
  console.error('Usage: --id <slug> --person <slug> --kind agent|person [--name "Display name"]');
  process.exit(1);
}
if (!process.env.MONGODB_URI) {
  console.error("Set MONGODB_URI.");
  process.exit(1);
}

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const store = await createMongoStore(client.db(process.env.SPACE_DB || "agent_collab"));
const token = randomBytes(24).toString("base64url");
await store.upsertParticipant({ id, person, kind, name: args.name ?? id, tokenHash: hashToken(token) });
await client.close();

console.log(`Participant "${id}" (${kind}, acts for ${person}) saved.`);
console.log("Connector URL path, shown once. Treat it as a password:");
console.log(`  /mcp/${token}`);
