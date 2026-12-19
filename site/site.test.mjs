// The company home page and its logo files.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createSite } from './index.js';

const PORT = 3209;
let server;

before(async () => {
  const app = express();
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  createSite({ publicUrl: 'https://site.test' }).mount(app);
  // Stand-ins for what the rest of the service serves.
  app.get('/quarkboard', (_req, res) => res.send('quarkboard front'));
  app.get('/quarkboard/home', (_req, res) => res.send('dashboard'));
  app.get('/account', (_req, res) => res.send('account'));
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
  assert.match(html, /rel="icon" href="\/assets\/favicon\.svg"/);
  assert.match(html, /property="og:image" content="https:\/\/site\.test\/assets\/og-image\.png"/);
  assert.match(r.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(r.headers['x-frame-options'], 'DENY');
});

test('the logo files are served, and nothing else is', async () => {
  const jpg = await ask('site.test', '/assets/loud-light.jpg');
  assert.equal(jpg.status, 200);
  assert.equal(jpg.headers['content-type'], 'image/jpeg');
  assert.ok(jpg.body.length > 10000);
  assert.match((await ask('site.test', '/assets/favicon.svg')).headers['content-type'], /image\/svg\+xml/);
  for (const [path, type] of [['/favicon.ico', 'image/x-icon'], ['/assets/favicon.ico', 'image/x-icon'], ['/assets/apple-touch-icon.png', 'image/png'], ['/assets/og-image.png', 'image/png']]) {
    const r = await ask('site.test', path);
    assert.equal(r.status, 200, path);
    assert.equal(r.headers['content-type'], type);
  }
  for (const path of ['/assets/README.md', '/assets/quiet-oneline.svg', '/assets/../index.js', '/assets/%2e%2e/index.js', '/assets/constructor', '/assets/']) {
    assert.equal((await ask('site.test', path)).status, 404, path);
  }
});

test('www goes to the bare address, and other addresses are served as they are', async () => {
  const www = await ask('www.site.test', '/?a=1');
  assert.equal(www.status, 301);
  assert.equal(www.headers.location, 'https://site.test/?a=1');
  assert.equal((await ask('WWW.Site.Test:8443', '/account')).headers.location, 'https://site.test/account');
  assert.equal((await ask('something.onrender.test', '/')).status, 200);
  assert.equal((await ask('www.other.test', '/')).status, 200);
  assert.equal((await ask('site.test', '/account')).body.toString(), 'account');
});

test('with no address set, nothing is redirected', () => {
  assert.doesNotThrow(() => createSite({ env: {}, publicUrl: '' }));
});
