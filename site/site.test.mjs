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
  // A stand-in for the website's sessions: one cookie counts as signed in, one breaks the lookup.
  const userOf = async (req) => {
    if (req.headers.cookie === 's=broken') throw new Error('database away');
    return req.headers.cookie === 's=ok' ? { me: { name: 'Ada <b>' }, csrf: 'tok123' } : null;
  };
  createSite({ publicUrl: 'https://site.test', userOf }).mount(app);
  // Stand-ins for what the rest of the service serves.
  app.get('/quarkboard', (_req, res) => res.send('quarkboard front'));
  app.get('/account', (_req, res) => res.send('account'));
  await new Promise((r) => (server = app.listen(PORT, r)));
});
after(() => new Promise((r) => server.close(r)));

// fetch will not send a Host header of our choosing, so use http directly.
const ask = (host, path, method = 'GET', cookie = '') =>
  new Promise((resolve, reject) => {
    const req = http.request({ port: PORT, host: '127.0.0.1', path, method, headers: { host, ...(cookie ? { cookie } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });

test('signed in, the front page shows the name, the account and sign out', async () => {
  const r = await ask('site.test', '/', 'GET', 's=ok');
  const html = r.body.toString();
  // The name opens a small menu holding the account and sign out.
  assert.match(html, /<details class="user"><summary[^>]*><span class="who"[^>]*>A&lt;<\/span><span class="name">Ada &lt;b&gt;<\/span><\/summary>\s*<div class="menu"><a href="\/account">Account<\/a><a href="\/agents">Agents<\/a><a href="\/gadgets">Gadgets<\/a>\s*<form method="post" action="\/signout"><input type="hidden" name="csrf" value="tok123"><button>Sign out<\/button>/);
  assert.ok(!/<nav[^>]*>[\s\S]*href="\/quarkboard"[\s\S]*<\/nav>/.test(html), 'no Quarkboard link in the bar');
  // The logo is the colour mark with the name on two rows.
  assert.match(html, /<a class="logo" href="\/"><picture><source srcset="\/assets\/mark-dark\.svg"[^>]*><img src="\/assets\/favicon\.svg"[^>]*><\/picture><svg role="img" aria-label="Quantum Levers"/);
  assert.ok(!html.includes('class="section"'), 'no section name on the company page');
  assert.ok(!html.includes('/signin/web'));
  // Signed in it is the logo beside the ways in, with no explainer.
  assert.match(html, /<a class="chan" href="\/quarkboard">/);
  assert.match(html, /<a class="chan" href="\/gadgets">/);
  assert.match(html, /<a class="chan" href="\/agents"><img class="pic" src="\/assets\/agents\.svg"/);
  assert.ok(!html.includes('class="about'));
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.match(r.headers['content-security-policy'], /form-action 'self'/);
  // A failed lookup shows the signed-out page.
  const broken = await ask('site.test', '/', 'GET', 's=broken');
  assert.equal(broken.status, 200);
  assert.match(broken.body.toString(), /class="signin" popovertarget/);
});

test('the front page is the company page, with sign in and a link to Quarkboard, and no scripts', async () => {
  const r = await ask('site.test', '/');
  assert.equal(r.status, 200);
  const html = r.body.toString();
  assert.match(html, /<title>Quantum Levers<\/title>/);
  // Signed out it is the welcome page: what Quarkboard and Gadgets are, and no way in but signing in.
  assert.match(html, /<section class="about" id="quarkboard">[\s\S]*<h2>Quarkboard<\/h2>/);
  assert.match(html, /<section class="about alt" id="gadgets">[\s\S]*<h2>Gadgets<\/h2>/);
  // Sign in opens a box over the page, holding the Google button. No script is involved.
  assert.match(html, /<button class="cta" popovertarget="signin-box">Sign in<\/button>/);
  assert.match(html, /<button class="signin" popovertarget="signin-box">Sign in<\/button>/);
  assert.match(html, /<div class="signin-box" id="signin-box" popover>[\s\S]*<a class="gbtn" href="\/signin\/web\?with=google"><svg[\s\S]*?<\/svg><span>Sign in with Google<\/span><\/a><\/div>/);
  assert.ok(!html.includes('class="chan"'));
  assert.ok(!html.includes('href="/account"'), 'no account link until signed in');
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
  for (const [path, type] of [['/favicon.ico', 'image/x-icon'], ['/assets/favicon.ico', 'image/x-icon'], ['/assets/apple-touch-icon.png', 'image/png'], ['/assets/og-image.png', 'image/png'], ['/assets/mark-dark.svg', 'image/svg+xml'], ['/assets/gadgets.jpg', 'image/jpeg'], ['/assets/agents.svg', 'image/svg+xml']]) {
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
