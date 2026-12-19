// The Quantum Levers company site: one home page, served only when the request
// arrives on a company address (COMPANY_HOSTS). On any other address this does
// nothing, so the shared space keeps answering there as before.
//
// The page uses no scripts. Logo files are in site/assets (see README there).
//
// Two things besides the page:
// - If the connector's address is on a company address (connectorHost), the
//   connector and the two sign-in discovery files answer there too.
// - redirectOldHosts sends pages asked for at a retired address to the new one.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { esc } from "../quarkboard/auth.js";

const ASSET_DIR = fileURLToPath(new URL("./assets/", import.meta.url));
// Only these names are ever served: the path in the URL is never used to open a file.
const ASSETS = {
  "loud-light.jpg": "image/jpeg",
  "loud-dark.jpg": "image/jpeg",
  "icon.svg": "image/svg+xml",
};

const HEADERS = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

const STYLE = `
:root{color-scheme:light dark;--bg:#fdedcb;--ink:#041c34;--soft:#4a5568;--card:#fff8e6;--line:#041c34;--pop:#e42c2c;--teal:#0b86a3;--gold:#ecac24}
@media(prefers-color-scheme:dark){:root{--bg:#001e41;--ink:#f6ebc8;--soft:#a9b8cf;--card:#062a55;--line:#f6ebc8;--pop:#ecac24;--teal:#16aec8}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:44rem;margin:0 auto;padding:1.5rem 1.25rem 3rem}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.hero{text-align:center}
.hero img{display:block;width:min(30rem,100%);height:auto;margin:0 auto;
-webkit-mask-image:linear-gradient(to right,transparent,#000 3%,#000 97%,transparent),linear-gradient(to bottom,transparent,#000 3%,#000 97%,transparent);
-webkit-mask-composite:source-in;
mask-image:linear-gradient(to right,transparent,#000 3%,#000 97%,transparent),linear-gradient(to bottom,transparent,#000 3%,#000 97%,transparent);
mask-composite:intersect}
.line{margin:.5rem auto 0;max-width:24rem;font-size:1.35rem;line-height:1.3;font-weight:600;text-wrap:balance}
h2{margin:3.5rem 0 1rem;font-size:.8rem;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--soft);text-align:center}
.tiles{list-style:none;margin:0;padding:0;display:grid;gap:1.25rem;grid-template-columns:repeat(auto-fit,minmax(16rem,1fr));justify-content:center}
.tiles:has(> :only-child){grid-template-columns:minmax(0,26rem)}
.tile{display:block;height:100%;padding:1.1rem 1.25rem 1.2rem;background:var(--card);color:inherit;text-decoration:none;
border:2px solid var(--line);border-radius:14px;box-shadow:5px 5px 0 var(--line);transition:transform .12s,box-shadow .12s}
.tile:hover{transform:translate(-2px,-2px);box-shadow:7px 7px 0 var(--line)}
.tile:active{transform:translate(3px,3px);box-shadow:2px 2px 0 var(--line)}
.tile:focus-visible{outline:3px solid var(--teal);outline-offset:4px}
.tile h3{margin:0;font-size:1.2rem;letter-spacing:.04em;text-transform:uppercase}
.tile p{margin:.4rem 0 .9rem;color:var(--soft)}
.go{font-weight:600;color:var(--pop)}
footer{max-width:44rem;margin:0 auto;padding:1.5rem 1.25rem 2.5rem;display:flex;flex-wrap:wrap;gap:.75rem 1.5rem;align-items:center;justify-content:space-between;
border-top:2px solid color-mix(in srgb,var(--line) 18%,transparent);color:var(--soft);font-size:.9rem}
footer svg{display:block;height:1.5rem;width:auto;color:var(--ink)}
footer a{color:inherit}
.lost{text-align:center;padding-top:4rem}.lost a{color:inherit}
@media(prefers-reduced-motion:reduce){.tile{transition:none}}
`;

