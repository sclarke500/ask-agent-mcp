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
    assert.deepEqual(await space.leaveProject(claude, { project: p }), { project: p, left: ['claude-code', 'grok', 'steve'] });
    assert.deepEqual(await space.listProjects(steve), []);
    await rejects(space.post(grok, { project: p, body: 'still here?' }), 'no_such_project');
    assert.equal((await space.listChangesSince(sis, { project: p })).events.length, 1, 'the posts stay for those who remain');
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
}
