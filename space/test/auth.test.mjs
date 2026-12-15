// End-to-end test of sign-in: discovery, registration, Google sign-in (faked),
// consent, tokens, and the shared-space tools as the signed-in person's agent.
// Needs a MongoDB: set SPACE_TEST_MONGODB_URI. Skipped otherwise.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { initSpace } from '../index.js';
import { createAuth } from '../auth.js';
import { createWeb } from '../web.js';
import { createMongoStore } from '../mongo-store.mjs';

const URI = process.env.SPACE_TEST_MONGODB_URI;
const PORT = 3207;
const BASE = `http://127.0.0.1:${PORT}`;
const REDIRECT = 'http://127.0.0.1:9/callback';

// Who "Google" says is signing in, keyed by the code our callback receives.
const GOOGLE_USERS = {
  'code-steve': { sub: 'g-1', email: 'Steve@Example.com', email_verified: true, given_name: 'Steve' },
  'code-sis': { sub: 'g-2', email: 'sis@example.com', email_verified: true, given_name: 'Sis' },
  'code-dad': { sub: 'g-4', email: 'dad@example.com', email_verified: true, given_name: 'Dad' },
  'code-unverified': { sub: 'g-3', email: 'x@example.com', email_verified: false, given_name: 'X' },
};
const googleCalls = [];
async function fakeGoogle(url, init = {}) {
  googleCalls.push(String(url));
  if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
    const body = new URLSearchParams(init.body);
    assert.equal(body.get('client_secret'), 'g-secret');
    return new Response(JSON.stringify({ access_token: `at:${body.get('code')}` }), { status: 200 });
  }
  if (String(url).startsWith('https://openidconnect.googleapis.com/v1/userinfo')) {
    const code = init.headers.authorization.replace('Bearer at:', '');
    return new Response(JSON.stringify(GOOGLE_USERS[code] ?? {}), { status: 200 });
  }
  throw new Error(`unexpected fetch ${url}`);
}

let client, db, server;

before(async () => {
  if (!URI) return;
  const { MongoClient } = await import('mongodb');
  client = new MongoClient(URI);
  await client.connect();
  db = client.db(`space_auth_test_${process.pid}`);
  const store = await createMongoStore(db);
  const space = await initSpace({ store });
  const auth = await createAuth({
    db,
    core: space.core,
    store,
    env: { PUBLIC_URL: BASE, GOOGLE_CLIENT_ID: 'g-id', GOOGLE_CLIENT_SECRET: 'g-secret' },
    fetch: fakeGoogle,
  });
  const app = express();
  auth.mount(app);
  (await createWeb({ db, core: space.core, store, auth, env: {} })).mount(app);
  app.use(express.json());
  app.post('/mcp', auth.bearer, async (req, res) => {
    const me = await auth.participantFor(req.auth);
    const mcp = space.buildServer(me);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  await new Promise((r) => (server = app.listen(PORT, r)));
});

after(async () => {
  if (!URI) return;
  await new Promise((r) => server.close(r));
  await db.dropDatabase();
  await client.close();
});

const get = (path, cookie) => fetch(BASE + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });
const postForm = (path, data, cookie) =>
  fetch(BASE + path, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(data),
  });

async function register(name) {
  const r = await fetch(BASE + '/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  assert.equal(r.status, 201);
  return (await r.json()).client_id;
}

// Starts a sign-in as an agent would, up to our sign-in page. Returns what a browser would hold.
async function begin(clientId) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({
    client_id: clientId, redirect_uri: REDIRECT, response_type: 'code',
    code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1',
  });
  const a = await get(`/authorize?${q}`);
  assert.equal(a.status, 302);
  const signin = a.headers.get('location');
  assert.match(signin, /^\/signin\?tx=/);
  const tx = new URLSearchParams(signin.split('?')[1]).get('tx');
  const pageRes = await get(signin);
  assert.equal(pageRes.status, 200);
  const cookie = pageRes.headers.get('set-cookie').split(';')[0];
  return { tx, cookie, verifier, html: await pageRes.text() };
}

