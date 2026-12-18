// Market quotes: Finnhub for US equities and ETFs, Bank of Canada and ECB
// daily reference rates for FX. The Finnhub key is passed in by the caller.

import { z } from "zod";
import { RateLimiter } from "./limiter.js";

// Finnhub free tier: 60 calls/min, 30/s burst. Stay comfortably under.
const finnhubLimiter = new RateLimiter({
  name: "Finnhub",
  capacity: 10,
  refillPerSec: 1,
  minGapMs: 50,
  maxWaitMs: 30_000,
});

// Bank of Canada / ECB: official public APIs, no published limit; be polite.
const fxLimiter = new RateLimiter({
  name: "FX",
  capacity: 5,
  refillPerSec: 2,
  minGapMs: 100,
  maxWaitMs: 30_000,
});

// ---------------------------------------------------------------- quote cache

const quoteCache = new Map(); // SYMBOL → { quote, fetchedAt }

function cachedQuote(symbol, maxAgeMs) {
  const c = quoteCache.get(symbol);
  return c && Date.now() - c.fetchedAt <= maxAgeMs ? c.quote : null;
}

function rememberQuote(symbol, quote) {
  quoteCache.set(symbol, { quote, fetchedAt: Date.now() });
  return quote;
}

// ---------------------------------------------------------------- Finnhub quotes
//
// US equities and ETFs, real-time on the free tier. /quote returns
// { c, pc, h, l, o, t } and all zeros for anything it doesn't know (or that the
// plan doesn't cover, e.g. TSX listings), so zeros are treated as an error.
// Finnhub doesn't report market state or currency; state is derived from
// US-market wall-clock hours and currency is USD (free tier is US-only).

const FH_BASE = "https://finnhub.io/api/v1";
const FH_TIMEOUT_MS = 10_000;
const FH_FRESH_MS = 30_000;

function usMarketState(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  if (["Sat", "Sun"].includes(get("weekday"))) return "CLOSED";
  const mins = (Number(get("hour")) % 24) * 60 + Number(get("minute"));
  if (mins >= 9 * 60 + 30 && mins < 16 * 60) return "REGULAR";
  if (mins >= 4 * 60 && mins < 9 * 60 + 30) return "PRE";
  if (mins >= 16 * 60 && mins < 20 * 60) return "POST";
  return "CLOSED";
}

async function fetchFinnhubQuote(symbol, finnhubKey) {
  const fresh = cachedQuote(symbol, FH_FRESH_MS);
  if (fresh) return fresh;

  await finnhubLimiter.acquire();
  const res = await fetch(`${FH_BASE}/quote?symbol=${encodeURIComponent(symbol)}`, {
    headers: { "X-Finnhub-Token": finnhubKey, Accept: "application/json" },
    signal: AbortSignal.timeout(FH_TIMEOUT_MS),
  });
  if (res.status === 429) throw new Error("Finnhub rate limit hit (60/min); retry shortly");
  if (res.status === 403) {
    throw new Error("Not available on the Finnhub free tier (non-US listings such as TSX need a paid plan)");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Finnhub ${res.status}: ${body?.error ?? res.statusText}`);
  if (typeof body.c !== "number" || (body.c === 0 && !body.t)) {
    throw new Error("Unknown symbol, or not covered by the Finnhub free tier (US equities/ETFs only)");
  }
  return rememberQuote(symbol, {
    symbol,
    name: null,
    price: body.c,
    prevClose: body.pc ?? null,
    marketState: usMarketState(),
    asOfISO: body.t ? new Date(body.t * 1000).toISOString() : null,
    dayHigh: body.h ?? null,
    dayLow: body.l ?? null,
    currency: "USD",
    source: "finnhub",
  });
}

// ---------------------------------------------------------------- FX quotes
//
// FX pairs go to official, keyless daily-reference sources: Bank of Canada
// Valet for anything involving CAD (27 currencies, daily average), ECB via
// Frankfurter for the rest (29 currencies). Both publish one rate per business
// day, so marketState is "REFERENCE" and asOfISO is a date.

const FX_FRESH_MS = 60 * 60_000; // daily rates: an hour of cache is plenty
const FX_TIMEOUT_MS = 10_000;
const BOC_BASE = "https://www.bankofcanada.ca/valet/observations";
const ECB_BASE = "https://api.frankfurter.dev/v1";

// "USDCAD=X" (Yahoo-style) or "USD/CAD" → { base, quote }; anything else → null.
function parseFxPair(symbol) {
  const m = /^([A-Z]{3})\/?([A-Z]{3})=?X?$/.exec(symbol);
  if (!m) return null;
  // Guard against 6-letter equity tickers matching: require the =X or slash.
  if (!/=X$|\//.test(symbol)) return null;
  return { base: m[1], quote: m[2] };
}

async function fxJson(url) {
  await fxLimiter.acquire();
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(FX_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} ${res.status}`);
  return res.json();
}

