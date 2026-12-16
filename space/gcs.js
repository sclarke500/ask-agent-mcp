// Where uploaded files (PDFs, images, Office files) are kept: a private Google
// Cloud Storage bucket. Text files never come here; they live in the database.
//
// Agents and browsers send and fetch the bytes directly with signed links that
// work for a few minutes, for one object and one method. The bucket itself is
// never public. Links are signed here (Google's "V4" signing), no package needed.
//
// Off unless both variables are set:
//   GCS_BUCKET           the bucket's name
//   GCS_SERVICE_ACCOUNT  the service account's JSON key (as is, or base64)

import { createHash, createPrivateKey, createSign } from "node:crypto";

const HOST = "https://storage.googleapis.com";
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

function readKey(raw) {
  const text = raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
  const { client_email: email, private_key: pem } = JSON.parse(text);
  if (!email || !pem) throw new Error("missing fields");
  return { email, key: createPrivateKey(pem) };
}

// A link for one method on one object. Every header passed is signed, so the
// request must carry exactly those.
export function signLink({ email, key, origin = HOST, bucket, object, method, seconds, headers = {}, query = {}, now = Date.now() }) {
  const stamp = new Date(now).toISOString().replace(/[-:]|\.\d+/g, "");
  const scope = `${stamp.slice(0, 8)}/auto/storage/goog4_request`;
  const all = Object.fromEntries(Object.entries({ ...headers, host: new URL(origin).host }).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const names = Object.keys(all).sort();
  const params = {
    ...query,
    "X-Goog-Algorithm": "GOOG4-RSA-SHA256",
    "X-Goog-Credential": `${email}/${scope}`,
    "X-Goog-Date": stamp,
    "X-Goog-Expires": String(seconds),
    "X-Goog-SignedHeaders": names.join(";"),
  };
  const q = Object.entries(params).map(([k, v]) => [enc(k), enc(v)]).sort(([a], [b]) => (a < b ? -1 : 1)).map((kv) => kv.join("=")).join("&");
  const path = `/${bucket}/${object.split("/").map(enc).join("/")}`;
  const canonical = [method, path, q, ...names.map((n) => `${n}:${all[n]}`), "", names.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["GOOG4-RSA-SHA256", stamp, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  return `${origin}${path}?${q}&X-Goog-Signature=${createSign("RSA-SHA256").update(toSign).sign(key, "hex")}`;
}

export function createGcs({ env = process.env, fetch: fetchFn = globalThis.fetch } = {}) {
  if (!env.GCS_BUCKET || !env.GCS_SERVICE_ACCOUNT) {
    console.log("file uploads: off (GCS_BUCKET and GCS_SERVICE_ACCOUNT not both set)");
    return null;
  }
  let account;
  try {
    account = readKey(env.GCS_SERVICE_ACCOUNT);
  } catch {
    // Say nothing about the contents: it is a secret.
    console.error("file uploads: off (GCS_SERVICE_ACCOUNT is not a service account's JSON key)");
    return null;
  }
  // A stand-in store for tests. Only ever a local address.
  const origin = env.GCS_TEST_ORIGIN && ["127.0.0.1", "localhost"].includes(new URL(env.GCS_TEST_ORIGIN).hostname) ? env.GCS_TEST_ORIGIN : HOST;
  const bucket = env.GCS_BUCKET.trim();
  const sign = (o) => signLink({ ...account, origin, bucket, ...o });

  async function call(method, object, headers = {}) {
    return fetchFn(sign({ object, method, seconds: 60, headers }), { method, headers, signal: AbortSignal.timeout(60_000) });
  }

  const gcs = {
    origin,
    async uploadLink({ object, contentType, size, seconds }) {
      const headers = {
        "content-type": contentType,
        "x-goog-content-length-range": `${size},${size}`, // Google refuses any other size
        "x-goog-if-generation-match": "0", // and refuses to overwrite
      };
      return { url: sign({ object, method: "PUT", seconds, headers }), headers };
    },
    // attachment: the browser saves it rather than opening it, whatever is inside.
    async downloadLink({ object, filename, contentType, seconds = 900 }) {
      return sign({
        object,
        method: "GET",
        seconds,
        query: {
          "response-content-disposition": `attachment; filename*=UTF-8''${enc(filename)}`,
          ...(contentType ? { "response-content-type": contentType } : {}),
        },
      });
    },
    async stat(object) {
      const r = await call("HEAD", object);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`file store: HEAD answered ${r.status}`);
      const md5 = /md5=([^,\s]+)/.exec(r.headers.get("x-goog-hash") ?? "")?.[1];
      return { size: Number(r.headers.get("x-goog-stored-content-length") ?? r.headers.get("content-length")), md5 };
    },
    // The response, so the caller can stream it.
    async read(object) {
      const r = await call("GET", object);
      if (!r.ok) throw new Error(`file store: GET answered ${r.status}`);
      return r;
    },
    async remove(object) {
      const r = await call("DELETE", object);
      if (!r.ok && r.status !== 404) throw new Error(`file store: DELETE answered ${r.status}`);
    },
    // Says in the log whether the bucket and key work, without holding up the start.
    async check() {
      try {
        const r = await call("HEAD", "files/connection-check");
        if (r.ok || r.status === 404) console.log(`file uploads: on (bucket ${bucket})`);
        else console.error(`file uploads: NOT WORKING, the bucket ${bucket} answered ${r.status}. Check its name and the service account's role on it.`);
      } catch (err) {
        console.error(`file uploads: could not reach the store (${err?.name ?? "error"})`);
      }
    },
  };
  return gcs;
}