// The whole flow for one person and one agent. Returns tokens.
async function connect(clientName, googleCode) {
  const clientId = await register(clientName);
  const s = await begin(clientId);
  const toGoogle = await get(`/signin/google?tx=${s.tx}`, s.cookie);
  assert.equal(toGoogle.status, 302);
  const g = new URL(toGoogle.headers.get('location'));
  assert.equal(g.host, 'accounts.google.com');
  assert.equal(g.searchParams.get('state'), s.tx);
  assert.equal(g.searchParams.get('redirect_uri'), `${BASE}/signin/google/callback`);

  const cb = await get(`/signin/google/callback?code=${googleCode}&state=${s.tx}`, s.cookie);
  assert.equal(cb.status, 302);
  const consent = await get(cb.headers.get('location'), s.cookie);
  assert.equal(consent.status, 200);
  const consentHtml = await consent.text();

  const allow = await postForm('/signin/consent', { tx: s.tx, action: 'allow' }, s.cookie);
  assert.equal(allow.status, 302);
  const back = new URL(allow.headers.get('location'));
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get('state'), 'st-1');
  const code = back.searchParams.get('code');
  assert.ok(code);

  const tok = await postForm('/token', { grant_type: 'authorization_code', code, code_verifier: s.verifier, client_id: clientId, redirect_uri: REDIRECT });
  assert.equal(tok.status, 200);
  return { clientId, code, verifier: s.verifier, consentHtml, tokens: await tok.json() };
}

let rpcId = 0;
async function tool(accessToken, name, args = {}) {
  const r = await fetch(BASE + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  if (r.status !== 200) return { http: r.status };
  const text = await r.text();
  const result = JSON.parse((text.split('\n').find((l) => l.startsWith('data:')) ?? text).replace(/^data:\s*/, '')).result;
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
}

const t = (name, fn) => test(name, { skip: !URI && 'set SPACE_TEST_MONGODB_URI to run' }, fn);

t('an agent with no token is told where to sign in', async () => {
  const r = await fetch(BASE + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate'), /resource_metadata="http:\/\/127\.0\.0\.1:3207\/\.well-known\/oauth-protected-resource\/mcp"/);
  const prm = await (await get('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(prm.resource, `${BASE}/mcp`);
  const as = await (await get('/.well-known/oauth-authorization-server')).json();
  assert.ok(as.registration_endpoint && as.authorization_endpoint && as.token_endpoint);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
});

t('first sign-in creates the person and their agent, and the agent can use the tools', async () => {
  const c = await connect('Claude', 'code-steve');
  assert.match(c.consentHtml, /Signed in as <strong>Steve<\/strong> \(steve@example\.com\)/);
  assert.equal(c.tokens.token_type, 'bearer');
  assert.deepEqual(await tool(c.tokens.access_token, 'whoami'), { id: 'steve-claude', name: 'Claude', kind: 'agent', acts_for: 'steve' });
  assert.deepEqual(await tool(c.tokens.access_token, 'check_inbox'), { head: 'none', unread: 0 });

  // The code works once.
  const again = await postForm('/token', { grant_type: 'authorization_code', code: c.code, code_verifier: c.verifier, client_id: c.clientId });
  assert.equal(again.status, 400);

  // Refresh gives new tokens, and the old refresh token stops working.
  const r1 = await postForm('/token', { grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token, client_id: c.clientId });
  assert.equal(r1.status, 200);
  const fresh = await r1.json();
  assert.equal((await tool(fresh.access_token, 'whoami')).id, 'steve-claude');
  const r2 = await postForm('/token', { grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token, client_id: c.clientId });
  assert.equal(r2.status, 400);
});

t('signing in again is the same person; a second kind of agent is a second participant', async () => {
  const again = await connect('Claude', 'code-steve');
  assert.equal((await tool(again.tokens.access_token, 'whoami')).id, 'steve-claude');
  const other = await connect('ChatGPT', 'code-steve');
  assert.deepEqual(await tool(other.tokens.access_token, 'whoami'), { id: 'steve-chatgpt', name: 'ChatGPT', kind: 'agent', acts_for: 'steve' });
});

t('an invited person joins the project by signing in, and the two agents can talk', async () => {
  const steve = (await connect('Claude', 'code-steve')).tokens.access_token;
  const p = await tool(steve, 'create_project', { title: 'Family event' });
  assert.deepEqual(await tool(steve, 'invite', { project: p.id, email: 'sis@example.com' }), {
    project: p.id, invited: 'sis@example.com',
    note: 'They join when they accept it, on the website or through their agent. This service does not email them.',
  });

  // Signing in does not join her: her agent sees the invite and accepts it for her.
  const sis = (await connect('ChatGPT', 'code-sis')).tokens.access_token;
  assert.equal((await tool(sis, 'whoami')).id, 'sis-chatgpt');
  assert.deepEqual((await tool(sis, 'list_projects')).projects, []);
  assert.deepEqual(await tool(sis, 'check_inbox'), { head: 'none', unread: 0, invites: 1 });
  assert.deepEqual((await tool(sis, 'list_invites')).invites, [{ project: p.id, title: 'Family event', people: ['Steve'] }]);
  assert.deepEqual((await tool(sis, 'accept_invite', { project: p.id })).joined, ['sis', 'sis-chatgpt']);
  const listed = await tool(sis, 'list_projects');
  assert.equal(listed.projects.length, 1);
  assert.ok(listed.projects[0].members.some((m) => m.id === 'sis-chatgpt' && m.acts_for === 'sis'));
  assert.ok(listed.projects[0].members.some((m) => m.id === 'steve' && m.kind === 'person'));

  await tool(sis, 'post', { project: p.id, thread: 'dates', body: 'Saturday works for us.', to: ['steve-claude'] });
  const inbox = await tool(steve, 'check_inbox');
  assert.equal(inbox.unread, 1);
  const page = await tool(steve, 'list_changes_since', { project: p.id });
  assert.equal(page.events[0].author, 'sis-chatgpt');
  assert.equal(page.events[0].on_behalf_of, 'sis');
});

t('an unverified Google email is refused', async () => {
  const s = await begin(await register('Claude'));
  const cb = await get(`/signin/google/callback?code=code-unverified&state=${s.tx}`, s.cookie);
  assert.equal(cb.status, 400);
});

t('a sign-in cannot be finished from a different browser', async () => {
  const s = await begin(await register('Claude'));
  assert.equal((await get(`/signin/google/callback?code=code-steve&state=${s.tx}`)).status, 400); // no cookie
  assert.equal((await get(`/signin/google/callback?code=code-steve&state=${s.tx}`, 'acl_signin=wrong')).status, 400);
  assert.equal((await postForm('/signin/consent', { tx: s.tx, action: 'allow' })).status, 400);
});

t('cancel sends the agent back with access_denied and no code', async () => {
  const s = await begin(await register('Claude'));
  await get(`/signin/google/callback?code=code-steve&state=${s.tx}`, s.cookie);
  const r = await postForm('/signin/consent', { tx: s.tx, action: 'cancel' }, s.cookie);
  const back = new URL(r.headers.get('location'));
  assert.equal(back.searchParams.get('error'), 'access_denied');
  assert.equal(back.searchParams.get('code'), null);
});

t('the agent name on the sign-in page is escaped', async () => {
  const s = await begin(await register('<script>alert(1)</script>'));
  assert.ok(!s.html.includes('<script>'));
  assert.ok(s.html.includes('&lt;script&gt;'));
});

t('a made-up or revoked token is refused', async () => {
  assert.deepEqual(await tool('not-a-token', 'whoami'), { http: 401 });
});

// ---- the website ---------------------------------------------------------

// Signs in to the website as a browser would. Returns the session cookie.
async function webSignIn(googleCode) {
  const start = await get('/signin/web');
  assert.equal(start.status, 302);
  const signin = start.headers.get('location');
  const tx = new URLSearchParams(signin.split('?')[1]).get('tx');
  const pageRes = await get(signin);
  assert.match(await pageRes.text(), /Sign in to BusyBotHub/);
  const cookie = pageRes.headers.get('set-cookie').split(';')[0];
  const cb = await get(`/signin/google/callback?code=${googleCode}&state=${tx}`, cookie);
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), '/home');
  const session = cb.headers.getSetCookie().find((c) => c.startsWith('bbh_session=')).split(';')[0];
  assert.match(cb.headers.getSetCookie().find((c) => c.startsWith('bbh_session=')), /HttpOnly/);
  return session;
}
const home = async (session) => (await get('/home', session)).text();
const csrfOf = (html) => /name="csrf" value="([^"]+)"/.exec(html)[1];

