// The website's project page, and a page for each topic. Read-only: agents make
// the changes. Built from the records each time, so nobody keeps a separate
// status page up to date. The project page is a workspace: counts across the
// top, then what waits for you, what is in progress, the topics and the recent
// work on the left, and where things live (the registry), the newest files and
// the people on the right.

import { page, esc, QB } from "./auth.js";
import { filesSection, renderMarkdown } from "./web-files.js";
import { ago, initials } from "./web-home.js";

const KIND_LABEL = { github_repo: "GitHub repo", render_service: "Render", netlify_site: "Netlify", atlas: "Atlas", domain: "Domain", other: "Other" };
const TOPIC_LABEL = { focus: "Focus now", active: "Active", waiting: "Waiting", paused: "Paused", done: "Done" };
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const badge = (text, strong) => `<span class="tag${strong ? " strong" : ""}">${esc(text)}</span>`;

const inProgress = (c) => ["doing", "blocked", "accepted"].includes(c.status);
const waitsForYou = (c) => c.status === "proposed" || (c.kind === "request" && c.status === "new");
const notStarted = (c) => c.kind === "story" && ["ready", "idea"].includes(c.status);
const finished = (c) => ["done", "declined"].includes(c.status);

// Where a registry entry lives, as a link when that is plainly an address: a full https address,
// a GitHub repo written owner/name, or a domain name. Anything else stays plain text.
const whereHtml = (e) => {
  const w = e.where ?? "";
  const href = /^https:\/\/[^\s<>"']+$/.test(w)
    ? w
    : e.kind === "github_repo" && /^[\w.-]+\/[\w.-]+$/.test(w)
      ? `https://github.com/${w}`
      : e.kind === "domain" && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(w)
        ? `https://${w}`
        : "";
  return href ? `<a href="${esc(href)}" rel="noopener noreferrer">${esc(w.replace(/^https:\/\//, ""))}</a>` : esc(w);
};

// The workspace's own styles, on top of the page shell's.
const WORKSPACE_CSS = `main.full{max-width:78rem}
.ws-title{display:flex;align-items:center;gap:1rem;flex-wrap:wrap;margin:.25rem 0 1rem}.ws-title h1{margin:0;font-size:1.7rem;letter-spacing:-.02em}
.ws-title .ppl{margin-left:auto;display:flex;align-items:center;gap:.5rem;color:var(--soft);font-size:.9rem;text-decoration:none}.ws-title .ppl:hover{color:var(--ink)}
.stats{list-style:none;margin:0 0 1.25rem;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(8rem,1fr));gap:.75rem}
.stats li{margin:0;padding:.75rem 1rem;background:var(--card);border:1px solid var(--line);border-radius:10px}
.stats b{display:block;font-size:1.6rem;line-height:1.15;letter-spacing:-.02em;font-variant-numeric:tabular-nums}.stats b.sm{font-size:1.05rem;line-height:1.75}
.stats span{color:var(--soft);font-size:.8rem}.stats li.hot{box-shadow:inset 0 3px 0 var(--pop)}.stats li.hot b{color:var(--pop)}
.ws{display:grid;grid-template-columns:minmax(0,1fr) 22rem;gap:1.25rem;align-items:start}
.ws-main,.ws-side{display:grid;gap:1.25rem;min-width:0}
main.full .ws .panel{padding:1rem 1.15rem}main.full .ws h2{margin:0 0 .6rem;font-size:.78rem;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:var(--soft)}
.ws .panel>:last-child{margin-bottom:0}.ws .panel.hot{box-shadow:inset 0 3px 0 var(--pop)}
.lead{margin:0 0 .9rem;padding:.8rem 1rem;border-left:3px solid var(--teal);background:var(--wash);border-radius:0 8px 8px 0}.lead p{margin:.25rem 0 0}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(15rem,1fr));gap:.75rem}
.tiles .topic{margin:0;padding:.75rem .9rem;border:1px solid var(--hair);border-radius:8px}.tiles .topic.focus{border-color:var(--teal)}
.feed{list-style:none;margin:0;padding:0}.feed li{display:grid;grid-template-columns:5.5rem minmax(0,1fr);gap:.75rem;margin:0;padding:.55rem 0;border-bottom:1px solid var(--hair)}
.feed li:last-child{border-bottom:0}.feed .when{color:var(--soft);font-size:.8rem;padding-top:.15rem}.feed p{margin:.1rem 0 0;font-size:.92rem;overflow-wrap:anywhere}
.reg{list-style:none;margin:0;padding:0}.reg li{margin:0;padding:.6rem 0;border-bottom:1px solid var(--hair)}.reg li:last-child{border-bottom:0}
.reg .app{padding:.75rem 0 .15rem;border:0;color:var(--soft);font-size:.75rem;font-weight:700;letter-spacing:.07em;text-transform:uppercase}.reg .app:first-child{padding-top:0}
.reg .meta{display:block;color:var(--soft);font-size:.85rem;overflow-wrap:anywhere}.reg p{margin:.25rem 0 0;font-size:.85rem;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.kind{font-size:.68rem;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--teal)}
.mini{list-style:none;margin:0;padding:0}.mini li{margin:0;padding:.35rem 0;overflow-wrap:anywhere}.mini .meta{display:block;color:var(--soft);font-size:.8rem}
button.danger{color:var(--pop);border-color:var(--pop)}button.danger:hover{background:var(--pop);color:var(--on-pop);border-color:var(--pop)}
@media(max-width:60rem){.ws{grid-template-columns:minmax(0,1fr)}}
@media(max-width:36rem){.feed li{grid-template-columns:minmax(0,1fr);gap:0}.stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

export function mountBoardPages({ router, signedIn, core, store, now = () => Date.now() }) {
  // What both pages need: the overview, and how to show a card.
  async function load(me, id) {
    const o = await core.boardOverview(me, { project: id }); // also checks membership
    const ids = [...new Set(o.cards.flatMap((c) => [c.claimedBy, c.updatedBy]).filter(Boolean))];
    const who = new Map((await store.participantsByIds(ids)).map((x) => [x.id, x.name]));
    const name = (x) => esc(who.get(x) ?? x);
    const url = `${QB}/board/${esc(o.project)}`;
    const title = (cid) => o.cards.find((c) => c.id === cid)?.title ?? cid;
    const cardLink = (cid) => `<a href="${url}#${esc(cid)}">${esc(title(cid))}</a>`;
    const topicName = new Map(o.topics.map((t) => [t.key, t.name]));

    const card = (c) => {
      const label = c.kind === "request" ? `request, ${c.status}` : c.status;
      const meta = [
        c.fromBoard && `from ${esc(c.fromTitle)}`,
        c.decidedOn && c.status !== "proposed" && `decided ${esc(c.decidedOn)}${c.decidedBy ? ` by ${esc(c.decidedBy)}` : ""}`,
        topicName.has(c.topic) && esc(topicName.get(c.topic)),
        c.claimedBy && `claimed by ${name(c.claimedBy)}`,
        `updated ${day(c.updatedAt)} by ${name(c.updatedBy)}`,
      ].filter(Boolean).join(" · ");
      const links = [
        c.replacedBy && `<strong>No longer current.</strong> Replaced by ${cardLink(c.replacedBy)}`,
        c.replaces?.length && `${c.status === "proposed" ? "Would replace" : "Replaces"} ${c.replaces.map(cardLink).join(", ")}`,
        c.about && `About ${esc(c.about)}`,
        c.files?.length && `Files: ${c.files.map((f) => `<a href="${url}/file/${esc(f)}">${esc(f)}</a>`).join(", ")}`,
      ].filter(Boolean).map((l) => `<p>${l}</p>`).join("");
      return `<details><summary><strong>${esc(c.title)}</strong> ${badge(label, ["blocked", "proposed", "new"].includes(c.status))}<br><span class="muted">${meta}</span></summary>
<div class="body" id="${esc(c.id)}">${c.body ? esc(c.body) : `<span class="muted">No description.</span>`}</div>${links}
<p class="muted"><code>${esc(c.id)}</code> · discussion thread <code>card-${esc(c.id)}</code> · ${plural(c.history.length, "change")}</p></details>`;
    };
    const list = (cards, none) => (cards.length ? cards.map(card).join("") : `<p class="muted">${none}</p>`);
    // A group that stays folded until opened, and is left out when empty.
    const fold = (label, cards) => (cards.length ? `<details class="fold"><summary>${label} (${cards.length})</summary>${cards.map(card).join("")}</details>` : "");
    return { o, url, list, fold };
  }

  const registryTable = (entries) => {
    const rank = (e) => ({ live: 0, beta: 1, test: 2, retired: 4 })[e.stage] ?? 3;
    const rows = [...entries].sort((a, b) => rank(a) - rank(b) || (a.app || "~").localeCompare(b.app || "~") || a.key.localeCompare(b.key));
    return `<table><tr><th>Name</th><th>What it is for</th></tr>${rows
      .map(
        (e) => `<tr><td><strong>${esc(e.name)}</strong> ${e.stage ? badge(e.stage, e.stage === "live") : ""}<br><span class="muted">${esc([KIND_LABEL[e.kind] ?? e.kind, e.app, e.where].filter(Boolean).join(" · "))}</span></td>
<td>${e.stageNote ? `<strong>${esc(e.stageNote)}</strong><br>` : ""}${esc(e.notes ?? "")}</td></tr>`,
      )
      .join("")}</table>`;
  };

  // The registry as the workspace shows it: grouped by app, live first, each with where it lives.
  const registryList = (entries) => {
    const rank = (e) => ({ live: 0, beta: 1, test: 2, retired: 4 })[e.stage] ?? 3;
    const rows = [...entries].sort((a, b) => !a.app - !b.app || (a.app ?? "").localeCompare(b.app ?? "") || rank(a) - rank(b) || a.key.localeCompare(b.key));
    const apps = new Set(rows.map((e) => e.app || ""));
    let app = null;
    return `<ul class="reg">${rows
      .map((e) => {
        const head = apps.size > 1 && (e.app || "") !== app ? `<li class="app">${esc(e.app || "Other")}</li>` : "";
        app = e.app || "";
        return `${head}<li><span class="kind">${esc(KIND_LABEL[e.kind] ?? e.kind)}</span> ${e.stage ? badge(e.stage, e.stage === "live") : ""}<br><strong>${esc(e.name)}</strong>
${e.where ? `<span class="meta">${whereHtml(e)}</span>` : ""}${e.stageNote || e.notes ? `<p>${e.stageNote ? `<strong>${esc(e.stageNote)}</strong> ` : ""}${esc(e.notes ?? "")}</p>` : ""}</li>`;
      })
      .join("")}</ul>`;
  };

  router.get(
    `${QB}/board/:id`,
    signedIn(async (req, res, { me, csrf }) => {
      const { o, url, list, fold } = await load(me, req.params.id);
      const { cards, topics, unfiled } = o;

      // Who can see this project, and the way to let someone else in or to leave.
      const mine = (await core.listProjects(me)).find((p) => p.id === o.project) ?? { members: [], invites: [] };
      // The last few things that happened here, newest first.
      const seq = (await store.project(o.project))?.seq ?? 0;
      const recent = (await store.eventsAfter(o.project, seq - 10, 10)).reverse();
      const who = new Map((await store.participantsByIds([...new Set([...mine.members, ...recent.map((e) => e.author)])])).map((x) => [x.id, x]));
      const hidden = `<input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="project" value="${esc(o.project)}">`;
      // The owner can delete the project or hand it to someone else in it; everyone else can leave.
      const owns = mine.owner === me.id;
      const people = mine.members.map((id) => who.get(id)).filter((x) => x?.kind === "person");
      const peopleHtml = `<h2 id="people">People</h2>
<ul>${people
        .map((x) => {
          const agents = mine.members.map((id) => who.get(id)).filter((a) => a?.kind === "agent" && a.person === x.id);
          const handOver = owns && x.id !== me.id ? `<form class="row" method="post" action="${QB}/people/owner">${hidden}<input type="hidden" name="person" value="${esc(x.id)}"><button class="quiet">Make owner</button></form>` : "";
          return `<li><strong>${esc(x.name)}</strong>${x.id === me.id ? ` <span class="muted">(you)</span>` : ""}${x.id === mine.owner ? ` ${badge("owner", false)}` : ""}${handOver}${agents.length ? `<br><span class="muted">Agents: ${agents.map((a) => esc(a.name)).join(", ")}</span>` : ""}</li>`;
        })
        .join("")}</ul>
${(mine.invites ?? [])
        .map(
          (email) => `<div class="row"><div class="grow muted">Invited, waiting for an answer: ${esc(email)}</div>
<form method="post" action="${QB}/people/cancel">${hidden}<input type="hidden" name="email" value="${esc(email)}"><button class="quiet">Cancel invite</button></form></div>`,
        )
        .join("")}
<form class="row" method="post" action="${QB}/people/invite">${hidden}<input class="grow" name="email" type="email" required maxlength="254" placeholder="name@example.com" aria-label="Email address to invite"><button>Invite</button></form>
<p class="muted">Someone you invite sees everything in this project once they accept, and so do their agents. Everyone here can see the address you invite.</p>
${
        owns
          ? `<form class="row" method="post" action="${QB}/people/delete">${hidden}<span class="grow muted">${people.length > 1 ? "You own this project, so you cannot leave it. Make someone else the owner first, or delete it for everyone." : "You own this project. Deleting removes it and everything in it."}</span><button class="quiet danger">Delete project</button></form>`
          : `<form class="row" method="post" action="${QB}/people/leave">${hidden}<span class="grow muted">Leaving takes you and your agents out of this project.</span><button class="quiet">Leave project</button></form>`
      }`;

      const topicRow = (t) => {
        const open = t.cards.filter((c) => inProgress(c) || waitsForYou(c) || notStarted(c)).length;
        const decided = t.cards.filter((c) => c.status === "decided").length;
        return `<div class="topic${t.status === "focus" ? " focus" : ""}"><strong><a href="${url}/topic/${esc(t.key)}">${esc(t.name)}</a></strong> ${badge(TOPIC_LABEL[t.status] ?? t.status, t.status === "focus")}
${t.next ? `<br>Next: ${esc(t.next)}` : ""}<br><span class="muted">${plural(open, "open card")} · ${plural(decided, "decision")} · ${plural(t.files.length, "file")}</span></div>`;
      };
      const current = topics.filter((t) => t.status !== "done");
      const over = topics.filter((t) => t.status === "done");
      const loose = unfiled.cards.length + unfiled.files.length + unfiled.registry.length;
      const topicsHtml = topics.length
        ? `<div class="tiles">${current.map(topicRow).join("")}</div>` +
          (over.length ? `<details class="fold"><summary>Finished topics (${over.length})</summary>${over.map(topicRow).join("")}</details>` : "") +
          (loose ? `<p class="muted"><a href="${url}/topic/none">${plural(loose, "item")} with no topic</a></p>` : "")
        : `<p class="muted">No topics yet. Ask one of your agents to set them up.</p>`;

      const sentOpen = o.sent.filter((c) => c.news || !finished(c));
      const sentHtml = sentOpen.length
        ? `<h2>Asked of other boards</h2><ul>${sentOpen.map((c) => `<li><a href="${QB}/board/${esc(c.project)}#${esc(c.id)}">${esc(c.title)}</a> ${badge(c.status, false)} <span class="muted">${esc(c.toTitle)}${c.news ? " · new answer" : ""}</span></li>`).join("")}</ul>`
        : "";

      const going = cards.filter(inProgress).sort((a, b) => (b.status === "blocked") - (a.status === "blocked"));
      const of = (kind, status) => cards.filter((c) => c.kind === kind && c.status === status);
      const waiting = cards.filter(waitsForYou);
      const blocked = cards.filter((c) => c.status === "blocked").length;
      const registry = [...topics.flatMap((t) => t.registry), ...unfiled.registry];
      const live = registry.filter((e) => e.stage === "live").length;
      const { files } = await core.listFiles(me, { project: o.project });
      const newest = [...files].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1)).slice(0, 6);

      // The counts across the top.
      const stat = (n, label, { hot = false, href = "", small = false } = {}) =>
        `<li${hot ? ' class="hot"' : ""}><b${small ? ' class="sm"' : ""}>${n}</b><span>${href ? `<a href="${href}">${label}</a>` : label}</span></li>`;
      const statsHtml = `<ul class="stats">${[
        stat(waiting.length, "waiting for you", { hot: waiting.length > 0 }),
        stat(going.length, blocked ? `in progress, ${blocked} blocked` : "in progress"),
        stat(topics.filter((t) => ["focus", "active"].includes(t.status)).length, "active topics"),
        stat(of("decision", "decided").length, "current decisions"),
        stat(registry.length ? `${live}/${registry.length}` : 0, "registered, live"),
        stat(files.length, "files", { href: "#files" }),
        stat(recent.length ? esc(ago(recent[0].at, now())) : "None yet", "last activity", { small: true }),
      ].join("")}</ul>`;

      // What the project is about right now: the topic in focus and its next step.
      const focus = topics.filter((t) => t.status === "focus");
      const leadHtml = focus
        .map((t) => `<div class="lead"><span class="kind">Focus now</span><br><strong><a href="${url}/topic/${esc(t.key)}">${esc(t.name)}</a></strong>${t.next ? `<p>Next: ${esc(t.next)}</p>` : ""}</div>`)
        .join("");

      // One line for each recent post, with a link to what it is about.
      const about = (thread) => {
        const card = /^card-(.+)$/.exec(thread)?.[1];
        const c = card && cards.find((x) => x.id === card);
        if (c) return `<a href="#${esc(c.id)}">${esc(c.title)}</a>`;
        const f = /^file-(.+)$/.exec(thread)?.[1];
        const file = f && files.find((x) => x.id === f);
        if (file) return `<a href="${url}/file/${esc(file.id)}">${esc(file.path)}</a>`;
        const t = /^topic-(.+)$/.exec(thread)?.[1];
        const topic = t && topics.find((x) => x.key === t);
        if (topic) return `<a href="${url}/topic/${esc(topic.key)}">${esc(topic.name)}</a>`;
        return `<code>${esc(thread)}</code>`;
      };
      const short = (text) => {
        const one = String(text ?? "").replace(/\s+/g, " ").trim();
        return one.length > 220 ? `${one.slice(0, 219)}…` : one;
      };
      const feedHtml = recent.length
        ? `<ol class="feed">${recent
            .map((e) => `<li><span class="when">${esc(ago(e.at, now()))}</span><div><strong>${esc(who.get(e.author)?.name ?? e.author)}</strong> <span class="muted">on ${about(e.thread)}</span><p>${esc(short(e.body))}</p></div></li>`)
            .join("")}</ol>`
        : `<p class="muted">Nothing has happened here yet.</p>`;

      const newestHtml = newest.length
        ? `<ul class="mini">${newest
            .map((f) => `<li><a href="${url}/file/${esc(f.id)}">${esc(f.path.split("/").pop())}</a><span class="meta">${esc(f.updated_at.slice(0, 10))} by ${esc(f.updated_by)}</span></li>`)
            .join("")}</ul>${files.length > newest.length ? `<p class="muted"><a href="#files">All ${files.length} files</a></p>` : ""}`
        : `<p class="muted">No files yet.</p>`;
      // The cards not shown above, folded by kind. Left out when there are none.
      const restHtml = fold("Current decisions", of("decision", "decided")) + fold("Ready to start", of("story", "ready")) + fold("Ideas", of("story", "idea")) + fold("Finished", cards.filter(finished)) + fold("Replaced decisions", of("decision", "replaced"));
      const faces = people.slice(0, 5).map((x) => `<span class="who">${esc(initials(x.name))}</span>`).join("");

      page(
        res,
        200,
        o.title,
        `<p class="muted"><a href="${QB}">← Projects</a></p>
<div class="ws-title"><h1>${esc(o.title)}</h1><a class="ppl" href="#people">${faces}<span>People and invites</span></a></div>
${statsHtml}
<div class="ws"><div class="ws-main">
<section class="panel${waiting.length ? " hot" : ""}"><h2>Waiting for you</h2>${list(waiting, "Nothing. Proposed decisions and new requests show here.")}</section>
<section class="panel"><h2>In progress</h2>${list(going, "Nothing is in progress.")}</section>
<section class="panel"><h2>Topics</h2>${leadHtml}${topicsHtml}</section>
<section class="panel"><h2>Recent work</h2>${feedHtml}</section>
${sentHtml ? `<section class="panel">${sentHtml}</section>` : ""}
${restHtml || !cards.length ? `<section class="panel"><h2>All cards</h2>${restHtml}${cards.length ? "" : `<p class="muted">No cards yet. Ask one of your agents to add some.</p>`}</section>` : ""}
<section class="panel" id="files">${await filesSection({ core, me, project: o.project })}</section>
</div><aside class="ws-side">
<section class="panel"><h2>Registry</h2>${registry.length ? registryList(registry) : `<p class="muted">Nothing registered yet. Ask one of your agents to record the repos and services.</p>`}</section>
<section class="panel"><h2>Newest files</h2>${newestHtml}</section>
<section class="panel">${peopleHtml}</section>
</aside></div>
<p class="muted">Cards, topics and files are changed by your agents; you can ask any of them to.</p>`,
        { full: true, css: WORKSPACE_CSS },
      );
    }),
  );

  router.get(
    `${QB}/board/:id/topic/:topic`,
    signedIn(async (req, res, { me }) => {
      const { o, url, list, fold } = await load(me, req.params.id);
      const info = await core.getTopic(me, { project: o.project, topic: req.params.topic }); // refuses an unknown topic
      const t = o.topics.find((x) => x.key === info.topic) ?? { name: info.name, ...o.unfiled };
      const open = t.cards.filter((c) => waitsForYou(c) || inProgress(c));
      page(
        res,
        200,
        t.name,
        `<p class="muted"><a href="${url}">← ${esc(o.title)}</a></p><h1>${esc(t.name)} ${t.status ? badge(TOPIC_LABEL[t.status] ?? t.status, t.status === "focus") : ""}</h1>
${t.next ? `<p><strong>Next:</strong> ${esc(t.next)}</p>` : ""}${t.summary ? `<div class="doc">${renderMarkdown(t.summary)}</div>` : ""}
<h2>Current decisions</h2>${list(t.cards.filter((c) => c.status === "decided"), "None recorded.")}
<h2>Open work</h2>${list(open, "Nothing in progress or waiting for you.")}
${fold("Not started", t.cards.filter(notStarted))}${fold("Finished", t.cards.filter(finished))}${fold("Replaced decisions", t.cards.filter((c) => c.status === "replaced"))}
${t.files.length ? `<h2>Files</h2><ul>${t.files.map((f) => `<li><a href="${url}/file/${esc(f.id)}">${esc(f.path)}</a></li>`).join("")}</ul>` : ""}
${t.registry.length ? `<h2>Registry</h2>${registryTable(t.registry)}` : ""}
${info.threads.length ? `<h2>Threads</h2><p>${info.threads.map((x) => `<code>${esc(x)}</code>`).join(" ")}</p>` : ""}`,
        { wide: true },
      );
    }),
  );
}
