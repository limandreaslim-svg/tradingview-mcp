/**
 * News headlines access.
 *
 * TradingView's news feed is served from news-headlines.tradingview.com/v2/headlines —
 * reachable from the chart page context the same way quote_get / the economic calendar
 * fetch their data. Returns STRUCTURED headlines (title, source, time, url, related
 * symbols), never scraped article prose. All request-building and shaping happens here
 * in Node so it is unit-testable; the page context only performs the fetch.
 */
import { evaluateAsync as _evaluateAsync, safeString } from '../connection.js';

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

export function buildNewsUrl({ symbol, lang } = {}) {
  let url = `https://news-headlines.tradingview.com/v2/headlines?client=overview&lang=${encodeURIComponent(lang || 'en')}`;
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

// Project raw feed items to structured headlines, newest first, capped at `max`.
export function shapeNews(items, { max = 20, tz = 'Asia/Tokyo' } = {}) {
  const mapped = (items || []).map(it => {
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
  });
  mapped.sort((a, b) => String(b.published_utc || '').localeCompare(String(a.published_utc || '')));
  return mapped.slice(0, Math.max(0, max));
}

export async function getNews({ symbol, max = 20, lang = 'en', tz = 'Asia/Tokyo', _deps } = {}) {
  const evAsync = _deps?.evaluateAsync || _evaluateAsync;
  const resolvedSymbol = resolveNewsSymbol(symbol);
  const url = buildNewsUrl({ symbol: resolvedSymbol, lang });

  const resp = await evAsync(`
    (async function(){
      try {
        var r = await fetch(${safeString(url)}, { headers: { 'Origin': 'https://www.tradingview.com' }, credentials: 'omit' });
        if (!r.ok) return { __http: r.status };
        return await r.json();
      } catch(e) { return { __error: String((e && e.message) || e) }; }
    })()
  `);

  if (!resp || resp.__error != null || resp.__http != null) {
    throw new Error(
      `Could not retrieve news` +
      (resp && resp.__http ? ` (HTTP ${resp.__http})` : resp && resp.__error ? ` (${resp.__error})` : '') +
      (resolvedSymbol ? ` for "${resolvedSymbol}"` : '') +
      `. The chart page must be connected (tv_health_check).`
    );
  }

  const items = shapeNews(resp.items, { max, tz });
  const result = { success: true, scope: resolvedSymbol || 'top', lang, tz, count: items.length, items };
  if (symbol) { result.symbol = symbol; result.resolved_symbol = resolvedSymbol; }
  return result;
}