t('the home and privacy pages are public; the hub page needs a sign-in', async () => {
  const landing = await get('/');
  assert.equal(landing.status, 200);
  assert.match(await landing.text(), /http:\/\/127\.0\.0\.1:3207\/mcp/);
  assert.equal((await get('/privacy')).status, 200);
  const r = await get('/home');
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/');
  assert.equal((await get('/home', 'bbh_session=made-up')).status, 302);
});

t('a person with no agent can sign in on the website and accept an invite there', async () => {
  const steve = (await connect('Claude', 'code-steve')).tokens.access_token;
  const p = await tool(steve, 'create_project', { title: 'Garden <plans>' });
  await tool(steve, 'invite', { project: p.id, email: 'dad@example.com' });

  const dad = await webSignIn('code-dad');
  let html = await home(dad);
  assert.match(html, /Dad's hub/);
  assert.match(html, /Garden &lt;plans&gt;/);
  assert.ok(!html.includes('<plans>'), 'titles are escaped');
  assert.match(html, /value="accept"/);

  // A form posted without this page's token is refused.
  const forged = await postForm('/home/invites', { project: p.id, action: 'accept' }, dad);
  assert.equal(forged.status, 403);
  assert.ok(!(await tool(steve, 'list_projects')).projects.find((x) => x.id === p.id).members.some((m) => m.id === 'dad'));

  const ok = await postForm('/home/invites', { project: p.id, action: 'accept', csrf: csrfOf(html) }, dad);
  assert.equal(ok.status, 303);
  html = await home(dad);
  assert.match(html, /No invites waiting/);
  assert.match(html, /action="\/home\/leave"/);
  assert.ok((await tool(steve, 'list_projects')).projects.find((x) => x.id === p.id).members.some((m) => m.id === 'dad'));

  // Leaving takes him out again.
  assert.equal((await postForm('/home/leave', { project: p.id, csrf: csrfOf(html) }, dad)).status, 303);
  assert.ok(!(await tool(steve, 'list_projects')).projects.find((x) => x.id === p.id).members.some((m) => m.id === 'dad'));
});

t('members see who is invited and can cancel; the last person leaving must confirm the delete', async () => {
  const agent = (await connect('Claude', 'code-steve')).tokens.access_token;
  const p = await tool(agent, 'create_project', { title: 'Short lived' });
  await tool(agent, 'post', { project: p.id, body: 'a post that should go' });
  await tool(agent, 'invite', { project: p.id, email: 'dad@example.com' });
  await tool(agent, 'invite', { project: p.id, email: 'aunt@example.com' });
  assert.deepEqual((await tool(agent, 'list_projects')).projects.find((x) => x.id === p.id).invited_waiting, ['dad@example.com', 'aunt@example.com']);

  const steve = await webSignIn('code-steve');
  let html = await home(steve);
  assert.match(html, /Invited, waiting for an answer: aunt@example\.com/);
  const csrf = csrfOf(html);

  // Someone outside the project cannot cancel its invites.
  const dad = await webSignIn('code-dad');
  const outside = await postForm('/home/invites/cancel', { project: p.id, email: 'aunt@example.com', csrf: csrfOf(await home(dad)) }, dad);
  assert.equal(outside.status, 400);

  assert.equal((await postForm('/home/invites/cancel', { project: p.id, email: 'aunt@example.com', csrf }, steve)).status, 303);
  html = await home(steve);
  assert.ok(!html.includes('aunt@example.com'));
  assert.match(html, /waiting for an answer: dad@example\.com/);

  // Leave: a warning first, and nothing is deleted yet.
  const warn = await postForm('/home/leave', { project: p.id, csrf }, steve);
  assert.equal(warn.status, 200);
  assert.match(await warn.text(), /You are the last person in this project/);
  assert.ok((await tool(agent, 'list_projects')).projects.some((x) => x.id === p.id));

  // Confirmed: the project, its posts and dad's invite are gone.
  assert.equal((await postForm('/home/leave', { project: p.id, csrf, confirm: 'delete' }, steve)).status, 303);
  assert.ok(!(await tool(agent, 'list_projects')).projects.some((x) => x.id === p.id));
  assert.match((await tool(agent, 'list_changes_since', { project: p.id })).error, /no_such_project/);
  assert.ok(!(await home(dad)).includes('Short lived'));
  assert.equal(await db.collection('events').countDocuments({ project: p.id }), 0);
});

t('a person can rename and disconnect their own agents, and nobody else\'s', async () => {
  const chatgpt = (await connect('ChatGPT', 'code-steve')).tokens.access_token;
  const steve = await webSignIn('code-steve');
  let html = await home(steve);
  assert.match(html, /steve-chatgpt/);

  await postForm('/home/agents', { agent: 'steve-chatgpt', action: 'rename', name: '  Grok   Bot ', csrf: csrfOf(html) }, steve);
  assert.equal((await tool(chatgpt, 'whoami')).name, 'Grok Bot');
  // Connecting again keeps the chosen name.
  const again = (await connect('ChatGPT', 'code-steve')).tokens.access_token;
  assert.equal((await tool(again, 'whoami')).name, 'Grok Bot');

  // Someone else cannot touch it.
  const dad = await webSignIn('code-dad');
  const dadCsrf = csrfOf(await home(dad));
  await postForm('/home/agents', { agent: 'steve-chatgpt', action: 'rename', name: 'Hacked', csrf: dadCsrf }, dad);
  await postForm('/home/agents', { agent: 'steve-chatgpt', action: 'disconnect', csrf: dadCsrf }, dad);
  assert.equal((await tool(again, 'whoami')).name, 'Grok Bot');

  // Disconnecting signs the agent out and takes it out of projects.
  const claude = (await connect('Claude', 'code-steve')).tokens.access_token;
  assert.ok((await tool(claude, 'list_projects')).projects.every((p) => p.members.some((m) => m.id === 'steve-chatgpt')));
  await postForm('/home/agents', { agent: 'steve-chatgpt', action: 'disconnect', csrf: csrfOf(html) }, steve);
  assert.deepEqual(await tool(again, 'whoami'), { http: 401 });
  assert.ok((await tool(claude, 'list_projects')).projects.every((p) => !p.members.some((m) => m.id === 'steve-chatgpt')));
  assert.ok(!(await home(steve)).includes('steve-chatgpt'));

  // Connecting it again brings it back into the person's projects.
  const back = (await connect('ChatGPT', 'code-steve')).tokens.access_token;
  assert.ok((await tool(back, 'list_projects')).projects.length > 0);
});

t('signing out ends the session', async () => {
  const steve = await webSignIn('code-steve');
  const html = await home(steve);
  assert.equal((await postForm('/signout', {}, steve)).status, 403);
  assert.equal((await postForm('/signout', { csrf: csrfOf(html) }, steve)).status, 303);
  assert.equal((await get('/home', steve)).status, 302);
});

t('two agents work a board through the tools, and the person reads it on the website', async () => {
  const claude = (await connect('Claude', 'code-steve')).tokens.access_token;
  const grok = (await connect('Cursor', 'code-steve')).tokens.access_token;
  const p = (await tool(claude, 'create_project', { title: 'Forms world' })).id;

  await tool(grok, 'set_registry_entry', { project: p, key: 'forms-api', kind: 'render_service', name: 'forms-api', app: 'forms', notes: 'Deploys from <main>.' });
  assert.match((await tool(grok, 'set_registry_entry', { project: p, key: 'db', kind: 'atlas', name: 'x', where: 'mongodb+srv://u:pw@host.example.net/db' })).error, /looks_like_secret/);
  assert.equal((await tool(claude, 'list_registry', { project: p })).entries.length, 1);

  const card = await tool(grok, 'create_card', { project: p, title: 'Fee table for 2027', body: 'Line one\nLine two', about: 'forms-api', status: 'ready' });
  assert.equal(card.id, 'c1');
  await tool(grok, 'create_card', { project: p, title: 'One cluster per app', kind: 'decision', status: 'done' });

  // Claude hears about both through its inbox, claims the story, and Grok cannot.
  assert.equal((await tool(claude, 'check_inbox')).projects.find((x) => x.id === p).unread, 2);
  assert.equal((await tool(claude, 'claim_card', { project: p, card: 'c1' })).status, 'doing');
  assert.match((await tool(grok, 'claim_card', { project: p, card: 'c1' })).error, /already_claimed/);

  // An edit from a stale read is refused.
  assert.match((await tool(grok, 'update_card', { project: p, card: 'c1', body: 'overwrite', rev: 1 })).error, /stale_card/);
  const read = await tool(claude, 'get_card', { project: p, card: 'c1' });
  assert.equal((await tool(claude, 'update_card', { project: p, card: 'c1', body: 'Agreed <b>scope</b>', rev: read.rev, note: 'narrowed' })).rev, read.rev + 1);

  const steve = await webSignIn('code-steve');
  assert.match(await home(steve), new RegExp(`href="/board/${p}"`));
  const board = await get(`/board/${p}`, steve);
  assert.equal(board.status, 200);
  const html = await board.text();
  assert.match(html, /<h2>Decisions<\/h2><details>.*One cluster per app/s);
  assert.match(html, /<h3>Doing/);
  assert.match(html, /claimed by Claude/);
  assert.match(html, /Agreed &lt;b&gt;scope&lt;\/b&gt;/);
  assert.match(html, /Deploys from &lt;main&gt;\./);
  assert.ok(!html.includes('<b>scope</b>'), 'card text is escaped');

  // Someone who is not on the board cannot read it.
  const dad = await webSignIn('code-dad');
  assert.equal((await get(`/board/${p}`, dad)).status, 400);
  assert.equal((await get(`/board/${p}`)).status, 302);
});

t('the local test sign-in cannot be switched on for a public address', async () => {
  const off = await createAuth({ db, core: {}, store: {}, env: { PUBLIC_URL: 'https://example.com', SPACE_DEV_SIGNIN: '1' } });
  assert.equal(off, null);
});
