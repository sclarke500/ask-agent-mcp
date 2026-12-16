// A stand-in for Google Cloud Storage. It checks each signed link itself, from
// the request it received, with the public half of the key.

import http from 'node:http';
import { createHash, createVerify, generateKeyPairSync } from 'node:crypto';

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export async function startFakeGcs(port) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const objects = new Map();
  const origin = `http://127.0.0.1:${port}`;

  function linkIsGood(req, url) {
    const q = url.searchParams;
    const signature = q.get('X-Goog-Signature');
    if (!signature) return false;
    const names = q.get('X-Goog-SignedHeaders').split(';');
    const query = [...q].filter(([k]) => k !== 'X-Goog-Signature').map(([k, v]) => [enc(k), enc(v)]).sort(([a], [b]) => (a < b ? -1 : 1)).map((kv) => kv.join('=')).join('&');
    const canonical = [req.method, url.pathname, query, ...names.map((n) => `${n}:${req.headers[n] ?? ''}`), '', names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
    const scope = q.get('X-Goog-Credential').split('/').slice(1).join('/');
    const text = ['GOOG4-RSA-SHA256', q.get('X-Goog-Date'), scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
    return createVerify('RSA-SHA256').update(text).verify(publicKey, signature, 'hex');
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const parts = [];
    for await (const c of req) parts.push(c);
    const end = (status, headers = {}, body = '') => res.writeHead(status, headers).end(body);
    if (!linkIsGood(req, url)) return end(403);
    const name = url.pathname.replace('/test-bucket/', '');
    if (req.method === 'PUT') {
      const body = Buffer.concat(parts);
      const [min, max] = (req.headers['x-goog-content-length-range'] ?? '0,1e12').split(',').map(Number);
      if (body.length < min || body.length > max) return end(400);
      if (req.headers['x-goog-if-generation-match'] === '0' && objects.has(name)) return end(412);
      objects.set(name, { body, type: req.headers['content-type'] });
      return end(200);
    }
    const o = objects.get(name);
    if (!o) return end(404);
    if (req.method === 'DELETE') return objects.delete(name), end(204);
    const md5 = createHash('md5').update(o.body).digest('base64');
    end(200, {
      'content-type': url.searchParams.get('response-content-type') ?? o.type, 'content-length': o.body.length,
      'x-goog-stored-content-length': o.body.length, 'x-goog-hash': `crc32c=AAAAAA==,md5=${md5}`,
      ...(url.searchParams.has('response-content-disposition') ? { 'content-disposition': url.searchParams.get('response-content-disposition') } : {}),
    }, req.method === 'HEAD' ? '' : o.body);
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    objects,
    env: {
      GCS_BUCKET: 'test-bucket',
      GCS_SERVICE_ACCOUNT: JSON.stringify({ client_email: 'hub@test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }),
      GCS_TEST_ORIGIN: origin,
    },
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))),
  };
}
