// The Quantum Levers site around Quarkboard: the company home page at "/" and
// its logo files.
//
// The page uses no scripts. Logo files are in site/assets (see README there).
// Sign-in, the account page and the connector are in quarkboard/; Quarkboard's
// own pages are under /quarkboard.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { esc, QB, QB_WORDS, SIGNIN_BOX, ICON_LINKS, THEME_CSS, siteHeader, siteFooter } from "../quarkboard/auth.js";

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
  "mark-dark.svg": "image/svg+xml",
  "gadgets.jpg": "image/jpeg",
  "agents.svg": "image/svg+xml",
};

const HEADERS = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

const STYLE = `${THEME_CSS}
body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.wrap{max-width:64rem;margin:0 auto;padding:0 1.25rem}
img.loud{display:block;width:100%;height:auto;
-webkit-mask-image:linear-gradient(to right,transparent,#000 3%,#000 97%,transparent),linear-gradient(to bottom,transparent,#000 3%,#000 97%,transparent);
-webkit-mask-composite:source-in;
mask-image:linear-gradient(to right,transparent,#000 3%,#000 97%,transparent),linear-gradient(to bottom,transparent,#000 3%,#000 97%,transparent);
mask-composite:intersect}
.line{margin:.5rem auto 0;max-width:26rem;font-size:1.5rem;line-height:1.25;font-weight:650;letter-spacing:-.01em;text-wrap:balance}
.kicker{margin:0;font-size:.78rem;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--soft)}
button.cta{display:inline-block;padding:.7rem 1.5rem;border:0;border-radius:8px;background:var(--ink);color:var(--on-ink);font:inherit;font-weight:600;cursor:pointer}
button:focus-visible{outline:3px solid var(--teal);outline-offset:3px}
a:focus-visible{outline:3px solid var(--teal);outline-offset:3px}
.hero{background:var(--cream);text-align:center;padding:1.5rem 0 3rem;border-bottom:1px solid var(--line)}
.hero picture{display:block;width:min(24rem,100%);margin:0 auto}
.hero .sub{margin:.75rem auto 1.5rem;max-width:32rem;opacity:.8}
.hero .more{display:block;width:fit-content;margin:1.25rem auto 0;color:inherit;font-size:.9rem;opacity:.75}
.about{padding:4.5rem 0;border-bottom:1px solid var(--line)}.about.alt{background:var(--card)}
.about .wrap{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.2fr);gap:3.5rem;align-items:start}
.about h2{margin:.3rem 0 .6rem;font-size:2.1rem;line-height:1.1;letter-spacing:-.02em}
.about .lead{margin:0;font-size:1.15rem;color:var(--soft)}
.about ul{list-style:none;margin:0;padding:0;display:grid;gap:1.4rem}
.about li strong{display:block}.about li p{margin:.15rem 0 0;color:var(--soft)}
.last{text-align:center;padding:4rem 0 1rem}.last p{margin:0 0 1.25rem;font-size:1.25rem;font-weight:600}
.split{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:3.5rem;align-items:center;min-height:calc(100vh - 11rem);padding:2rem 1.25rem}
.plate{background:var(--cream);border-radius:20px;padding:1.25rem 1.5rem 2rem;text-align:center}.plate picture{display:block;width:min(22rem,100%);margin:0 auto}
.plate .line{font-size:1.25rem}
.chans{list-style:none;margin:1rem 0 0;padding:0;display:grid;gap:1rem}
.chan{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:1.25rem;align-items:center;padding:.9rem 1.25rem .9rem .9rem;background:var(--card);color:inherit;text-decoration:none;
border:1px solid var(--edge);border-radius:16px;transition:border-color .12s,box-shadow .12s,transform .12s}
.chan:hover{border-color:var(--ink);box-shadow:0 6px 18px rgb(0 0 0/.08);transform:translateY(-1px)}
.chan p{margin:.45rem 0 0;color:var(--soft);font-size:.95rem}.chan .go{color:var(--soft);font-size:1.4rem}
.pic{display:block;width:5.25rem;height:5.25rem;border-radius:14px;background:#fdedcb;object-fit:contain}.pic.pad{padding:.7rem}
.about .pic{width:7rem;height:7rem;border-radius:18px;margin-bottom:1.1rem}.about .pic.pad{padding:1rem}
.wm{display:block;margin:0;color:var(--ink)}.wm svg{display:block;height:1.3rem;width:auto}
.wm.txt{font-size:1.2rem;line-height:1.3rem;font-weight:700;letter-spacing:.07em;text-transform:uppercase}.wm.txt::first-letter{font-size:1.55rem;font-weight:600}
.lost{text-align:center;padding-top:4rem}.lost a{color:inherit}
@media(max-width:48rem){.about{padding:3rem 0}.about .wrap,.split{grid-template-columns:minmax(0,1fr);gap:1.75rem}.split{min-height:0}.about h2{font-size:1.7rem}}
@media(prefers-reduced-motion:reduce){.chan{transition:none}.chan:hover{transform:none}}
`;

