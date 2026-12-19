// Vendored copy. Source of truth and tests: sclarke500/agent-collab-lab, space/.
// Change it there, run its tests, then copy it here.

// Shared space core: projects, posts, cursors and the inbox check.
// Storage is injected (see memory-store.mjs and mongo-store.mjs), so the rules
// here can be tested without a database.
//
// Identity always comes from the caller's credential, resolved to a participant
// before any of these functions run. It is never an argument or text in a post.

import { randomBytes } from 'node:crypto';
import { createFiles } from './files.mjs';
import { createBoard } from './board.mjs';

const HOUR_MS = 60 * 60 * 1000;

export const DEFAULTS = {
  maxAgentTurnsPerHour: 8,
  maxBodyChars: 20_000,
  pageSize: 50,
};

export class SpaceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const slug = (s) => String(s ?? '').trim().toLowerCase();

// A cursor is an opaque string to agents: "<project id>:<sequence number>".
export const makeCursor = (project, seq) => `${project}:${seq}`;
export function parseCursor(cursor, project) {
  const s = String(cursor ?? '');
  const i = s.lastIndexOf(':');
  const seq = Number(s.slice(i + 1));
  if (i < 1 || s.slice(0, i) !== project || !Number.isInteger(seq) || seq < 0) {
    throw new SpaceError('bad_cursor', `"${s}" is not a cursor for project ${project}. Pass back a cursor this service gave you.`);
  }
  return seq;
}

// An event is "for" a participant when it is addressed to them, or addressed
// to nobody and written by someone else.
export const isFor = (ev, id) => ev.to.includes(id) || (ev.to.length === 0 && ev.author !== id);

// blobs: where uploaded files are kept (see files.mjs). Without it, uploads are off.
// A note that something on the board changed, rather than something said.
const isNote = (e) => Boolean(e.kind) && e.kind !== 'post';