function fxQuote(symbol, { base, quote }, price, prevClose, date, source) {
  const round = (v) => (v == null ? null : Number(v.toPrecision(6)));
  return {
    symbol,
    name: `${base}/${quote}`,
    price: round(price),
    prevClose: round(prevClose),
    marketState: "REFERENCE",
    asOfISO: date,
    dayHigh: null,
    dayLow: null,
    currency: quote,
    source,
  };
}

// BoC series are all FX<CCY>CAD (1 unit of CCY in CAD); invert for CAD<CCY>.
async function fetchBocFx(symbol, pair) {
  const foreign = pair.base === "CAD" ? pair.quote : pair.base;
  const data = await fxJson(`${BOC_BASE}/FX${foreign}CAD/json?recent=2`);
  const obs = (data.observations ?? []).map((o) => ({
    date: o.d,
    v: Number(o[`FX${foreign}CAD`]?.v),
  }));
  if (!obs.length || !Number.isFinite(obs[0].v)) throw new Error("No BoC observation");
  const conv = (v) => (pair.base === "CAD" ? 1 / v : v);
  return fxQuote(symbol, pair, conv(obs[0].v), obs[1] ? conv(obs[1].v) : null, obs[0].date, "bank-of-canada");
}

async function fetchEcbFx(symbol, pair) {
  const from = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
  const data = await fxJson(`${ECB_BASE}/${from}..?base=${pair.base}&symbols=${pair.quote}`);
  const dates = Object.keys(data.rates ?? {}).sort();
  if (!dates.length) throw new Error("No ECB observation");
  const at = (i) => data.rates[dates[i]]?.[pair.quote];
  const last = dates.length - 1;
  return fxQuote(symbol, pair, at(last), last > 0 ? at(last - 1) : null, dates[last], "ecb");
}

async function fetchFxQuote(symbol, pair) {
  const fresh = cachedQuote(symbol, FX_FRESH_MS);
  if (fresh) return fresh;
  try {
    const q = pair.base === "CAD" || pair.quote === "CAD"
      ? await fetchBocFx(symbol, pair)
      : await fetchEcbFx(symbol, pair);
    return rememberQuote(symbol, q);
  } catch (err) {
    throw new Error(`FX pair not available from Bank of Canada or ECB (${err.message})`);
  }
}

// ---------------------------------------------------------------- dispatcher

function normalizeSymbol(raw) {
  const s = raw.trim().toUpperCase();
  const m = /^([A-Z]{3})\/([A-Z]{3})$/.exec(s);
  return m ? `${m[1]}${m[2]}=X` : s;
}

function getQuote(symbol, finnhubKey) {
  const pair = parseFxPair(symbol);
  return pair ? fetchFxQuote(symbol, pair) : fetchFinnhubQuote(symbol, finnhubKey);
}

// ---------------------------------------------------------------- tool

export function registerQuoteTools(server, { finnhubKey }) {
  server.registerTool(
    "get_quotes",
    {
      title: "Get market quotes",
      description:
        "Fetch quotes for one or more tickers. US equities and ETFs ('AAPL', " +
        "'VOO') come from Finnhub, real-time. FX pairs ('USDCAD=X' or 'USD/CAD') " +
        "come from official daily reference rates (Bank of Canada for CAD pairs, " +
        "ECB otherwise; marketState 'REFERENCE', asOfISO is the date). Returns a " +
        "JSON array with, per symbol: price, prevClose, marketState (PRE/REGULAR/" +
        "POST/CLOSED/REFERENCE), asOfISO, dayHigh, dayLow, currency, source. " +
        "Outside REGULAR hours the equity price is the last trade. Non-US " +
        "listings (e.g. TSX 'SHOP.TO'), indices and crypto are not covered; " +
        "unknown or uncovered symbols come back as { symbol, error } without " +
        "failing the batch. Quotes are cached ~30s.",
      inputSchema: {
        symbols: z
          .array(z.string().trim().min(1).max(20))
          .min(1)
          .max(25)
          .describe("Ticker symbols, e.g. ['AAPL', 'VOO', 'USD/CAD']"),
      },
    },
    async ({ symbols }) => {
      const unique = [...new Set(symbols.map(normalizeSymbol))];
      const settled = await Promise.allSettled(unique.map((s) => getQuote(s, finnhubKey)));
      const quotes = settled.map((r, i) =>
        r.status === "fulfilled"
          ? r.value
          : { symbol: unique[i], error: r.reason?.message ?? String(r.reason) }
      );
      return {
        content: [{ type: "text", text: JSON.stringify(quotes, null, 2) }],
      };
    }
  );
}
