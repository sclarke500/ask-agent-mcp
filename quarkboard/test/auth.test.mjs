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
import { createGcs } from '../gcs.js';
import { renderMarkdown } from '../web-files.js';
import { startFakeGcs } from './fake-gcs.mjs';
import { createToolSwitches } from '../../tools/switches.js';
import { unzipSync, strFromU8 } from 'fflate';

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

let client, db, server, gcs;

before(async () => {
  if (!URI) return;
  const { MongoClient } = await import('mongodb');
  client = new MongoClient(URI);
  await client.connect();
  db = client.db(`space_auth_test_${process.pid}`);
  const store = await createMongoStore(db);
  gcs = await startFakeGcs(3208);
  const space = await initSpace({ store, blobs: createGcs({ env: gcs.env }) });
  const auth = await createAuth({
    db,
    core: space.core,
    store,
    env: { PUBLIC_URL: BASE, GOOGLE_CLIENT_ID: 'g-id', GOOGLE_CLIENT_SECRET: 'g-secret' },
    fetch: fakeGoogle,
  });
  const app = express();
  auth.mount(app);
  // Optional tools: offered to Steve's account only. The keys are placeholders; no test calls out with them.
  const tools = await createToolSwitches({ db, keys: { openrouterKey: 'test-key', finnhubKey: 'test-key' }, env: { TOOLS_OWNER: 'steve' } });
  (await createWeb({ db, core: space.core, store, auth, blobs: space.blobs, tools, env: {} })).mount(app);
  app.use(express.json({ limit: '2mb' })); // as in server.js
  app.post('/mcp', auth.bearer, async (req, res) => {
    const me = await auth.participantFor(req.auth);
    const mcp = space.buildServer(me);
    await tools.attach(mcp, me); // as in server.js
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
  await gcs.close();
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
  const r = await toolResult(accessToken, name, args);
  if (r.http) return r;
  return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
}
// Every block of the reply, for tools that answer with more than JSON.
async function toolResult(accessToken, name, args = {}) {
  const r = await fetch(BASE + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  if (r.status !== 200) return { http: r.status };
  const text = await r.text();
  return JSON.parse((text.split('\n').find((l) => l.startsWith('data:')) ?? text).replace(/^data:\s*/, '')).result;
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
  assert.match(await pageRes.text(), /Sign in to Quantum Levers/);
  const cookie = pageRes.headers.get('set-cookie').split(';')[0];
  const cb = await get(`/signin/google/callback?code=${googleCode}&state=${tx}`, cookie);
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), '/');
  const session = cb.headers.getSetCookie().find((c) => c.startsWith('bbh_session=')).split(';')[0];
  assert.match(cb.headers.getSetCookie().find((c) => c.startsWith('bbh_session=')), /HttpOnly/);
  return session;
}
const home = async (session) => (await get('/quarkboard', session)).text();
const settings = async (session) => (await get('/account', session)).text();
const agentsPage = async (session) => (await get('/agents', session)).text();
const gadgetsPage = async (session) => (await get('/gadgets', session)).text();
const csrfOf = (html) => /name="csrf" value="([^"]+)"/.exec(html)[1];

