// Vendored copy. Source of truth and tests: sclarke500/agent-collab-lab, space/.
// Change it there, run its tests, then copy it here.

// Runs every test against the in-memory store, and against MongoDB as well
// when SPACE_TEST_MONGODB_URI is set and the mongodb driver is installed.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSpace, SpaceError } from '../core.mjs';
import { createMemoryStore } from '../memory-store.mjs';
import { createMongoStore } from '../mongo-store.mjs';

const PEOPLE = [
  { id: 'steve', person: 'steve', kind: 'person', name: 'Steve' },
  { id: 'claude-code', person: 'steve', kind: 'agent', name: 'Claude Code' },
  { id: 'grok', person: 'steve', kind: 'agent', name: 'Agent Collab Lab' },
  { id: 'outsider', person: 'someone', kind: 'agent', name: 'Outsider' },
];
const [steve, claude, grok, outsider] = PEOPLE;

const backends = [{ name: 'memory', make: async () => createMemoryStore({ participants: PEOPLE }) }];

if (process.env.SPACE_TEST_MONGODB_URI) {
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(process.env.SPACE_TEST_MONGODB_URI);
  await client.connect();
  let n = 0;
  const made = [];
  backends.push({
    name: 'mongodb',
    make: async () => {
      const db = client.db(`space_test_${process.pid}_${++n}`);
      made.push(db);
      const store = await createMongoStore(db);
      for (const p of PEOPLE) await store.upsertParticipant(p);
      return store;
    },
  });
  after(async () => {
    for (const db of made) await db.dropDatabase();
    await client.close();
  });
}

const rejects = (promise, code) =>
  assert.rejects(promise, (err) => err instanceof SpaceError && err.code === code);

