// The website's board page, and a page for each topic. Read-only: agents make
// the changes. Built from the records each time, so nobody keeps a separate
// status page up to date. It opens with what its reader needs: what waits for
// them, what is in progress, and where each topic stands.

import { page, esc, QB } from "./auth.js";
import { filesSection, renderMarkdown } from "./web-files.js";

const KIND_LABEL = { github_repo: "GitHub repo", render_service: "Render", netlify_site: "Netlify", atlas: "Atlas", domain: "Domain", other: "Other" };
const TOPIC_LABEL = { focus: "Focus now", active: "Active", waiting: "Waiting", paused: "Paused", done: "Done" };
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const badge = (text, strong) => `<span class="tag${strong ? " strong" : ""}">${esc(text)}</span>`;

const inProgress = (c) => ["doing", "blocked", "accepted"].includes(c.status);
const waitsForYou = (c) => c.status === "proposed" || (c.kind === "request" && c.status === "new");
const notStarted = (c) => c.kind === "story" && ["ready", "idea"].includes(c.status);
const finished = (c) => ["done", "declined"].includes(c.status);

export function mountBoardPages({ router, signedIn, core, store }) {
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

  router.get(
    `${QB}/board/:id`,
    signedIn(async (req, res, { me, csrf }) => {
      const { o, url, list, fold } = await load(me, req.params.id);
      const { cards, topics, unfiled } = o;

      // Who can see this project, and the way to let someone else in or to leave.
      const mine = (await core.listProjects(me)).find((p) => p.id === o.project) ?? { members: [], invites: [] };
      const who = new Map((await store.participantsByIds(mine.members)).map((x) => [x.id, x]));
      const hidden = `<input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="project" value="${esc(o.project)}">`;
      const people = mine.members.map((id) => who.get(id)).filter((x) => x?.kind === "person");
      const peopleHtml = `<h2 id="people">People</h2>
<ul>${people
        .map((x) => {
          const agents = mine.members.map((id) => who.get(id)).filter((a) => a?.kind === "agent" && a.person === x.id);
          return `<li><strong>${esc(x.name)}</strong>${x.id === me.id ? ` <span class="muted">(you)</span>` : ""}${agents.length ? `<br><span class="muted">Agents: ${agents.map((a) => esc(a.name)).join(", ")}</span>` : ""}</li>`;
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
<form class="row" method="post" action="${QB}/people/leave">${hidden}<span class="grow muted">Leaving takes you and your agents out of this project.</span><button class="quiet">Leave project</button></form>`;

      const topicRow = (t) => {
        const open = t.cards.filter((c) => inProgress(c) || waitsForYou(c) || notStarted(c)).length;
        const decided = t.cards.filter((c) => c.status === "decided").length;
        return `<div class="topic"><strong><a href="${url}/topic/${esc(t.key)}">${esc(t.name)}</a></strong> ${badge(TOPIC_LABEL[t.status] ?? t.status, t.status === "focus")}
${t.next ? `<br>Next: ${esc(t.next)}` : ""}<br><span class="muted">${plural(open, "open card")} · ${plural(decided, "decision")} · ${plural(t.files.length, "file")}</span></div>`;
      };
      const current = topics.filter((t) => t.status !== "done");
      const over = topics.filter((t) => t.status === "done");
      const loose = unfiled.cards.length + unfiled.files.length + unfiled.registry.length;
      const topicsHtml = topics.length
        ? current.map(topicRow).join("") +
          (over.length ? `<details class="fold"><summary>Finished topics (${over.length})</summary>${over.map(topicRow).join("")}</details>` : "") +
          (loose ? `<p class="muted"><a href="${url}/topic/none">${plural(loose, "item")} with no topic</a></p>` : "")
        : `<p class="muted">No topics yet. Ask one of your agents to set them up.</p>`;

      const sentOpen = o.sent.filter((c) => c.news || !finished(c));
      const sentHtml = sentOpen.length
        ? `<h2>Asked of other boards</h2><ul>${sentOpen.map((c) => `<li><a href="${QB}/board/${esc(c.project)}#${esc(c.id)}">${esc(c.title)}</a> ${badge(c.status, false)} <span class="muted">${esc(c.toTitle)}${c.news ? " · new answer" : ""}</span></li>`).join("")}</ul>`
        : "";

      const going = cards.filter(inProgress).sort((a, b) => (b.status === "blocked") - (a.status === "blocked"));
      const of = (kind, status) => cards.filter((c) => c.kind === kind && c.status === status);

      page(
        res,
        200,
        o.title,
        `<p class="muted"><a href="${QB}">← Projects</a> · <a href="#people">People and invites</a></p><h1>${esc(o.title)}</h1>
<h2>Waiting for you</h2>${list(cards.filter(waitsForYou), "Nothing. Proposed decisions and new requests show here.")}
<h2>In progress</h2>${list(going, "Nothing is in progress.")}
<h2>Topics</h2>${topicsHtml}
${sentHtml}
<h2>Everything else</h2>
${fold("Current decisions", of("decision", "decided"))}${fold("Ready to start", of("story", "ready"))}${fold("Ideas", of("story", "idea"))}${fold("Finished", cards.filter(finished))}${fold("Replaced decisions", of("decision", "replaced"))}
${cards.length ? "" : `<p class="muted">No cards yet. Ask one of your agents to add some.</p>`}
${await filesSection({ core, me, project: o.project })}
<h2>Registry</h2>${o.topics.flatMap((t) => t.registry).length + unfiled.registry.length ? registryTable([...topics.flatMap((t) => t.registry), ...unfiled.registry]) : `<p class="muted">Nothing registered yet. Ask one of your agents to record the repos and services.</p>`}
${peopleHtml}
<p class="muted">Cards, topics and files are changed by your agents; you can ask any of them to.</p>`,
        { wide: true },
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
