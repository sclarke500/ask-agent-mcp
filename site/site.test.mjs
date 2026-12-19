// The company home page, its logo files, and the redirects from older addresses.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createSite, movedPath } from './index.js';

const PORT = 3209;
let server;

before(async () => {
  const app = express();
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  createSite({ env: { OLD_HOSTS: 'old.test' }, publicUrl: 'https://site.test' }).mount(app);
  // Stand-ins for what the rest of the service serves.
  app.get('/quarkboard', (_req, res) => res.send('quarkboard front'));
  app.get('/quarkboard/home', (_req, res) => res.send('dashboard'));
  app.get('/account', (_req, res) => res.send('account'));
  app.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => res.json({ prm: true }));
  app.post('/mcp', (_req, res) => res.json({ mcp: true }));
  app.post('/token', (_req, res) => res.json({ token: true }));
  app.post('/home/leave', (_req, res) => res.send('old form'));
  await new Promise((r) => (server = app.listen(PORT, r)));
});
after(() => new Promise((r) => server.close(r)));

// fetch will not send a Host header of our choosing, so use http directly.
const ask = (host, path, method = 'GET') =>
  new Promise((resolve, reject) => {
    const req = http.request({ port: PORT, host: '127.0.0.1', path, method, headers: { host } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });

test('the front page is the company page, with links to Quarkboard and the account, and no scripts', async () => {
  const r = await ask('site.test', '/');
  assert.equal(r.status, 200);
  const html = r.body.toString();
  assert.match(html, /<title>Quantum Levers<\/title>/);
  assert.match(html, /class="tile" href="\/quarkboard"/);
  assert.match(html, /href="\/account"/);
  assert.ok(!/<script/i.test(html));
  assert.match(r.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(r.headers['x-frame-options'], 'DENY');
});

test('the logo files are served, and nothing else is', async () => {
  const jpg = await ask('site.test', '/assets/loud-light.jpg');
  assert.equal(jpg.status, 200);
  assert.equal(jpg.headers['content-type'], 'image/jpeg');
  assert.ok(jpg.body.length > 10000);
  assert.match((await ask('site.test', '/assets/icon.svg')).headers['content-type'], /image\/svg\+xml/);
  for (const path of ['/assets/README.md', '/assets/quiet-oneline.svg', '/assets/../index.js', '/assets/%2e%2e/index.js', '/assets/constructor', '/assets/']) {
    assert.equal((await ask('site.test', path)).status, 404, path);
  }
});

test('pages that moved under /quarkboard are found at their old paths', async () => {
  assert.equal(movedPath('/home'), '/quarkboard/home');
  assert.equal(movedPath('/board/p1/file/f2'), '/quarkboard/board/p1/file/f2');
  assert.equal(movedPath('/settings'), '/account');
  for (const path of ['/', '/homes', '/boardroom', '/privacy', '/quarkboard/home', '/account', '/signin/web']) assert.equal(movedPath(path), null, path);

  const r = await ask('site.test', '/board/p1?rev=2');
  assert.equal(r.status, 301);
  assert.equal(r.headers.location, '/quarkboard/board/p1?rev=2');
  assert.equal((await ask('site.test', '/settings')).headers.location, '/account');
  // Only page views are moved; a form sent to an old path is not replayed elsewhere.
  assert.equal((await ask('site.test', '/home/leave', 'POST')).body.toString(), 'old form');
  assert.equal((await ask('site.test', '/quarkboard/home')).body.toString(), 'dashboard');
});

test('pages at an old address go to the new one; connectors there keep working', async () => {
  const want = {
    '/': 'https://site.test/quarkboard',
    '/?a=1': 'https://site.test/quarkboard?a=1',
    '/home': 'https://site.test/quarkboard/home',
    '/board/p1/file/f1?rev=3': 'https://site.test/quarkboard/board/p1/file/f1?rev=3',
    '/settings': 'https://site.test/account',
    '/privacy': 'https://site.test/privacy',
    '/authorize?client_id=a&state=b': 'https://site.test/authorize?client_id=a&state=b',
    '/signin/web': 'https://site.test/signin/web',
    '//evil.test/x': 'https://site.test//evil.test/x',
  };
  for (const [path, to] of Object.entries(want)) {
    const r = await ask('old.test', path);
    assert.equal(r.status, 301, path);
    assert.equal(r.headers.location, to);
  }
  assert.equal((await ask('old.test', '/mcp', 'POST')).status, 200);
  assert.equal((await ask('old.test', '/token', 'POST')).status, 200);
  assert.equal((await ask('old.test', '/healthz')).status, 200);
  assert.match((await ask('old.test', '/.well-known/oauth-protected-resource/mcp')).body.toString(), /prm/);
});

test('www goes to the bare address, and other addresses are served as they are', async () => {
  const www = await ask('www.site.test', '/?a=1');
  assert.equal(www.status, 301);
  assert.equal(www.headers.location, 'https://site.test/?a=1');
  assert.equal((await ask('WWW.Site.Test:8443', '/account')).headers.location, 'https://site.test/account');
  assert.equal((await ask('something.onrender.test', '/')).status, 200);
  assert.equal((await ask('www.old.test', '/')).status, 200);
});

test('with no address or old hosts set, nothing is redirected by host', () => {
  assert.deepEqual(createSite({ env: {}, publicUrl: '' }).oldHosts, []);
});