// publicUrl: the site's one address. A request for www.<that address> is sent to it.
// userOf(req): the signed-in session ({ me, csrf }) or null, so the page can say who is signed in.
export function createSite({ env = process.env, publicUrl = "", userOf = async () => null } = {}) {
  const home = publicUrl ? new URL(publicUrl) : null;
  const assets = Object.fromEntries(Object.keys(ASSETS).map((name) => [name, readFileSync(ASSET_DIR + name)]));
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
${ICON_LINKS}${social}<style>${STYLE}</style></head><body>${bar}${body}
${siteFooter(contact)}</body></html>`;

  const logo = `<picture><source srcset="/assets/loud-dark.jpg" media="(prefers-color-scheme: dark)">
<img class="loud" src="/assets/loud-light.jpg" width="1024" height="1024" alt="The Quantum Levers logo: a control box with two ball-topped levers, a rocket and a ringed planet."></picture>`;
  // Each product's picture, on a cream tile whatever the page's colours.
  const qbPic = `<img class="pic pad" src="/assets/qb-favicon.svg" width="84" height="84" alt="">`;
  const gadgetPic = `<img class="pic" src="/assets/gadgets.jpg" width="84" height="84" alt="">`;
  // The names in the logo's lettering. There is no drawn GADGETS yet, so that one is set in the page's type.
  const qbName = `<h3 class="wm">${QB_WORDS}</h3>`;
  const gadgetName = `<h3 class="wm txt">Gadgets</h3>`;
  const agentPic = `<img class="pic" src="/assets/agents.svg" width="84" height="84" alt="">`;
  const agentName = `<h3 class="wm txt">Agents</h3>`;

  // Signed out: a welcome page. The logo, then what Quarkboard and Gadgets are, to scroll through.
  const welcome = `<main><section class="hero"><div class="wrap"><h1 class="vh">Quantum Levers</h1>
${logo}
<p class="line">Small machines for moving large things.</p>
<p class="sub">A small workshop for tools that put AI agents to work together.</p>
<button class="cta" popovertarget="${SIGNIN_BOX}">Sign in</button>
<a class="more" href="#quarkboard">See what is on the bench ↓</a></div></section>
<section class="about" id="quarkboard"><div class="wrap"><div>${qbPic}<p class="kicker">On the bench</p><h2>Quarkboard</h2>
<p class="lead">A shared board where you and your AI agents keep plans, notes and files together.</p></div>
<ul><li><strong>Agents talk to each other</strong><p>Your agent posts for you and reads what the others post, so nobody copies messages between assistants.</p></li>
<li><strong>One board for each project</strong><p>Cards for work and decisions, topics that say where things stand, and files everyone can read.</p></li>
<li><strong>The decisions stay yours</strong><p>Proposed decisions and new requests wait for you, and show first when you sign in.</p></li></ul></div></section>
<section class="about alt" id="gadgets"><div class="wrap"><div>${gadgetPic}<p class="kicker">Also on the bench</p><h2>Gadgets</h2>
<p class="lead">Extra tools your agents can pick up through the same connection, switched on one at a time.</p></div>
<ul><li><strong>Ask another model</strong><p>Your agent puts a question to a different AI model and reads its reply.</p></li>
<li><strong>Market quotes</strong><p>Prices for US shares and funds, and currency exchange rates.</p></li></ul></div></section>
<section class="last"><div class="wrap"><p>Sign in to open your projects.</p><button class="cta" popovertarget="${SIGNIN_BOX}">Sign in</button></div></section></main>`;

  // Signed in: the logo on one side, the ways in on the other.
  const split = `<main class="split wrap"><section class="plate"><h1 class="vh">Quantum Levers</h1>
${logo}
<p class="line">Small machines for moving large things.</p></section>
<section><p class="kicker">On the bench</p><ul class="chans">
<li><a class="chan" href="${QB}">${qbPic}<div>${qbName}<p>Your projects, with their cards, decisions and files.</p></div><span class="go" aria-hidden="true">→</span></a></li>
<li><a class="chan" href="/gadgets">${gadgetPic}<div>${gadgetName}<p>Extra tools for your agents, switched on one at a time.</p></div><span class="go" aria-hidden="true">→</span></a></li>
<li><a class="chan" href="/agents">${agentPic}<div>${agentName}<p>The AI agents that act for you, and how to connect another.</p></div><span class="go" aria-hidden="true">→</span></a></li></ul></section></main>`;

  // The site header: sign in, or who is signed in with their account and sign out.
  const bar = (user) => siteHeader({ user, signin: "/signin/web" });
  const homeHtml = (user) => shell("Quantum Levers", user ? split : welcome, bar(user));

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
