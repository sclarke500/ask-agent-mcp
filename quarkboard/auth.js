// Sign-in for Quarkboard (the shared space).
//
// A person adds one connector URL (<public url>/mcp) to their agent. The agent
// is sent here, the person signs in, and that is the whole setup: the first
// sign-in creates their account, the agent they connected becomes a participant
// acting for them, and any project that invited their email address is joined.
//
// This file is the OAuth 2.1 authorization server the MCP spec asks for (the
// SDK supplies the endpoints; this supplies storage and the sign-in pages), with
// the person's identity checked by Google. Nothing here is specific to Google
// beyond one small block, so another provider can be added beside it.
//
// Stored in the database: registered clients, half-finished sign-ins, one-time
// codes, and tokens. Codes and tokens are stored only as hashes.

import express from "express";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_S = 90 * 24 * 60 * 60;
const TX_TTL_S = 15 * 60;
const CODE_TTL_S = 5 * 60;
const COOKIE = "acl_signin";

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const rand = (n = 32) => randomBytes(n).toString("base64url");
// Where Quarkboard's own pages live on the site. The account, sign-in and privacy pages are at the root.
export const QB = "/quarkboard";
// Tab and home-screen icons, for the <head> of every page. The files are served by site/.
export const ICON_LINKS = `<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="32x32"><link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">`;
// Lettering drawn as outlines, put into the page itself so it takes the page's text colour.
const lettering = (file, label) =>
  readFileSync(fileURLToPath(new URL(`../site/assets/${file}`, import.meta.url)), "utf8").replace("<svg", `<svg role="img" aria-label="${label}"`);
const QL_WORDS = lettering("ql-wordmark-stacked.svg", "Quantum Levers");
export const QB_WORDS = lettering("qb-wordmark.svg", "Quarkboard");
// The colour mark beside it, with its own drawing for dark pages.
const QL_MARK = `<picture><source srcset="/assets/mark-dark.svg" media="(prefers-color-scheme: dark)"><img src="/assets/favicon.svg" width="40" height="40" alt=""></picture>`;

// Google's "G", for the sign-in button.
const GOOGLE_G = `<svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`;
// A link drawn as Google's own sign-in button.
export const googleButton = (href, label = "Sign in with Google") => `<a class="gbtn" href="${esc(href)}">${GOOGLE_G}<span>${esc(label)}</span></a>`;
// What opens the sign-in box in the header, for a button anywhere on a page that has one.
export const SIGNIN_BOX = "signin-box";

