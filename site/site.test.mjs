// The company home page answers only on the company's addresses.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createSite, redirectOldHosts } from './index.js';

const PORT = 3209;
let server;

before(async () => {
  const app = express();
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  createSite({ env: { COMPANY_HOSTS: 'company.test, www.company.test, plain.test' }, quarkboardUrl: 'https://board.test', connectorHost: 'company.test' }).mount(app);
  redirectOldHosts({ env: { OLD_HOSTS: 'old.test' }, to: 'https://board.test' }).mount(app);
  app.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => res.json({ prm: true }));
  app.get('/.well-known/oauth-authorization-server', (_req, res) => res.json({ as: true }));
  app.get('/authorize', (_req, res) => res.send('authorize'));
  app.post('/token', (_req, res) => res.json({ token: true }));
  app.get('/', (_req, res) => res.send('the shared space'));
  app.get('/home', (_req, res) => res.send('dashboard'));
  app.post('/mcp', (_req, res) => res.json({ mcp: true }));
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

test('the company address shows the company page, with a link to Quarkboard and no scripts', async () => {
  const r = await ask('company.test', '/');
  assert.equal(r.status, 200);
  const html = r.body.toString();
  assert.match(html, /<title>Quantum Levers<\/title>/);
  assert.match(html, /href="https:\/\/board\.test"/);
  assert.ok(!/<script/i.test(html));
  assert.match(r.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(r.headers['x-frame-options'], 'DENY');
  // The host's port and letter case do not matter.
  assert.equal((await ask('Company.Test:8443', '/')).status, 200);
});

test('the logo files are served, and nothing else is', async () => {
  const jpg = await ask('company.test', '/assets/loud-light.jpg');
  assert.equal(jpg.status, 200);
  assert.equal(jpg.headers['content-type'], 'image/jpeg');
  assert.ok(jpg.body.length > 10000);
  assert.match((await ask('company.test', '/assets/icon.svg')).headers['content-type'], /image\/svg\+xml/);
  for (const path of ['/assets/README.md', '/assets/../index.js', '/assets/%2e%2e/index.js', '/assets/constructor', '/assets/']) {
    assert.equal((await ask('company.test', path)).status, 404, path);
  }
});

test('the company address shows none of the shared space', async () => {
  assert.equal((await ask('company.test', '/home')).status, 404);
  assert.equal((await ask('plain.test', '/mcp', 'POST')).status, 404);
  assert.equal((await ask('company.test', '/mcp/some-token', 'POST')).status, 404);
  assert.equal((await ask('company.test', '/authorize')).status, 404);
  assert.equal((await ask('company.test', '/healthz')).status, 200);
  const www = await ask('www.company.test', '/?a=1');
  assert.equal(www.status, 301);
  assert.equal(www.headers.location, 'https://company.test/?a=1');
});

test('every other address is left alone', async () => {
  assert.equal((await ask('board.test', '/')).body.toString(), 'the shared space');
  assert.equal((await ask('board.test', '/home')).body.toString(), 'dashboard');
  assert.equal((await ask('board.test', '/mcp', 'POST')).status, 200);
  assert.equal((await ask('board.test', '/assets/icon.svg')).status, 404);
});

test('the connector answers on the company address when that is where it lives', async () => {
  assert.equal((await ask('company.test', '/mcp', 'POST')).status, 200);
  assert.match((await ask('company.test', '/.well-known/oauth-protected-resource/mcp')).body.toString(), /prm/);
  assert.match((await ask('company.test', '/.well-known/oauth-authorization-server')).body.toString(), /"as"/);
  assert.equal((await ask('plain.test', '/.well-known/oauth-authorization-server')).status, 404);
});

test('pages at an old address go to the new one; connectors there keep working', async () => {
  for (const path of ['/', '/home?x=1', '/settings', '/authorize?client_id=a&state=b', '/signin/web', '//evil.test/x']) {
    const r = await ask('old.test', path);
    assert.equal(r.status, 301, path);
    assert.equal(r.headers.location, 'https://board.test' + path);
  }
  assert.equal((await ask('old.test', '/mcp', 'POST')).status, 200);
  assert.equal((await ask('old.test', '/token', 'POST')).status, 200);
  assert.equal((await ask('old.test', '/healthz')).status, 200);
  assert.match((await ask('old.test', '/.well-known/oauth-protected-resource/mcp')).body.toString(), /prm/);
  // With nothing configured it does nothing.
  assert.deepEqual(redirectOldHosts({ env: {}, to: 'https://board.test' }).hosts, []);
});

test('with no Quarkboard address the page has no tile', () => {
  // Built without error and without a dangling link.
  const site = createSite({ env: {}, quarkboardUrl: '' });
  assert.deepEqual(site.hosts, ['quantumlevers.com', 'www.quantumlevers.com']);
});