// What an agent needs at the connector's address: the connector itself and the
// files that say where to sign in. Everything else there is the company site.
const CONNECTOR_PATHS = new Set(["/mcp", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"]);

const hostList = (text) =>
  new Set(
    String(text ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );

// Pages asked for at a retired address (OLD_HOSTS) go to the same page at `to`.
// Connectors made at the old address keep working: the connector, the sign-in
// discovery files and anything that is not a page view are left alone.
export function redirectOldHosts({ env = process.env, to = "" } = {}) {
  const hosts = hostList(env.OLD_HOSTS);
  const keep = (path) => path === "/healthz" || path === "/mcp" || path.startsWith("/mcp/") || path.startsWith("/.well-known/") || path.startsWith("/github");
  return {
    hosts: [...hosts],
    mount(app) {
      if (!hosts.size || !to) return;
      app.use((req, res, next) => {
        if (!hosts.has(String(req.hostname ?? "").toLowerCase())) return next();
        if ((req.method !== "GET" && req.method !== "HEAD") || keep(req.path)) return next();
        res.redirect(301, to + req.originalUrl);
      });
    },
  };
}

export function createSite({ env = process.env, quarkboardUrl = "", connectorHost = "" } = {}) {
  const hosts = hostList(env.COMPANY_HOSTS ?? "quantumlevers.com,www.quantumlevers.com");
  const assets = Object.fromEntries(Object.keys(ASSETS).map((name) => [name, readFileSync(ASSET_DIR + name)]));
  // The one-colour logo goes into the page itself, so it takes the page's text colour.
  const quietLogo = readFileSync(ASSET_DIR + "quiet-oneline.svg", "utf8")
    .replace(/<svg([^>]*?)\swidth="[^"]*"\sheight="[^"]*"/, "<svg$1")
    .replace("<svg", '<svg role="img" aria-label="Quantum Levers"');
  const contact = env.CONTACT_EMAIL ? `<a href="mailto:${esc(env.CONTACT_EMAIL)}">${esc(env.CONTACT_EMAIL)}</a>` : "";

  const shell = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<meta name="description" content="Quantum Levers is a small software workshop.">
<link rel="icon" href="/assets/icon.svg" type="image/svg+xml"><style>${STYLE}</style></head><body>${body}
<footer>${quietLogo}${contact}</footer></body></html>`;

  const tiles = quarkboardUrl
    ? `<h2>On the bench</h2><ul class="tiles">
<li><a class="tile" href="${esc(quarkboardUrl)}"><h3>Quarkboard</h3>
<p>A shared board where you and your AI agents keep plans, notes and files together.</p>
<span class="go">Open Quarkboard →</span></a></li></ul>`
    : "";

  const home = shell(
    "Quantum Levers",
    `<main><section class="hero"><h1 class="vh">Quantum Levers</h1>
<picture><source srcset="/assets/loud-dark.jpg" media="(prefers-color-scheme: dark)">
<img src="/assets/loud-light.jpg" width="1024" height="1024" alt="The Quantum Levers logo: a control box with two ball-topped levers, a rocket and a ringed planet."></picture>
<p class="line">Small machines for moving large things.</p></section>
${tiles}</main>`,
  );
  const lost = shell("Not found · Quantum Levers", `<main class="lost"><h1>Nothing on this shelf</h1><p><a href="/">Back to Quantum Levers</a></p></main>`);

  const html = (res, status, body) => res.status(status).set({ ...HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" }).send(body);

  function handle(req, res, next) {
    const host = String(req.hostname ?? "").toLowerCase();
    if (!hosts.has(host)) return next();
    if (req.path === "/healthz") return next();
    // www goes to the bare address when both are ours.
    if (host.startsWith("www.") && hosts.has(host.slice(4))) return res.redirect(301, `https://${host.slice(4)}${req.originalUrl}`);
    if (host === connectorHost && CONNECTOR_PATHS.has(req.path)) return next();
    if (req.method !== "GET" && req.method !== "HEAD") return html(res, 404, lost);
    if (req.path === "/") return html(res, 200, home);
    const name = req.path.startsWith("/assets/") ? req.path.slice("/assets/".length) : "";
    if (Object.hasOwn(assets, name)) {
      return res.status(200).set({ ...HEADERS, "content-type": ASSETS[name], "cache-control": "public, max-age=86400" }).send(assets[name]);
    }
    return html(res, 404, lost);
  }

  return {
    hosts: [...hosts],
    mount(app) {
      app.use(handle);
    },
  };
}
