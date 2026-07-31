/**
 * Economic / news calendar access.
 *
 * TradingView has no MCP-exposed calendar, but it serves its economic calendar from
 * economic-calendar.tradingview.com/events — reachable from the chart page context the
 * same way quote_get pulls its snapshot. This wraps that endpoint: all request-building
 * and post-processing (country resolution, importance filter, sort, timezone formatting)
 * happens here in Node so it is unit-testable; the page context only performs the fetch.
 */
import { evaluateAsync as _evaluateAsync, safeString } from '../connection.js';

const IMPORTANCE_LABEL = { '-1': 'low', '0': 'medium', '1': 'high' };
const IMPORTANCE_THRESHOLD = { low: -1, medium: 0, high: 1 };

// Currency → TradingView country code, so a trading symbol can auto-scope the calendar.
// XAU/XAG (metals) are USD-driven, so they map to US.
const CURRENCY_COUNTRY = {
  USD: 'US', EUR: 'EU', GBP: 'GB', JPY: 'JP', AUD: 'AU', CAD: 'CA',
  CHF: 'CH', NZD: 'NZ', CNY: 'CN', CNH: 'CN', HKD: 'HK', SGD: 'SG',
  XAU: 'US', XAG: 'US',
};

// Sensible default when the caller gives neither countries nor a symbol: the majors that
// actually move FX + gold (covers XAUUSD, GBPUSD, GBPJPY, EUR/USD, USD/JPY, …).
const DEFAULT_COUNTRIES = ['US', 'EU', 'GB', 'JP'];

// Pull every known currency out of a symbol (handles GBPJPY, XAUUSD, CAPITALCOM:XAUUSD, …).
export function countriesForSymbol(symbol) {
  const s = String(symbol || '').toUpperCase().split(':').pop().replace(/[^A-Z]/g, '');
  const out = [];
  for (const [cur, country] of Object.entries(CURRENCY_COUNTRY)) {
    if (s.includes(cur) && !out.includes(country)) out.push(country);
  }
  return out;
}

// Resolve the effective country list. Returns null to mean "all countries" (no filter).
export function resolveCountries({ countries, symbol } = {}) {
  if (countries === 'all') return null;
  if (Array.isArray(countries) && countries.length) return countries.map(c => String(c).toUpperCase());
  if (typeof countries === 'string' && countries.trim()) {
    return countries.split(',').map(c => c.trim().toUpperCase()).filter(Boolean);
  }
  if (symbol) {
    const derived = countriesForSymbol(symbol);
    if (derived.length) return derived;
  }
  return [...DEFAULT_COUNTRIES];
}

// Compute the [from, to] ISO window from explicit bounds or a rolling `days` count.
export function resolveWindow({ from, to, days } = {}, now = new Date()) {
  const start = from ? new Date(from) : now;
  if (isNaN(start.getTime())) throw new Error(`Invalid "from" date: ${from}`);
  let end;
  if (to) {
    end = new Date(to);
    if (isNaN(end.getTime())) throw new Error(`Invalid "to" date: ${to}`);
  } else {
    const span = Number.isFinite(days) && days > 0 ? days : 7;
    end = new Date(start.getTime() + span * 24 * 3600 * 1000);
  }
  return { fromISO: start.toISOString(), toISO: end.toISOString() };
}

export function buildCalendarUrl({ fromISO, toISO, countryList }) {
  let url = `https://economic-calendar.tradingview.com/events?from=${encodeURIComponent(fromISO)}&to=${encodeURIComponent(toISO)}`;
  if (countryList && countryList.length) url += `&countries=${encodeURIComponent(countryList.join(','))}`;
  return url;
}

// Format a UTC ISO instant in the target IANA timezone as "YYYY-MM-DD HH:MM".
function formatLocal(iso, tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date(iso));
    return parts.replace(',', '').replace('  ', ' ');
  } catch {
    return null;
  }
}

// Filter by importance, format times into `tz`, sort chronologically, and cap the list.
export function shapeEvents(rawEvents, { min_importance = 'medium', tz = 'Asia/Tokyo', limit = 250 } = {}) {
  const threshold = IMPORTANCE_THRESHOLD[min_importance] ?? 0;
  const filtered = (rawEvents || [])
    .filter(e => (typeof e.importance === 'number' ? e.importance : -1) >= threshold)
    .sort((a, b) => new Date(a.date) - new Date(b.date));
  const truncated = filtered.length > limit;
  const events = filtered.slice(0, limit).map(e => {
    const row = {
      time_utc: e.date,
      time_local: formatLocal(e.date, tz),
      country: e.country,
      title: e.title,
      importance: IMPORTANCE_LABEL[String(e.importance)] || 'low',
      actual: e.actual ?? null,
      forecast: e.forecast ?? null,
      previous: e.previous ?? null,
    };
    if (e.unit) row.unit = e.unit;
    if (e.currency) row.currency = e.currency;
    return row;
  });
  return { events, truncated };
}

export async function getEconomicCalendar({ from, to, days, countries, symbol, min_importance = 'medium', tz = 'Asia/Tokyo', _deps } = {}) {
  const evAsync = _deps?.evaluateAsync || _evaluateAsync;
  const now = _deps?.now || new Date();

  if (min_importance && !(min_importance in IMPORTANCE_THRESHOLD)) {
    throw new Error(`Invalid min_importance "${min_importance}". Use "low", "medium", or "high".`);
  }

  const countryList = resolveCountries({ countries, symbol });
  const { fromISO, toISO } = resolveWindow({ from, to, days }, now);
  const url = buildCalendarUrl({ fromISO, toISO, countryList });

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
      `Could not retrieve the economic calendar` +
      (resp && resp.__http ? ` (HTTP ${resp.__http})` : resp && resp.__error ? ` (${resp.__error})` : '') +
      `. The chart page must be connected (tv_health_check).`
    );
  }

  const { events, truncated } = shapeEvents(resp.result, { min_importance, tz });
  const result = {
    success: true,
    from: fromISO,
    to: toISO,
    tz,
    countries: countryList || 'all',
    min_importance,
    count: events.length,
    events,
  };
  if (symbol) result.symbol = symbol;
  if (truncated) result.note = `Result capped at ${events.length} events; narrow the window, countries, or raise min_importance for fewer.`;
  return result;
}