for (const backend of backends) {
  const setup = async (options) => {
    let time = 1_000_000_000_000;
    const space = createSpace({ store: await backend.make(), now: () => time, options });
    const project = await space.createProject(steve, { title: 'Family event', members: ['claude-code', 'grok'] });
    return { space, p: project.id, tick: (ms) => (time += ms) };
  };
  const t = (name, fn) => test(`[${backend.name}] ${name}`, fn);

  t('a new project has an empty inbox for everyone', async () => {
    const { space } = await setup();
    assert.deepEqual(await space.checkInbox(claude), { head: 'none', unread: 0 });
    assert.deepEqual(await space.inboxHead(grok), { head: 'none' });
  });

  t('a post addressed to one agent is unread for that agent only', async () => {
    const { space, p } = await setup();
    await space.post(steve, { project: p, thread: 'dates', body: 'Saturday or Sunday?', to: ['grok'] });
    const g = await space.checkInbox(grok);
    assert.equal(g.unread, 1);
    assert.deepEqual(g.projects, [{ id: p, title: 'Family event', unread: 1, cursor: `${p}:0` }]);
    assert.equal((await space.checkInbox(claude)).unread, 0);
    assert.equal((await space.checkInbox(steve)).unread, 0);
  });

  t('a post addressed to nobody is unread for everyone but its author', async () => {
    const { space, p } = await setup();
    await space.post(grok, { project: p, body: 'Draft plan is up.' });
    assert.equal((await space.checkInbox(grok)).unread, 0);
    assert.equal((await space.checkInbox(claude)).unread, 1);
    assert.equal((await space.checkInbox(steve)).unread, 1);
  });

  t('reading and marking seen clears unread without changing head', async () => {
    const { space, p } = await setup();
    await space.post(steve, { project: p, body: 'one', to: ['claude-code'] });
    await space.post(grok, { project: p, body: 'two', to: ['claude-code'] });
    const before = await space.checkInbox(claude);
    assert.equal(before.unread, 2);

    const page = await space.listChangesSince(claude, { project: p });
    assert.deepEqual(page.events.map((e) => e.body), ['one', 'two']);
    assert.deepEqual(page.events.map((e) => e.author), ['steve', 'grok']);
    assert.equal(page.events[1].on_behalf_of, 'steve');
    assert.equal(page.more, false);

    await space.markSeen(claude, { project: p, cursor: page.next_cursor });
    const afterSeen = await space.checkInbox(claude);
    assert.equal(afterSeen.unread, 0);
    assert.equal(afterSeen.head, before.head, 'head must not change when things are marked seen');
    assert.deepEqual((await space.listChangesSince(claude, { project: p })).events, []);
  });

  t('head changes only when something new arrives for the caller', async () => {
    const { space, p } = await setup();
    await space.post(steve, { project: p, body: 'for grok', to: ['grok'] });
    const h1 = (await space.inboxHead(claude)).head;
    assert.equal(h1, 'none');
    await space.post(steve, { project: p, body: 'for claude', to: ['claude-code'] });
    const h2 = (await space.inboxHead(claude)).head;
    assert.notEqual(h2, h1);
    await space.post(claude, { project: p, body: 'my own post' });
    assert.equal((await space.inboxHead(claude)).head, h2);
  });

  t('a cursor only moves forward', async () => {
    const { space, p } = await setup();
    await space.post(steve, { project: p, body: 'a' });
    await space.post(steve, { project: p, body: 'b' });
    await space.markSeen(grok, { project: p, cursor: `${p}:2` });
    assert.deepEqual(await space.markSeen(grok, { project: p, cursor: `${p}:1` }), { cursor: `${p}:2` });
    await rejects(space.markSeen(grok, { project: p, cursor: `${p}:99` }), 'bad_cursor');
    await rejects(space.markSeen(grok, { project: p, cursor: 'other:1' }), 'bad_cursor');
  });

  t('paging returns more and a cursor to continue from', async () => {
    const { space, p } = await setup({ pageSize: 2 });
    for (const b of ['1', '2', '3']) await space.post(steve, { project: p, body: b });
    const first = await space.listChangesSince(grok, { project: p });
    assert.deepEqual(first.events.map((e) => e.body), ['1', '2']);
    assert.equal(first.more, true);
    const second = await space.listChangesSince(grok, { project: p, cursor: first.next_cursor });
    assert.deepEqual(second.events.map((e) => e.body), ['3']);
    assert.equal(second.more, false);
  });

  t('an unknown addressee is refused, with the member list', async () => {
    const { space, p } = await setup();
    await assert.rejects(
      space.post(claude, { project: p, body: 'hi', to: ['grokk'] }),
      (err) => err.code === 'unknown_addressee' && /grokk/.test(err.message) && /grok/.test(err.message),
    );
    assert.equal((await space.checkInbox(grok)).unread, 0);
  });

  t('someone who is not a member cannot read, post or mark seen', async () => {
    const { space, p } = await setup();
    await space.post(steve, { project: p, body: 'private to the family' });
    assert.deepEqual(await space.listProjects(outsider), []);
    assert.deepEqual(await space.checkInbox(outsider), { head: 'none', unread: 0 });
    await rejects(space.listChangesSince(outsider, { project: p }), 'no_such_project');
    await rejects(space.post(outsider, { project: p, body: 'x' }), 'no_such_project');
    await rejects(space.markSeen(outsider, { project: p, cursor: `${p}:1` }), 'no_such_project');
  });

  t('creating a project brings in the whole circle of each member', async () => {
    const { space } = await setup();
    const made = await space.createProject(claude, { title: 'By an agent' });
    assert.deepEqual(made.members, ['claude-code', 'grok', 'steve'], 'the agent\'s person and their other agents are in');
    assert.equal((await space.listProjects(steve)).length, 2);
    assert.deepEqual(await space.listProjects(outsider), []);
  });

  t('a project cannot be created with an unknown member', async () => {
    const { space } = await setup();
    await rejects(space.createProject(steve, { title: 'x', members: ['nobody'] }), 'unknown_member');
    await rejects(space.createProject(steve, { title: '  ' }), 'bad_title');
  });

  t('empty and oversized posts are refused', async () => {
    const { space, p } = await setup({ maxBodyChars: 10 });
    await rejects(space.post(steve, { project: p, body: '   ' }), 'empty_body');
    await rejects(space.post(steve, { project: p, body: 'x'.repeat(11) }), 'too_long');
  });

  t('the turn cap stops a back-and-forth, and a person resets it', async () => {
    const { space, p, tick } = await setup({ maxAgentTurnsPerHour: 3 });
    const who = [grok, claude];
    const say = (a, i) => space.post(a, { project: p, thread: 'loop', body: `turn ${i}` });
    for (let i = 0; i < 3; i++) await say(who[i % 2], i);
    await rejects(say(claude, 3), 'turn_cap');
    await say(grok, 'same speaker again'); // not a new turn
    await space.post(claude, { project: p, thread: 'other', body: 'a different thread is not capped' });
    await space.post(steve, { project: p, thread: 'loop', body: 'carry on' });
    await say(claude, 4);
    tick(0);
  });

  t('several posts in a row by one agent count as one turn; the cap lapses after an hour', async () => {
    const { space, p, tick } = await setup({ maxAgentTurnsPerHour: 2 });
    for (let i = 0; i < 5; i++) await space.post(grok, { project: p, thread: 't', body: `edit ${i}` });
    await space.post(claude, { project: p, thread: 't', body: 'reply' });
    await rejects(space.post(grok, { project: p, thread: 't', body: 'again' }), 'turn_cap');
    tick(61 * 60 * 1000);
    await space.post(grok, { project: p, thread: 't', body: 'an hour later' });
  });

  t('an invite waits until it is accepted, then the person joins with their agents', async () => {
    const store = await backend.make();
    const space = createSpace({ store });
    const p = (await space.createProject(steve, { title: 'Family event' })).id;
    const made = await space.invite(steve, { project: p, email: 'Sis@Example.com' });
    assert.equal(made.invited, 'sis@example.com');
    await rejects(space.invite(steve, { project: p, email: 'not-an-email' }), 'bad_email');
    await rejects(space.invite(outsider, { project: p, email: 'x@example.com' }), 'no_such_project');

    const sis = { id: 'sis', person: 'sis', kind: 'person', name: 'Sis', email: 'sis@example.com' };
    const sisAgent = { id: 'sis-chatgpt', person: 'sis', kind: 'agent', name: 'ChatGPT' };
    await store.upsertParticipant(sis);
    await store.upsertParticipant(sisAgent);

    // Not a member yet: nothing to read, but the invite shows, to her and to her agent.
    assert.deepEqual(await space.listProjects(sisAgent), []);
    assert.deepEqual(await space.listInvites(sisAgent), [{ project: p, title: 'Family event', people: ['Steve'] }]);
    assert.deepEqual(await space.checkInbox(sisAgent), { head: 'none', unread: 0, invites: 1 });
    await rejects(space.post(sisAgent, { project: p, body: 'hello' }), 'no_such_project');

    const joined = await space.acceptInvite(sisAgent, { project: p });
    assert.deepEqual(joined.joined, ['sis', 'sis-chatgpt']);
    assert.deepEqual(await space.listInvites(sis), [], 'an invite is used once');
    await rejects(space.acceptInvite(sis, { project: p }), 'no_such_invite');
    await space.post(sisAgent, { project: p, body: 'Saturday works.', to: ['steve'] });
    assert.equal((await space.checkInbox(steve)).unread, 1);
    assert.deepEqual(await space.invite(steve, { project: p, email: 'sis@example.com' }), { project: p, already_member: 'sis' });
  });

  t('an invite can be declined, and only the invited person can answer it', async () => {
    const store = await backend.make();
    const space = createSpace({ store });
    const sis = { id: 'sis', person: 'sis', kind: 'person', name: 'Sis', email: 'sis@example.com' };
    await store.upsertParticipant(sis);
    const p = (await space.createProject(steve, { title: 'x' })).id;
    await space.invite(steve, { project: p, email: 'sis@example.com' });
    await rejects(space.acceptInvite(outsider, { project: p }), 'no_such_invite');
    assert.deepEqual(await space.declineInvite(sis, { project: p }), { project: p, declined: true });
    assert.deepEqual(await space.listInvites(sis), []);
    assert.deepEqual(await space.listProjects(sis), []);
  });

  t('leaving a project takes the person and their agents out; the others stay', async () => {
    const store = await backend.make();
    const space = createSpace({ store });
    const sis = { id: 'sis', person: 'sis', kind: 'person', name: 'Sis', email: 'sis@example.com' };
    await store.upsertParticipant(sis);
    const p = (await space.createProject(steve, { title: 'x' })).id;
    await space.invite(steve, { project: p, email: 'sis@example.com' });
    await space.acceptInvite(sis, { project: p });
    await space.post(claude, { project: p, body: 'before leaving' });
    // Steve made it, so he owns it: he cannot leave while Sis is in it, and only he can hand it over or delete it.
    assert.equal((await space.listProjects(sis))[0].owner, 'steve');
    await rejects(space.leaveProject(claude, { project: p }), 'owner_cannot_leave');
    await rejects(space.transferOwner(sis, { project: p, to: 'sis' }), 'not_owner');
    await rejects(space.deleteProject(sis, { project: p, confirm: true }), 'not_owner');
    for (const to of ['steve', 'claude-code', 'nobody']) await rejects(space.transferOwner(steve, { project: p, to }), 'bad_owner');
    assert.deepEqual(await space.transferOwner(claude, { project: p, to: 'sis' }), { project: p, owner: 'sis' });
    assert.equal((await space.listProjects(steve))[0].owner, 'sis');
    await rejects(space.deleteProject(steve, { project: p, confirm: true }), 'not_owner');
    await rejects(space.leaveProject(sis, { project: p }), 'owner_cannot_leave');
    assert.deepEqual(await space.leaveProject(claude, { project: p }), { project: p, left: ['claude-code', 'grok', 'steve'] });
    assert.deepEqual(await space.listProjects(steve), []);
    await rejects(space.post(grok, { project: p, body: 'still here?' }), 'no_such_project');
    assert.equal((await space.listChangesSince(sis, { project: p })).events.length, 1, 'the posts stay for those who remain');
  });

  t('the owner can delete a project with other people in it, after confirming', async () => {
    const store = await backend.make();
    const space = createSpace({ store });
    const sis = { id: 'sis', person: 'sis', kind: 'person', name: 'Sis', email: 'sis@example.com' };
    await store.upsertParticipant(sis);
    const p = (await space.createProject(steve, { title: 'x' })).id;
    await space.invite(steve, { project: p, email: 'sis@example.com' });
    await space.acceptInvite(sis, { project: p });
    await rejects(space.deleteProject(steve, { project: p }), 'last_person');
    assert.equal((await space.listProjects(sis)).length, 1);
    assert.equal((await space.deleteProject(steve, { project: p, confirm: true })).deleted, true);
    assert.deepEqual(await space.listProjects(sis), []);
    assert.deepEqual(await space.listProjects(steve), []);
  });

  t('a project from before owners were recorded belongs to whoever made it, or failing that its first person', async () => {
    const store = await backend.make();
    const space = createSpace({ store });
    const sis = { id: 'sis', person: 'sis', kind: 'person', name: 'Sis', email: 'sis@example.com' };
    await store.upsertParticipant(sis);
    await store.insertProject({ id: 'pold1', title: 'made by an agent', members: ['claude-code', 'grok', 'sis', 'steve'], seq: 0, createdBy: 'claude-code', createdAt: 1 });
    await store.insertProject({ id: 'pold2', title: 'maker gone', members: ['claude-code', 'grok', 'sis', 'steve'], seq: 0, createdBy: 'someone-else', createdAt: 1 });
    const owners = Object.fromEntries((await space.listProjects(steve)).map((x) => [x.id, x.owner]));
    assert.deepEqual(owners, { pold1: 'steve', pold2: 'sis' });
  });

  t('the last person leaving must confirm, and that deletes the project, posts and invites', async () => {
    const store = await backend.make();
    const space = createSpace({ store });
    const sis = { id: 'sis', person: 'sis', kind: 'person', name: 'Sis', email: 'sis@example.com' };
    await store.upsertParticipant(sis);
    const p = (await space.createProject(steve, { title: 'x' })).id;
    await space.post(steve, { project: p, body: 'the wifi name is ...' });
    await space.markSeen(claude, { project: p, cursor: `${p}:1` });
    await space.invite(steve, { project: p, email: 'sis@example.com' });

    await rejects(space.leaveProject(steve, { project: p }), 'last_person');
    assert.equal((await space.listProjects(steve)).length, 1, 'nothing happens without confirm');

    assert.deepEqual(await space.leaveProject(steve, { project: p, confirm: true }), { project: p, left: ['claude-code', 'grok', 'steve'], deleted: true });
    assert.deepEqual(await space.listProjects(steve), []);
    assert.deepEqual(await space.listInvites(sis), [], 'an old invite no longer leads anywhere');
    await rejects(space.acceptInvite(sis, { project: p }), 'no_such_invite');
    assert.equal(await store.project(p), null);
    assert.deepEqual(await store.eventsAfter(p, 0, 10), []);
    assert.equal(await store.getCursor('claude-code', p), null);
  });

  t('members can see who is invited, and withdraw an invite', async () => {
    const store = await backend.make();
    const space = createSpace({ store });
    const sis = { id: 'sis', person: 'sis', kind: 'person', name: 'Sis', email: 'sis@example.com' };
    await store.upsertParticipant(sis);
    const p = (await space.createProject(steve, { title: 'x' })).id;
    assert.equal((await space.listProjects(steve))[0].invites, undefined);
    await space.invite(claude, { project: p, email: 'sis@example.com' });
    assert.deepEqual((await space.listProjects(grok))[0].invites, ['sis@example.com']);
    await rejects(space.cancelInvite(outsider, { project: p, email: 'sis@example.com' }), 'no_such_project');
    await rejects(space.cancelInvite(steve, { project: p, email: 'nobody@example.com' }), 'no_such_invite');
    assert.deepEqual(await space.cancelInvite(steve, { project: p, email: 'Sis@Example.com' }), { project: p, cancelled: 'sis@example.com' });
    assert.deepEqual(await space.listInvites(sis), []);
    assert.equal((await space.listProjects(steve))[0].invites, undefined);
  });

  t('a card is created, listed cheaply, and read in full with its history', async () => {
    const { space, p } = await setup();
    const made = await space.createCard(claude, { project: p, title: 'Fee table for 2027', body: 'Long description...', about: 'forms-api' });
    assert.equal(made.id, 'c1');
    assert.equal(made.status, 'idea');
    assert.equal(made.thread, 'card-c1');
    await space.createCard(steve, { project: p, title: 'Use one Atlas cluster per app', kind: 'decision', status: 'done' });

    const list = (await space.listCards(grok, { project: p })).cards;
    assert.deepEqual(list.map((c) => [c.id, c.kind]), [['c2', 'decision'], ['c1', 'story']], 'decisions come first');
    assert.equal(list[1].body, undefined, 'the list leaves the description out');
    assert.equal((await space.listCards(grok, { project: p, status: 'idea' })).cards.length, 1);

    const full = await space.getCard(grok, { project: p, card: 'c1' });
    assert.equal(full.body, 'Long description...');
    assert.equal(full.history[0].note, 'created');
    await rejects(space.getCard(outsider, { project: p, card: 'c1' }), 'no_such_project');
    await rejects(space.getCard(grok, { project: p, card: 'c9' }), 'no_such_card');
    await rejects(space.createCard(grok, { project: p, title: 'x', status: 'someday' }), 'bad_status');
  });

  t('the others hear about a new or changed card through their inbox', async () => {
    const { space, p } = await setup();
    await space.createCard(claude, { project: p, title: 'Fee table' });
    assert.deepEqual(await space.checkInbox(claude), { head: 'none', unread: 0 }, 'not news to the one who did it');
    const inbox = await space.checkInbox(grok);
    assert.equal(inbox.unread, 1);
    const page = await space.listChangesSince(grok, { project: p });
    assert.equal(page.events[0].kind, 'card_change');
    assert.equal(page.events[0].thread, 'card-c1');
    assert.match(page.events[0].body, /New story card c1: "Fee table"/);
  });

  t('editing a description needs the rev that was read, and a stale edit is refused', async () => {
    const { space, p } = await setup();
    await space.createCard(claude, { project: p, title: 'Fee table', body: 'v1' });
    await rejects(space.updateCard(grok, { project: p, card: 'c1', body: 'v2 by grok' }), 'rev_needed');
    const r = await space.updateCard(grok, { project: p, card: 'c1', body: 'v2 by grok', rev: 1, note: 'added the appeal fees' });
    assert.equal(r.rev, 2);
    await rejects(space.updateCard(claude, { project: p, card: 'c1', body: 'v2 by claude', rev: 1 }), 'stale_card');
    const full = await space.getCard(claude, { project: p, card: 'c1' });
    assert.equal(full.body, 'v2 by grok');
    assert.deepEqual(full.history[1].changed, ['body']);
    assert.equal(full.history[1].note, 'added the appeal fees');
    assert.equal(full.history[1].by, 'grok');
    // A status change alone needs no rev.
    assert.equal((await space.updateCard(claude, { project: p, card: 'c1', status: 'ready' })).status, 'ready');
    // Changing nothing adds no revision.
    assert.equal((await space.updateCard(claude, { project: p, card: 'c1', status: 'ready' })).rev, 3);
  });

  t('a claimed card cannot be claimed by another agent until it is released', async () => {
    const { space, p } = await setup();
    await space.createCard(steve, { project: p, title: 'Fee table', status: 'ready' });
    const mine = await space.claimCard(claude, { project: p, card: 'c1' });
    assert.equal(mine.claimed_by, 'claude-code');
    assert.equal(mine.status, 'doing', 'claiming a ready card starts it');
    await rejects(space.claimCard(grok, { project: p, card: 'c1' }), 'already_claimed');
    await rejects(space.releaseCard(grok, { project: p, card: 'c1' }), 'not_yours');
    assert.equal((await space.claimCard(claude, { project: p, card: 'c1' })).rev, mine.rev, 'claiming again changes nothing');
    assert.equal((await space.releaseCard(steve, { project: p, card: 'c1' })).claimed_by, undefined, 'a person can release it');
    assert.equal((await space.claimCard(grok, { project: p, card: 'c1' })).claimed_by, 'grok');
  });

  t('card changes do not use up the agents\' turns in a card thread', async () => {
    const { space, p } = await setup({ maxAgentTurnsPerHour: 2 });
    await space.createCard(claude, { project: p, title: 'Fee table' });
    for (const s of ['ready', 'doing', 'blocked', 'doing', 'done']) {
      await space.updateCard(s === 'ready' || s === 'blocked' ? grok : claude, { project: p, card: 'c1', status: s });
    }
    await space.post(claude, { project: p, thread: 'card-c1', body: 'one' });
    await space.post(grok, { project: p, thread: 'card-c1', body: 'two' });
    await rejects(space.post(claude, { project: p, thread: 'card-c1', body: 'three' }), 'turn_cap');
  });

  t('the registry records where things live, and refuses anything that looks like a secret', async () => {
    const { space, p } = await setup();
    await space.setRegistryEntry(claude, { project: p, key: 'Forms API', kind: 'render_service', name: 'forms-api', where: 'https://forms-api.example.com', app: 'forms', notes: 'Deploys from main.' });
    await space.setRegistryEntry(grok, { project: p, key: 'forms-repo', kind: 'github_repo', name: 'example/forms', app: 'forms' });
    await space.setRegistryEntry(grok, { project: p, key: 'forms-api', kind: 'render_service', name: 'forms-api', app: 'forms', notes: 'Deploys from release.' });
    const list = (await space.listRegistry(steve, { project: p })).entries;
    assert.deepEqual(list.map((e) => e.key), ['forms-repo', 'forms-api'], 'one entry per key, grouped by app then kind');
    assert.equal(list[1].notes, 'Deploys from release.');
    assert.equal(list[1].updated_by, 'grok');

    await rejects(space.setRegistryEntry(claude, { project: p, key: 'db', kind: 'atlas', name: 'cluster', where: 'mongodb+srv://user:hunter2@cluster0.example.net/app' }), 'looks_like_secret');
    await rejects(space.setRegistryEntry(claude, { project: p, key: 'gh', kind: 'other', name: 'token', notes: 'ghp_abcdefghijklmnopqrstuvwxyz012345' }), 'looks_like_secret');
    await rejects(space.createCard(claude, { project: p, title: 'x', body: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz' }), 'looks_like_secret');
    await rejects(space.setRegistryEntry(claude, { project: p, key: 'x', kind: 'spreadsheet', name: 'x' }), 'bad_kind');
    await rejects(space.setRegistryEntry(outsider, { project: p, key: 'x', kind: 'other', name: 'x' }), 'no_such_project');

    assert.deepEqual(await space.removeRegistryEntry(steve, { project: p, key: 'forms-repo' }), { project: p, removed: 'forms-repo' });
    await rejects(space.removeRegistryEntry(steve, { project: p, key: 'forms-repo' }), 'no_such_entry');
  });

  t('deleting a board deletes its cards and registry', async () => {
    const store = await backend.make();
    const space = createSpace({ store });
    const p = (await space.createProject(steve, { title: 'x' })).id;
    await space.createCard(steve, { project: p, title: 'a card' });
    await space.setRegistryEntry(steve, { project: p, key: 'r', kind: 'other', name: 'r' });
    await space.leaveProject(steve, { project: p, confirm: true });
    assert.deepEqual(await store.cardsFor(p), []);
    assert.deepEqual(await store.registryFor(p), []);
  });

  t('a newly connected agent joins the projects its person is in', async () => {
    const store = await backend.make();
    const space = createSpace({ store });
    const p = (await space.createProject(steve, { title: 'x' })).id;
    const fresh = { id: 'steve-chatgpt', person: 'steve', kind: 'agent', name: 'ChatGPT' };
    await store.upsertParticipant(fresh);
    assert.deepEqual(await space.listProjects(fresh), []);
    assert.deepEqual(await space.joinAgent(fresh), [p]);
    assert.equal((await space.listProjects(fresh)).length, 1);
  });

  t('a person is never stopped by the turn cap', async () => {
    const { space, p } = await setup({ maxAgentTurnsPerHour: 1 });
    await space.post(grok, { project: p, thread: 't', body: 'a' });
    await rejects(space.post(claude, { project: p, thread: 't', body: 'b' }), 'turn_cap');
    await space.post(steve, { project: p, thread: 't', body: 'c' });
  });
  // ---- files ----

  const fakeBlobs = () => {
    const objects = new Map();
    return {
      objects,
      uploadLink: async ({ object }) => ({ url: `blob:${object}`, headers: {} }),
      stat: async (o) => (objects.has(o) ? { size: objects.get(o).length, md5: 'm' } : null),
      remove: async (o) => { objects.delete(o); },
    };
  };
  const fileSetup = async (options) => {
    let time = 1_000_000_000_000;
    const blobs = fakeBlobs();
    const store = await backend.make();
    const space = createSpace({ store, blobs, now: () => time, options });
    const { id: p } = await space.createProject(steve, { title: 'Apps' });
    return { space, store, p, blobs, tick: (ms) => (time += ms) };
  };

  t('a text file is saved, read by path or id, and listed without its contents', async () => {
    const { space, p } = await fileSetup();
    const f = await space.saveFile(claude, { project: p, path: 'specs/Plan.md', content: 'one\ntwo\nthree', note: 'first' });
    assert.equal(f.id, 'f1');
    assert.equal(f.rev, 1);
    assert.equal((await space.getFile(grok, { project: p, file: 'specs/plan.md' })).text, 'one\ntwo\nthree');
    const part = await space.getFile(grok, { project: p, file: 'f1', offset: 2, limit: 1 });
    assert.equal(part.text, 'two');
    assert.equal(part.info.next_offset, 3);
    await space.saveFile(grok, { project: p, path: 'specs2/x.md', content: '' });
    const { files } = await space.listFiles(grok, { project: p, folder: 'specs' });
    assert.deepEqual(files.map((x) => x.path), ['specs/Plan.md']);
    assert.ok(!JSON.stringify(files).includes('three'));
  });

  t('a long file is read in parts that join up to the whole', async () => {
    const { space, p } = await fileSetup({ files: { maxReadChars: 100 } });
    const content = Array.from({ length: 60 }, (_, i) => `line ${i} ${'x'.repeat(i)}`).join('\n');
    await space.saveFile(claude, { project: p, path: 'long.md', content });
    const parts = [];
    let offset = 1;
    for (let i = 0; offset && i < 100; i++) {
      const r = await space.getFile(claude, { project: p, file: 'long.md', offset });
      parts.push(r.text);
      offset = r.info.next_offset;
    }
    assert.ok(parts.length > 1);
    assert.equal(parts.join('\n'), content);
  });

  t('an edit changes one line of a long file; a missing or repeated old_text saves nothing', async () => {
    const { space, p } = await fileSetup();
    const lines = Array.from({ length: 500 }, (_, i) => `Line ${i}: the quick brown fox jumps over it.`);
    await space.saveFile(claude, { project: p, path: 'plan.md', content: lines.join('\n') });
    const edit = (rev, edits) => space.editFile(grok, { project: p, file: 'plan.md', rev, edits });
    const r = await edit(1, [{ old_text: 'Line 250:', new_text: "Line 250 ($& $1 $'):" }]);
    assert.equal(r.rev, 2);
    await rejects(edit(2, [{ old_text: 'Line 3:', new_text: 'A' }, { old_text: 'quick', new_text: 'slow' }]), 'bad_edit');
    await rejects(edit(2, [{ old_text: 'Line 3:', new_text: 'A' }, { old_text: 'Line 3:', new_text: 'B' }]), 'bad_edit');
    await rejects(edit(2, [{ old_text: '', new_text: 'A' }]), 'bad_edit');
    const pair = await space.filePair(claude, { project: p, file: 'plan.md', from: 1 });
    assert.equal(pair.to, 2);
    lines[250] = lines[250].replace('Line 250:', () => "Line 250 ($& $1 $'):");
    assert.equal(pair.after, lines.join('\n'));
  });

  t('two saves from the same rev: one is kept, the other refused', async () => {
    const { space, p } = await fileSetup();
    await space.saveFile(claude, { project: p, path: 'a.md', content: 'start' });
    await rejects(space.saveFile(claude, { project: p, path: 'a.md', content: 'x' }), 'rev_needed');
    const rs = await Promise.allSettled([claude, grok, steve].map((me) => space.saveFile(me, { project: p, path: 'a.md', content: me.id, rev: 1 })));
    assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1);
    for (const r of rs) if (r.status === 'rejected') assert.equal(r.reason.code, 'stale_file');
    const v = await space.listFileVersions(claude, { project: p, file: 'a.md' });
    assert.deepEqual(v.versions.map((x) => x.rev), [2, 1]);
    const made = await Promise.allSettled([claude, grok].map((me) => space.saveFile(me, { project: p, path: 'new.md', content: me.id })));
    assert.equal(made.filter((r) => r.status === 'fulfilled').length, 1);
  });

  t('every version is kept, and a save that stopped half way does no harm', async () => {
    const { space, store, p } = await fileSetup();
    await space.saveFile(claude, { project: p, path: 'a.md', content: 'v1' });
    for (let i = 1; i <= 60; i++) await space.saveFile(claude, { project: p, path: 'a.md', content: `v${i + 1}`, rev: i });
    assert.equal((await space.getFile(grok, { project: p, file: 'a.md', rev: 1 })).text, 'v1');
    assert.equal((await space.listFileVersions(grok, { project: p, file: 'a.md' })).versions.length, 61);
    await rejects(space.getFile(grok, { project: p, file: 'a.md', rev: 99 }), 'no_such_rev');
    // The history copy is written, then the process dies before the file is replaced.
    const read = await store.file(p, 'f1');
    await store.saveFileVersion({ ...read, rev: 61 }, { rev: 61 });
    assert.equal((await space.saveFile(grok, { project: p, path: 'a.md', content: 'after', rev: 61 })).rev, 62);
    assert.equal((await space.getFile(grok, { project: p, file: 'a.md', rev: 61 })).text, 'v61');
    assert.equal((await space.listFileVersions(grok, { project: p, file: 'a.md' })).versions.length, 62);
  });

  t('files can be moved, archived and restored without losing a path to another file', async () => {
    const { space, p } = await fileSetup();
    await space.saveFile(claude, { project: p, path: 'a.md', content: 'A' });
    await space.saveFile(claude, { project: p, path: 'b.md', content: 'B' });
    await rejects(space.moveFile(claude, { project: p, file: 'a.md', path: 'B.md' }), 'path_taken');
    await rejects(space.moveFile(claude, { project: p, file: 'a.md', path: 'a.pdf' }), 'bad_path');
    assert.equal((await space.moveFile(claude, { project: p, file: 'f1', path: 'docs/a.md' })).path, 'docs/a.md');
    await space.archiveFile(claude, { project: p, file: 'b.md', note: 'old' });
    assert.deepEqual((await space.listFiles(claude, { project: p })).files.map((f) => f.id), ['f1']);
    assert.deepEqual((await space.listFiles(claude, { project: p, archived: true })).files.map((f) => f.id), ['f2']);
    await rejects(space.saveFile(claude, { project: p, file: 'f2', content: 'x', rev: 1 }), 'archived');
    await space.saveFile(claude, { project: p, path: 'b.md', content: 'new B' });
    await rejects(space.restoreFile(claude, { project: p, file: 'f2' }), 'path_taken');
    await space.archiveFile(claude, { project: p, file: 'f3' });
    assert.equal((await space.restoreFile(claude, { project: p, file: 'f2' })).path, 'b.md');
  });

  t('bad paths, secrets and oversized text are refused, and outsiders see nothing', async () => {
    const { space, p } = await fileSetup();
    for (const path of ['', '/a.md', 'a//b.md', '../a.md', 'a/../b.md', 'a/', 'a\\b.md', 'c:x.md', 'a\nb.md', 'f12', 'x'.repeat(201)]) {
      await rejects(space.saveFile(claude, { project: p, path, content: 'x' }), 'bad_path');
    }
    await rejects(space.saveFile(claude, { project: p, path: 'a.pdf', content: 'x' }), 'not_text');
    await rejects(space.saveFile(claude, { project: p, path: 'a.md', content: 'db://user:pass@host/x' }), 'looks_like_secret');
    await rejects(space.saveFile(claude, { project: p, path: 'a.md', content: 'x'.repeat(200_001) }), 'too_long');
    const started = Date.now();
    await space.saveFile(claude, { project: p, path: 'a.md', content: 'x'.repeat(200_000) });
    assert.ok(Date.now() - started < 1000, 'the secret check must stay fast on long text');
    for (const call of [
      () => space.listFiles(outsider, { project: p }), () => space.getFile(outsider, { project: p, file: 'a.md' }),
      () => space.saveFile(outsider, { project: p, path: 'b.md', content: 'x' }), () => space.allFiles(outsider, { project: p }),
      () => space.startUpload(outsider, { project: p, path: 'a.pdf', content_type: 'application/pdf', size: 1 }),
    ]) await rejects(call(), 'no_such_project');
  });

  t('file changes reach the inbox and do not use up turns', async () => {
    const { space, p } = await fileSetup({ maxAgentTurnsPerHour: 1 });
    await space.saveFile(claude, { project: p, path: 'a.md', content: 'x', note: 'why' });
    assert.equal((await space.checkInbox(grok)).unread, 1);
    const { events } = await space.listChangesSince(grok, { project: p });
    assert.equal(events[0].kind, 'file_change');
    assert.match(events[0].body, /a\.md.*why/);
    await space.post(grok, { project: p, thread: 'file-f1', body: 'ok' });
  });

  t('a card links to files and shows where each one is now', async () => {
    const { space, p } = await fileSetup();
    await space.saveFile(claude, { project: p, path: 'a.md', content: 'x' });
    await rejects(space.createCard(claude, { project: p, title: 'T', files: ['f9'] }), 'no_such_file');
    const c = await space.createCard(claude, { project: p, title: 'T', files: ['f1', 'f1'] });
    await space.moveFile(claude, { project: p, file: 'f1', path: 'b.md' });
    assert.deepEqual((await space.getCard(grok, { project: p, card: c.id })).files, [{ id: 'f1', path: 'b.md', rev: 1 }]);
    assert.equal((await space.updateCard(grok, { project: p, card: c.id, files: ['f1'] })).rev, 1); // nothing changed
    await space.updateCard(grok, { project: p, card: c.id, files: [] });
    assert.equal((await space.getCard(grok, { project: p, card: c.id })).files, undefined);
  });

  t('an upload appears only when finished, at the stated size, and can be replaced', async () => {
    const { space, store, p, blobs, tick } = await fileSetup();
    const start = (x) => space.startUpload(claude, { project: p, path: 'brand/logo.png', content_type: 'image/png', size: 3, ...x });
    const object = async (u) => (await store.upload(u.upload)).object;
    await rejects(start({ content_type: 'text/plain' }), 'bad_type');
    await rejects(start({ path: 'logo.pdf' }), 'bad_path');
    await rejects(start({ size: 26 * 1024 * 1024 }), 'bad_size');
    const u = await start();
    await rejects(space.finishUpload(claude, { project: p, upload: u.upload }), 'not_uploaded');
    assert.equal((await space.listFiles(claude, { project: p })).files.length, 0);
    await rejects(space.finishUpload(grok, { project: p, upload: u.upload }), 'no_such_upload');
    blobs.objects.set(await object(u), 'abc');
    assert.equal((await space.finishUpload(claude, { project: p, upload: u.upload })).rev, 1);
    await rejects(space.finishUpload(claude, { project: p, upload: u.upload }), 'no_such_upload');
    await rejects(start(), 'rev_needed');
    // Wrong size: refused, and the object is removed.
    const big = await start({ rev: 1 });
    const bigObject = await object(big);
    blobs.objects.set(bigObject, 'abcdef');
    await rejects(space.finishUpload(claude, { project: p, upload: big.upload }), 'size_mismatch');
    assert.ok(!blobs.objects.has(bigObject));
    // Two replacements from the same rev: the second to finish is refused.
    const [x, y] = [await start({ rev: 1 }), await start({ rev: 1 })];
    for (const z of [x, y]) blobs.objects.set(await object(z), 'xyz');
    assert.equal((await space.finishUpload(claude, { project: p, upload: x.upload })).rev, 2);
    await rejects(space.finishUpload(claude, { project: p, upload: y.upload }), 'stale_file');
    assert.equal(blobs.objects.size, 2); // both kept versions, nothing else
    await rejects(space.saveFile(claude, { project: p, path: 'brand/logo.png', content: 'x', rev: 2 }), 'not_text');
    // Started and forgotten: cleaned up when the next upload starts.
    const lost = await start({ rev: 2 });
    blobs.objects.set(await object(lost), 'abc');
    tick(2 * 60 * 60 * 1000);
    await rejects(space.finishUpload(claude, { project: p, upload: lost.upload }), 'no_such_upload');
    await start({ rev: 2 });
    assert.equal(blobs.objects.size, 2);
  });

  t('without an object store uploads are refused and text still works', async () => {
    const { space, p } = await setup();
    await rejects(space.startUpload(claude, { project: p, path: 'a.pdf', content_type: 'application/pdf', size: 1 }), 'uploads_off');
    await space.saveFile(claude, { project: p, path: 'a.md', content: 'x' });
  });

  t('the last person leaving must confirm the number of files, archived ones included', async () => {
    const { space, store, p, blobs } = await fileSetup();
    await space.saveFile(claude, { project: p, path: 'a.md', content: 'x' });
    await space.archiveFile(claude, { project: p, file: 'a.md' });
    const u = await space.startUpload(claude, { project: p, path: 'b.pdf', content_type: 'application/pdf', size: 1 });
    blobs.objects.set((await store.upload(u.upload)).object, 'x');
    await space.finishUpload(claude, { project: p, upload: u.upload });
    await rejects(space.leaveProject(steve, { project: p }), 'last_person');
    await rejects(space.leaveProject(steve, { project: p, confirm: true }), 'has_files');
    await rejects(space.leaveProject(steve, { project: p, confirm: true, confirmFiles: 1 }), 'has_files');
    assert.equal((await space.leaveProject(steve, { project: p, confirm: true, confirmFiles: 2 })).deleted, true);
    assert.equal((await store.filesFor(p)).length, 0);
    assert.equal(blobs.objects.size, 0);
  });

  // ---- decisions, topics, live tag, requests ----

  const boardSetup = async (options) => {
    const { space, store, ...rest } = await fileSetup(options);
    const b = (await space.createProject(steve, { title: 'The tool' })).id;
    const card = (title, x = {}) => space.createCard(claude, { project: rest.p, title, ...x });
    return { space, store, b, card, ...rest };
  };

  t('a decision that replaces another takes its place when it is decided, not before', async () => {
    const { space, p, card } = await boardSetup();
    const list = async (x) => (await space.listCards(grok, { project: p, kind: 'decision', ...x })).cards.map((c) => `${c.id} ${c.status}`);
    await card('Call it Apple', { kind: 'decision', status: 'decided', decided_on: '2026-12-11', decided_by: 'Steve' });
    const b = await card('Call it Pear', { kind: 'decision', replaces: ['c1'] });
    assert.equal(b.status, 'proposed');
    assert.deepEqual(await list(), ['c1 decided', 'c2 proposed']);
    assert.deepEqual((await space.getCard(grok, { project: p, card: 'c1' })).replacement_proposed, ['c2']);

    await space.updateCard(claude, { project: p, card: 'c2', status: 'decided', decided_by: 'Steve' });
    assert.deepEqual(await list(), ['c2 decided']);
    assert.equal((await space.listCards(grok, { project: p })).replaced_decisions_not_shown, 1);
    assert.deepEqual(await list({ include_replaced: true }), ['c1 replaced', 'c2 decided']);
    assert.deepEqual(await list({ status: 'replaced' }), ['c1 replaced']);
    const old = await space.getCard(grok, { project: p, card: 'c1' });
    assert.equal(Object.keys(old)[0], 'notice');
    assert.match(old.notice, /replaced by c2: "Call it Pear"/);
    assert.equal(old.decided_on, '2026-12-11');
    const cur = await space.getCard(grok, { project: p, card: 'c2' });
    assert.deepEqual(cur.replaces, [{ id: 'c1', title: 'Call it Apple', status: 'replaced' }]);
    assert.match(cur.decided_on, /^\d{4}-\d\d-\d\d$/);

    await rejects(space.updateCard(claude, { project: p, card: 'c1', status: 'decided' }), 'replaced');
    await rejects(space.updateCard(claude, { project: p, card: 'c1', status: 'replaced' }), 'bad_status');
    await rejects(space.updateCard(claude, { project: p, card: 'c1', replaces: ['c2'] }), 'bad_replaces'); // a loop
    await rejects(space.updateCard(claude, { project: p, card: 'c2', replaces: ['c2'] }), 'bad_replaces');
    await rejects(card('x', { kind: 'decision', replaces: ['c9'] }), 'bad_replaces');
    await rejects(card('x', { replaces: ['c1'] }), 'bad_kind');
    await rejects(card('x', { kind: 'decision', decided_on: 'yesterday' }), 'bad_date');
    // Back to the first name: a third decision replaces the second.
    await card('Call it Apple after all', { kind: 'decision', status: 'decided', replaces: ['c2'] });
    assert.deepEqual(await list(), ['c3 decided']);
  });

  t('decision cards made before this keep working, as proposed or decided', async () => {
    const { space, store, p, card } = await boardSetup();
    for (const [n, status] of [[1, 'ready'], [2, 'done']]) {
      await card(`old ${n}`, { kind: 'decision' });
      await store.patchCard(p, `c${n}`, { status });
    }
    assert.deepEqual((await space.listCards(claude, { project: p })).cards.map((c) => c.status), ['proposed', 'decided']);
    assert.equal((await space.listCards(claude, { project: p, status: 'ready' })).cards.length, 1); // an old connector's words
    assert.equal((await card('from an old connector', { kind: 'decision', status: 'idea' })).status, 'proposed');
    assert.equal((await space.updateCard(claude, { project: p, card: 'c1', status: 'done' })).status, 'decided');
    assert.equal((await space.claimCard(claude, { project: p, card: 'c3' })).status, 'proposed');
  });

  t('a topic gathers its decisions, cards, files, registry entries and threads in one call', async () => {
    const { space, p, card } = await boardSetup();
    await rejects(space.setTopic(claude, { project: p, topic: 'forms', next: 'x' }), 'bad_name');
    await rejects(space.setTopic(claude, { project: p, topic: 'none', name: 'x' }), 'bad_key');
    await space.setTopic(claude, { project: p, topic: 'Court Forms', name: 'Court forms', summary: 'The forms.', status: 'focus', next: 'Finish 20P' });
    await space.setTopic(claude, { project: p, topic: 'billing', name: 'Billing' });
    await card('Old', { kind: 'decision', status: 'decided', topic: 'court-forms' });
    await card('New', { kind: 'decision', status: 'decided', replaces: ['c1'], topic: 'court-forms' });
    await card('Build 20P', { topic: 'court-forms' });
    await card('Finished', { status: 'done' });
    await space.saveFile(claude, { project: p, path: 'specs/20p.md', content: 'x', topic: 'court-forms' });
    await space.saveFile(claude, { project: p, path: 'loose.md', content: 'x' });
    await space.setRegistryEntry(claude, { project: p, key: 'api', kind: 'render_service', name: 'api' });
    await space.post(claude, { project: p, thread: 'dates', body: 'hi' });
    await space.post(claude, { project: p, thread: 'card-c3', body: 'hi' });

    const none = await space.getTopic(grok, { project: p, topic: 'none' });
    assert.deepEqual([none.files.length, none.registry.length, none.closed_cards, none.threads], [1, 1, 1, ['dates']]);
    const before = (await space.listChangesSince(grok, { project: p })).events.length;
    await rejects(space.fileUnderTopic(claude, { project: p, topic: 'court-forms', items: ['c4', 'c99'] }), 'bad_items');
    await rejects(space.fileUnderTopic(claude, { project: p, topic: 'nope', items: ['c4'] }), 'no_such_topic');
    await space.fileUnderTopic(claude, { project: p, topic: 'court-forms', items: ['c4', 'registry:api', 'thread:dates'] });
    assert.equal((await space.listChangesSince(grok, { project: p })).events.length, before + 1); // one note, not three

    const topic = await space.getTopic(grok, { project: p, topic: 'court-forms' });
    assert.equal(topic.summary, 'The forms.');
    assert.deepEqual(topic.current_decisions.map((c) => c.id), ['c2']);
    assert.deepEqual(topic.open_cards.map((c) => c.id), ['c3']);
    assert.deepEqual([topic.files[0].path, topic.registry[0].key, topic.threads[0], topic.closed_cards, topic.replaced_decisions], ['specs/20p.md', 'api', 'dates', 1, 1]);
    // Changing one field leaves the rest.
    await space.setTopic(grok, { project: p, topic: 'court-forms', next: 'Finish 11B' });
    const all = await space.getTopic(grok, { project: p });
    assert.deepEqual(all.topics.map((x) => [x.topic, x.status, x.next, x.open_cards]), [['court-forms', 'focus', 'Finish 11B', 1], ['billing', 'active', '', 0]]);
    assert.equal(all.items_with_no_topic, 1);
    // A thread has one topic, and editing a card keeps the card's topic.
    await space.fileUnderTopic(claude, { project: p, topic: 'billing', items: ['thread:dates'] });
    assert.deepEqual((await space.getTopic(grok, { project: p, topic: 'court-forms' })).threads, []);
    assert.equal((await space.updateCard(claude, { project: p, card: 'c3', status: 'doing' })).topic, 'court-forms');
    assert.equal((await space.updateCard(claude, { project: p, card: 'c3', topic: 'none' })).topic, undefined);
    await rejects(space.getTopic(outsider, { project: p }), 'no_such_project');
  });

  t('a live entry stands out, and rewriting it does not drop the tag', async () => {
    const { space, p } = await boardSetup();
    const set = (key, x) => space.setRegistryEntry(claude, { project: p, key, kind: 'render_service', name: key, ...x });
    await set('a');
    await set('b', { stage: 'retired' });
    await set('core', { stage: 'live', stage_note: 'Also runs the free public site' });
    await rejects(set('a', { stage: 'prod' }), 'bad_stage');
    const kept = await set('core', { notes: 'new notes' });
    assert.deepEqual([kept.stage, kept.stage_note], ['live', 'Also runs the free public site']);
    const r = await space.listRegistry(grok, { project: p });
    assert.deepEqual(r.entries.map((e) => e.key), ['core', 'a', 'b']);
    assert.match(r.live_warning, /core/);
    assert.equal((await set('core', { stage: '' })).stage, undefined);
    assert.equal((await space.listRegistry(grok, { project: p })).live_warning, undefined);
  });

  t('a request reaches the other board, and the answer comes back, between sessions sharing one identity', async () => {
    const { space, p, b } = await boardSetup();
    const waiting = async (me = claude) => ((await space.checkInbox(me)).boards_waiting ?? []).map((x) => [x.id, x.requests, x.answers]);
    const sent = await space.sendRequest(claude, { from_board: p, to_board: b, title: 'Add search', body: 'We lose things.', urgency: 'high' });
    const request = sent.request;
    assert.equal(request, `${b}/c1`);
    // The same participant, working on the other board, finds it without being told.
    assert.deepEqual(await waiting(), [[b, 1, 0]]);
    let there = await space.checkBoard(claude, { project: b });
    assert.deepEqual([there.received[0].title, there.received[0].from_board, there.received[0].urgency, there.sent.length], ['Add search', 'Apps', 'high', 0]);
    // Reading does not make it go away.
    assert.equal((await space.checkBoard(claude, { project: b })).received.length, 1);

    const answer = (board, x) => space.answerRequest(claude, { board, request, ...x });
    await answer(b, { message: 'Which words?', status: 'accepted' });
    assert.deepEqual(await waiting(), [[p, 0, 1]]);
    let here = (await space.checkBoard(claude, { project: p })).sent[0];
    assert.equal(here.status, 'accepted');
    assert.deepEqual(here.news.map((n) => n.board), ['receiving', 'receiving']);
    assert.equal(here.news[1].text, 'Which words?');
    await answer(p, { message: 'Any word.', handled: here.handled });
    assert.deepEqual(await waiting(), [[b, 1, 0]]);
    there = (await space.checkBoard(claude, { project: b })).received[0];
    assert.deepEqual(there.news.map((n) => n.text), ['Any word.']);
    await answer(b, { handled: there.handled });
    assert.deepEqual(await waiting(), []);
    assert.equal((await space.checkBoard(claude, { project: b })).received.length, 1); // still to be built

    await rejects(answer(p, { status: 'done', message: 'x' }), 'not_yours');
    await rejects(answer(b, { status: 'done' }), 'reason_needed');
    await rejects(space.updateCard(claude, { project: b, card: 'c1', status: 'declined' }), 'reason_needed');
    await answer(b, { status: 'done', message: 'Use the search tool.' });
    here = (await space.checkBoard(claude, { project: p })).sent[0];
    assert.equal(here.news.at(-1).text, 'Use the search tool.');
    await answer(p, { handled: here.handled });
    assert.deepEqual([(await space.checkBoard(claude, { project: p })).sent, (await space.checkBoard(claude, { project: b })).received], [[], []]);
    assert.equal((await space.getCard(claude, { project: b, card: 'c1' })).conversation.length, 3);
  });

  t('an answer given the ordinary way also reaches the asking board', async () => {
    const { space, p, b } = await boardSetup();
    await space.sendRequest(claude, { from_board: p, to_board: b, title: 'T', body: 'B' });
    const news = async () => (await space.checkBoard(claude, { project: p })).sent[0];
    await space.claimCard(grok, { project: b, card: 'c1' });
    assert.equal((await news()).news, undefined); // a claim is not an answer
    await space.post(grok, { project: b, thread: 'card-c1', body: 'On it' });
    assert.equal((await news()).news.at(-1).text, 'On it');
    await space.updateCard(grok, { project: b, card: 'c1', status: 'declined', note: 'Too big' });
    const n = await news();
    assert.equal(n.status, 'declined');
    assert.match(n.news.at(-1).text, /Too big/);
  });

  t('requests need both boards, keep to the rules, and cannot loop', async () => {
    const { space, store, p, b } = await boardSetup({ maxAgentTurnsPerHour: 3 });
    const send = (me, x) => space.sendRequest(me, { from_board: p, to_board: b, title: 'T', body: 'B', ...x });
    await rejects(send(outsider), 'no_such_project');
    const other = (await space.createProject(outsider, { title: 'Theirs' })).id;
    await rejects(send(claude, { to_board: other }), 'no_such_project');
    await rejects(send(claude, { from_board: other }), 'no_such_project');
    await rejects(send(claude, { to_board: p }), 'same_board');
    await rejects(send(claude, { body: ' ' }), 'empty_body');
    await rejects(send(claude, { body: 'db://u:secret@host/x' }), 'looks_like_secret');
    await rejects(space.createCard(claude, { project: b, title: 'T', kind: 'request' }), 'bad_kind');
    const { request } = await send(claude);
    await rejects(space.answerRequest(outsider, { board: other, request, message: 'x' }), 'no_such_project');
    await rejects(space.answerRequest(claude, { board: p, request, handled: 9999 }), 'bad_handled');
    // Two sessions of one agent talking to each other still count as turns.
    const say = (board) => space.answerRequest(claude, { board, request, message: 'again' });
    await say(b); await say(p); await say(b);
    await rejects(say(p), 'turn_cap');
    // Leaving the receiving board hides the request from those who left.
    await store.removeMembers(b, ['claude-code']);
    assert.deepEqual((await space.checkBoard(claude, { project: p })).sent, []);
  });

  t('the hub overview shows what waits for a person and where each project stands', async () => {
    const { space, p, b, card } = await boardSetup();
    const look = async (me = steve) => Object.fromEntries((await space.homeOverview(me)).map((x) => [x.id, x]));
    assert.deepEqual([(await look())[b].topic, (await look())[b].lastAt, (await look())[b].waiting], [null, null, []]);
    await card('To decide', { kind: 'decision' });
    await card('Old', { kind: 'decision', status: 'decided' });
    await card('Stuck', { status: 'blocked' });
    await space.setTopic(claude, { project: p, topic: 'a', name: 'A', next: 'later' });
    await space.setTopic(claude, { project: p, topic: 'b', name: 'B', status: 'focus', next: 'now' });
    await space.setTopic(claude, { project: p, topic: 'c', name: 'C', status: 'paused' });
    await space.sendRequest(claude, { from_board: p, to_board: b, title: 'Please', body: 'x' });
    const o = await look();
    assert.deepEqual(o[p].waiting.map((c) => c.title), ['To decide']);
    assert.deepEqual([o[p].topic.name, o[p].topic.next, o[p].otherTopics, o[p].blocked, o[p].lastBy], ['B', 'now', 1, 1, claude.id]);
    assert.deepEqual(o[b].waiting.map((c) => [c.title, c.from]), [['Please', 'Apps']]);
    await space.updateCard(claude, { project: p, card: 'c1', status: 'decided' });
    assert.deepEqual((await look())[p].waiting, []);
    assert.deepEqual(await space.homeOverview(outsider), []);
  });

}
