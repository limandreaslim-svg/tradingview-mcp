/**
 * News headlines access.
 *
 * TradingView's news feed is served from news-headlines.tradingview.com/v2/headlines —
 * reachable from the chart page context the same way quote_get / the economic calendar
 * fetch their data. Returns STRUCTURED headlines (title, source, time, url, related
 * symbols), never scraped article prose.
 *
 * The endpoint scopes to ONE symbol or ONE category per request (comma-separated symbols
 * return nothing; repeated symbol= params silently honor only one). But "things that move
 * gold" (dollar, real yields, geopolitics) live under OTHER symbols' feeds — verified
 * 100% disjoint from the gold feed. So multi-scope coverage is done client-side here:
 * fan out one request per scope, then merge + dedupe (by url) + sort by recency.
 */
import { evaluateAsync as _evaluateAsync, safeString } from '../connection.js';

// Named bundles: an instrument plus the feeds that actually drive it. Every symbol here
// is verified to return news. distance is deliberate — DXY (dollar) and US10Y (real
// yields) carry the macro/geopolitical stories the gold-tagged feed omits.
export const DRIVER_BUNDLES = {
  gold: ['CAPITALCOM:XAUUSD', 'TVC:DXY', 'TVC:US10Y'],
  xauusd: ['CAPITALCOM:XAUUSD', 'TVC:DXY', 'TVC:US10Y'],
  gbpusd: ['OANDA:GBPUSD', 'TVC:DXY', 'TVC:US10Y'],
  gbpjpy: ['OANDA:GBPJPY', 'TVC:DXY'],
};

// Bare symbols (no exchange prefix) need one for the news endpoint. Metals resolve to a
// provider that carries them; everything else defaults to a forex provider. A symbol that
// already carries an exchange (has a colon) is honored as-is.
export function resolveNewsSymbol(symbol) {
  if (!symbol) return null;
  const s = String(symbol).trim().toUpperCase();
  if (!s) return null;
  if (s.includes(':')) return s;
  if (/^(XAU|XAG|XPT|XPD)/.test(s)) return `CAPITALCOM:${s}`;
  return `OANDA:${s}`;
}

export function buildNewsUrl({ symbol, category, lang } = {}) {
  let url = `https://news-headlines.tradingview.com/v2/headlines?client=overview&lang=${encodeURIComponent(lang || 'en')}`;
  if (category) url += `&category=${encodeURIComponent(category)}`;
  // Keep the exchange colon literal (the endpoint expects EXCHANGE:TICKER unencoded).
  if (symbol) url += `&symbol=${encodeURIComponent(symbol).replace(/%3A/gi, ':')}`;
  return url;
}

// Format a unix-ms instant in the target IANA timezone as "YYYY-MM-DD HH:MM".
function toLocal(ms, tz) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date(ms)).replace(',', '').replace('  ', ' ');
  } catch {
    return null;
  }
}

// Project a single raw feed item to a structured headline.
function shapeItem(it, tz) {
  const publishedMs = (typeof it.published === 'number' ? it.published : 0) * 1000;
  return {
    title: it.title,
    source: it.source,
    provider: it.provider,
    urgency: it.urgency,
    published_utc: publishedMs ? new Date(publishedMs).toISOString() : null,
    published_local: publishedMs ? toLocal(publishedMs, tz) : null,
    url: it.storyPath ? `https://www.tradingview.com${it.storyPath}` : null,
    related_symbols: Array.isArray(it.relatedSymbols) ? it.relatedSymbols.map(r => r.symbol).filter(Boolean) : [],
  };
}

// Structured headlines from a single feed, newest first, capped at `max`.
export function shapeNews(items, { max = 20, tz = 'Asia/Tokyo' } = {}) {
  const mapped = (items || []).map(it => shapeItem(it, tz));
  mapped.sort((a, b) => String(b.published_utc || '').localeCompare(String(a.published_utc || '')));
  return mapped.slice(0, Math.max(0, max));
}