// The site's one theme: its colours, in light and dark, and the header and footer every page carries.
export const THEME_CSS = `
:root{color-scheme:light dark;--bg:#faf9f6;--card:#fff;--ink:#0b1f3a;--soft:#5a6473;--line:#dedbd3;--edge:#b9b5ab;--pop:#d92d2d;--on-pop:#fff;--teal:#0b86a3;--on-ink:#fff;--cream:#fdedcb}
@media(prefers-color-scheme:dark){:root{--bg:#0a1a30;--card:#10243f;--ink:#eef1f6;--soft:#a3b1c6;--line:#25395a;--edge:#3d5680;--pop:#ff6b5e;--on-pop:#0a1a30;--teal:#16aec8;--on-ink:#0a1a30;--cream:#001e41}}
:root{--hair:color-mix(in srgb,var(--ink) 12%,transparent);--wash:color-mix(in srgb,var(--ink) 6%,transparent)}
*{box-sizing:border-box}
html{scroll-padding-top:5rem}
header.top{position:sticky;top:0;z-index:20;background:var(--card);border-bottom:1px solid var(--line)}
header.top .in{max-width:64rem;margin:0 auto;padding:.55rem 1.25rem;display:flex;align-items:center;gap:.9rem}
header.top .logo{display:flex;align-items:center;gap:.55rem;color:var(--ink);text-decoration:none}
header.top .logo img{display:block;width:2.5rem;height:2.5rem}header.top .logo svg{display:block;height:1.9rem;width:auto}
header.top .sep{width:1px;height:1.75rem;background:var(--edge)}
header.top .section{display:flex;align-items:center;gap:.5rem;color:var(--ink);text-decoration:none}
header.top .section img{display:block;width:2.3rem;height:2.3rem}header.top .section img.tile{border-radius:8px}
header.top .section .txt{font-size:1rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase}header.top .section svg{display:block;height:.95rem;width:auto}
header.top nav{margin-left:auto;position:relative;font-size:.92rem}header.top form{margin:0}
header.top .who{display:inline-block;width:2rem;height:2rem;line-height:2rem;border-radius:50%;background:var(--ink);color:var(--on-ink);text-align:center;font-size:.75rem;font-weight:700;margin:0}
header.top details.user{margin:0;padding:0;border:0;background:none}
header.top details.user>summary{display:flex;align-items:center;gap:.5rem;padding:.2rem .55rem .2rem .2rem;border:1px solid transparent;border-radius:999px;cursor:pointer;list-style:none;user-select:none}
header.top details.user>summary::-webkit-details-marker{display:none}
header.top details.user>summary:hover,header.top details.user[open]>summary{border-color:var(--edge);background:var(--bg)}
header.top details.user>summary::after{content:"";width:.4rem;height:.4rem;margin:-.2rem .1rem 0 .1rem;border:solid var(--soft);border-width:0 1.5px 1.5px 0;transform:rotate(45deg)}
header.top .menu{position:absolute;right:0;top:calc(100% + .45rem);z-index:5;min-width:11rem;padding:.35rem;background:var(--card);border:1px solid var(--edge);border-radius:10px;box-shadow:0 8px 24px rgb(0 0 0/.12)}
header.top .menu a,header.top .menu button{display:block;width:100%;margin:0;padding:.5rem .7rem;border:0;border-radius:6px;background:none;color:var(--ink);font:inherit;font-weight:400;text-align:left;text-decoration:none;cursor:pointer}
header.top .menu a:hover,header.top .menu button:hover{background:var(--wash)}
header.top button.signin{display:block;width:auto;margin:0;padding:.4rem 1rem;border:0;border-radius:8px;background:var(--ink);color:var(--on-ink);font:inherit;font-weight:600;cursor:pointer}
a.gbtn{display:flex;align-items:center;justify-content:center;gap:.7rem;width:100%;margin-top:.75rem;padding:.65rem 1rem;border:1px solid #747775;border-radius:8px;background:#fff;color:#1f1f1f;font:inherit;font-weight:500;text-decoration:none;transition:background .12s,box-shadow .12s}
a.gbtn:hover{background:#f4f6f9;box-shadow:0 1px 3px rgb(0 0 0/.15)}a.gbtn svg{flex:none}
.signin-box{position:fixed;inset:0;margin:auto;width:min(24rem,calc(100vw - 2rem));height:fit-content;padding:2.25rem 2rem 1.75rem;border:1px solid var(--edge);border-radius:16px;background:var(--card);color:var(--ink);box-shadow:0 24px 70px rgb(0 0 0/.3);text-align:center;font-size:1rem}
.signin-box::backdrop{background:rgb(6 18 36/.55)}
.signin-box img{display:block;width:3.25rem;height:3.25rem;margin:0 auto .9rem}
.signin-box .t{margin:0;font-size:1.3rem;font-weight:650;letter-spacing:-.01em}.signin-box .d{margin:.5rem 0 1.25rem;color:var(--soft);font-size:.95rem}
.signin-box .x{position:absolute;top:.6rem;right:.6rem;display:block;width:2rem;height:2rem;margin:0;padding:0;border:0;border-radius:50%;background:none;color:var(--soft);font-size:1.4rem;line-height:1;cursor:pointer}
.signin-box .x:hover{background:var(--wash);color:var(--ink)}
footer.foot{max-width:64rem;margin:2.5rem auto 2rem;padding:0 1.25rem;display:flex;flex-wrap:wrap;gap:.4rem 1.25rem;color:var(--soft);font-size:.85rem}footer.foot a{color:inherit}
@media(max-width:36rem){header.top .name{display:none}header.top .logo img{width:2.1rem;height:2.1rem}header.top .logo svg{height:1.6rem}header.top .section img{width:1.9rem;height:1.9rem}header.top .section svg{height:.75rem}header.top .in{gap:.55rem;padding:.5rem .9rem}}
`;