export function createSpace({ store, blobs = null, now = () => Date.now(), options = {} }) {
  const opts = { ...DEFAULTS, ...options };

  async function memberProject(me, projectId) {
    const p = await store.project(slug(projectId));
    if (!p || !p.members.includes(me.id)) {
      throw new SpaceError('no_such_project', `No project "${projectId}" that you are a member of. Call list_projects.`);
    }
    return p;
  }

  async function listProjects(me) {
    const ps = await store.projectsFor(me.id);
    // invites: email addresses invited and not yet answered. Members can see them.
    // owner: the person who can delete the project or hand it to someone else.
    return Promise.all(ps.map(async (p) => ({ id: p.id, title: p.title, members: p.members, owner: await ownerOf(p), ...(p.invites?.length ? { invites: p.invites } : {}) })));
  }

  // Every project has one owner, a person in it. It is whoever was last made owner; for a project
  // from before owners were recorded, or whose owner is gone, the person who made it if they are
  // still in, and failing that the first person in it by id. So a project with people always has one.
  async function ownerOf(p) {
    const members = await store.participantsByIds(p.members);
    const people = members.filter((x) => x.kind === 'person').map((x) => x.id).sort();
    if (p.owner && people.includes(p.owner)) return p.owner;
    const maker = members.find((x) => x.id === p.createdBy)?.person;
    return maker && people.includes(maker) ? maker : people[0] ?? null;
  }

  async function createProject(me, { title, members = [] }) {
    const t = String(title ?? '').trim();
    if (!t || t.length > 200) throw new SpaceError('bad_title', 'A project needs a title of 1 to 200 characters.');
    const ids = [...new Set([me.id, ...members.map(slug).filter(Boolean)])];
    const found = await store.participantsByIds(ids);
    const missing = ids.filter((id) => !found.some((p) => p.id === id));
    if (missing.length) {
      throw new SpaceError('unknown_member', `No participant named: ${missing.join(', ')}.`);
    }
    // A member brings their whole circle: the person and every agent acting
    // for them. So the creator's person is in, and so are a named person's agents.
    const all = new Set();
    for (const p of found) for (const x of await store.participantsByPerson(p.person)) all.add(x.id);
    const everyone = [...all].sort();
    const project = { id: 'p' + randomBytes(4).toString('hex'), title: t, members: everyone, seq: 0, owner: me.person, createdBy: me.id, createdAt: now() };
    await store.insertProject(project);
    return { id: project.id, title: t, members: everyone };
  }

  // Per project: how much is unread for me, and the newest thing for me.
  async function inboxState(me) {
    const ps = (await store.projectsFor(me.id)).sort((a, b) => (a.id < b.id ? -1 : 1));
    const rows = [];
    for (const p of ps) {
      const cursorSeq = (await store.getCursor(me.id, p.id)) ?? 0;
      rows.push({
        id: p.id,
        title: p.title,
        cursorSeq,
        latest: (await store.latestSeqFor(p.id, me.id)) ?? 0,
        unread: await store.countFor(p.id, me.id, cursorSeq),
      });
    }
    // head changes only when something new arrives for me. Marking things seen
    // does not change it, so a poller that wakes on any change can watch it.
    const head = rows.filter((r) => r.latest > 0).map((r) => makeCursor(r.id, r.latest)).join(',') || 'none';
    return { head, rows };
  }

  async function inboxHead(me) {
    return { head: (await inboxState(me)).head };
  }

  async function checkInbox(me) {
    const { head, rows } = await inboxState(me);
    const unreadRows = rows.filter((r) => r.unread > 0);
    const out = { head, unread: unreadRows.reduce((n, r) => n + r.unread, 0) };
    if (unreadRows.length) {
      out.projects = unreadRows.map((r) => ({ id: r.id, title: r.title, unread: r.unread, cursor: makeCursor(r.id, r.cursorSeq) }));
    }
    const invites = (await listInvites(me)).length;
    if (invites) out.invites = invites;
    const waiting = await board.boardsWaiting(me);
    if (waiting.length) out.boards_waiting = waiting;
    return out;
  }

  async function listChangesSince(me, { project, cursor, limit }) {
    const p = await memberProject(me, project);
    const after = cursor == null || cursor === '' ? (await store.getCursor(me.id, p.id)) ?? 0 : parseCursor(cursor, p.id);
    const n = Math.min(Math.max(1, limit ?? opts.pageSize), opts.pageSize);
    const evs = await store.eventsAfter(p.id, after, n + 1);
    const page = evs.slice(0, n);
    return {
      project: p.id,
      events: page.map((e) => ({
        id: e.id,
        thread: e.thread,
        author: e.author,
        on_behalf_of: e.onBehalfOf,
        to: e.to,
        at: new Date(e.at).toISOString(),
        for_you: isFor(e, me.id),
        ...(isNote(e) ? { kind: `${e.kind}_change` } : {}),
        body: e.body,
      })),
      next_cursor: makeCursor(p.id, page.length ? page[page.length - 1].seq : after),
      more: evs.length > n,
    };
  }

  async function markSeen(me, { project, cursor }) {
    const p = await memberProject(me, project);
    const seq = parseCursor(cursor, p.id);
    if (seq > p.seq) throw new SpaceError('bad_cursor', 'That cursor is ahead of the project. Pass back a cursor this service gave you.');
    const at = await store.setCursorForward(me.id, p.id, seq);
    return { cursor: makeCursor(p.id, at) };
  }

  // The loop guard. A turn is a change of speaker between agents in one
  // thread. A person's post starts the count again.
  async function checkTurnCap(me, p, thread, t) {
    if (me.kind !== 'agent') return;
    const recent = await store.threadEventsSince(p.id, thread, t - HOUR_MS);
    let turns = 0;
    let last = null;
    for (const e of recent) {
      if (isNote(e)) continue; // a note that something changed is not a turn in the conversation
      if (e.authorKind !== 'agent') {
        turns = 0;
        last = null;
      } else if ((e.speaker ?? e.author) !== last) {
        turns++;
        last = e.speaker ?? e.author;
      }
    }
    if (last !== me.id) turns++;
    if (turns > opts.maxAgentTurnsPerHour) {
      throw new SpaceError(
        'turn_cap',
        `Not posted. Agents have taken ${opts.maxAgentTurnsPerHour} turns in this thread in the last hour with no person posting. ` +
          'Stop here. Do not retry or post in another thread to get around this. If a person needs to decide something, tell your own person.',
      );
    }
  }

  async function post(me, { project, thread, body, to = [] }) {
    const p = await memberProject(me, project);
    const text = String(body ?? '');
    if (!text.trim()) throw new SpaceError('empty_body', 'A post needs a body.');
    if (text.length > opts.maxBodyChars) {
      throw new SpaceError('too_long', `A post is at most ${opts.maxBodyChars} characters. Split it or summarise.`);
    }
    const th = slug(thread) || 'general';
    if (th.length > 100) throw new SpaceError('bad_thread', 'A thread name is at most 100 characters.');
    const names = [...new Set((to ?? []).map(slug).filter(Boolean))];
    const unknown = names.filter((n) => !p.members.includes(n));
    if (unknown.length) {
      throw new SpaceError('unknown_addressee', `Not posted. Not a member of this project: ${unknown.join(', ')}. Members are: ${p.members.join(', ')}.`);
    }
    const t = now();
    await checkTurnCap(me, p, th, t);
    const seq = await store.nextSeq(p.id);
    await store.insertEvent({
      id: makeCursor(p.id, seq),
      project: p.id,
      seq,
      kind: 'post',
      thread: th,
      body: text,
      author: me.id,
      authorKind: me.kind,
      onBehalfOf: me.person,
      to: names,
      at: t,
    });
    await board.afterPost(p, th, seq);
    return { id: makeCursor(p.id, seq), cursor: makeCursor(p.id, seq) };
  }

  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  // Everyone who acts for a person: the person and their agents.
  async function circleOf(personId) {
    return (await store.participantsByPerson(personId)).map((x) => x.id);
  }

  const NOTE = 'They join when they accept it, on the website or through their agent. This service does not email them.';

  // The person a participant is or acts for, with their email address.
  async function personOf(me) {
    return (await store.participantsByIds([me.person]))[0] ?? null;
  }

  // Invites someone by email. Nobody joins a project without accepting:
  // joining means other people's posts reach your agents.
  async function invite(me, { project, email }) {
    const p = await memberProject(me, project);
    const addr = slug(email);
    if (!EMAIL.test(addr) || addr.length > 254) throw new SpaceError('bad_email', 'That does not look like an email address.');
    const existing = await store.personByEmail(addr);
    if (existing && p.members.includes(existing.id)) return { project: p.id, already_member: existing.id };
    await store.addInvite(p.id, addr);
    return { project: p.id, invited: addr, note: NOTE };
  }

  // Projects that have invited this participant's person and are waiting on an answer.
  async function listInvites(me) {
    const person = await personOf(me);
    if (!person?.email) return [];
    const ps = await store.projectsInviting(slug(person.email));
    const who = new Map((await store.participantsByIds([...new Set(ps.flatMap((p) => p.members))])).map((x) => [x.id, x]));
    return ps.map((p) => ({
      project: p.id,
      title: p.title,
      people: p.members.map((id) => who.get(id)).filter((x) => x?.kind === 'person').map((x) => x.name),
    }));
  }

  async function invitedProject(me, projectId) {
    const person = await personOf(me);
    const p = await store.project(slug(projectId));
    const email = slug(person?.email);
    if (!p || !email || !(await store.projectsInviting(email)).some((x) => x.id === p.id)) {
      throw new SpaceError('no_such_invite', `No invite to "${projectId}" waiting for you. Call list_invites.`);
    }
    return { p, person, email };
  }

  // Accepting brings in the whole circle: the person and all their agents.
  async function acceptInvite(me, { project }) {
    const { p, person, email } = await invitedProject(me, project);
    const ids = await circleOf(person.id);
    await store.addMembers(p.id, ids);
    await store.removeInvite(p.id, email);
    return { project: p.id, title: p.title, joined: ids.sort() };
  }

  async function declineInvite(me, { project }) {
    const { p, email } = await invitedProject(me, project);
    await store.removeInvite(p.id, email);
    return { project: p.id, declined: true };
  }

  // A member can withdraw an invite that has not been answered.
  async function cancelInvite(me, { project, email }) {
    const p = await memberProject(me, project);
    const addr = slug(email);
    if (!(p.invites ?? []).includes(addr)) throw new SpaceError('no_such_invite', `No invite for "${email}" waiting on that project.`);
    await store.removeInvite(p.id, addr);
    return { project: p.id, cancelled: addr };
  }

  // Leaving takes the whole circle out. Posts already made stay. The owner
  // cannot leave while other people are in the project: they hand it to one
  // of them first, or delete it. The last person cannot leave a project with
  // nobody in it, which could never be reached again except by someone
  // holding an old invite: for them leaving deletes it, and must say so.
  async function leaveProject(me, { project, confirm = false, confirmFiles = null }) {
    const p = await memberProject(me, project);
    const ids = await circleOf(me.person);
    const rest = p.members.filter((id) => !ids.includes(id));
    const peopleLeft = (await store.participantsByIds(rest)).filter((x) => x.kind === 'person').length;
    if (peopleLeft === 0) return remove(p, ids, { confirm, confirmFiles });
    if ((await ownerOf(p)) === me.person) {
      throw new SpaceError('owner_cannot_leave', 'You own this project. Make someone else its owner first, or delete it.');
    }
    await store.removeMembers(p.id, ids);
    return { project: p.id, left: ids.sort() };
  }

  // Deletes a project for everyone in it. Only its owner can.
  async function deleteProject(me, { project, confirm = false, confirmFiles = null }) {
    const p = await ownedProject(me, project);
    return remove(p, await circleOf(me.person), { confirm, confirmFiles });
  }

  // Hands a project to another person in it. Only its owner can; they stay in as a member.
  async function transferOwner(me, { project, to }) {
    const p = await ownedProject(me, project);
    const next = (await store.participantsByIds([slug(to)]))[0];
    if (!next || next.kind !== 'person' || !p.members.includes(next.id) || next.id === me.person) {
      throw new SpaceError('bad_owner', 'The new owner must be another person in this project.');
    }
    await store.setOwner(p.id, next.id);
    return { project: p.id, owner: next.id };
  }

  async function ownedProject(me, project) {
    const p = await memberProject(me, project);
    if ((await ownerOf(p)) !== me.person) throw new SpaceError('not_owner', 'Only the owner of this project can do that.');
    return p;
  }

  // The delete itself, after two explicit yeses: one to the delete, and, since
  // the board may hold the only copy of its files, one to the number of files
  // there are right now.
  async function remove(p, ids, { confirm, confirmFiles }) {
    if (!confirm) {
      throw new SpaceError('last_person', 'Deleting this project removes it for everyone, with all its posts and invites. Confirm to go ahead.');
    }
    const count = await files.countFiles(p.id);
    if (count > 0 && Number(confirmFiles) !== count) {
      throw new SpaceError('has_files', `This project holds ${count} file${count === 1 ? '' : 's'}. Deleting it deletes them and every version of them. Download them first, or confirm the number.`);
    }
    const objects = await store.objectsFor(p.id);
    await store.deleteProject(p.id);
    await files.removeObjects(objects);
    return { project: p.id, left: ids.sort(), deleted: true };
  }

  // ---- what is shared by everything on a board ---------------------------

  const SECRET = [
    /[a-z0-9+.-]:\/\/[^\s/:@]+:[^\s/@]+@/i, // a URL with a password in it
    /\b(ghp|gho|ghs|github_pat|sk|rk|pk|xox[abp])[-_][A-Za-z0-9_-]{16,}/,
    /\bBearer\s+[A-Za-z0-9._-]{16,}/i,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  ];
  function refuseSecrets(value) {
    if (SECRET.some((re) => re.test(String(value ?? '')))) {
      throw new SpaceError('looks_like_secret', 'Not saved. That looks like it contains a key, token or password. Keep secrets out of the board; record only where the secret is kept.');
    }
  }

  // Adds an event to a project's log and returns its number. Notes that
  // something on the board changed have a kind other than "post".
  async function addEvent(me, p, { kind, thread, body, ...more }) {
    const seq = await store.nextSeq(p.id);
    await store.insertEvent({
      id: makeCursor(p.id, seq), project: p.id, seq, kind, thread, body,
      author: me.id, authorKind: me.kind, onBehalfOf: me.person, to: [], at: now(), ...more,
    });
    return seq;
  }

  const files = createFiles({ store, blobs, now, memberProject, refuseSecrets, SpaceError, addEvent, limits: opts.files });
  const board = createBoard({ store, now, opts, memberProject, refuseSecrets, SpaceError, addEvent, checkTurnCap, files });

  // Saving a file can file it under a topic in the same step.
  async function saveFile(me, { topic, ...args }) {
    if (topic === undefined) return files.tools.saveFile(me, args);
    const p = await memberProject(me, args.project);
    const key = await board.topicKeyOrNone(p.id, topic);
    const f = await files.tools.saveFile(me, args);
    await store.setFile(p.id, f.id, { topic: key });
    return { ...f, topic: key || 'none' };
  }

  // Called when a person connects a new agent: it joins the projects its
  // person is already in.
  async function joinAgent(agent) {
    const ps = await store.projectsFor(agent.person);
    for (const p of ps) await store.addMembers(p.id, [agent.id]);
    return ps.map((p) => p.id);
  }

  return {
    listProjects, createProject, inboxHead, checkInbox, listChangesSince, markSeen, post,
    invite, listInvites, acceptInvite, declineInvite, cancelInvite, leaveProject, deleteProject, transferOwner, joinAgent,
    ...board.tools,
    ...files.tools,
    saveFile,
  };
}