// Merge several per-scope feeds: dedupe by url (fall back to title), record which scopes
// each headline came from, sort newest-first, cap at `max`.
export function mergeScopes(perScope, { max = 20, tz = 'Asia/Tokyo' } = {}) {
  const byKey = new Map();
  for (const ps of perScope) {
    if (!ps || !Array.isArray(ps.items)) continue;
    for (const raw of ps.items) {
      const shaped = shapeItem(raw, tz);
      const key = shaped.url || shaped.title;
      if (byKey.has(key)) {
        const existing = byKey.get(key);
        if (!existing.matched_scopes.includes(ps.key)) existing.matched_scopes.push(ps.key);
      } else {
        byKey.set(key, { ...shaped, matched_scopes: [ps.key] });
      }
    }
  }
  const merged = [...byKey.values()];
  merged.sort((a, b) => String(b.published_utc || '').localeCompare(String(a.published_utc || '')));
  return merged.slice(0, Math.max(0, max));
}

function fetchExpr(url) {
  return `
    (async function(){
      try {
        var r = await fetch(${safeString(url)}, { headers: { 'Origin': 'https://www.tradingview.com' }, credentials: 'omit' });
        if (!r.ok) return { __http: r.status };
        return await r.json();
      } catch(e) { return { __error: String((e && e.message) || e) }; }
    })()
  `;
}

function scopeError(resp, label) {
  return `Could not retrieve news` +
    (resp && resp.__http ? ` (HTTP ${resp.__http})` : resp && resp.__error ? ` (${resp.__error})` : '') +
    (label ? ` for "${label}"` : '') +
    `. The chart page must be connected (tv_health_check).`;
}

export async function getNews({ symbol, symbols, drivers, category, max = 20, lang = 'en', tz = 'Asia/Tokyo', _deps } = {}) {
  const evAsync = _deps?.evaluateAsync || _evaluateAsync;

  // Assemble the symbol scopes: drivers bundle + explicit symbols[] + single symbol.
  const rawSymbols = [];
  if (drivers) {
    const bundle = DRIVER_BUNDLES[String(drivers).trim().toLowerCase()];
    if (!bundle) throw new Error(`Unknown drivers bundle "${drivers}". Known bundles: ${Object.keys(DRIVER_BUNDLES).join(', ')}.`);
    rawSymbols.push(...bundle);
  }
  if (Array.isArray(symbols)) rawSymbols.push(...symbols);
  if (symbol) rawSymbols.push(symbol);
  const scopeSymbols = [...new Set(rawSymbols.map(resolveNewsSymbol).filter(Boolean))];

  // Each scope is one fetch: a resolved symbol, an optional category, or top news.
  const tasks = scopeSymbols.map(s => ({ key: s, url: buildNewsUrl({ symbol: s, lang }) }));
  if (category) tasks.push({ key: `category:${category}`, url: buildNewsUrl({ category, lang }) });
  const isTop = tasks.length === 0;
  if (isTop) tasks.push({ key: 'top', url: buildNewsUrl({ lang }) });

  // Fetch every scope. A single-scope call fails hard (backward compatible); a multi-scope
  // call records per-scope errors and still returns whatever the other scopes produced.
  const single = tasks.length === 1;
  const perScope = [];
  for (const t of tasks) {
    const resp = await evAsync(fetchExpr(t.url));
    if (!resp || resp.__error != null || resp.__http != null) {
      if (single) throw new Error(scopeError(resp, isTop ? null : t.key));
      perScope.push({ key: t.key, error: scopeError(resp, t.key) });
      continue;
    }
    perScope.push({ key: t.key, items: resp.items || [] });
  }

  if (single) {
    const items = shapeNews(perScope[0].items, { max, tz });
    const result = { success: true, scope: tasks[0].key, lang, tz, count: items.length, items };
    if (symbol && !drivers && !symbols) { result.symbol = symbol; result.resolved_symbol = scopeSymbols[0]; }
    return result;
  }

  const items = mergeScopes(perScope, { max, tz });
  const result = { success: true, scopes: tasks.map(t => t.key), lang, tz, count: items.length, items };
  if (drivers) result.drivers = String(drivers).trim().toLowerCase();
  const errs = perScope.filter(p => p.error);
  if (errs.length) result.scope_errors = errs.map(e => ({ scope: e.key, error: e.error }));
  return result;
}