// The header on every page: the company logo, then the section the page belongs to, drawn the same way (its icon and its name),
// and on the right who is signed in, which opens a small menu. The menu is a <details>, so it needs no script.
// user: the signed-in session ({ me, csrf }), or null. section: "quarkboard" (or true) on Quarkboard's pages, "gadgets" and "agents" on those pages.
// signin: the address that starts a website sign-in, for the Sign in button and its box when nobody is signed in; "" for neither.
export function siteHeader({ user = null, section = false, signin = "" } = {}) {
  const initials = (name) => String(name).split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0].toUpperCase()).join("");
  const nav = user
    ? `<details class="user"><summary aria-label="Your account: ${esc(user.me.name)}"><span class="who" aria-hidden="true">${esc(initials(user.me.name))}</span><span class="name">${esc(user.me.name)}</span></summary>
<div class="menu"><a href="/account">Account</a><a href="/agents">Agents</a><a href="/gadgets">Gadgets</a>
<form method="post" action="/signout"><input type="hidden" name="csrf" value="${esc(user.csrf)}"><button>Sign out</button></form></div></details>`
    : signin
      ? // A button that opens the sign-in box over the page. It is a popover, so it needs no script,
        // and it closes on Escape or a click outside it.
        `<button class="signin" popovertarget="${SIGNIN_BOX}">Sign in</button>
<div class="signin-box" id="${SIGNIN_BOX}" popover><button class="x" popovertarget="${SIGNIN_BOX}" popovertargetaction="hide" aria-label="Close">×</button>
<img src="/assets/favicon.svg" width="52" height="52" alt=""><p class="t">Sign in to Quantum Levers</p>
<p class="d">One account for Quarkboard and your agents. If you are new, this creates your account.</p>
${googleButton(`${signin}${signin.includes("?") ? "&" : "?"}with=google`)}</div>`
      : "";
  // There is no drawn GADGETS lettering yet, so that name is set in the page's type.
  const crumb =
    section === "gadgets"
      ? `<span class="sep" aria-hidden="true"></span><a class="section" href="/gadgets"><img class="tile" src="/assets/gadgets.jpg" width="36" height="36" alt=""><span class="txt">Gadgets</span></a>`
      : section === "agents"
        ? `<span class="sep" aria-hidden="true"></span><a class="section" href="/agents"><img class="tile" src="/assets/agents.svg" width="36" height="36" alt=""><span class="txt">Agents</span></a>`
        : section
        ? `<span class="sep" aria-hidden="true"></span><a class="section" href="${QB}"><img src="/assets/qb-favicon.svg" width="36" height="36" alt="">${QB_WORDS}</a>`
        : "";
  return `<header class="top"><div class="in"><a class="logo" href="/">${QL_MARK}${QL_WORDS}</a>${crumb}${nav ? `<nav aria-label="Account">${nav}</nav>` : ""}</div></header>`;
}
export const siteFooter = (extra = "") => `<footer class="foot"><span>Quantum Levers</span><a href="/privacy">Privacy</a>${extra}</footer>`;
export const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const sameHash = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const isLocal = (url) => ["localhost", "127.0.0.1"].includes(new URL(url).hostname);

