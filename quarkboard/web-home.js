// Quarkboard's signed-in front page: a card for each of this person's projects.
// Built from the records each time; nothing here is stored.

import { esc, QB } from "./auth.js";

export const ago = (ms, now) => {
  const min = Math.max(0, Math.floor((now - ms) / 60000));
  if (min < 60) return min < 2 ? "just now" : `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.floor(h / 24);
  return d < 14 ? (d === 1 ? "yesterday" : `${d} days ago`) : new Date(ms).toISOString().slice(0, 10);
};
export const initials = (name) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0].toUpperCase()).join("");

// One card for each project, once. Projects with something for you to do come
// first, then ones with blocked work, then the most recently active.
// who: a Map from participant id to participant, for every member.
export function dashboard({ projects, who, me, now }) {
  const card = (p) => {
    const t = p.topic;
    // People other than you. Your own agents are in every project, so they say nothing.
    const others = p.members.map((id) => who.get(id)).filter((x) => x?.kind === "person" && x.id !== me.id);
    const todo = p.waiting.length;
    const tags = [
      todo && `<span class="tag strong pop">${todo} to do</span>`,
      p.blocked && `<span class="tag">${p.blocked} blocked</span>`,
    ].filter(Boolean).join(" ");
    const first = p.waiting[0];
    const last = p.lastAt ? `${esc(who.get(p.lastBy)?.name ?? p.lastBy)}, ${ago(p.lastAt, now)}` : "No activity yet";
    return `<li class="card${todo ? " todo" : ""}"><h3><a href="${QB}/board/${esc(p.id)}">${esc(p.title)}</a></h3>${tags ? `<p>${tags}</p>` : ""}
${first ? `<p class="next"><span class="muted">${first.kind === "request" ? "Request" : "To decide"}:</span> ${esc(first.title)}${todo > 1 ? ` <span class="muted">and ${todo - 1} more</span>` : ""}</p>` : ""}
${t ? `<p><span class="muted">${t.status === "focus" ? "Focus" : "Active"}:</span> ${esc(t.name)}</p>${t.next && !first ? `<p class="next"><span class="muted">Next:</span> ${esc(t.next)}</p>` : ""}` : `<p class="muted">No topics yet. Ask an agent to set them up.</p>`}
<p class="foot muted"><span>${last}${p.otherTopics ? `<br>${p.otherTopics} other active topic${p.otherTopics === 1 ? "" : "s"}` : ""}</span>${others.length ? `<span>${others.map((x) => `<span class="who" role="img" aria-label="${esc(x.name)}" title="${esc(x.name)}">${esc(initials(x.name))}</span>`).join("")}</span>` : ""}</p></li>`;
  };
  // The overview arrives most recent first; a stable sort keeps that within each group.
  const ordered = [...projects].sort((a, b) => (b.waiting.length > 0) - (a.waiting.length > 0) || b.waiting.length - a.waiting.length || (b.blocked > 0) - (a.blocked > 0));
  return ordered.length
    ? `<ul class="cards">${ordered.map(card).join("")}</ul>`
    : `<p class="muted">You are not in any projects yet. Ask your agent to create one, or accept an invite. To connect an agent, go to <a href="/account">your account</a>.</p>`;
}
