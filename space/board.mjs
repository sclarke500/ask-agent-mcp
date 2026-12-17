// Vendored copy. Source of truth and tests: sclarke500/agent-collab-lab, space/.
// Change it there, run its tests, then copy it here.

// A board: cards (stories, decisions, requests), topics and the registry.
// The rules only; storage is injected, as in core.mjs.
//
// Two things here are worked out from the records each time, not stored, so
// they cannot disagree with them:
// - a decision is "replaced" when a decided one names it in `replaces`;
// - a request has news for a board when the other side acted after the point
//   that board last said it had handled.

const MAX_HISTORY = 50;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const iso = (ms) => new Date(ms).toISOString();
const num = (id) => Number(id.slice(1));

const STATUSES = {
  story: ['idea', 'ready', 'doing', 'blocked', 'done'],
  decision: ['proposed', 'decided'], // and "replaced", which is never set by hand
  request: ['new', 'accepted', 'doing', 'declined', 'done'],
};
export const CARD_STATUSES = [...new Set([...Object.values(STATUSES).flat(), 'replaced'])];
export const TOPIC_STATUSES = ['focus', 'active', 'waiting', 'paused', 'done'];
export const STAGES = ['live', 'beta', 'test', 'retired'];
const OPEN_REQUEST = ['new', 'accepted', 'doing'];
const URGENCY = ['low', 'normal', 'high'];
const REGISTRY_KINDS = ['github_repo', 'render_service', 'netlify_site', 'atlas', 'domain', 'other'];

// Decisions once used the work statuses, and older connectors still send them.
const decisionStatus = (s) => (s === 'done' ? 'decided' : ['idea', 'ready', 'doing', 'blocked'].includes(s) ? 'proposed' : s);