t('the home and privacy pages are public; the hub page needs a sign-in', async () => {
  const landing = await get('/quarkboard');
  assert.equal(landing.status, 200);
  assert.match(await landing.text(), /http:\/\/127\.0\.0\.1:3207\/mcp/);
  assert.equal((await get('/privacy')).status, 200);
  assert.match(await (await get('/quarkboard', 'bbh_session=made-up')).text(), /Sign in with Google/);
  // A project page sends a stranger to Quarkboard's front page.
  const r = await get('/quarkboard/board/p1');
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/quarkboard');
  // The sign-in box on Quarkboard's front page goes straight to Google, and Google's answer is accepted.
  const front = await (await get('/quarkboard')).text();
  assert.match(front, /<a class="gbtn" href="\/signin\/web\?to=quarkboard&amp;with=google">/);
  const direct = await get('/signin/web?to=quarkboard&with=google');
  assert.equal(direct.status, 302);
  const g = new URL(direct.headers.get('location'));
  assert.equal(g.origin + g.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  const directCookie = direct.headers.get('set-cookie').split(';')[0];
  const back = await get(`/signin/google/callback?code=code-dad&state=${g.searchParams.get('state')}`, directCookie);
  assert.equal(back.headers.get('location'), '/quarkboard');
  // Without this browser's cookie, the same answer is refused.
  const other = await get('/signin/web?with=google');
  assert.equal((await get(`/signin/google/callback?code=code-dad&state=${new URL(other.headers.get('location')).searchParams.get('state')}`)).status, 400);
  // Signing in from Quarkboard's front page lands back on it.
  const start = await get('/signin/web?to=quarkboard');
  const tx = new URLSearchParams(start.headers.get('location').split('?')[1]).get('tx');
  const cookie = (await get(start.headers.get('location'))).headers.get('set-cookie').split(';')[0];
  assert.equal((await get(`/signin/google/callback?code=code-dad&state=${tx}`, cookie)).headers.get('location'), '/quarkboard');
  // The account page sends a stranger straight to sign-in.
  assert.equal((await get('/account')).headers.get('location'), '/signin/web');
});

t('a person with no agent can sign in on the website and accept an invite there', async () => {
  const steve = (await connect('Claude', 'code-steve')).tokens.access_token;
  const p = await tool(steve, 'create_project', { title: 'Garden <plans>' });
  await tool(steve, 'invite', { project: p.id, email: 'dad@example.com' });

  const dad = await webSignIn('code-dad');
  let html = await home(dad);
  assert.match(html, /<header class="top">[\s\S]*class="name">Dad</);
  // Quarkboard is a section of the company's site: the company logo, then its name.
  assert.match(html, /<a class="logo" href="\/">[\s\S]*?aria-label="Quantum Levers"[\s\S]*?<\/a><span class="sep"[^>]*><\/span><a class="section" href="\/quarkboard"><img src="\/assets\/qb-favicon\.svg"[^>]*><svg role="img" aria-label="Quarkboard"/);
  assert.ok(!(await settings(dad)).includes('class="section"'), 'the account page is the company\'s');
  assert.match(html, /href="\/account"/);
  assert.ok(!html.includes('dad@example.com'), 'account details are on the settings page');
  assert.match(await settings(dad), /Signed in as dad@example\.com/);
  assert.match(html, /Garden &lt;plans&gt;/);
  assert.ok(!html.includes('<plans>'), 'titles are escaped');
  assert.match(html, /value="accept"/);

  // A form posted without this page's token is refused.
  const forged = await postForm('/quarkboard/invites', { project: p.id, action: 'accept' }, dad);
  assert.equal(forged.status, 403);
  assert.ok(!(await tool(steve, 'list_projects')).projects.find((x) => x.id === p.id).members.some((m) => m.id === 'dad'));

  const ok = await postForm('/quarkboard/invites', { project: p.id, action: 'accept', csrf: csrfOf(html) }, dad);
  assert.equal(ok.status, 303);
  html = await home(dad);
  assert.match(html, /class="who"[^>]*aria-label="Steve"/); // shared with someone else
  assert.ok(!html.includes('<h2>Invited to join</h2>'));
  // Who is in a project, and leaving it, are on the project's own page.
  assert.ok(!html.includes('/people/leave'));
  assert.ok(!(await settings(dad)).includes('/people/leave'));
  const board = await (await get(`/quarkboard/board/${p.id}`, dad)).text();
  assert.match(board, /<h2 id="people">People<\/h2>.*<strong>Steve<\/strong>.*Agents: [^<]*Claude.*<strong>Dad<\/strong> <span class="muted">\(you\)/s);
  assert.match(board, /action="\/quarkboard\/people\/leave"/);
  // Steve made the project, so he is its owner. Dad, a member, can leave but cannot delete it or hand it over.
  assert.match(board, /<strong>Steve<\/strong> <span class="tag">owner<\/span>/);
  assert.ok(!board.includes('/people/delete') && !board.includes('/people/owner'));
  for (const [path, more] of [['delete', { confirm: 'delete' }], ['owner', { person: 'dad' }]]) {
    assert.equal((await postForm(`/quarkboard/people/${path}`, { project: p.id, csrf: csrfOf(html), ...more }, dad)).status, 400, path);
  }
  // Steve cannot leave, only delete; he can make Dad the owner, and then it is the other way round.
  const steveWeb = await webSignIn('code-steve');
  const steveBoard = async () => (await get(`/quarkboard/board/${p.id}`, steveWeb)).text();
  let mine = await steveBoard();
  assert.match(mine, /action="\/quarkboard\/people\/delete"/);
  assert.match(mine, /action="\/quarkboard\/people\/owner">.*name="person" value="dad"><button class="quiet">Make owner/s);
  assert.ok(!mine.includes('/people/leave'));
  assert.equal((await postForm('/quarkboard/people/leave', { project: p.id, csrf: csrfOf(mine) }, steveWeb)).status, 400);
  const asked = await postForm('/quarkboard/people/delete', { project: p.id, csrf: csrfOf(mine) }, steveWeb);
  assert.equal(asked.status, 200);
  assert.match(await asked.text(), /1 other person is in this project, and it is deleted for them too/);
  const handed = await postForm('/quarkboard/people/owner', { project: p.id, person: 'dad', csrf: csrfOf(mine) }, steveWeb);
  assert.equal(handed.headers.get('location'), `/quarkboard/board/${p.id}#people`);
  mine = await steveBoard();
  assert.match(mine, /<strong>Dad<\/strong> <span class="tag">owner<\/span>/);
  assert.ok(mine.includes('/people/leave') && !mine.includes('/people/delete'));
  assert.equal((await postForm('/quarkboard/people/owner', { project: p.id, person: 'steve', csrf: csrfOf(html) }, dad)).status, 303);
  assert.ok((await tool(steve, 'list_projects')).projects.find((x) => x.id === p.id).members.some((m) => m.id === 'dad'));

  // Leaving takes him out again.
  assert.equal((await postForm('/quarkboard/people/leave', { project: p.id, csrf: csrfOf(html) }, dad)).status, 303);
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
  const people = async () => (await get(`/quarkboard/board/${p.id}`, steve)).text();
  let html = await people();
  assert.match(html, /Invited, waiting for an answer: aunt@example\.com/);
  assert.ok(!(await settings(steve)).includes('aunt@example.com'), 'not on the account page');
  const csrf = csrfOf(html);

  // Inviting from the project page.
  assert.equal((await postForm('/quarkboard/people/invite', { project: p.id, email: 'not an address', csrf }, steve)).status, 400);
  const invited = await postForm('/quarkboard/people/invite', { project: p.id, email: 'Cousin@Example.com', csrf }, steve);
  assert.equal(invited.status, 303);
  assert.equal(invited.headers.get('location'), `/quarkboard/board/${p.id}#people`);
  assert.match(await people(), /waiting for an answer: cousin@example\.com/);
  assert.equal((await postForm('/quarkboard/people/cancel', { project: p.id, email: 'cousin@example.com', csrf }, steve)).status, 303);

  // Someone outside the project cannot cancel its invites.
  const dad = await webSignIn('code-dad');
  const dadCsrf = csrfOf(await settings(dad));
  const outside = await postForm('/quarkboard/people/cancel', { project: p.id, email: 'aunt@example.com', csrf: dadCsrf }, dad);
  assert.equal(outside.status, 400);
  assert.equal((await postForm('/quarkboard/people/invite', { project: p.id, email: 'x@example.com', csrf: dadCsrf }, dad)).status, 400);

  assert.equal((await postForm('/quarkboard/people/cancel', { project: p.id, email: 'aunt@example.com', csrf }, steve)).status, 303);
  html = await people();
  assert.ok(!html.includes('aunt@example.com'));
  assert.match(html, /waiting for an answer: dad@example\.com/);

  // Leave: a warning first, and nothing is deleted yet.
  // Alone in the project, the page offers Delete, not Leave.
  html = await people();
  assert.match(html, /<button class="quiet danger">Delete project<\/button>/);
  assert.ok(!html.includes('Leave project'));
  const warn = await postForm('/quarkboard/people/leave', { project: p.id, csrf }, steve);
  assert.equal(warn.status, 200);
  assert.match(await warn.text(), /You are the last person in this project/);
  assert.ok((await tool(agent, 'list_projects')).projects.some((x) => x.id === p.id));

  // Confirmed: the project, its posts and dad's invite are gone.
  assert.equal((await postForm('/quarkboard/people/delete', { project: p.id, csrf, confirm: 'delete' }, steve)).status, 303);
  assert.ok(!(await tool(agent, 'list_projects')).projects.some((x) => x.id === p.id));
  assert.match((await tool(agent, 'list_changes_since', { project: p.id })).error, /no_such_project/);
  assert.ok(!(await home(dad)).includes('Short lived'));
  assert.equal(await db.collection('events').countDocuments({ project: p.id }), 0);
});

t('a person can rename and disconnect their own agents, and nobody else\'s', async () => {
  const chatgpt = (await connect('ChatGPT', 'code-steve')).tokens.access_token;
  const steve = await webSignIn('code-steve');
  let html = await agentsPage(steve);
  assert.match(html, /steve-chatgpt/);
  assert.match(html, /<h2>Connect an agent<\/h2>/);
  // Like Quarkboard's pages: its name beside the logo, and the logo is the way back. No link back to the account.
  assert.match(html, /<a class="section" href="\/agents"><img class="tile" src="\/assets\/agents\.svg"/);
  assert.ok(!html.includes('← Account'));
  assert.ok(!(await home(steve)).includes('steve-chatgpt'), 'agents are on their own page');
  // The account page only counts them and links there.
  const account = await settings(steve);
  assert.ok(!account.includes('steve-chatgpt'));
  assert.match(account, /<strong>Agents<\/strong> <span class="tag strong">\d+ connected<\/span>.*<a class="btn quiet" href="\/agents">Manage<\/a>/s);
  assert.equal((await get('/agents')).headers.get('location'), '/signin/web');

  await postForm('/account/agents', { agent: 'steve-chatgpt', action: 'rename', name: '  Grok   Bot ', csrf: csrfOf(html) }, steve);
  assert.equal((await tool(chatgpt, 'whoami')).name, 'Grok Bot');
  // Connecting again keeps the chosen name.
  const again = (await connect('ChatGPT', 'code-steve')).tokens.access_token;
  assert.equal((await tool(again, 'whoami')).name, 'Grok Bot');

  // Someone else cannot touch it.
  const dad = await webSignIn('code-dad');
  const dadCsrf = csrfOf(await home(dad));
  await postForm('/account/agents', { agent: 'steve-chatgpt', action: 'rename', name: 'Hacked', csrf: dadCsrf }, dad);
  await postForm('/account/agents', { agent: 'steve-chatgpt', action: 'disconnect', csrf: dadCsrf }, dad);
  assert.equal((await tool(again, 'whoami')).name, 'Grok Bot');

  // Disconnecting signs the agent out and takes it out of projects.
  const claude = (await connect('Claude', 'code-steve')).tokens.access_token;
  assert.ok((await tool(claude, 'list_projects')).projects.every((p) => p.members.some((m) => m.id === 'steve-chatgpt')));
  await postForm('/account/agents', { agent: 'steve-chatgpt', action: 'disconnect', csrf: csrfOf(html) }, steve);
  assert.deepEqual(await tool(again, 'whoami'), { http: 401 });
  assert.ok((await tool(claude, 'list_projects')).projects.every((p) => !p.members.some((m) => m.id === 'steve-chatgpt')));
  assert.ok(!(await agentsPage(steve)).includes('steve-chatgpt'));

  // Connecting it again brings it back into the person's projects.
  const back = (await connect('ChatGPT', 'code-steve')).tokens.access_token;
  assert.ok((await tool(back, 'list_projects')).projects.length > 0);
});

t('signing out ends the session', async () => {
  const steve = await webSignIn('code-steve');
  const html = await home(steve);
  assert.equal((await postForm('/signout', {}, steve)).status, 403);
  assert.equal((await postForm('/signout', { csrf: csrfOf(html) }, steve)).status, 303);
  assert.match(await home(steve), /Sign in with Google/);
  assert.equal((await get('/account', steve)).status, 302);
});

// One connection for the tests below: registering an agent is rate limited.
let claudeConnected;
const claudeToken = async () => (await (claudeConnected ??= connect('Claude', 'code-steve'))).tokens.access_token;

t('two agents work a board through the tools, and the person reads it on the website', async () => {
  const claude = await claudeToken();
  const grok = (await connect('Cursor', 'code-steve')).tokens.access_token;
  const p = (await tool(claude, 'create_project', { title: 'Forms world' })).id;

  await tool(grok, 'set_registry_entry', { project: p, key: 'forms-api', kind: 'render_service', name: 'forms-api', app: 'forms', notes: 'Deploys from <main>.' });
  await tool(grok, 'set_registry_entry', { project: p, key: 'repo', kind: 'github_repo', name: 'forms', where: 'acme/forms', app: 'forms' });
  await tool(grok, 'set_registry_entry', { project: p, key: 'odd', kind: 'other', name: 'odd', where: 'javascript:alert(1)' });
  assert.match((await tool(grok, 'set_registry_entry', { project: p, key: 'db', kind: 'atlas', name: 'x', where: 'mongodb+srv://u:pw@host.example.net/db' })).error, /looks_like_secret/);
  assert.equal((await tool(claude, 'list_registry', { project: p })).entries.length, 3);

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
  assert.match(await home(steve), new RegExp(`href="/quarkboard/board/${p}"`));
  const board = await get(`/quarkboard/board/${p}`, steve);
  assert.equal(board.status, 200);
  const html = await board.text();
  assert.match(html, /<summary>Current decisions \(1\)<\/summary>.*One cluster per app/s);
  assert.match(html, /<h2>In progress<\/h2><details[^>]*><summary><strong>Fee table/);
  assert.match(html, /claimed by Claude/);
  assert.match(html, /Agreed &lt;b&gt;scope&lt;\/b&gt;/);
  assert.match(html, /Deploys from &lt;main&gt;\./);
  assert.ok(!html.includes('<b>scope</b>'), 'card text is escaped');
  // The workspace: counts across the top, recent work, and the registry with where things live.
  assert.match(html, /<ul class="stats"><li><b>0<\/b><span>waiting for you<\/span><\/li><li><b>1<\/b><span>in progress/);
  assert.match(html, /<h2>Recent work<\/h2><ol class="feed"><li><span class="when">just now<\/span><div><strong>[^<]+<\/strong> <span class="muted">on /);
  assert.match(html, /<ul class="reg"><li class="app">forms<\/li>.*<a href="https:\/\/github\.com\/acme\/forms" rel="noopener noreferrer">acme\/forms<\/a>.*<li class="app">Other<\/li>/s);
  assert.match(html, /<span class="meta">javascript:alert\(1\)<\/span>/, 'only plain addresses become links');

  // Someone who is not on the board cannot read it.
  const dad = await webSignIn('code-dad');
  assert.equal((await get(`/quarkboard/board/${p}`, dad)).status, 400);
  assert.equal((await get(`/quarkboard/board/${p}`)).status, 302);
});

t('topics, decisions and a request between boards, through the tools and on the website', async () => {
  const claude = await claudeToken();
  const p = (await tool(claude, 'create_project', { title: 'App <one>' })).id;
  const b = (await tool(claude, 'create_project', { title: 'The hub' })).id;
  await tool(claude, 'set_topic', { project: p, topic: 'names', name: 'Product <names>', status: 'focus', next: 'Pick a <name>', summary: 'See <script>x</script> **this**' });
  await tool(claude, 'create_card', { project: p, title: 'Call it Apple', kind: 'decision', status: 'decided', topic: 'names' });
  await tool(claude, 'create_card', { project: p, title: 'Call it Pear', kind: 'decision', replaces: ['c1'], topic: 'names' });
  await tool(claude, 'save_file', { project: p, path: 'names.md', content: 'x', topic: 'names' });
  await tool(claude, 'set_registry_entry', { project: p, key: 'core', kind: 'render_service', name: 'core', stage: 'live', stage_note: 'Runs the free site', topic: 'names' });

  const steve = await webSignIn('code-steve');
  const read = async (path) => {
    const r = await get(path, steve);
    assert.equal(r.status, 200, path);
    return r.text();
  };
  const waiting = (html) => /<h2>Waiting for you<\/h2>(.*?)<h2>/s.exec(html)[1];
  assert.match(waiting(await read(`/quarkboard/board/${p}`)), /Call it Pear.*Would replace <a[^>]*>Call it Apple/s);
  const hub = await home(steve);
  // Each project once, as a card; the one with something to do comes first and says what.
  const cardOf = (title) => hub.split('<li class="card').find((x) => x.includes(`>${title}</a></h3>`));
  for (const id of [p, b]) assert.equal(hub.split(`href="/quarkboard/board/${id}`).length - 1, 1, 'each project is listed once');
  assert.ok(!hub.includes('Waiting for you'));
  assert.match(cardOf('App &lt;one&gt;'), /^ todo">.*1 to do.*To decide:<\/span> Call it Pear.*Product &lt;names&gt;.*Claude, just now/s);
  assert.match(cardOf('The hub'), /^">.*No topics yet.*No activity yet/s);
  assert.ok(hub.indexOf('App &lt;one&gt;') < hub.indexOf('The hub'));
  assert.ok(!/<names>|<name>|<one>/.test(hub));
  await tool(claude, 'update_card', { project: p, card: 'c2', status: 'decided', decided_by: 'Steve' });
  let html = await read(`/quarkboard/board/${p}`);
  assert.match(waiting(html), /Nothing\./);
  assert.match(html, /Replaced decisions \(1\).*No longer current\..*Call it Pear/s);
  assert.match(html, /<span class="tag strong">live<\/span>/);
  assert.match(html, /Next: Pick a &lt;name&gt;/);
  const topic = await read(`/quarkboard/board/${p}/topic/names`);
  assert.match(topic, /<strong>this<\/strong>/);
  for (const x of [html, topic]) assert.ok(!/<script|<name>|<names>|<one>/.test(x));
  await read(`/quarkboard/board/${p}/topic/none`);
  assert.equal((await get(`/quarkboard/board/${p}/topic/nope`, steve)).status, 400);

  const { request } = await tool(claude, 'send_request', { from_board: p, to_board: b, title: 'Add search', body: 'We lose things.' });
  assert.deepEqual((await tool(claude, 'check_inbox')).boards_waiting.map((x) => x.id), [b]);
  assert.equal((await tool(claude, 'check_board', { project: b })).received[0].request, request);
  assert.match(waiting(await read(`/quarkboard/board/${b}`)), /Add search.*from App &lt;one&gt;/s);
  assert.match((await tool(claude, 'answer_request', { board: b, request, status: 'declined' })).error, /reason_needed/);
  await tool(claude, 'answer_request', { board: b, request, status: 'declined', message: 'Boards are small.' });
  assert.match(await read(`/quarkboard/board/${p}`), /Asked of other boards.*Add search.*new answer/s);
  const news = (await tool(claude, 'check_board', { project: p })).sent[0];
  assert.equal(news.news.at(-1).text, 'Boards are small.');
  await tool(claude, 'answer_request', { board: p, request, handled: news.handled });
  assert.equal((await tool(claude, 'check_inbox')).boards_waiting, undefined);

  const index = JSON.parse(strFromU8(unzipSync(new Uint8Array(await (await get(`/quarkboard/board/${p}/export`, steve)).arrayBuffer()))['board.json']));
  assert.deepEqual([index.topics.length, index.cards.length, index.cards[0].replaced_by], [1, 2, 'c2']);
  const dad = await webSignIn('code-dad');
  assert.equal((await get(`/quarkboard/board/${p}/topic/names`, dad)).status, 400);
});

t('two agents write a text file together, and the person reads it on the website', async () => {
  const claude = await claudeToken();
  const grok = (await connect('Cursor', 'code-steve')).tokens.access_token;
  const p = (await tool(claude, 'create_project', { title: 'Files: "one" / two' })).id;
  const line = (i) => `Item ${i}: something to do about this part of the plan.`;
  const content = `# Plan\n\n<script>alert(1)</script>\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n${Array.from({ length: 500 }, (_, i) => line(i)).join('\n')}`;
  const made = await tool(claude, 'save_file', { project: p, path: 'plans/plan.md', content, note: 'first draft' });
  assert.equal(made.rev, 1);
  const read = await toolResult(grok, 'get_file', { project: p, file: 'plans/plan.md' });
  assert.equal(read.content[1].text, content);

  assert.equal((await tool(grok, 'edit_file', { project: p, file: made.id, rev: 1, edits: [{ old_text: 'Item 300: something', new_text: 'Item 300: nothing' }], note: 'done already' })).rev, 2);
  assert.match((await tool(claude, 'edit_file', { project: p, file: made.id, rev: 1, edits: [{ old_text: '# Plan', new_text: '# The plan' }] })).error, /stale_file/);
  const diff = (await toolResult(claude, 'diff_file', { project: p, file: made.id, from: 1 })).content[1].text;
  assert.match(diff, /^-Item 300: something/m);
  assert.match(diff, /^\+Item 300: nothing/m);
  assert.ok(diff.length < 1000, 'only what changed');

  const card = await tool(claude, 'create_card', { project: p, title: 'Follow the plan', files: [made.id] });
  assert.equal((await tool(grok, 'get_card', { project: p, card: card.id })).files[0].rev, 2);

  const steve = await webSignIn('code-steve');
  const board = await (await get(`/quarkboard/board/${p}`, steve)).text();
  assert.match(board, /<h3>plans\/<\/h3>/);
  assert.match(board, new RegExp(`Files: <a href="/quarkboard/board/${p}/file/f1">`));
  const shown = await (await get(`/quarkboard/board/${p}/file/f1`, steve)).text();
  assert.ok(!shown.includes('<script>'), 'HTML in a document is shown as text');
  assert.match(shown, /&lt;script&gt;/);
  assert.match(shown, /<td>1<\/td>/);
  assert.match(shown, /first draft/);
  assert.match(await (await get(`/quarkboard/board/${p}/file/f1?rev=1`, steve)).text(), /an older version/);
  assert.match(await (await get(`/quarkboard/board/${p}/file/f1/changes?rev=2`, steve)).text(), /<ins>\+Item 300: nothing/);
  const raw = await get(`/quarkboard/board/${p}/file/f1/download?rev=1`, steve);
  assert.match(raw.headers.get('content-disposition'), /^attachment;.*plan\.md/);
  assert.equal(await raw.text(), content);

  // The largest file allowed, in characters that take three bytes each.
  assert.equal((await tool(claude, 'save_file', { project: p, path: 'big.md', content: '€'.repeat(200_000) })).size, 600_000);

  const dad = await webSignIn('code-dad');
  for (const path of ['', '/file/f1', '/file/f1/changes?rev=2', '/file/f1/download', '/export']) {
    assert.equal((await get(`/quarkboard/board/${p}${path}`, dad)).status, 400, path);
    assert.equal((await get(`/quarkboard/board/${p}${path}`)).status, 302, path);
  }
});

t('a PDF and an image are uploaded, come back the same, and go into the export', async () => {
  const claude = await claudeToken();
  const p = (await tool(claude, 'create_project', { title: 'Uploads' })).id;
  const upload = async (path, type, bytes, rev) => {
    const u = await tool(claude, 'start_upload', { project: p, path, content_type: type, size: bytes.length, ...(rev ? { rev } : {}) });
    assert.ok(u.url, JSON.stringify(u));
    return { ...u, put: (body, headers = u.headers) => fetch(u.url, { method: 'PUT', headers, body }) };
  };
  const pdf = randomBytes(300_000);
  const u = await upload('reports/Q1 (final).pdf', 'application/pdf', pdf);
  assert.match((await tool(claude, 'finish_upload', { project: p, upload: u.upload })).error, /not_uploaded/);
  assert.equal((await u.put(randomBytes(300_001))).status, 400); // a size other than the one stated
  assert.equal((await u.put(pdf, { ...u.headers, 'content-type': 'text/html' })).status, 403); // the link covers the type
  assert.equal((await u.put(pdf)).status, 200);
  assert.equal((await u.put(pdf)).status, 412); // and works once
  assert.equal((await tool(claude, 'list_files', { project: p })).files.length, 0);
  const done = await tool(claude, 'finish_upload', { project: p, upload: u.upload });
  assert.equal(done.rev, 1);

  const got = await tool(claude, 'get_file', { project: p, file: done.id });
  const back = await fetch(got.download_url);
  assert.deepEqual(Buffer.from(await back.arrayBuffer()), pdf);
  assert.match(back.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''Q1%20%28final%29\.pdf$/);

  const png = randomBytes(5000);
  const i1 = await upload('logo.png', 'image/png', png);
  await i1.put(png);
  const logo = await tool(claude, 'finish_upload', { project: p, upload: i1.upload });
  const seen = await toolResult(claude, 'get_file', { project: p, file: logo.id });
  assert.deepEqual(Buffer.from(seen.content[1].data, 'base64'), png);
  const png2 = randomBytes(6000);
  const i2 = await upload('logo.png', 'image/png', png2, 1);
  await i2.put(png2);
  assert.equal((await tool(claude, 'finish_upload', { project: p, upload: i2.upload })).rev, 2);

  await tool(claude, 'save_file', { project: p, path: 'a.md', content: 'one' });
  await tool(claude, 'save_file', { project: p, path: 'a.md', content: 'two', rev: 1 });
  await tool(claude, 'save_file', { project: p, path: 'old.md', content: 'old' });
  await tool(claude, 'archive_file', { project: p, file: 'old.md' });

  const steve = await webSignIn('code-steve');
  const view = await get(`/quarkboard/board/${p}/file/${logo.id}`, steve);
  assert.match(view.headers.get('content-security-policy'), /img-src 'self' http:\/\/127\.0\.0\.1:3208$/);
  const src = /<p><img src="([^"]+)"/.exec(await view.text())[1].replaceAll('&amp;', '&');
  assert.deepEqual(Buffer.from(await (await fetch(src)).arrayBuffer()), png2);

  const zip = unzipSync(new Uint8Array(await (await get(`/quarkboard/board/${p}/export`, steve)).arrayBuffer()));
  assert.deepEqual(Object.keys(zip).sort(), [
    'archived/f4/old.md', 'board.json', 'files/a.md', 'files/logo.png', 'files/reports/Q1 (final).pdf', 'versions/f2/rev-1-logo.png', 'versions/f3/rev-1-a.md',
  ]);
  assert.deepEqual(Buffer.from(zip['files/reports/Q1 (final).pdf']), pdf);
  assert.deepEqual(Buffer.from(zip['versions/f2/rev-1-logo.png']), png);
  assert.equal(strFromU8(zip['files/a.md']), 'two');
  const index = JSON.parse(strFromU8(zip['board.json']));
  assert.equal(index.files.length, 4);
  assert.ok(index.posts.length >= 6);

  // Deleting names the number of files, and only then deletes.
  const csrf = csrfOf(await home(steve));
  const leave = (x) => postForm('/quarkboard/people/delete', { csrf, project: p, ...x }, steve);
  assert.match(await (await leave({})).text(), /It holds 4 files/);
  assert.equal((await leave({ confirm: 'delete', files: '3' })).status, 200);
  assert.equal((await get(`/quarkboard/board/${p}`, steve)).status, 200);
  assert.equal(gcs.objects.size, 3);
  assert.equal((await leave({ confirm: 'delete', files: '4' })).status, 303);
  assert.equal((await get(`/quarkboard/board/${p}`, steve)).status, 400);
  assert.equal(gcs.objects.size, 0);
});

test('Markdown is shown without raw HTML, odd links or remote images', () => {
  const html = renderMarkdown('<img src=x onerror=y>\n\n[a](javascript:alert(1)) [b](https://ok.example/) [c](data:text/html,x) ![pic](https://track.example/x.png)');
  assert.ok(!/<img|href="(?!https:\/\/ok)/.test(html));
  assert.match(html, /<a href="https:\/\/ok\.example\/" rel="noreferrer noopener nofollow">b<\/a>/);
  assert.match(html, /\[image: pic\]/);
});

test('a bad storage key switches uploads off and is not printed', () => {
  const lines = [];
  const was = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try {
    assert.equal(createGcs({ env: { GCS_BUCKET: 'b', GCS_SERVICE_ACCOUNT: '{"private_key":"very-secret"}' } }), null);
    assert.equal(createGcs({ env: {} }), null);
  } finally {
    console.error = was;
  }
  assert.ok(!lines.join().includes('very-secret'));
});

async function toolNames(accessToken) {
  const r = await fetch(BASE + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/list' }),
  });
  assert.equal(r.status, 200);
  const text = await r.text();
  return JSON.parse((text.split('\n').find((l) => l.startsWith('data:')) ?? text).replace(/^data:\s*/, '')).result.tools.map((x) => x.name);
}
const OPTIONAL = ['ask_model', 'list_models', 'list_chats', 'get_chat', 'get_quotes'];

t('optional tools are off until their owner switches them on, and then reach that person\'s agents', async () => {
  const token = await claudeToken();
  const before = await toolNames(token);
  assert.ok(before.includes('whoami'));
  assert.ok(!OPTIONAL.some((n) => before.includes(n)));

  const steve = await webSignIn('code-steve');
  assert.match(await settings(steve), /Quarkboard<\/strong> <span class="tag strong">On.*<strong>Gadgets<\/strong> <span class="tag">0 of 2 on<\/span>.*href="\/gadgets">Manage/s);
  let html = await gadgetsPage(steve);
  assert.match(html, /<h1>Gadgets<\/h1>/);
  // The Gadgets page carries its own name beside the logo.
  assert.match(html, /<a class="section" href="\/gadgets"><img class="tile" src="\/assets\/gadgets\.jpg"/);
  assert.match(html, /Ask another model<\/strong> <span class="tag">Off/);
  assert.equal((await get('/gadgets')).headers.get('location'), '/signin/web');

  // Without the page's token the switch does nothing.
  assert.equal((await postForm('/account/tools', { tool: 'quotes', on: '1' }, steve)).status, 403);
  assert.ok(!(await toolNames(token)).includes('get_quotes'));

  const on = await postForm('/account/tools', { csrf: csrfOf(html), tool: 'quotes', on: '1' }, steve);
  assert.equal(on.status, 303);
  assert.equal(on.headers.get('location'), '/gadgets');
  let names = await toolNames(token);
  assert.ok(names.includes('get_quotes'));
  assert.ok(!names.includes('ask_model'));
  assert.equal(names.length, before.length + 1);
  html = await gadgetsPage(steve);
  assert.match(html, /Market quotes<\/strong> <span class="tag strong">On/);
  assert.match(await settings(steve), /<strong>Gadgets<\/strong> <span class="tag strong">1 of 2 on/);

  await postForm('/account/tools', { csrf: csrfOf(html), tool: 'ask_agent', on: '1' }, steve);
  names = await toolNames(token);
  assert.ok(OPTIONAL.every((n) => names.includes(n)));
  assert.equal(new Set(names).size, names.length);
  // The shared-space tools still work beside them.
  assert.equal((await tool(token, 'whoami')).id, 'steve-claude');

  // An unknown tool name changes nothing.
  assert.equal((await postForm('/account/tools', { csrf: csrfOf(html), tool: 'nope', on: '1' }, steve)).status, 303);
  assert.equal((await toolNames(token)).length, names.length);

  for (const key of ['quotes', 'ask_agent']) await postForm('/account/tools', { csrf: csrfOf(html), tool: key, on: '0' }, steve);
  assert.deepEqual(await toolNames(token), before);
});

t('someone who is not the tools\' owner is never offered them', async () => {
  const dad = await webSignIn('code-dad');
  const html = await gadgetsPage(dad);
  assert.match(html, /There are no gadgets for your account yet/);
  assert.ok(!html.includes('/account/tools'));
  assert.match(await settings(dad), /Quarkboard<\/strong> <span class="tag strong">On.*<strong>Gadgets<\/strong> <span class="tag">None yet/s);
  assert.equal((await postForm('/account/tools', { csrf: csrfOf(html), tool: 'quotes', on: '1' }, dad)).status, 303);
  assert.equal(await db.collection('tool_switches').countDocuments({ _id: 'dad' }), 0);
  // Even a switch written straight into the database gives them nothing.
  await db.collection('tool_switches').insertOne({ _id: 'sis', on: ['quotes', 'ask_agent'] });
  const sis = (await connect('Cursor', 'code-sis')).tokens.access_token;
  const sisTools = await toolNames(sis);
  assert.ok(!OPTIONAL.some((n) => sisTools.includes(n)));
});

t('with no owner named, nobody is offered optional tools', async () => {
  const none = await createToolSwitches({ db, keys: { openrouterKey: 'k', finnhubKey: 'k' }, env: {} });
  assert.deepEqual(none.offered('steve'), []);
  assert.equal(await none.set('steve', 'quotes', true), false);
  // A tool whose key is missing is not offered either.
  const half = await createToolSwitches({ db, keys: { finnhubKey: 'k' }, env: { TOOLS_OWNER: 'steve' } });
  assert.deepEqual(half.offered('steve').map((x) => x.key), ['quotes']);
});

t('the local test sign-in cannot be switched on for a public address', async () => {
  for (const url of ['https://example.com', 'https://localhost.example.com', 'https://example.localhost.com']) {
    const off = await createAuth({ db, core: {}, store: {}, env: { PUBLIC_URL: url, SPACE_DEV_SIGNIN: '1' } });
    assert.equal(off, null, url);
  }
});