// Sends a page in the site's theme, under the site header.
// user: the signed-in session ({ me, csrf }), taken from res.locals.user unless given.
// full: a page-wide layout with no sheet, for the project cards. wide: a wider sheet.
// css: extra styles for this page alone.
// section: "gadgets" or "agents" for those pages, which are company pages with their own name beside the logo.
// company: a page of the account or of sign-in, not of Quarkboard. Quarkboard's pages show
// "Quarkboard" beside the logo. Signed-out pages are company pages unless told otherwise.
export function page(res, status, title, body, { wide = false, full = false, css = "", company = null, section = null, imagesFrom = null, user = res.locals?.user ?? null } = {}) {
  company ??= !user;
  const header = siteHeader({ user, section: section ?? !company, signin: company ? "" : `/signin/web?to=quarkboard` });
  res
    .status(status)
    .set({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; img-src 'self'${imagesFrom ? ` ${imagesFrom}` : ""}`,
      "referrer-policy": "no-referrer",
    })
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · ${company ? "Quantum Levers" : "Quarkboard"}</title>${ICON_LINKS}
<style>${THEME_CSS}
body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:var(--bg);color:var(--ink)}
main{max-width:26rem;margin:7vh auto 0;padding:2rem;background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:0 1px 2px rgb(0 0 0/.04)}
h1{font-size:1.3rem;letter-spacing:-.01em;margin:0 0 1rem}p{margin:.75rem 0}.muted{color:var(--soft);font-size:.9rem}
a.btn,button{display:block;width:100%;margin-top:.75rem;padding:.65rem 1rem;border-radius:8px;
border:1px solid var(--ink);background:var(--ink);color:var(--on-ink);font:inherit;font-weight:600;text-align:center;text-decoration:none;cursor:pointer}
button.quiet,a.btn.quiet{background:transparent;color:var(--ink);border-color:var(--edge)}button.quiet:hover,a.btn.quiet:hover{border-color:var(--ink)}
a.btn:focus-visible,button:focus-visible,a:focus-visible,input:focus-visible{outline:3px solid var(--teal);outline-offset:2px}
main.wide{max-width:44rem;margin-top:2rem}h2{font-size:1.05rem;margin:2rem 0 .5rem;padding-top:1rem;border-top:1px solid var(--hair)}
ul{padding-left:1.1rem;margin:.5rem 0}li{margin:.35rem 0}code{background:var(--wash);padding:.1rem .35rem;border-radius:4px;font-size:.9em;word-break:break-all}
.row{display:flex;gap:.5rem;align-items:center;flex-wrap:wrap;margin:.5rem 0}.row form{margin:0}.row .grow{flex:1;min-width:10rem}
.row button,.row a.btn{width:auto;margin:0;padding:.35rem .8rem;font-size:.9rem}.row input{width:auto;margin:0;padding:.4rem .5rem;font-size:.9rem}
a{color:var(--ink)}
h3{font-size:.95rem;margin:1.25rem 0 .25rem}details{border:1px solid var(--hair);border-radius:8px;padding:.6rem .8rem;margin:.4rem 0}
summary{cursor:pointer}.fold{background:var(--wash)}.fold details{background:var(--card)}.topic{margin:.75rem 0}.body{scroll-margin-top:6rem}
ul.waiting{list-style:none;padding:0}ul.waiting li{padding:.5rem 0;margin:0;border-bottom:1px solid var(--hair)}
ul.cards{list-style:none;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(15rem,1fr));gap:1.1rem}
.card{position:relative;display:flex;flex-direction:column;margin:0;padding:.9rem 1rem;border:1px solid var(--line);border-radius:10px;transition:border-color .12s}
.card:hover{border-color:var(--ink)}.card.todo{box-shadow:inset 0 3px 0 var(--pop)}
.card h3{margin:0;font-size:1.05rem}.card p{margin:.4rem 0 0}.card h3 a{text-decoration:none}.card h3 a::after{content:"";position:absolute;inset:0;border-radius:10px}
.next{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}.card .foot{margin-top:auto;padding-top:.75rem;display:flex;justify-content:space-between;align-items:end;gap:.5rem}
.who{display:inline-block;width:1.8rem;height:1.8rem;line-height:1.8rem;border-radius:50%;background:var(--wash);color:var(--ink);text-align:center;font-size:.75rem;font-weight:600;margin-left:.2rem}
@media(max-width:36rem){main.wide{margin:0;padding:1.25rem;border-radius:0;box-shadow:none;border-width:0 0 1px}ul.cards{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;margin:.5rem -1.25rem;padding:0 1.25rem .6rem;scroll-padding:1.25rem}.card{flex:0 0 82%;scroll-snap-align:start}}
.tag{font-size:.75rem;padding:.1rem .45rem;border-radius:99px;border:1px solid var(--hair);color:var(--soft);white-space:nowrap}.tag.strong{background:var(--ink);border-color:var(--ink);color:var(--on-ink);font-weight:600}.tag.pop{background:var(--pop);border-color:var(--pop);color:var(--on-pop)}
.body{white-space:pre-wrap;margin:.75rem 0;font-size:.95rem}
table{border-collapse:collapse;width:100%;font-size:.9rem}th,td{text-align:left;vertical-align:top;padding:.4rem .5rem;border-bottom:1px solid var(--hair)}
input{width:100%;padding:.6rem;margin-top:.5rem;font:inherit;color:var(--ink);background:var(--card);border:1px solid var(--edge);border-radius:8px}input::placeholder{color:var(--soft)}
.doc{margin:1rem 0;overflow-x:auto;overflow-wrap:anywhere}.doc h1{font-size:1.3rem;margin:1.5rem 0 .5rem}.doc h2{font-size:1.1rem}.doc h3{font-size:1rem}.doc table{width:auto;overflow-wrap:normal}
pre{background:var(--wash);border:1px solid var(--hair);border-radius:8px;padding:.75rem;font-size:.85rem;overflow-x:auto}pre.doc{white-space:pre-wrap}pre code{background:none;padding:0;word-break:normal}
blockquote{margin:.75rem 0;padding-left:.9rem;border-left:3px solid var(--hair);color:var(--soft)}.doc hr{border:0;border-top:1px solid var(--hair)}
.diff ins{background:color-mix(in srgb,#2e9d4f 28%,transparent);text-decoration:none}.diff del{background:color-mix(in srgb,#e42c2c 24%,transparent);text-decoration:none}
main.full{max-width:64rem;margin:1.75rem auto 0;padding:0 1.25rem;background:none;border:0;box-shadow:none;border-radius:0}
main.full h1{font-size:1.5rem}main.full .card{background:var(--card)}main.full .panel{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:.25rem 1rem}main.full ul.waiting li:last-child{border-bottom:0}
main.full h2{border-top:0;padding-top:0;margin:1.75rem 0 .6rem}
@media(prefers-reduced-motion:reduce){.card{transition:none}}
${css}</style></head><body>${header}<main${full ? ' class="full"' : wide ? ' class="wide"' : ""}>${body}</main>${siteFooter()}</body></html>`);
}

export async function createAuth({ db, core, store, env = process.env, fetch: fetchFn = globalThis.fetch, now = () => Date.now() }) {
  const publicUrl = (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
  if (!publicUrl) {
    console.log("sign-in: off (PUBLIC_URL not set)");
    return null;
  }
  const google = env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET ? { id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET } : null;
  // A type-your-own-name sign-in for local testing. It can never be on for a public address.
  const dev = env.SPACE_DEV_SIGNIN === "1" && isLocal(publicUrl);
  if (!google && !dev) {
    console.log("sign-in: off (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET not set)");
    return null;
  }

  const clients = db.collection("oauth_clients");
  const txs = db.collection("oauth_tx");
  const codes = db.collection("oauth_codes");
  const tokens = db.collection("oauth_tokens");
  const participants = db.collection("participants");
  await txs.createIndex({ createdAt: 1 }, { expireAfterSeconds: TX_TTL_S });
  await codes.createIndex({ createdAt: 1 }, { expireAfterSeconds: CODE_TTL_S });
  await tokens.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await participants.createIndex({ "idp.provider": 1, "idp.sub": 1 }, { unique: true, sparse: true });

  // One log line per sign-in event. Ids only: no email addresses, codes or tokens.
  const note = (type, fields) => console.log(JSON.stringify({ signin: true, at: new Date(now()).toISOString(), type, ...fields }));

  const fresh = (doc, ttlS) => doc && now() - doc.createdAt.getTime() < ttlS * 1000;

  async function issueTokens(clientId, participantId, scopes) {
    const access = rand();
    const refresh = rand();
    const t = now();
    await tokens.insertMany([
      { _id: sha(access), type: "access", clientId, participantId, scopes, expiresAt: new Date(t + ACCESS_TTL_S * 1000) },
      { _id: sha(refresh), type: "refresh", clientId, participantId, scopes, expiresAt: new Date(t + REFRESH_TTL_S * 1000) },
    ]);
    return { access_token: access, token_type: "bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(" ") };
  }

  const provider = {
    clientsStore: {
      async getClient(id) {
        const d = await clients.findOne({ _id: id });
        if (!d) return undefined;
        const { _id, ...client } = d;
        return client;
      },
      async registerClient(client) {
        const clean = { ...client, client_name: String(client.client_name ?? "An agent").slice(0, 80) };
        await clients.insertOne({ _id: clean.client_id, ...clean });
        return clean;
      },
    },

    // Step 1: the agent sends the person here. Park the request and show sign-in.
    async authorize(client, params, res) {
      const tx = rand();
      await txs.insertOne({
        _id: tx,
        clientId: client.client_id,
        clientName: client.client_name ?? "An agent",
        redirectUri: params.redirectUri,
        state: params.state ?? null,
        codeChallenge: params.codeChallenge,
        scopes: params.scopes ?? [],
        resource: params.resource?.href ?? null,
        createdAt: new Date(now()),
      });
      res.redirect(302, `/signin?tx=${tx}`);
    },

    async challengeForAuthorizationCode(client, code) {
      const d = await codes.findOne({ _id: sha(code) });
      if (!fresh(d, CODE_TTL_S) || d.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
      return d.codeChallenge;
    },

    async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
      const d = await codes.findOneAndDelete({ _id: sha(code) }); // one use only
      const doc = d && d.clientId ? d : d?.value;
      if (!fresh(doc, CODE_TTL_S) || doc.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
      if (redirectUri && redirectUri !== doc.redirectUri) throw new InvalidGrantError("redirect_uri does not match");
      return issueTokens(client.client_id, doc.participantId, doc.scopes);
    },

    async exchangeRefreshToken(client, refreshToken) {
      const d = await tokens.findOneAndDelete({ _id: sha(refreshToken), type: "refresh" }); // rotated on every use
      const doc = d && d.clientId ? d : d?.value;
      if (!doc || doc.clientId !== client.client_id || doc.expiresAt.getTime() < now()) throw new InvalidGrantError("Invalid refresh token");
      return issueTokens(client.client_id, doc.participantId, doc.scopes);
    },

    async verifyAccessToken(token) {
      const d = await tokens.findOne({ _id: sha(token), type: "access" });
      if (!d || d.expiresAt.getTime() < now()) throw new InvalidTokenError("Invalid or expired token");
      return {
        token,
        clientId: d.clientId,
        scopes: d.scopes,
        expiresAt: Math.floor(d.expiresAt.getTime() / 1000),
        extra: { participantId: d.participantId },
      };
    },

    async revokeToken(client, request) {
      await tokens.deleteOne({ _id: sha(request.token), clientId: client.client_id });
    },
  };

  // ---- people and their agents ------------------------------------------

  async function freeId(base) {
    const root = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "person";
    for (let n = 1; ; n++) {
      const id = n === 1 ? root : `${root}${n}`;
      if (!(await participants.findOne({ _id: id }))) return id;
    }
  }

  // The first sign-in is the sign-up.
  async function findOrCreatePerson({ provider: idpName, sub, email, name }) {
    const existing = await participants.findOne({ "idp.provider": idpName, "idp.sub": sub });
    if (existing) return { id: existing._id, name: existing.name, email: existing.email, isNew: false };
    const id = await freeId(String(name || email).split(/[\s@]/)[0]);
    const doc = { person: id, kind: "person", name: String(name || email).slice(0, 80), email: email.toLowerCase(), idp: { provider: idpName, sub } };
    await participants.insertOne({ _id: id, ...doc, createdAt: new Date(now()) });
    return { id, name: doc.name, email: doc.email, isNew: true };
  }

  // One agent participant per person per kind of agent ("Claude", "ChatGPT").
  async function findOrCreateAgent(person, clientName) {
    const slug = clientName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "agent";
    const id = `${person.id}-${slug}`;
    await participants.updateOne(
      { _id: id },
      // The name is set once: the person may have renamed the agent since.
      { $set: { person: person.id, kind: "agent" }, $unset: { disconnectedAt: "" }, $setOnInsert: { name: clientName, createdAt: new Date(now()) } },
      { upsert: true },
    );
    return { id, person: person.id, kind: "agent", name: clientName };
  }

  // ---- sign-in pages -----------------------------------------------------

  const router = express.Router();
  const form = express.urlencoded({ extended: false });
  const hooks = { webSignedIn: (_person, res, _next) => res.redirect(302, "/") };

  // Starts a sign-in to the website itself. ?to=quarkboard lands there afterwards; otherwise the front page.
  // ?with=google skips our own sign-in page and goes straight to Google: the site's sign-in box has already asked.
  router.get("/signin/web", async (req, res) => {
    const tx = rand();
    await txs.insertOne({ _id: tx, web: true, next: req.query.to === "quarkboard" ? QB : "/", clientName: "the Quantum Levers website", createdAt: new Date(now()) });
    if (req.query.with === "google" && google) {
      await bindBrowser(tx, res);
      return res.redirect(302, googleUrl(tx));
    }
    res.redirect(302, `/signin?tx=${tx}`);
  });
  // Ties a half-finished sign-in to this browser with a cookie, so nobody else can finish it.
  async function bindBrowser(id, res) {
    const secret = rand(16);
    await txs.updateOne({ _id: id }, { $set: { browser: sha(secret) } });
    res.cookie(COOKIE, secret, { httpOnly: true, sameSite: "lax", secure: publicUrl.startsWith("https:"), maxAge: TX_TTL_S * 1000, path: "/signin" });
  }
  // Where Google asks who this is. It hands our sign-in id back as "state".
  const googleUrl = (id) => {
    const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    u.search = new URLSearchParams({
      client_id: google.id,
      redirect_uri: `${publicUrl}/signin/google/callback`,
      response_type: "code",
      scope: "openid email profile",
      state: id,
      prompt: "select_account",
    }).toString();
    return u.href;
  };
  const cookieOf = (req) => /(?:^|;\s*)acl_signin=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] ?? "";

  // Loads a half-finished sign-in and checks it belongs to this browser.
  async function loadTx(req, res, { bind = false, id: given } = {}) {
    const id = String(given ?? req.query.tx ?? req.body?.tx ?? "");
    const tx = id ? await txs.findOne({ _id: id }) : null;
    if (!fresh(tx, TX_TTL_S)) {
      page(res, 400, "Sign-in expired", "<h1>This sign-in has expired</h1><p>Go back to your agent and connect again.</p>");
      return null;
    }
    if (bind) {
      await bindBrowser(id, res);
    } else if (!tx.browser || !sameHash(tx.browser, sha(cookieOf(req)))) {
      page(res, 400, "Sign-in problem", "<h1>This sign-in was started in a different browser</h1><p>Go back to your agent and connect again.</p>");
      return null;
    }
    return tx;
  }

  router.get("/signin", async (req, res) => {
    const tx = await loadTx(req, res, { bind: true });
    if (!tx) return;
    const q = `tx=${encodeURIComponent(tx._id)}`;
    page(
      res,
      200,
      "Sign in",
      (tx.web
        ? `<h1>Sign in to Quantum Levers</h1><p>One account for Quarkboard and your connected agents. If you are new, this creates your account.</p>`
        : `<h1>Connect ${esc(tx.clientName)} to Quarkboard</h1>
<p>Sign in so ${esc(tx.clientName)} can read and post in your Quarkboard projects on your behalf. If you are new, this creates your account.</p>`) +
        `
${google ? googleButton(`/signin/google?${q}`, "Continue with Google") : ""}
${dev ? `<form method="post" action="/signin/dev"><input type="hidden" name="tx" value="${esc(tx._id)}">
<p class="muted">Local test sign-in</p><input name="email" type="email" placeholder="email" required><input name="name" placeholder="name" required>
<button>Continue (test)</button></form>` : ""}`,
    );
  });

  async function signedIn(tx, identity, res) {
    const person = await findOrCreatePerson(identity);
    note(person.isNew ? "account_created" : "signed_in", { person: person.id, via: identity.provider, client: tx.clientName });
    if (tx.web) {
      // A sign-in to the website, not an agent connecting: no consent step, no code.
      await txs.deleteOne({ _id: tx._id });
      res.clearCookie(COOKIE, { path: "/signin" });
      return hooks.webSignedIn(person, res, tx.next === QB ? QB : "/");
    }
    await txs.updateOne({ _id: tx._id }, { $set: { personId: person.id } });
    res.redirect(302, `/signin/consent?tx=${encodeURIComponent(tx._id)}`);
  }

  if (google) {
    const callback = `${publicUrl}/signin/google/callback`;
    router.get("/signin/google", async (req, res) => {
      const tx = await loadTx(req, res);
      if (!tx) return;
      res.redirect(302, googleUrl(tx._id));
    });

    router.get("/signin/google/callback", async (req, res) => {
      // Google hands our sign-in id back as "state".
      const tx = await loadTx(req, res, { id: req.query.state ?? "" });
      if (!tx) return;
      try {
        if (!req.query.code) throw new Error("no code");
        const tokenRes = await fetchFn("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code: String(req.query.code),
            client_id: google.id,
            client_secret: google.secret,
            redirect_uri: callback,
            grant_type: "authorization_code",
          }),
        });
        if (!tokenRes.ok) throw new Error(`token ${tokenRes.status}`);
        const { access_token } = await tokenRes.json();
        const infoRes = await fetchFn("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: `Bearer ${access_token}` } });
        if (!infoRes.ok) throw new Error(`userinfo ${infoRes.status}`);
        const info = await infoRes.json();
        if (!info.sub || !info.email || info.email_verified !== true) throw new Error("unverified");
        await signedIn(tx, { provider: "google", sub: String(info.sub), email: String(info.email), name: info.given_name || info.name }, res);
      } catch (err) {
        note("google_failed", { reason: String(err?.message ?? "error").slice(0, 60), client: tx.clientName });
        page(res, 400, "Sign-in problem", "<h1>Google sign-in did not complete</h1><p>Go back to your agent and connect again.</p>");
      }
    });
  }

  if (dev) {
    router.post("/signin/dev", form, async (req, res) => {
      const tx = await loadTx(req, res);
      if (!tx) return;
      const email = String(req.body.email ?? "").trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+$/.test(email)) return page(res, 400, "Sign-in problem", "<h1>That email does not look right</h1>");
      await signedIn(tx, { provider: "dev", sub: email, email, name: String(req.body.name ?? "").trim() }, res);
    });
  }

  router.get("/signin/consent", async (req, res) => {
    const tx = await loadTx(req, res);
    if (!tx) return;
    const person = tx.personId && (await participants.findOne({ _id: tx.personId }));
    if (!person) return page(res, 400, "Sign-in problem", "<h1>Sign in first</h1><p>Go back to your agent and connect again.</p>");
    let host = tx.redirectUri;
    try {
      host = new URL(tx.redirectUri).host || tx.redirectUri;
    } catch {}
    page(
      res,
      200,
      "Allow access",
      `<h1>Let ${esc(tx.clientName)} act for you?</h1>
<p>Signed in as <strong>${esc(person.name)}</strong> (${esc(person.email)}).</p>
<p>${esc(tx.clientName)} will be able to read your Quarkboard projects and post in them on your behalf. It cannot see anything else of yours.</p>
<p class="muted">You will be sent back to ${esc(host)}. Only continue if you just started connecting an agent yourself.</p>
<form method="post" action="/signin/consent"><input type="hidden" name="tx" value="${esc(tx._id)}">
<button name="action" value="allow">Allow</button><button class="quiet" name="action" value="cancel">Cancel</button></form>`,
    );
  });

  router.post("/signin/consent", form, async (req, res) => {
    const tx = await loadTx(req, res);
    if (!tx) return;
    const back = new URL(tx.redirectUri);
    if (tx.state) back.searchParams.set("state", tx.state);
    await txs.deleteOne({ _id: tx._id });
    res.clearCookie(COOKIE, { path: "/signin" });
    const personDoc = tx.personId && (await participants.findOne({ _id: tx.personId }));
    if (req.body.action !== "allow" || !personDoc) {
      note("cancelled", { person: tx.personId ?? null, client: tx.clientName });
      back.searchParams.set("error", "access_denied");
      return res.redirect(302, back.href);
    }
    const person = { id: personDoc._id, person: personDoc._id, kind: "person", name: personDoc.name, email: personDoc.email };
    const agent = await findOrCreateAgent(person, tx.clientName);
    await core.joinAgent(agent);
    note("agent_connected", { person: person.id, agent: agent.id });
    const code = rand();
    await codes.insertOne({
      _id: sha(code),
      clientId: tx.clientId,
      participantId: agent.id,
      codeChallenge: tx.codeChallenge,
      redirectUri: tx.redirectUri,
      scopes: tx.scopes,
      createdAt: new Date(now()),
    });
    back.searchParams.set("code", code);
    res.redirect(302, back.href);
  });

  const resourceUrl = new URL(`${publicUrl}/mcp`);
  const oauth = mcpAuthRouter({
    provider,
    issuerUrl: new URL(publicUrl),
    resourceServerUrl: resourceUrl,
    resourceName: "Quantum Levers",
  });

  console.log(`sign-in: on (${[google && "google", dev && "local test"].filter(Boolean).join(", ")}) connector URL ${resourceUrl.href}`);

  return {
    hooks,
    publicUrl,
    connectorUrl: resourceUrl.href,
    secureCookies: publicUrl.startsWith("https:"),
    mount(app) {
      app.use(oauth);
      app.use(router);
    },
    bearer: requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl) }),
    async participantFor(authInfo) {
      const id = authInfo?.extra?.participantId;
      return id ? ((await store.participantsByIds([id]))[0] ?? null) : null;
    },
  };
}
