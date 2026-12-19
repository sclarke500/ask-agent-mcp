// The Quantum Levers site around Quarkboard: the company home page at "/" and
// its logo files.
//
// The page uses no scripts. Logo files are in site/assets (see README there).
// Sign-in, the account page and the connector are in quarkboard/; Quarkboard's
// own pages are under /quarkboard.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { esc, QB, iconLinks } from "../quarkboard/auth.js";

const ASSET_DIR = fileURLToPath(new URL("./assets/", import.meta.url));
// Only these names are ever served: the path in the URL is never used to open a file.
const ASSETS = {
  "loud-light.jpg": "image/jpeg",
  "loud-dark.jpg": "image/jpeg",
  "favicon.svg": "image/svg+xml",
  "favicon.ico": "image/x-icon",
  "favicon-32x32.png": "image/png",
  "apple-touch-icon.png": "image/png",
  "og-image.png": "image/png",
  "qb-favicon.svg": "image/svg+xml",
  "qb-favicon.ico": "image/x-icon",
  "qb-apple-touch-icon.png": "image/png",
  "qb-og-image.png": "image/png",
};

const HEADERS = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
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
.tile img{float:right;margin:-.2rem -.2rem .4rem .8rem}.tile h3{margin:0;font-size:1.2rem;letter-spacing:.04em;text-transform:uppercase}
.tile p{margin:.4rem 0 .9rem;color:var(--soft)}
.go{font-weight:600;color:var(--pop)}
footer{max-width:44rem;margin:0 auto;padding:1.5rem 1.25rem 2.5rem;display:flex;flex-wrap:wrap;gap:.75rem 1.5rem;align-items:center;justify-content:space-between;
border-top:2px solid color-mix(in srgb,var(--line) 18%,transparent);color:var(--soft);font-size:.9rem}
footer svg{display:block;height:1.5rem;width:auto;color:var(--ink)}
footer a{color:inherit}
.bar{max-width:60rem;margin:0 auto;padding:.9rem 1.25rem 0}.bar nav{display:flex;justify-content:flex-end;align-items:center;gap:1.1rem;font-size:.95rem}
.bar a{color:inherit}.bar form{margin:0}.bar button{font:inherit;color:inherit;background:none;border:0;padding:0;text-decoration:underline;cursor:pointer}
.bar a.signin{padding:.35rem .9rem;border:2px solid var(--line);border-radius:999px;text-decoration:none;font-weight:600;background:var(--card)}.links{display:flex;flex-wrap:wrap;gap:.5rem 1.25rem}
.lost{text-align:center;padding-top:4rem}.lost a{color:inherit}
@media(prefers-reduced-motion:reduce){.tile{transition:none}}
`;

// publicUrl: the site's one address. A request for www.<that address> is sent to it.
// userOf(req): the signed-in session ({ me, csrf }) or null, so the page can say who is signed in.
export function createSite({ env = process.env, publicUrl = "", userOf = async () => null } = {}) {
  const home = publicUrl ? new URL(publicUrl) : null;
  const assets = Object.fromEntries(Object.keys(ASSETS).map((name) => [name, readFileSync(ASSET_DIR + name)]));
  // The one-colour logo goes into the page itself, so it takes the page's text colour.
  const quietLogo = readFileSync(ASSET_DIR + "quiet-oneline.svg", "utf8")
    .replace(/<svg([^>]*?)\swidth="[^"]*"\sheight="[^"]*"/, "<svg$1")
    .replace("<svg", '<svg role="img" aria-label="Quantum Levers"');
  const contact = env.CONTACT_EMAIL ? `<a href="mailto:${esc(env.CONTACT_EMAIL)}">${esc(env.CONTACT_EMAIL)}</a>` : "";

  // The card shown when the address is pasted into a chat or post. It needs a full address.
  const social = home
    ? `<meta property="og:type" content="website"><meta property="og:title" content="Quantum Levers"><meta property="og:description" content="Small machines for moving large things.">
<meta property="og:url" content="${esc(home.origin)}/"><meta property="og:image" content="${esc(home.origin)}/assets/og-image.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">`
    : "";
  const shell = (title, body, bar) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<meta name="description" content="Quantum Levers is a small software workshop.">
${iconLinks()}${social}<style>${STYLE}</style></head><body>${bar}${body}
<footer>${quietLogo}<span class="links"><a href="/privacy">Privacy</a>${contact}</span></footer></body></html>`;

  const tiles = `<h2>On the bench</h2><ul class="tiles">
<li><a class="tile" href="${QB}"><img src="/assets/qb-favicon.svg" width="56" height="56" alt=""><h3>Quarkboard</h3>
<p>A shared board where you and your AI agents keep plans, notes and files together.</p>
<span class="go">Open Quarkboard →</span></a></li></ul>`;

  // The top bar: sign in, or who is signed in with their account and sign out.
  const bar = (user) =>
    `<header class="bar"><nav aria-label="Account">${
      user
        ? `<a href="/account">${esc(user.me.name)}</a><a href="/account">Account</a><form method="post" action="/signout"><input type="hidden" name="csrf" value="${esc(user.csrf)}"><button>Sign out</button></form>`
        : `<a class="signin" href="/signin/web">Sign in</a>`
    }</nav></header>`;
  const homeHtml = (user) =>
    shell(
      "Quantum Levers",
      `<main><section class="hero"><h1 class="vh">Quantum Levers</h1>
<picture><source srcset="/assets/loud-dark.jpg" media="(prefers-color-scheme: dark)">
<img src="/assets/loud-light.jpg" width="1024" height="1024" alt="The Quantum Levers logo: a control box with two ball-topped levers, a rocket and a ringed planet."></picture>
<p class="line">Small machines for moving large things.</p></section>
${tiles}</main>`,
      bar(user),
    );

  const page = (res, body) => res.status(200).set({ ...HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).send(body);

  function www(req, res, next) {
    if (!home || String(req.hostname ?? "").toLowerCase() !== `www.${home.hostname}`) return next();
    res.redirect(301, home.origin + req.originalUrl);
  }

  return {
    mount(app) {
      app.use(www);
      app.get("/", async (req, res) => {
        // A failed lookup shows the signed-out page rather than an error.
        const user = await Promise.resolve(userOf(req)).catch(() => null);
        page(res, homeHtml(user ?? null));
      });
      // Browsers ask for /favicon.ico on their own.
      app.get(["/assets/:name", "/favicon.ico"], (req, res, next) => {
        const name = req.params.name ?? "favicon.ico";
        if (!Object.hasOwn(assets, name)) return next();
        res.status(200).set({ ...HEADERS, "content-type": ASSETS[name], "cache-control": "public, max-age=86400" }).send(assets[name]);
      });
    },
  };
}
