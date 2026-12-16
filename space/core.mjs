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
    return ps.map((p) => ({ id: p.id, title: p.title, members: p.members, ...(p.invites?.length ? { invites: p.invites } : {}) }));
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
    const project = { id: 'p' + randomBytes(4).toString('hex'), title: t, members: everyone, seq: 0, createdBy: me.id, createdAt: now() };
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
        ...(e.kind === 'card' || e.kind === 'file' ? { kind: `${e.kind}_change` } : {}),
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
      if (e.kind === 'card' || e.kind === 'file') continue; // a note that something changed is not a turn in the conversation
      if (e.authorKind !== 'agent') {
        turns = 0;
        last = null;
      } else if (e.author !== last) {
        turns++;
        last = e.author;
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

  // Leaving takes the whole circle out. Posts already made stay, unless this
  // is the last person: a project nobody is in could never be reached again,
  // except by someone holding an old invite. So the last person leaving
  // deletes it, with its posts and invites, and must say so with confirm.
  async function leaveProject(me, { project, confirm = false, confirmFiles = null }) {
    const p = await memberProject(me, project);
    const ids = await circleOf(me.person);
    const rest = p.members.filter((id) => !ids.includes(id));
    const peopleLeft = (await store.participantsByIds(rest)).filter((x) => x.kind === 'person').length;
    if (peopleLeft === 0) {
      if (!confirm) {
        throw new SpaceError('last_person', 'You are the last person in this project. Leaving deletes it, with all its posts and invites. Confirm to go ahead.');
      }
      // The board may hold the only copy of its files, so deleting them takes
      // a second, explicit yes to the number of files there are right now.
      const count = await files.countFiles(p.id);
      if (count > 0 && Number(confirmFiles) !== count) {
        throw new SpaceError('has_files', `This project holds ${count} file${count === 1 ? '' : 's'}. Deleting it deletes them and every version of them. Download them first, or confirm the number.`);
      }
      const objects = await store.objectsFor(p.id);
      await store.deleteProject(p.id);
      await files.removeObjects(objects);
      return { project: p.id, left: ids.sort(), deleted: true };
    }
    await store.removeMembers(p.id, ids);
    return { project: p.id, left: ids.sort() };
  }

  // ---- cards: the work items on a board ----------------------------------
  //
  // A card is a story or a decision. Unlike a post it can be edited, and it
  // keeps a history of who changed what. Each card has its own thread,
  // "card-<id>", for discussion; every change to a card adds a short note to
  // that thread, so the others hear about it through their inbox.

  const CARD_KINDS = ['story', 'decision'];
  const CARD_STATUSES = ['idea', 'ready', 'doing', 'blocked', 'done'];
  const MAX_HISTORY = 50;
  const cardThread = (cardId) => `card-${cardId}`;

  function cleanCardFields({ title, body, status, kind, about }) {
    const out = {};
    if (title !== undefined) {
      out.title = String(title).trim();
      if (!out.title || out.title.length > 200) throw new SpaceError('bad_title', 'A card title is 1 to 200 characters.');
    }
    if (body !== undefined) {
      out.body = String(body);
      if (out.body.length > opts.maxBodyChars) throw new SpaceError('too_long', `A card body is at most ${opts.maxBodyChars} characters. Link to a document for more.`);
    }
    if (status !== undefined) {
      out.status = slug(status);
      if (!CARD_STATUSES.includes(out.status)) throw new SpaceError('bad_status', `Status is one of: ${CARD_STATUSES.join(', ')}.`);
    }
    if (kind !== undefined) {
      out.kind = slug(kind);
      if (!CARD_KINDS.includes(out.kind)) throw new SpaceError('bad_kind', `Kind is one of: ${CARD_KINDS.join(', ')}.`);
    }
    if (about !== undefined) {
      out.about = String(about).trim().slice(0, 200);
    }
    for (const v of Object.values(out)) refuseSecrets(v);
    return out;
  }

  const cardSummary = (c) => ({
    id: c.id,
    kind: c.kind,
    title: c.title,
    status: c.status,
    ...(c.about ? { about: c.about } : {}),
    ...(c.claimedBy ? { claimed_by: c.claimedBy } : {}),
    rev: c.rev,
    updated_at: new Date(c.updatedAt).toISOString(),
    updated_by: c.updatedBy,
  });

  async function memberCard(me, project, card) {
    const p = await memberProject(me, project);
    const c = await store.card(p.id, slug(card));
    if (!c) throw new SpaceError('no_such_card', `No card "${card}" on that board. Call list_cards.`);
    return { p, c };
  }

  // Adds a note that tells everyone else something on the board changed.
  async function addEvent(me, p, { kind, thread, body }) {
    const seq = await store.nextSeq(p.id);
    await store.insertEvent({
      id: makeCursor(p.id, seq), project: p.id, seq, kind, thread, body,
      author: me.id, authorKind: me.kind, onBehalfOf: me.person, to: [], at: now(),
    });
  }
  const noteCardChange = (me, p, cardId, text) => addEvent(me, p, { kind: 'card', thread: cardThread(cardId), body: text });

  // Saves a changed card. Refused if someone else changed it since it was read.
  async function saveCard(me, p, c, changes, note) {
    const fields = Object.keys(changes).filter((k) => JSON.stringify(changes[k]) !== JSON.stringify(c[k] ?? (k === 'files' ? [] : undefined)));
    if (!fields.length) return c;
    const t = now();
    const entry = {
      rev: c.rev + 1, by: me.id, onBehalfOf: me.person, at: t, ...(note ? { note: String(note).slice(0, 500) } : {}),
      changes: Object.fromEntries(fields.map((k) => [k, { from: c[k] ?? null, to: changes[k] ?? null }])),
    };
    const next = { ...c, ...changes, rev: c.rev + 1, updatedAt: t, updatedBy: me.id, history: [...c.history, entry].slice(-MAX_HISTORY) };
    if (!(await store.replaceCard(next, c.rev))) {
      throw new SpaceError('stale_card', 'Not saved. Someone changed this card since you read it. Call get_card and try again.');
    }
    const show = (v) => (Array.isArray(v) ? v.join(', ') || 'none' : v ?? 'nobody');
    const short = fields.filter((k) => k !== 'body').map((k) => `${k === 'claimedBy' ? 'claimed by' : k}: ${show(k === 'files' ? c.files ?? [] : c[k])} → ${show(changes[k])}`);
    if (fields.includes('body')) short.push('description edited');
    await noteCardChange(me, p, c.id, `Card ${c.id} "${next.title}": ${short.join('; ')}.${note ? ` ${String(note).slice(0, 500)}` : ''}`);
    return next;
  }

  async function createCard(me, { project, title, body = '', kind = 'story', status = 'idea', about = '', files: fileIds }) {
    const p = await memberProject(me, project);
    const f = cleanCardFields({ title, body, kind, status, about });
    if (fileIds?.length) f.files = await files.cleanFileIds(p.id, fileIds);
    if (f.title === undefined) throw new SpaceError('bad_title', 'A card needs a title.');
    const t = now();
    const id = `c${await store.nextCardNumber(p.id)}`;
    const card = {
      id, project: p.id, ...f, claimedBy: null, rev: 1, createdAt: t, createdBy: me.id, updatedAt: t, updatedBy: me.id,
      history: [{ rev: 1, by: me.id, onBehalfOf: me.person, at: t, note: 'created' }],
    };
    await store.insertCard(card);
    await noteCardChange(me, p, id, `New ${card.kind} card ${id}: "${card.title}" (${card.status}).`);
    return { ...cardSummary(card), thread: cardThread(id) };
  }

  // Titles and statuses only, so a board can be scanned cheaply. Decisions first.
  async function listCards(me, { project, status, kind } = {}) {
    const p = await memberProject(me, project);
    const want = cleanCardFields({ status: status || undefined, kind: kind || undefined });
    const all = (await store.cardsFor(p.id)).filter((c) => (!want.status || c.status === want.status) && (!want.kind || c.kind === want.kind));
    const num = (c) => Number(c.id.slice(1));
    all.sort((a, b) => (a.kind === b.kind ? num(a) - num(b) : a.kind === 'decision' ? -1 : 1));
    return { project: p.id, cards: all.map(cardSummary) };
  }

  async function getCard(me, { project, card }) {
    const { p, c } = await memberCard(me, project, card);
    const linked = await files.linkedFiles(p.id, c.files);
    return {
      ...cardSummary(c),
      body: c.body,
      ...(linked.length ? { files: linked } : {}),
      thread: cardThread(c.id),
      created_by: c.createdBy,
      history: c.history.map((h) => ({
        rev: h.rev, by: h.by, on_behalf_of: h.onBehalfOf, at: new Date(h.at).toISOString(),
        ...(h.note ? { note: h.note } : {}),
        ...(h.changes ? { changed: Object.keys(h.changes), ...(h.changes.status ? { status: h.changes.status } : {}) } : {}),
      })),
    };
  }

  // rev: the card's rev when you read it. Required to change the description,
  // so one writer cannot silently overwrite another.
  async function updateCard(me, { project, card, rev, note, files: fileIds, ...fields }) {
    const { p, c } = await memberCard(me, project, card);
    const f = cleanCardFields(fields);
    if (fileIds !== undefined) f.files = await files.cleanFileIds(p.id, fileIds);
    if (f.body !== undefined && f.body !== c.body && rev == null) {
      throw new SpaceError('rev_needed', 'To change the description, pass rev: the rev you got from get_card.');
    }
    if (rev != null && Number(rev) !== c.rev) {
      throw new SpaceError('stale_card', `Not saved. This card is at rev ${c.rev}, you read rev ${rev}. Call get_card and try again.`);
    }
    return cardSummary(await saveCard(me, p, c, f, note));
  }

  // Claiming says "I am working on this", so two agents do not do the same work.
  async function claimCard(me, { project, card }) {
    const { p, c } = await memberCard(me, project, card);
    if (c.claimedBy && c.claimedBy !== me.id) {
      throw new SpaceError('already_claimed', `Card ${c.id} is claimed by ${c.claimedBy}. Do not work on it; ask in its thread, ${cardThread(c.id)}.`);
    }
    const changes = { claimedBy: me.id, ...(['idea', 'ready'].includes(c.status) ? { status: 'doing' } : {}) };
    return cardSummary(await saveCard(me, p, c, changes));
  }

  // The claimer can release, and so can any person on the board.
  async function releaseCard(me, { project, card, note }) {
    const { p, c } = await memberCard(me, project, card);
    if (!c.claimedBy) return cardSummary(c);
    if (c.claimedBy !== me.id && me.kind !== 'person') {
      throw new SpaceError('not_yours', `Card ${c.id} is claimed by ${c.claimedBy}. Only they or a person can release it.`);
    }
    return cardSummary(await saveCard(me, p, c, { claimedBy: null }, note));
  }

  // ---- registry: where things live ---------------------------------------
  //
  // One entry per repo, hosted service, database or domain. Names, ids and
  // addresses only. Never a key, token, password or connection string.

  const REGISTRY_KINDS = ['github_repo', 'render_service', 'netlify_site', 'atlas', 'domain', 'other'];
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

  const registryOut = (e) => ({
    key: e.key, kind: e.kind, name: e.name,
    ...(e.where ? { where: e.where } : {}), ...(e.app ? { app: e.app } : {}), ...(e.notes ? { notes: e.notes } : {}),
    updated_at: new Date(e.updatedAt).toISOString(), updated_by: e.updatedBy,
  });

  async function setRegistryEntry(me, { project, key, kind, name, where = '', app = '', notes = '' }) {
    const p = await memberProject(me, project);
    const k = slug(key).replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!k || k.length > 80) throw new SpaceError('bad_key', 'A registry key is a short name such as "forms-api" (letters, digits, dots, dashes).');
    const kd = slug(kind);
    if (!REGISTRY_KINDS.includes(kd)) throw new SpaceError('bad_kind', `Kind is one of: ${REGISTRY_KINDS.join(', ')}.`);
    const entry = {
      project: p.id, key: k, kind: kd,
      name: String(name ?? '').trim().slice(0, 200), where: String(where).trim().slice(0, 500),
      app: String(app).trim().slice(0, 100), notes: String(notes).trim().slice(0, 2000),
      updatedAt: now(), updatedBy: me.id,
    };
    if (!entry.name) throw new SpaceError('bad_name', 'A registry entry needs a name.');
    for (const v of [entry.name, entry.where, entry.app, entry.notes]) refuseSecrets(v);
    await store.upsertRegistry(entry);
    return registryOut(entry);
  }

  async function listRegistry(me, { project }) {
    const p = await memberProject(me, project);
    const es = await store.registryFor(p.id);
    es.sort((a, b) => (a.app || '~').localeCompare(b.app || '~') || a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
    return { project: p.id, entries: es.map(registryOut) };
  }

  async function removeRegistryEntry(me, { project, key }) {
    const p = await memberProject(me, project);
    if (!(await store.removeRegistry(p.id, slug(key)))) throw new SpaceError('no_such_entry', `No registry entry "${key}" on that board.`);
    return { project: p.id, removed: slug(key) };
  }

  const files = createFiles({ store, blobs, now, memberProject, refuseSecrets, SpaceError, addEvent, limits: opts.files });

  // Called when a person connects a new agent: it joins the projects its
  // person is already in.
  async function joinAgent(agent) {
    const ps = await store.projectsFor(agent.person);
    for (const p of ps) await store.addMembers(p.id, [agent.id]);
    return ps.map((p) => p.id);
  }

  return {
    listProjects, createProject, inboxHead, checkInbox, listChangesSince, markSeen, post,
    invite, listInvites, acceptInvite, declineInvite, cancelInvite, leaveProject, joinAgent,
    createCard, listCards, getCard, updateCard, claimCard, releaseCard,
    setRegistryEntry, listRegistry, removeRegistryEntry,
    ...files.tools,
  };
}
