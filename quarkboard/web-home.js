// The top of the signed-in hub page: what is waiting for this person across
// all their projects, then a card for each project. Built from the records
// each time; nothing here is stored.

import { esc, QB } from "./auth.js";

const ago = (ms, now) => {
  const min = Math.max(0, Math.floor((now - ms) / 60000));
  if (min < 60) return min < 2 ? "just now" : `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.floor(h / 24);
  return d < 14 ? (d === 1 ? "yesterday" : `${d} days ago`) : new Date(ms).toISOString().slice(0, 10);
};
const initials = (name) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0].toUpperCase()).join("");
const MAX_WAITING = 8;

// who: a Map from participant id to participant, for every member.
export function dashboard({ projects, who, me, now }) {
  const items = projects.flatMap((p) => p.waiting.map((c) => ({ ...c, project: p })));
  const item = (c) => `<li><a href="${QB}/board/${esc(c.project.id)}#${esc(c.id)}">${esc(c.title)}</a><br>
<span class="muted">${esc(c.project.title)} · ${c.kind === "request" ? `request from ${esc(c.from)}` : "decision"}</span></li>`;
  const rest = items.slice(MAX_WAITING);
  const waiting = items.length
    ? `<div class="panel"><ul class="waiting">${items.slice(0, MAX_WAITING).map(item).join("")}</ul></div>${rest.length ? `<details class="fold"><summary>${rest.length} more</summary><ul class="waiting">${rest.map(item).join("")}</ul></details>` : ""}`
    : `<p class="muted">Nothing. Decisions to make and new requests show here.</p>`;

  const card = (p) => {
    const t = p.topic;
    // People other than you. Your own agents are in every project, so they say nothing.
    const others = p.members.map((id) => who.get(id)).filter((x) => x?.kind === "person" && x.id !== me.id);
    const tags = [
      p.waiting.length && `<span class="tag strong">${p.waiting.length} waiting</span>`,
      p.blocked && `<span class="tag">${p.blocked} blocked</span>`,
    ].filter(Boolean).join(" ");
    const last = p.lastAt ? `${esc(who.get(p.lastBy)?.name ?? p.lastBy)}, ${ago(p.lastAt, now)}` : "No activity yet";
    return `<li class="card"><h3><a href="${QB}/board/${esc(p.id)}">${esc(p.title)}</a></h3>${tags ? `<p>${tags}</p>` : ""}
${t ? `<p><span class="muted">${t.status === "focus" ? "Focus" : "Active"}:</span> ${esc(t.name)}</p>${t.next ? `<p class="next"><span class="muted">Next:</span> ${esc(t.next)}</p>` : ""}` : `<p class="muted">No topics yet. Ask an agent to set them up.</p>`}
<p class="foot muted"><span>${last}${p.otherTopics ? `<br>${p.otherTopics} other active topic${p.otherTopics === 1 ? "" : "s"}` : ""}</span>${others.length ? `<span>${others.map((x) => `<span class="who" role="img" aria-label="${esc(x.name)}" title="${esc(x.name)}">${esc(initials(x.name))}</span>`).join("")}</span>` : ""}</p></li>`;
  };
  const cards = projects.length
    ? `<ul class="cards">${projects.map(card).join("")}</ul>`
    : `<p class="muted">You are not in any projects yet. Ask your agent to create one, or accept an invite. To connect an agent, go to <a href="/account">your account</a>.</p>`;
  return `<h2>Waiting for you${items.length ? ` (${items.length})` : ""}</h2>${waiting}<h2>Projects</h2>${cards}`;
}