export function createBoard({ store, now, opts, memberProject, refuseSecrets, SpaceError, addEvent, checkTurnCap, files }) {
  const fail = (code, message) => { throw new SpaceError(code, message); };
  const slug = (s) => String(s ?? '').trim().toLowerCase();
  const oneOf = (list, v, code, what) => (list.includes(v) ? v : fail(code, `${what} is one of: ${list.join(', ')}.`));
  const text = (v, max, what) => {
    const s = String(v ?? '').trim();
    if (s.length > max) fail('too_long', `${what} is at most ${max} characters.`);
    refuseSecrets(s);
    return s;
  };
  const keyFrom = (v, what) => {
    const k = slug(v).replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!k || k.length > 80) fail('bad_key', `${what} is a short name such as "forms-api" (letters, digits, dots, dashes).`);
    return k;
  };

  // ---- cards --------------------------------------------------------------
  //
  // Unlike a post a card can be edited, and it keeps a history of who changed
  // what. Each has its own thread, "card-<id>"; every change adds a short note
  // there, so the others hear about it through their inbox.

  const cardThread = (cardId) => `card-${cardId}`;

  function cleanCardFields({ title, body, about }) {
    const out = {};
    if (title !== undefined) {
      out.title = String(title).trim();
      if (!out.title || out.title.length > 200) fail('bad_title', 'A card title is 1 to 200 characters.');
    }
    if (body !== undefined) {
      out.body = String(body);
      if (out.body.length > opts.maxBodyChars) fail('too_long', `A card body is at most ${opts.maxBodyChars} characters. Link to a document for more.`);
    }
    if (about !== undefined) out.about = String(about).trim().slice(0, 200);
    for (const v of Object.values(out)) refuseSecrets(v);
    return out;
  }

  function cleanStatus(kind, status) {
    const s = kind === 'decision' ? decisionStatus(slug(status)) : slug(status);
    if (kind === 'decision' && s === 'replaced') fail('bad_status', 'A decision becomes replaced when a newer one that names it in "replaces" is decided. Save the newer decision instead.');
    return oneOf(STATUSES[kind], s, 'bad_status', `The status of a ${kind}`);
  }

  // As stored, with a decision's old work status read as the new one.
  const stored = (c) => (c.kind === 'decision' ? { ...c, status: decisionStatus(c.status) } : c);

  // Every card on a board, with replaced decisions worked out.
  async function boardCards(projectId) {
    const all = (await store.cardsFor(projectId)).map(stored).sort((a, b) => num(a.id) - num(b.id));
    const by = new Map(all.map((c) => [c.id, c]));
    const out = new Map(all.map((c) => [c.id, { ...c }]));
    for (const newer of all) {
      for (const id of newer.replaces ?? []) {
        if (!by.has(id)) continue;
        const old = out.get(id);
        if (newer.status === 'decided') Object.assign(old, { status: 'replaced', replacedBy: newer.id });
        else old.replacementProposed = [...(old.replacementProposed ?? []), newer.id];
      }
    }
    return [...out.values()];
  }

  const cardSummary = (c) => ({
    id: c.id, kind: c.kind, title: c.title, status: c.status,
    ...(c.replacedBy ? { replaced_by: c.replacedBy } : {}),
    ...(c.replacementProposed && !c.replacedBy ? { replacement_proposed: c.replacementProposed } : {}),
    ...(c.decidedOn && c.status !== 'proposed' ? { decided_on: c.decidedOn } : {}),
    ...(c.fromBoard ? { from_board: c.fromBoard, urgency: c.urgency } : {}),
    ...(c.topic ? { topic: c.topic } : {}),
    ...(c.about ? { about: c.about } : {}),
    ...(c.claimedBy ? { claimed_by: c.claimedBy } : {}),
    rev: c.rev, updated_at: iso(c.updatedAt), updated_by: c.updatedBy,
  });
  const summaryNow = async (projectId, id) => cardSummary((await boardCards(projectId)).find((c) => c.id === id));

  async function memberCard(me, project, card) {
    const p = await memberProject(me, project);
    const c = await store.card(p.id, slug(card));
    if (!c) fail('no_such_card', `No card "${card}" on that board. Call list_cards.`);
    return { p, c: stored(c) };
  }

  // The fields only a decision has.
  async function cleanDecision(p, kind, cardId, { replaces, decided_on: on, decided_by: by }) {
    const out = {};
    if (replaces === undefined && on === undefined && by === undefined) return out;
    if (kind !== 'decision') fail('bad_kind', 'Only a decision can have replaces, decided_on or decided_by.');
    if (on !== undefined) {
      if (!DAY.test(on) || Number.isNaN(Date.parse(on))) fail('bad_date', 'decided_on is a date such as 2026-12-16.');
      out.decidedOn = on;
    }
    if (by !== undefined) out.decidedBy = text(by, 100, 'decided_by');
    if (replaces !== undefined) {
      const ids = [...new Set(replaces.map(slug).filter(Boolean))];
      if (ids.length > 20) fail('too_many', 'A decision replaces at most 20 others.');
      const by = new Map((await boardCards(p.id)).map((c) => [c.id, c]));
      for (const id of ids) {
        if (id === cardId) fail('bad_replaces', 'A decision cannot replace itself.');
        if (by.get(id)?.kind !== 'decision') fail('bad_replaces', `${id} is not a decision on this board.`);
      }
      // Following the links down must never come back to this decision.
      const todo = [...ids];
      const seen = new Set();
      while (todo.length) {
        const id = todo.pop();
        if (id === cardId) fail('bad_replaces', `That would make ${cardId} replace a decision that already replaces it.`);
        if (seen.has(id)) continue;
        seen.add(id);
        todo.push(...(by.get(id)?.replaces ?? []));
      }
      out.replaces = ids;
    }
    return out;
  }
  const today = () => iso(now()).slice(0, 10);

  // Saves a changed card. Refused if someone else changed it since it was read.
  async function saveCard(me, p, c, changes, note) {
    const blank = (k) => (k === 'files' || k === 'replaces' ? [] : undefined);
    const fields = Object.keys(changes).filter((k) => JSON.stringify(changes[k]) !== JSON.stringify(c[k] ?? blank(k)));
    if (!fields.length) return;
    const why = text(note, 500, 'A note');
    const t = now();
    const entry = {
      rev: c.rev + 1, by: me.id, onBehalfOf: me.person, at: t, ...(why ? { note: why } : {}),
      changes: Object.fromEntries(fields.map((k) => [k, { from: c[k] ?? null, to: changes[k] ?? null }])),
    };
    const next = { ...c, ...changes, rev: c.rev + 1, updatedAt: t, updatedBy: me.id, history: [...c.history, entry].slice(-MAX_HISTORY) };
    if (!(await store.replaceCard(next, c.rev))) {
      fail('stale_card', 'Not saved. Someone changed this card since you read it. Call get_card and try again.');
    }
    const label = { claimedBy: 'claimed by', decidedOn: 'decided on', decidedBy: 'decided by' };
    const show = (k, v) => (Array.isArray(v) ? v.join(', ') || 'none' : v ?? (k === 'claimedBy' ? 'nobody' : 'none'));
    const short = fields.filter((k) => k !== 'body').map((k) => `${label[k] ?? k}: ${show(k, c[k] ?? blank(k))} → ${show(k, changes[k])}`);
    if (fields.includes('body')) short.push('description edited');
    const seq = await addEvent(me, p, { kind: 'card', thread: cardThread(c.id), body: `Card ${c.id} "${next.title}": ${short.join('; ')}.${why ? ` ${why}` : ''}` });
    // Anything but a claim is news to the board that asked.
    if (c.kind === 'request' && fields.some((k) => k !== 'claimedBy')) await store.cardNews(p.id, c.id, c.fromBoard, seq);
  }

  async function insertCard(me, p, fields, announce, more = {}) {
    const t = now();
    const id = `c${await store.nextCardNumber(p.id)}`;
    const card = {
      id, project: p.id, ...fields, claimedBy: null, rev: 1, createdAt: t, createdBy: me.id, updatedAt: t, updatedBy: me.id,
      history: [{ rev: 1, by: me.id, onBehalfOf: me.person, at: t, note: 'created' }],
    };
    await store.insertCard(card);
    const seq = await addEvent(me, p, { kind: 'card', thread: cardThread(id), body: announce(card), ...more });
    return { ...card, seq };
  }

  async function createCard(me, { project, title, body = '', kind = 'story', status, about = '', files: fileIds, topic, ...decision }) {
    const p = await memberProject(me, project);
    const kd = slug(kind) || 'story';
    if (kd === 'request') fail('bad_kind', 'To ask another board for something, use send_request.');
    oneOf(['story', 'decision'], kd, 'bad_kind', 'Kind');
    if (title === undefined) fail('bad_title', 'A card needs a title.');
    const f = { ...cleanCardFields({ title, body, about }), kind: kd, status: cleanStatus(kd, status ?? STATUSES[kd][0]) };
    Object.assign(f, await cleanDecision(p, kd, null, decision));
    if (kd === 'decision' && f.status === 'decided') f.decidedOn ??= today();
    if (fileIds?.length) f.files = await files.cleanFileIds(p.id, fileIds);
    if (topic) f.topic = await topicKey(p.id, topic);
    const card = await insertCard(me, p, f, (c) => `New ${c.kind} card ${c.id}: "${c.title}" (${c.status}).${c.replaces?.length ? ` ${c.status === 'decided' ? 'Replaces' : 'Would replace'} ${c.replaces.join(', ')}.` : ''}`);
    return { ...(await summaryNow(p.id, card.id)), thread: cardThread(card.id) };
  }

  // Titles and statuses only, so a board can be scanned cheaply. Decisions
  // first, then requests. Replaced decisions are left out unless asked for.
  async function listCards(me, { project, status, kind, topic, include_replaced: withReplaced } = {}) {
    const p = await memberProject(me, project);
    const kd = kind ? oneOf(Object.keys(STATUSES), slug(kind), 'bad_kind', 'Kind') : null;
    const st = status ? oneOf(CARD_STATUSES, slug(status), 'bad_status', 'Status') : null;
    const tp = topic ? (slug(topic) === 'none' ? '' : await topicKey(p.id, topic)) : null;
    const matches = (await boardCards(p.id)).filter((c) =>
      (!st || c.status === st || (c.kind === 'decision' && c.status === decisionStatus(st))) && (!kd || c.kind === kd) && (tp === null || (c.topic ?? '') === tp));
    const shown = matches.filter((c) => withReplaced || st === 'replaced' || c.status !== 'replaced');
    const order = { decision: 0, request: 1, story: 2 };
    shown.sort((a, b) => order[a.kind] - order[b.kind] || num(a.id) - num(b.id));
    const hidden = matches.length - shown.length;
    return { project: p.id, cards: shown.map(cardSummary), ...(hidden ? { replaced_decisions_not_shown: hidden } : {}) };
  }

  async function getCard(me, { project, card }) {
    const { p, c: raw } = await memberCard(me, project, card);
    const all = await boardCards(p.id);
    const c = all.find((x) => x.id === raw.id);
    const ref = (id) => {
      const x = all.find((y) => y.id === id);
      return x ? { id, title: x.title, status: x.status } : { id };
    };
    const linked = await files.linkedFiles(p.id, c.files);
    return {
      ...(c.replacedBy ? { notice: `This decision is no longer current. It was replaced by ${c.replacedBy}: "${ref(c.replacedBy).title}".` } : {}),
      ...cardSummary(c),
      ...(c.kind === 'request' ? { from_board_title: c.fromTitle } : {}),
      ...(c.decidedBy ? { decided_by: c.decidedBy } : {}),
      ...(c.replaces?.length ? { replaces: c.replaces.map(ref) } : {}),
      body: c.body,
      ...(linked.length ? { files: linked } : {}),
      thread: cardThread(c.id),
      ...(c.kind === 'request' ? { conversation: await conversation(c) } : {}),
      created_by: c.createdBy,
      history: c.history.map((h) => ({
        rev: h.rev, by: h.by, on_behalf_of: h.onBehalfOf, at: iso(h.at),
        ...(h.note ? { note: h.note } : {}),
        ...(h.changes ? { changed: Object.keys(h.changes), ...(h.changes.status ? { status: h.changes.status } : {}) } : {}),
      })),
    };
  }

  // rev: the card's rev when you read it. Required to change the description,
  // so one writer cannot silently overwrite another.
  async function updateCard(me, { project, card, rev, note, title, body, status, about, files: fileIds, topic, ...decision }) {
    const { p, c } = await memberCard(me, project, card);
    const f = cleanCardFields({ title, body, about });
    if (status !== undefined) {
      f.status = cleanStatus(c.kind, status);
      if (c.kind === 'decision' && f.status === 'decided') {
        const replacedBy = (await boardCards(p.id)).find((x) => x.id === c.id).replacedBy;
        if (replacedBy) fail('replaced', `${c.id} was replaced by ${replacedBy}. To go back to it, save a new decision that replaces ${replacedBy}.`);
        if (c.status !== 'decided' && !c.decidedOn) f.decidedOn = today();
      }
      if (c.kind === 'request' && ['declined', 'done'].includes(f.status) && f.status !== c.status && !String(note ?? '').trim()) {
        fail('reason_needed', f.status === 'declined' ? 'Say why in note: the board that asked will see it.' : 'Say in note what was built and how to use it: the board that asked will see it.');
      }
    }
    Object.assign(f, await cleanDecision(p, c.kind, c.id, decision));
    if (fileIds !== undefined) f.files = await files.cleanFileIds(p.id, fileIds);
    if (f.body !== undefined && f.body !== c.body && rev == null) fail('rev_needed', 'To change the description, pass rev: the rev you got from get_card.');
    if (rev != null && Number(rev) !== c.rev) fail('stale_card', `Not saved. This card is at rev ${c.rev}, you read rev ${rev}. Call get_card and try again.`);
    const key = topic === undefined ? undefined : await topicKeyOrNone(p.id, topic);
    await saveCard(me, p, c, f, note);
    if (key !== undefined) await store.patchCard(p.id, c.id, { topic: key });
    return summaryNow(p.id, c.id);
  }

  // Claiming says "I am working on this", so two agents do not do the same work.
  async function claimCard(me, { project, card }) {
    const { p, c } = await memberCard(me, project, card);
    if (c.claimedBy && c.claimedBy !== me.id) fail('already_claimed', `Card ${c.id} is claimed by ${c.claimedBy}. Do not work on it; ask in its thread, ${cardThread(c.id)}.`);
    await saveCard(me, p, c, { claimedBy: me.id, ...(['idea', 'ready'].includes(c.status) ? { status: 'doing' } : {}) });
    return summaryNow(p.id, c.id);
  }

  // The claimer can release, and so can any person on the board.
  async function releaseCard(me, { project, card, note }) {
    const { p, c } = await memberCard(me, project, card);
    if (c.claimedBy && c.claimedBy !== me.id && me.kind !== 'person') fail('not_yours', `Card ${c.id} is claimed by ${c.claimedBy}. Only they or a person can release it.`);
    if (c.claimedBy) await saveCard(me, p, c, { claimedBy: null }, note);
    return summaryNow(p.id, c.id);
  }

  // ---- requests: one board asks another -----------------------------------
  //
  // A request is a card on the board it is sent to, marked with the board that
  // sent it. It is addressed to a board, not a participant, because two
  // sessions of one agent share an identity and never see each other's posts
  // as new. Each board marks how far it has handled the conversation.

  async function sendRequest(me, { from_board: from, to_board: to, title, body, urgency = 'normal' }) {
    const a = await memberProject(me, from);
    const b = await memberProject(me, to);
    if (a.id === b.id) fail('same_board', 'That is the same board. Use create_card for work on your own board.');
    if (title === undefined || !String(body ?? '').trim()) fail('empty_body', 'A request needs a title, and a body that says what is wanted and why.');
    const f = { ...cleanCardFields({ title, body }), kind: 'request', status: 'new', urgency: oneOf(URGENCY, slug(urgency), 'bad_urgency', 'Urgency'), fromBoard: a.id, fromTitle: a.title };
    const card = await insertCard(me, b, f, (c) => `New request ${c.id} from the board "${a.title}": "${c.title}".`, { board: a.id });
    // Being new is what makes it show; the note about it is not extra news.
    await store.cardSeen(b.id, card.id, b.id, card.seq);
    return { request: `${b.id}/${card.id}`, to_board: b.title, status: 'new', next: 'The answer will show in check_board for your board.' };
  }

  const requestRef = (c) => `${c.project}/${c.id}`;
  const hasNews = (c, boardId) => (c.news?.[boardId] ?? 0) > (c.seen?.[boardId] ?? 0);
  // Which board was speaking. Anything not marked was done on the receiving board.
  const side = (c, e) => (e.board === c.fromBoard ? c.fromBoard : c.project);
  const said = (c, e) => ({ at: iso(e.at), by: e.author, board: side(c, e) === c.project ? 'receiving' : 'asking', text: e.body });

  async function conversation(c) {
    const evs = (await store.threadEventsSince(c.project, cardThread(c.id), 0)).filter((e) => e.kind !== 'card');
    return evs.slice(-50).map((e) => said(c, e));
  }

  // Requests to or from my boards, both ends of which I can see.
  async function myRequests(me, boards) {
    const mine = new Map((await store.projectsFor(me.id)).map((p) => [p.id, p]));
    const cards = await store.requestsFor(boards.filter((id) => mine.has(id)));
    return { mine, cards: cards.filter((c) => mine.has(c.project)) };
  }

  async function checkBoard(me, { project }) {
    const p = await memberProject(me, project);
    const { mine, cards } = await myRequests(me, [p.id]);
    const row = async (c) => {
      const out = { request: requestRef(c), title: c.title, status: c.status, urgency: c.urgency, ...(c.claimedBy ? { claimed_by: c.claimedBy } : {}) };
      if (!hasNews(c, p.id)) return out;
      const since = c.seen?.[p.id] ?? 0;
      const evs = (await store.threadEventsSince(c.project, cardThread(c.id), 0)).filter((e) => e.seq > since && side(c, e) !== p.id);
      const cut = (s) => (s.length > 4000 ? `${s.slice(0, 4000)} [cut off: see get_card]` : s);
      return { ...out, news: evs.slice(-10).map((e) => ({ ...said(c, e), text: cut(e.body) })), handled: Math.max(since, ...evs.map((e) => e.seq)) };
    };
    const received = cards.filter((c) => c.project === p.id && (OPEN_REQUEST.includes(c.status) || hasNews(c, p.id)));
    const sent = cards.filter((c) => c.fromBoard === p.id && (OPEN_REQUEST.includes(c.status) || hasNews(c, p.id)));
    return {
      project: p.id,
      received: await Promise.all(received.map(async (c) => ({ ...(await row(c)), from_board: c.fromTitle }))),
      sent: await Promise.all(sent.map(async (c) => ({ ...(await row(c)), to_board: mine.get(c.project).title }))),
    };
  }

  // For check_inbox: boards with a request nobody has answered, or an answer
  // nobody has handled.
  async function boardsWaiting(me) {
    const ids = (await store.projectsFor(me.id)).map((p) => p.id);
    const { mine, cards } = await myRequests(me, ids);
    const out = new Map();
    const add = (id, k) => {
      const r = out.get(id) ?? { id, title: mine.get(id).title, requests: 0, answers: 0 };
      r[k] += 1;
      out.set(id, r);
    };
    for (const c of cards) {
      if (c.status === 'new' || hasNews(c, c.project)) add(c.project, 'requests');
      if (mine.has(c.fromBoard) && hasNews(c, c.fromBoard)) add(c.fromBoard, 'answers');
    }
    return [...out.values()];
  }

  // Either side answers, moves the request on, or just marks it handled.
  async function answerRequest(me, { board, request, status, message, handled }) {
    const mineNow = await memberProject(me, board);
    const [on, id] = slug(request).split('/');
    if (!id) fail('no_such_request', 'request looks like p1234abcd/c5. Copy it from check_board.');
    const { p, c } = await memberCard(me, on, id);
    if (c.kind !== 'request' || ![c.project, c.fromBoard].includes(mineNow.id)) fail('no_such_request', `${request} is not a request to or from the board ${mineNow.id}.`);
    const asking = mineNow.id === c.fromBoard;
    const msg = String(message ?? '');
    if (msg.length > opts.maxBodyChars) fail('too_long', `A message is at most ${opts.maxBodyChars} characters.`);
    refuseSecrets(msg);
    const hasMsg = Boolean(msg.trim());
    if (status === undefined && !hasMsg && handled === undefined) fail('empty_body', 'Pass a message, a status, or handled.');
    const st = status === undefined ? c.status : cleanStatus('request', status);
    if (st !== c.status) {
      if (asking) fail('not_yours', 'Only the board that received the request can change its status. Send a message instead.');
      if (['declined', 'done'].includes(st) && !hasMsg) fail('reason_needed', st === 'declined' ? 'Declining needs a message that says why.' : 'Done needs a message that says what was built and how to use it.');
    }
    const speaker = `${me.id}@${mineNow.id}`;
    if (hasMsg) await checkTurnCap({ ...me, id: speaker }, p, cardThread(c.id), now());
    if (st !== c.status) await saveCard(me, p, c, { status: st });
    if (hasMsg) {
      const seq = await addEvent(me, p, { kind: 'post', thread: cardThread(c.id), body: msg, board: mineNow.id, speaker });
      await store.cardNews(p.id, c.id, asking ? c.project : c.fromBoard, seq);
    }
    if (handled !== undefined) {
      const n = Number(handled);
      if (!Number.isInteger(n) || n < 0 || n > (await store.project(p.id)).seq) fail('bad_handled', 'handled is the number check_board gave you for this request.');
      await store.cardSeen(p.id, c.id, mineNow.id, n);
    }
    const after = await store.card(p.id, c.id);
    return { request: requestRef(c), status: after.status, still_new_for_your_board: hasNews(after, mineNow.id) };
  }

  // An ordinary post in a request's thread is also an answer from this board.
  async function afterPost(p, thread, seq) {
    const id = /^card-(c\d+)$/.exec(thread)?.[1];
    const c = id && (await store.card(p.id, id));
    if (c?.kind === 'request') await store.cardNews(p.id, c.id, c.fromBoard, seq);
  }

  // ---- topics: the areas of work on a board --------------------------------
  //
  // A card, file, registry entry or named thread belongs to at most one topic.

  async function topicKey(projectId, topic) {
    const k = slug(topic);
    if (!(await store.topic(projectId, k))) fail('no_such_topic', `No topic "${topic}" on that board. Call get_topic without a topic to list them, or set_topic to add it.`);
    return k;
  }
  const topicKeyOrNone = async (projectId, topic) => (['', 'none'].includes(slug(topic)) ? '' : topicKey(projectId, topic));

  async function setTopic(me, { project, topic, name, summary, status, next }) {
    const p = await memberProject(me, project);
    const key = keyFrom(topic, 'A topic');
    if (key === 'none') fail('bad_key', '"none" means no topic. Use another name.');
    const old = await store.topic(p.id, key);
    const f = {};
    if (name !== undefined) f.name = text(name, 100, 'A topic name') || fail('bad_name', 'A topic needs a name.');
    if (summary !== undefined) f.summary = text(summary, 3000, 'A topic summary');
    if (next !== undefined) f.next = text(next, 500, 'What is next');
    if (status !== undefined) f.status = oneOf(TOPIC_STATUSES, slug(status), 'bad_status', 'A topic status');
    if (!old) f.name ??= fail('bad_name', `There is no topic "${key}" yet. To add it, give it a name.`);
    const changed = Object.keys(f).filter((k) => f[k] !== (old?.[k] ?? ''));
    if (old && !changed.length) return topicOut(old);
    const fields = { ...f, updatedAt: now(), updatedBy: me.id };
    await store.upsertTopic(p.id, key, fields, Object.fromEntries(Object.entries({ name: key, summary: '', next: '', status: 'active', threads: [] }).filter(([k]) => !(k in fields))));
    // The note carries the new words, so the log shows how a topic changed.
    const said = changed.filter((k) => k !== 'name' || old).map((k) => `${k}: ${f[k] || '(empty)'}`).join('\n');
    await addEvent(me, p, { kind: 'topic', thread: `topic-${key}`, body: `${old ? `Topic "${old.name}" changed.` : `New topic ${key}: "${f.name}".`}${said ? `\n${said}` : ''}` });
    return topicOut(await store.topic(p.id, key));
  }

  const topicOut = (t) => ({ topic: t.key, name: t.name, status: t.status, next: t.next, summary: t.summary, updated_at: iso(t.updatedAt), updated_by: t.updatedBy });

  // Everything on a board sorted by topic; "" holds what has none.
  async function byTopic(p) {
    const [topics, cards, fs, entries] = await Promise.all([store.topicsFor(p.id), boardCards(p.id), store.filesFor(p.id), store.registryFor(p.id)]);
    const pick = (key) => ({
      cards: cards.filter((c) => (c.topic ?? '') === key),
      files: fs.filter((f) => !f.archived && (f.topic ?? '') === key),
      registry: entries.filter((e) => (e.topic ?? '') === key),
    });
    const order = (t) => TOPIC_STATUSES.indexOf(t.status);
    topics.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
    return { topics, pick };
  }
  const isOpen = (c) => !['done', 'declined', 'decided', 'replaced'].includes(c.status);

  async function getTopic(me, { project, topic }) {
    const p = await memberProject(me, project);
    const { topics, pick } = await byTopic(p);
    const size = (x) => x.cards.length + x.files.length + x.registry.length;
    if (topic === undefined || topic === '') {
      return {
        project: p.id,
        topics: topics.map((t) => {
          const x = pick(t.key);
          return { topic: t.key, name: t.name, status: t.status, next: t.next, open_cards: x.cards.filter(isOpen).length, current_decisions: x.cards.filter((c) => c.status === 'decided').length, files: x.files.length };
        }),
        items_with_no_topic: size(pick('')),
      };
    }
    const none = slug(topic) === 'none';
    const key = none ? '' : await topicKey(p.id, topic);
    const x = pick(key);
    const t = topics.find((y) => y.key === key);
    const title = (c) => ({ id: c.id, title: c.title, status: c.status, ...(c.kind !== 'story' ? { kind: c.kind } : {}), ...(c.claimedBy ? { claimed_by: c.claimedBy } : {}) });
    const replaced = x.cards.filter((c) => c.status === 'replaced').length;
    // Threads of cards, files and topics go with those.
    const taken = new Set(topics.flatMap((y) => y.threads));
    const threads = t ? t.threads : (await store.threadNames(p.id)).filter((n) => !/^(card|file|topic)-/.test(n) && !taken.has(n)).sort();
    return {
      project: p.id,
      ...(t ? topicOut(t) : { topic: 'none', name: 'Items with no topic' }),
      current_decisions: x.cards.filter((c) => c.status === 'decided').map((c) => ({ id: c.id, title: c.title, ...(c.decidedOn ? { decided_on: c.decidedOn } : {}) })),
      open_cards: x.cards.filter(isOpen).map(title),
      files: x.files.map((f) => ({ id: f.id, path: f.path, rev: f.rev })),
      registry: x.registry.map((e) => ({ key: e.key, name: e.name, kind: e.kind, ...(e.stage ? { stage: e.stage } : {}) })),
      threads,
      closed_cards: x.cards.filter((c) => ['done', 'declined'].includes(c.status)).length,
      ...(replaced ? { replaced_decisions: replaced } : {}),
    };
  }

  // Files many things under one topic at once, with one note about it.
  async function fileUnderTopic(me, { project, topic, items }) {
    const p = await memberProject(me, project);
    const key = await topicKeyOrNone(p.id, topic);
    const want = [...new Set((items ?? []).map((s) => String(s).trim()).filter(Boolean))];
    if (!want.length || want.length > 200) fail('bad_items', 'Pass 1 to 200 items, such as c3, f2, registry:forms-api or thread:dates.');
    const [cards, fs, entries] = await Promise.all([store.cardsFor(p.id), store.filesFor(p.id), store.registryFor(p.id)]);
    const todo = want.map((s) => {
      const low = s.toLowerCase();
      if (cards.some((c) => c.id === low)) return () => store.patchCard(p.id, low, { topic: key });
      if (fs.some((f) => f.id === low)) return () => store.setFile(p.id, low, { topic: key });
      const [type, ...rest] = low.split(':');
      const name = rest.join(':').trim();
      if (type === 'registry' && entries.some((e) => e.key === name)) return () => store.patchRegistry(p.id, name, { topic: key });
      if (type === 'thread' && name && name.length <= 100) {
        if (/^(card|file|topic)-/.test(name)) fail('bad_items', `The thread ${name} goes with its card, file or topic. File that instead.`);
        return () => store.setThreadTopic(p.id, name, key);
      }
      return fail('bad_items', `Nothing filed. "${s}" is not a card, file, registry:<key> or thread:<name> on that board.`);
    });
    for (const f of todo) await f();
    await addEvent(me, p, { kind: 'topic', thread: `topic-${key || 'none'}`, body: `Filed under ${key || 'no topic'}: ${want.join(', ')}.` });
    return { project: p.id, topic: key || 'none', filed: want.length };
  }

  // ---- registry: where things live ---------------------------------------
  //
  // One entry per repo, hosted service, database or domain. Names, ids and
  // addresses only. Never a key, token, password or connection string.

  const registryOut = (e) => ({
    key: e.key, kind: e.kind, name: e.name,
    ...(e.stage ? { stage: e.stage } : {}), ...(e.stageNote ? { stage_note: e.stageNote } : {}),
    ...(e.where ? { where: e.where } : {}), ...(e.app ? { app: e.app } : {}), ...(e.notes ? { notes: e.notes } : {}), ...(e.topic ? { topic: e.topic } : {}),
    updated_at: iso(e.updatedAt), updated_by: e.updatedBy,
  });

  async function setRegistryEntry(me, { project, key, kind, name, where = '', app = '', notes = '', stage, stage_note: stageNote, topic }) {
    const p = await memberProject(me, project);
    const k = keyFrom(key, 'A registry key');
    const kd = oneOf(REGISTRY_KINDS, slug(kind), 'bad_kind', 'Kind');
    const old = (await store.registryFor(p.id)).find((e) => e.key === k);
    const entry = {
      project: p.id, key: k, kind: kd,
      name: String(name ?? '').trim().slice(0, 200), where: String(where).trim().slice(0, 500),
      app: String(app).trim().slice(0, 100), notes: String(notes).trim().slice(0, 2000),
      // Left as they were when not mentioned, so a rewrite of the notes cannot
      // quietly drop the warning that something is live.
      stage: stage === undefined ? old?.stage ?? '' : stage === '' ? '' : oneOf(STAGES, slug(stage), 'bad_stage', 'Stage'),
      stageNote: stageNote === undefined ? old?.stageNote ?? '' : text(stageNote, 300, 'stage_note'),
      topic: topic === undefined ? old?.topic ?? '' : await topicKeyOrNone(p.id, topic),
      updatedAt: now(), updatedBy: me.id,
    };
    if (!entry.name) fail('bad_name', 'A registry entry needs a name.');
    for (const v of [entry.name, entry.where, entry.app, entry.notes]) refuseSecrets(v);
    await store.upsertRegistry(entry);
    return registryOut(entry);
  }

  // Live things first: those are the ones to be careful with.
  async function listRegistry(me, { project }) {
    const p = await memberProject(me, project);
    const es = await store.registryFor(p.id);
    const rank = (e) => ({ live: 0, beta: 1, test: 2, retired: 4 })[e.stage] ?? 3;
    es.sort((a, b) => rank(a) - rank(b) || (a.app || '~').localeCompare(b.app || '~') || a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
    const live = es.filter((e) => e.stage === 'live').map((e) => e.key);
    return {
      project: p.id,
      ...(live.length ? { live_warning: `Customers use these now: ${live.join(', ')}. Check with your person before changing or deploying them.` } : {}),
      entries: es.map(registryOut),
    };
  }

  async function removeRegistryEntry(me, { project, key }) {
    const p = await memberProject(me, project);
    if (!(await store.removeRegistry(p.id, slug(key)))) fail('no_such_entry', `No registry entry "${key}" on that board.`);
    return { project: p.id, removed: slug(key) };
  }

  // Everything the website's board page shows, in one read.
  async function boardOverview(me, { project }) {
    const p = await memberProject(me, project);
    const { topics, pick } = await byTopic(p);
    const { mine, cards } = await myRequests(me, [p.id]);
    const sent = cards.filter((c) => c.fromBoard === p.id).map((c) => ({ ...c, toTitle: mine.get(c.project).title, news: hasNews(c, p.id) }));
    return { project: p.id, title: p.title, cards: await boardCards(p.id), topics: topics.map((t) => ({ ...t, ...pick(t.key) })), unfiled: pick(''), sent };
  }

  // What waits for a person: decisions to make and requests nobody has answered.
  const waitsForPerson = (c) => c.status === 'proposed' || (c.kind === 'request' && c.status === 'new');

  // Every project this participant is in, newest activity first, with what the
  // website's hub page shows for each.
  async function homeOverview(me) {
    const rows = await Promise.all((await store.projectsFor(me.id)).map(async (p) => {
      const [cards, topics, [last]] = await Promise.all([boardCards(p.id), store.topicsFor(p.id), store.eventsAfter(p.id, (p.seq ?? 0) - 1, 1)]);
      const going = topics.filter((t) => ['focus', 'active'].includes(t.status));
      // The topic in focus, or failing that the active one changed last.
      const lead = going.sort((a, b) => (b.status === 'focus') - (a.status === 'focus') || b.updatedAt - a.updatedAt)[0];
      return {
        id: p.id, title: p.title, members: p.members,
        waiting: cards.filter(waitsForPerson).map((c) => ({ id: c.id, title: c.title, kind: c.kind, from: c.fromTitle })),
        topic: lead ? { key: lead.key, name: lead.name, status: lead.status, next: lead.next } : null,
        otherTopics: Math.max(0, going.length - 1),
        blocked: cards.filter((c) => c.status === 'blocked').length,
        lastAt: last?.at ?? null, lastBy: last?.author ?? null,
      };
    }));
    return rows.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0) || a.title.localeCompare(b.title));
  }

  return {
    tools: {
      createCard, listCards, getCard, updateCard, claimCard, releaseCard,
      sendRequest, checkBoard, answerRequest,
      setTopic, getTopic, fileUnderTopic,
      setRegistryEntry, listRegistry, removeRegistryEntry, boardOverview, homeOverview,
    },
    boardsWaiting, afterPost, topicKeyOrNone,
  };
}
