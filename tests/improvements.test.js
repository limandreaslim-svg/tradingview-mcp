/**
 * Tests for the decision-quality + safety improvements:
 *  - off-scale / distance annotation on Pine levels (data.getPineLines)
 *  - draw_clear scope + confirm guardrail (drawing.clearDrawings)
 *  - indicator name resolution (indicators.resolveIndicatorName + chart.manageIndicator)
 *  - read-after-write revert detection (chart.setSymbol)
 *  - composite snapshot orchestration + error isolation (snapshot.getSnapshot)
 *
 * All exercised through the _deps injection seam — no live chart / CDP required.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getPineLines } from '../src/core/data.js';
import { clearDrawings, listDrawings } from '../src/core/drawing.js';
import { resolveIndicatorName } from '../src/core/indicators.js';
import { setSymbol, manageIndicator } from '../src/core/chart.js';
import { getSnapshot } from '../src/core/snapshot.js';
import {
  getEconomicCalendar, countriesForSymbol, resolveCountries, resolveWindow, shapeEvents,
} from '../src/core/calendar.js';
import { getNews, resolveNewsSymbol, buildNewsUrl, shapeNews, mergeScopes, DRIVER_BUNDLES } from '../src/core/news.js';

// ── Pine level annotation ─────────────────────────────────────────────────

describe('getPineLines — off-scale / distance annotation', () => {
  // One usable level near price (4300) and one stale level on a dead scale (200),
  // mirroring the real XAUUSD case (price ~4263, old hand-drawn line at ~200).
  const ev = async (expr) => {
    if (expr.includes('_primitivesCollection')) {
      return [{
        name: 'NY Levels', count: 2,
        items: [
          { id: 'l1', raw: { y1: 4300, y2: 4300 } },
          { id: 'l2', raw: { y1: 200, y2: 200 } },
        ],
      }];
    }
    if (expr.includes('current_price')) {
      return { current_price: 4263, visible_high: 4500, visible_low: 4100 };
    }
    return undefined;
  };

  it('annotates each level with distance_pct and in_visible_range', async () => {
    const res = await getPineLines({ _deps: { evaluate: ev } });
    const study = res.studies[0];
    const near = study.levels.find(l => l.price === 4300);
    const stale = study.levels.find(l => l.price === 200);
    assert.equal(near.in_visible_range, true);
    assert.equal(near.distance_pct, 0.87);
    assert.equal(stale.in_visible_range, false);
    assert.equal(stale.distance_pct, -95.31);
  });

  it('flags off-scale levels with a study warning and count', async () => {
    const res = await getPineLines({ _deps: { evaluate: ev } });
    const study = res.studies[0];
    assert.equal(study.off_scale_count, 1);
    assert.match(study.warning, /1 of 2 level\(s\) are off the visible price scale/);
    assert.equal(res.price_context.current_price, 4263);
  });

  it('keeps the legacy horizontal_levels array for backward compatibility', async () => {
    const res = await getPineLines({ _deps: { evaluate: ev } });
    assert.deepEqual(res.studies[0].horizontal_levels, [4300, 200]);
  });

  it('skips annotation gracefully when price context is unavailable', async () => {
    const evNoCtx = async (expr) => {
      if (expr.includes('_primitivesCollection')) {
        return [{ name: 'X', count: 1, items: [{ id: 'l1', raw: { y1: 100, y2: 100 } }] }];
      }
      return { current_price: null, visible_high: null, visible_low: null };
    };
    const res = await getPineLines({ _deps: { evaluate: evNoCtx } });
    const lvl = res.studies[0].levels[0];
    assert.equal(lvl.price, 100);
    assert.equal(lvl.distance_pct, undefined);
    assert.equal(lvl.in_visible_range, undefined);
    assert.equal(res.studies[0].off_scale_count, 0);
  });
});

// ── draw_clear guardrail ──────────────────────────────────────────────────

describe('clearDrawings — scope + confirm guardrail', () => {
  const mkDeps = (evImpl) => ({ evaluate: evImpl, getChartApi: async () => 'window.__api' });

  it('refuses scope="all" without confirm and reports the count', async () => {
    const deps = mkDeps(async (e) => (e.includes('.length') ? 3 : undefined));
    await assert.rejects(() => clearDrawings({ scope: 'all', _deps: deps }), /Refusing to remove 3 drawing/);
  });

  it('wipes everything only when confirm=true', async () => {
    const calls = [];
    const deps = mkDeps(async (e) => { calls.push(e); return undefined; });
    const res = await clearDrawings({ scope: 'all', confirm: true, _deps: deps });
    assert.equal(res.success, true);
    assert.equal(res.removed, 'all_shapes');
    assert.ok(calls.some(c => c.includes('removeAllShapes')), 'removeAllShapes invoked');
  });

  it('requires name_filter for scope="by_name"', async () => {
    await assert.rejects(() => clearDrawings({ scope: 'by_name', _deps: mkDeps(async () => undefined) }), /requires name_filter/);
  });

  it('removes only matching shapes for scope="horizontal_lines"', async () => {
    const deps = mkDeps(async (e) =>
      e.includes('removeEntity') ? { removed: [{ id: 'a', name: 'horizontal_line' }], remaining: 2 } : undefined);
    const res = await clearDrawings({ scope: 'horizontal_lines', _deps: deps });
    assert.equal(res.scope, 'horizontal_lines');
    assert.equal(res.removed_count, 1);
    assert.equal(res.remaining_shapes, 2);
  });

  it('rejects an unknown scope', async () => {
    await assert.rejects(() => clearDrawings({ scope: 'diagonal', _deps: mkDeps(async () => undefined) }), /Unknown scope/);
  });
});

// ── draw_list off-scale annotation for hand-drawn lines ───────────────────

describe('listDrawings — annotates hand-drawn horizontal lines', () => {
  // Mirrors the real XAUUSD chart: one usable line near price, one stale line at ~200.
  const ev = async (expr) => {
    if (expr.includes('getAllShapes') && expr.includes('getPoints')) {
      return [
        { id: 'h1', name: 'horizontal_line', price: 4200 },
        { id: 'h2', name: 'horizontal_line', price: 200 },
        { id: 't1', name: 'trend_line' },
      ];
    }
    if (expr.includes('current_price')) return { current_price: 4197, visible_high: 4250, visible_low: 4150 };
    return undefined;
  };

  it('flags the stale line and leaves non-priced shapes untouched', async () => {
    const res = await listDrawings({ _deps: { evaluate: ev, getChartApi: async () => 'window.__api' } });
    const stale = res.shapes.find(s => s.id === 'h2');
    const trend = res.shapes.find(s => s.id === 't1');
    assert.equal(stale.in_visible_range, false);
    assert.equal(stale.distance_pct, -95.23);
    assert.equal(trend.in_visible_range, undefined);
    assert.equal(res.off_scale_count, 1);
    assert.match(res.warning, /off the visible price scale/);
  });
});

// ── Indicator name resolution ─────────────────────────────────────────────

describe('resolveIndicatorName — abbreviation map', () => {
  it('maps common abbreviations (case-insensitive) to full names', () => {
    assert.equal(resolveIndicatorName('RSI'), 'Relative Strength Index');
    assert.equal(resolveIndicatorName('ema'), 'Moving Average Exponential');
    assert.equal(resolveIndicatorName('BB'), 'Bollinger Bands');
    assert.equal(resolveIndicatorName(' macd '), 'MACD');
  });

  it('passes full names and unknown/custom names through unchanged', () => {
    assert.equal(resolveIndicatorName('Relative Strength Index'), 'Relative Strength Index');
    assert.equal(resolveIndicatorName('My Custom Indicator'), 'My Custom Indicator');
  });
});

describe('manageIndicator — resolves abbreviation before createStudy', () => {
  it('expands "rsi" and reports resolved_from', async () => {
    const calls = [];
    const evaluate = async (expr) => {
      calls.push(expr);
      if (expr.includes('getAllStudies')) {
        const seen = calls.filter(c => c.includes('getAllStudies')).length;
        return seen === 1 ? ['id1'] : ['id1', 'id2'];
      }
      return undefined;
    };
    const res = await manageIndicator({ action: 'add', indicator: 'rsi', _deps: { evaluate } });
    assert.equal(res.indicator, 'Relative Strength Index');
    assert.equal(res.resolved_from, 'rsi');
    assert.equal(res.entity_id, 'id2');
    const createCall = calls.find(c => c.includes('createStudy'));
    assert.match(createCall, /"Relative Strength Index"/);
  });
});

// ── read-after-write revert detection ─────────────────────────────────────

describe('setSymbol — read-back / revert detection', () => {
  const baseDeps = (actual) => ({
    evaluate: async (expr) => (expr.includes('.symbol()') ? actual : undefined),
    evaluateAsync: async () => undefined,
    waitForChartReady: async () => true,
  });

  it('flags a silent revert when the chart did not adopt the symbol', async () => {
    const res = await setSymbol({ symbol: 'NASDAQ:QQQ', _deps: baseDeps('CAPITALCOM:XAUUSD') });
    assert.equal(res.success, false);
    assert.equal(res.actual_symbol, 'CAPITALCOM:XAUUSD');
    assert.match(res.warning, /did not\s+stick|did not stick/);
  });

  it('reports success when the symbol sticks (suffix match)', async () => {
    const res = await setSymbol({ symbol: 'QQQ', _deps: baseDeps('NASDAQ:QQQ') });
    assert.equal(res.success, true);
    assert.equal(res.warning, undefined);
  });
});

// ── Composite snapshot ────────────────────────────────────────────────────

describe('getSnapshot — composition + error isolation', () => {
  const fullEv = async (expr) => {
    if (expr.includes('getAllStudies') && expr.includes('resolution()')) {
      return { symbol: 'CAPITALCOM:XAUUSD', resolution: 'D', chartType: 1, studies: [{ id: 's1', name: 'RSI' }] };
    }
    if (expr.includes('dataWindowView')) return [{ name: 'RSI', values: { RSI: 55.2 } }];
    if (expr.includes('String(') && expr.includes('.symbol()') && !expr.includes('quote')) return 'CAPITALCOM:XAUUSD';
    if (expr.includes('var quote = { symbol: sym }')) {
      return { symbol: 'CAPITALCOM:XAUUSD', open: 4250, high: 4270, low: 4240, close: 4263, last: 4263, volume: 1000 };
    }
    if (expr.includes('_primitivesCollection')) return [];
    if (expr.includes('hidden')) return [];
    return undefined;
  };

  it('assembles state, quote, studies and pine sections in one object', async () => {
    const snap = await getSnapshot({ _deps: { evaluate: fullEv, evaluateAsync: fullEv } });
    assert.equal(snap.success, true);
    assert.equal(snap.symbol, 'CAPITALCOM:XAUUSD');
    assert.equal(snap.timeframe, 'D');
    assert.equal(snap.quote.last, 4263);
    assert.equal(snap.studies[0].values.RSI, 55.2);
    assert.deepEqual(snap.pine_lines, []);
  });

  it('honors the include filter (only requested sections are fetched)', async () => {
    const snap = await getSnapshot({ include: ['quote'], _deps: { evaluate: fullEv, evaluateAsync: fullEv } });
    assert.equal(snap.quote.last, 4263);
    assert.equal(snap.studies, undefined);
    assert.equal(snap.pine_lines, undefined);
  });

  it('isolates a failing section instead of failing the whole snapshot', async () => {
    const throwy = async () => { throw new Error('not connected'); };
    const snap = await getSnapshot({ include: ['quote'], _deps: { evaluate: throwy, evaluateAsync: throwy } });
    assert.equal(snap.success, true);
    assert.equal(snap.state_error, 'not connected');
    assert.equal(snap.quote_error, 'not connected');
  });
});

// ── Economic calendar ─────────────────────────────────────────────────────

describe('economic calendar — country + symbol scoping', () => {
  it('derives countries from forex and metal symbols', () => {
    assert.deepEqual(countriesForSymbol('GBPJPY').sort(), ['GB', 'JP']);
    assert.deepEqual(countriesForSymbol('GBPUSD').sort(), ['GB', 'US']);
    assert.deepEqual(countriesForSymbol('CAPITALCOM:XAUUSD'), ['US']);
    assert.deepEqual(countriesForSymbol('EURJPY').sort(), ['EU', 'JP']);
  });

  it('prefers explicit countries over symbol, and falls back to majors', () => {
    assert.deepEqual(resolveCountries({ countries: ['us', 'gb'] }), ['US', 'GB']);
    assert.deepEqual(resolveCountries({ symbol: 'GBPJPY' }).sort(), ['GB', 'JP']);
    assert.deepEqual(resolveCountries({}), ['US', 'EU', 'GB', 'JP']);
    assert.equal(resolveCountries({ countries: 'all' }), null);
  });
});

describe('economic calendar — window resolution', () => {
  it('defaults to a 7-day window from a fixed now', () => {
    const now = new Date('2026-07-27T00:00:00.000Z');
    const { fromISO, toISO } = resolveWindow({}, now);
    assert.equal(fromISO, '2026-07-27T00:00:00.000Z');
    assert.equal(toISO, '2026-08-03T00:00:00.000Z');
  });

  it('honors explicit days and rejects bad dates', () => {
    const now = new Date('2026-07-27T00:00:00.000Z');
    const { toISO } = resolveWindow({ days: 2 }, now);
    assert.equal(toISO, '2026-07-29T00:00:00.000Z');
    assert.throws(() => resolveWindow({ from: 'not-a-date' }, now), /Invalid "from" date/);
  });
});

describe('economic calendar — importance filter + JST formatting', () => {
  const raw = [
    { date: '2026-07-27T10:00:00.000Z', country: 'GB', title: 'CBI Trades', importance: 0, forecast: 1, previous: 2 },
    { date: '2026-07-27T12:30:00.000Z', country: 'US', title: 'Durable Goods', importance: 1, forecast: 1.6, previous: -4.5 },
    { date: '2026-07-27T05:00:00.000Z', country: 'JP', title: 'Leading Index', importance: -1, forecast: null, previous: null },
  ];

  it('drops low-importance events at min_importance=medium and sorts chronologically', () => {
    const { events } = shapeEvents(raw, { min_importance: 'medium', tz: 'Asia/Tokyo' });
    assert.equal(events.length, 2);
    assert.equal(events[0].title, 'CBI Trades');   // 10:00Z before 12:30Z
    assert.equal(events[1].title, 'Durable Goods');
    assert.ok(events.every(e => e.importance !== 'low'));
  });

  it('keeps only high-importance at min_importance=high', () => {
    const { events } = shapeEvents(raw, { min_importance: 'high' });
    assert.equal(events.length, 1);
    assert.equal(events[0].importance, 'high');
  });

  it('formats time_local in JST (UTC+9)', () => {
    const { events } = shapeEvents(raw, { min_importance: 'low', tz: 'Asia/Tokyo' });
    const gb = events.find(e => e.country === 'GB');
    assert.equal(gb.time_utc, '2026-07-27T10:00:00.000Z');
    assert.equal(gb.time_local, '2026-07-27 19:00');
  });
});

describe('getEconomicCalendar — end to end (mocked fetch)', () => {
  const canned = {
    status: 'ok',
    result: [
      { date: '2026-07-27T23:30:00.000Z', country: 'JP', title: 'Tokyo CPI', importance: 1, forecast: 2.9, previous: 3.1 },
      { date: '2026-07-27T06:00:00.000Z', country: 'GB', title: 'GDP', importance: 1, forecast: 0.2, previous: 0.1 },
      { date: '2026-07-27T09:00:00.000Z', country: 'GB', title: 'Bond Auction', importance: -1 },
    ],
  };

  it('scopes by symbol, filters, sorts, and stamps JST times', async () => {
    let requestedUrl = null;
    const evaluateAsync = async (expr) => {
      const m = expr.match(/fetch\("([^"]+)"/);
      requestedUrl = m ? m[1] : null;
      return canned;
    };
    const res = await getEconomicCalendar({
      symbol: 'GBPJPY', days: 1, min_importance: 'medium',
      _deps: { evaluateAsync, now: new Date('2026-07-27T00:00:00.000Z') },
    });
    assert.equal(res.success, true);
    assert.deepEqual(res.countries.sort(), ['GB', 'JP']);
    assert.equal(res.symbol, 'GBPJPY');
    assert.match(requestedUrl, /countries=GB%2CJP/);
    // Bond Auction (low) filtered out; GDP (06:00Z) before Tokyo CPI (23:30Z)
    assert.equal(res.count, 2);
    assert.equal(res.events[0].title, 'GDP');
    assert.equal(res.events[1].title, 'Tokyo CPI');
    assert.equal(res.events[1].time_local, '2026-07-28 08:30'); // 23:30Z + 9h
  });

  it('throws a clear error when the endpoint is unreachable', async () => {
    const evaluateAsync = async () => ({ __error: 'Failed to fetch' });
    await assert.rejects(
      () => getEconomicCalendar({ _deps: { evaluateAsync, now: new Date('2026-07-27T00:00:00.000Z') } }),
      /Could not retrieve the economic calendar/,
    );
  });
});

// ── News headlines ────────────────────────────────────────────────────────

describe('news — symbol resolution + url building', () => {
  it('adds an exchange prefix to bare symbols and honors qualified ones', () => {
    assert.equal(resolveNewsSymbol('XAUUSD'), 'CAPITALCOM:XAUUSD');
    assert.equal(resolveNewsSymbol('GBPJPY'), 'OANDA:GBPJPY');
    assert.equal(resolveNewsSymbol('OANDA:GBPUSD'), 'OANDA:GBPUSD');
    assert.equal(resolveNewsSymbol(''), null);
    assert.equal(resolveNewsSymbol(undefined), null);
  });

  it('builds a headlines url with lang and a literal exchange colon', () => {
    const url = buildNewsUrl({ symbol: 'CAPITALCOM:XAUUSD', lang: 'en' });
    assert.match(url, /lang=en/);
    assert.match(url, /symbol=CAPITALCOM:XAUUSD/); // colon not percent-encoded
    assert.doesNotMatch(buildNewsUrl({ lang: 'ja' }), /symbol=/); // top news: no symbol param
  });
});

describe('news — shaping (structure, url, JST, newest-first)', () => {
  const raw = [
    { title: 'Older item', source: 'Reuters', provider: 'reuters', urgency: 2, published: 1785430000,
      storyPath: '/news/a/', relatedSymbols: [{ symbol: 'TVC:GOLD' }, { symbol: 'FX:XAGUSD' }] },
    { title: 'Newer item', source: 'Dow Jones', provider: 'dowjones', urgency: 1, published: 1785434159,
      storyPath: '/news/b/', relatedSymbols: [] },
  ];

  it('maps to structured fields, absolute url, JST time, sorted newest-first', () => {
    const items = shapeNews(raw, { max: 20, tz: 'Asia/Tokyo' });
    assert.equal(items.length, 2);
    assert.equal(items[0].title, 'Newer item'); // 1785434159 > 1785430000
    assert.equal(items[0].url, 'https://www.tradingview.com/news/b/');
    assert.equal(items[0].published_utc, new Date(1785434159 * 1000).toISOString());
    assert.equal(items[0].published_local, new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date(1785434159 * 1000)).replace(',', ''));
    assert.deepEqual(items[1].related_symbols, ['TVC:GOLD', 'FX:XAGUSD']);
  });

  it('caps at max', () => {
    assert.equal(shapeNews(raw, { max: 1 }).length, 1);
  });
});

describe('getNews — end to end (mocked fetch)', () => {
  const canned = { items: [
    { title: 'Gold rises on weaker US dollar', source: 'Reuters', provider: 'reuters', urgency: 2,
      published: 1785434159, storyPath: '/news/gold/', relatedSymbols: [{ symbol: 'TVC:GOLD' }] },
  ] };

  it('scopes by symbol, returns structured items with resolved symbol', async () => {
    let url = null;
    const evaluateAsync = async (expr) => { const m = expr.match(/fetch\("([^"]+)"/); url = m && m[1]; return canned; };
    const res = await getNews({ symbol: 'XAUUSD', max: 5, _deps: { evaluateAsync } });
    assert.equal(res.success, true);
    assert.equal(res.scope, 'CAPITALCOM:XAUUSD');
    assert.equal(res.resolved_symbol, 'CAPITALCOM:XAUUSD');
    assert.equal(res.count, 1);
    assert.equal(res.items[0].title, 'Gold rises on weaker US dollar');
    assert.equal(res.items[0].url, 'https://www.tradingview.com/news/gold/');
    assert.match(url, /symbol=CAPITALCOM:XAUUSD/);
  });

  it('uses scope "top" when no symbol is given', async () => {
    const res = await getNews({ _deps: { evaluateAsync: async () => canned } });
    assert.equal(res.scope, 'top');
    assert.equal(res.symbol, undefined);
  });

  it('throws a clear error when the endpoint is unreachable', async () => {
    await assert.rejects(
      () => getNews({ symbol: 'XAUUSD', _deps: { evaluateAsync: async () => ({ __http: 500 }) } }),
      /Could not retrieve news .*HTTP 500/,
    );
  });
});

// ── News multi-scope union (symbols / drivers / category) ─────────────────

describe('mergeScopes — dedupe + provenance + recency', () => {
  it('dedupes by url, records matched_scopes, sorts newest-first', () => {
    const perScope = [
      { key: 'A', items: [{ title: 'Old A', published: 100, storyPath: '/a/' }, { title: 'Shared', published: 150, storyPath: '/s/' }] },
      { key: 'B', items: [{ title: 'New B', published: 300, storyPath: '/b/' }, { title: 'Shared', published: 150, storyPath: '/s/' }] },
    ];
    const merged = mergeScopes(perScope, { max: 10 });
    assert.equal(merged.length, 3); // Old A, New B, Shared (deduped)
    assert.equal(merged[0].title, 'New B'); // 300 newest
    const shared = merged.find(m => m.title === 'Shared');
    assert.deepEqual(shared.matched_scopes, ['A', 'B']);
  });
});

describe('getNews — drivers bundle fan-out (mocked)', () => {
  // Disjoint feeds keyed by symbol, mirroring the real 100%-disjoint XAU/DXY/US10Y result.
  const feeds = {
    'CAPITALCOM:XAUUSD': [{ title: 'Gold up', published: 100, storyPath: '/g/', source: 'Reuters' }],
    'TVC:DXY': [{ title: 'Dollar down', published: 200, storyPath: '/d/', source: 'Reuters' }],
    'TVC:US10Y': [{ title: 'Yields hit 19-year high', published: 300, storyPath: '/y/', source: 'Reuters' }],
  };
  const evaluateAsync = async (expr) => {
    for (const sym of Object.keys(feeds)) if (expr.includes(`symbol=${sym}`)) return { items: feeds[sym] };
    return { items: [] };
  };

  it('expands "gold" to XAUUSD + DXY + US10Y and unions the feeds', async () => {
    const res = await getNews({ drivers: 'gold', _deps: { evaluateAsync } });
    assert.deepEqual(res.scopes, ['CAPITALCOM:XAUUSD', 'TVC:DXY', 'TVC:US10Y']);
    assert.equal(res.drivers, 'gold');
    assert.equal(res.count, 3);
    assert.equal(res.items[0].title, 'Yields hit 19-year high'); // newest (300)
    assert.deepEqual(res.items.map(i => i.matched_scopes).flat().sort(),
      ['CAPITALCOM:XAUUSD', 'TVC:DXY', 'TVC:US10Y']);
  });

  it('rejects an unknown drivers bundle', async () => {
    await assert.rejects(() => getNews({ drivers: 'oil', _deps: { evaluateAsync } }), /Unknown drivers bundle/);
  });

  it('keeps going when one scope errors (partial failure)', async () => {
    const flaky = async (expr) => expr.includes('TVC:DXY') ? { __http: 502 } : { items: [{ title: 'ok', published: 1, storyPath: '/o/' }] };
    const res = await getNews({ symbols: ['XAUUSD', 'TVC:DXY'], _deps: { evaluateAsync: flaky } });
    assert.ok(res.success);
    assert.equal(res.scope_errors.length, 1);
    assert.equal(res.scope_errors[0].scope, 'TVC:DXY');
    assert.ok(res.count >= 1);
  });
});

describe('getNews — category + backward compatibility', () => {
  it('adds a category scope alongside a symbol', async () => {
    const urls = [];
    const evaluateAsync = async (expr) => { const m = expr.match(/fetch\("([^"]+)"/); if (m) urls.push(m[1]); return { items: [] }; };
    const res = await getNews({ symbol: 'XAUUSD', category: 'economic', _deps: { evaluateAsync } });
    assert.deepEqual(res.scopes, ['CAPITALCOM:XAUUSD', 'category:economic']);
    assert.ok(urls.some(u => /category=economic/.test(u)));
  });

  it('single-symbol output is unchanged (scope/symbol/resolved_symbol, no matched_scopes)', async () => {
    const evaluateAsync = async () => ({ items: [{ title: 'G', published: 1, storyPath: '/g/' }] });
    const res = await getNews({ symbol: 'XAUUSD', _deps: { evaluateAsync } });
    assert.equal(res.scope, 'CAPITALCOM:XAUUSD');
    assert.equal(res.symbol, 'XAUUSD');
    assert.equal(res.resolved_symbol, 'CAPITALCOM:XAUUSD');
    assert.equal(res.scopes, undefined);
    assert.equal(res.items[0].matched_scopes, undefined);
  });

  it('exposes the driver bundles', () => {
    assert.deepEqual(DRIVER_BUNDLES.gold, ['CAPITALCOM:XAUUSD', 'TVC:DXY', 'TVC:US10Y']);
  });
});
