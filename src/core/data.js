/**
 * Core data access logic.
 */
import { evaluate, evaluateAsync, KNOWN_PATHS, safeString } from '../connection.js';

const MAX_OHLCV_BARS = 500;
const MAX_TRADES = 20;
const CHART_API = KNOWN_PATHS.chartApi;
const BARS_PATH = KNOWN_PATHS.mainSeriesBars;

function buildGraphicsJS(collectionName, mapKey, filter) {
  return `
    (function() {
      var chart = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget;
      var model = chart.model();
      var sources = model.model().dataSources();
      var results = [];
      var filter = ${safeString(filter || '')};
      for (var si = 0; si < sources.length; si++) {
        var s = sources[si];
        if (!s.metaInfo) continue;
        try {
          var meta = s.metaInfo();
          var name = meta.description || meta.shortDescription || '';
          if (!name) continue;
          if (filter && name.indexOf(filter) === -1) continue;
          var g = s._graphics;
          if (!g || !g._primitivesCollection) continue;
          var pc = g._primitivesCollection;
          var items = [];
          try {
            var outer = pc.${collectionName};
            if (outer) {
              var inner = outer.get('${mapKey}');
              if (inner) {
                var coll = inner.get(false);
                if (coll && coll._primitivesDataById && coll._primitivesDataById.size > 0) {
                  coll._primitivesDataById.forEach(function(v, id) { items.push({id: id, raw: v}); });
                }
              }
            }
          } catch(e) {}
          if (items.length === 0 && '${collectionName}' === 'dwgtablecells') {
            try {
              var tcOuter = pc.dwgtablecells;
              if (tcOuter) {
                var tcColl = tcOuter.get('tableCells');
                if (tcColl && tcColl._primitivesDataById && tcColl._primitivesDataById.size > 0) {
                  tcColl._primitivesDataById.forEach(function(v, id) { items.push({id: id, raw: v}); });
                }
              }
            } catch(e) {}
          }
          if (items.length > 0) results.push({name: name, count: items.length, items: items});
        } catch(e) {}
      }
      return results;
    })()
  `;
}

// Pine drawing objects (box.new/line.new/label.new/table.new) are only materialized
// while the study is VISIBLE. A hidden study yields empty graphics collections, which
// otherwise looks identical to "indicator draws nothing" — return an explicit warning
// instead so the caller knows to toggle visibility rather than assume no data.
function buildHiddenMatchJS(filter) {
  return `
    (function() {
      try {
        var chart = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget;
        var sources = chart.model().model().dataSources();
        var filter = ${safeString(filter || '')};
        var hidden = [];
        for (var si = 0; si < sources.length; si++) {
          var s = sources[si];
          if (!s.metaInfo) continue;
          try {
            var meta = s.metaInfo();
            var name = meta.description || meta.shortDescription || '';
            if (!name) continue;
            if (filter && name.indexOf(filter) === -1) continue;
            var vis = true; try { vis = s.isVisible(); } catch(e) {}
            if (!vis) hidden.push(name);
          } catch(e) {}
        }
        return hidden;
      } catch(e) { return []; }
    })()
  `;
}

async function withHiddenWarning(result, filter, ev = evaluate) {
  if (result.study_count > 0) return result;
  const hidden = await ev(buildHiddenMatchJS(filter));
  if (hidden && hidden.length) {
    result.hidden_studies = hidden;
    result.warning = `Matched ${hidden.length} indicator(s) but they are HIDDEN (visibility toggled off): `
      + `${hidden.join(', ')}. Their drawings are not materialized while hidden — make them visible `
      + `(indicator_toggle_visibility) and retry.`;
  }
  return result;
}

// Current price + the visible price band, read in one round-trip. Used to annotate
// Pine-drawn levels/zones so callers can tell at a glance which ones are actually
// relevant to where price is now versus stale levels sitting on a dead scale (e.g. an
// old hand-drawn line at ~200 while the instrument trades at ~4263). Degrades
// gracefully: any field that can't be read comes back null and annotation is skipped.
export async function getPriceContext(ev = evaluate) {
  try {
    return await ev(`
      (function() {
        try {
          var api = window.TradingViewApi._activeChartWidgetWV.value();
          var bars = api._chartWidget.model().mainSeries().bars();
          var last = bars.valueAt(bars.lastIndex());
          var current = last ? last[4] : null;
          var hi = null, lo = null, vr = null;
          try { vr = api.getVisibleRange(); } catch(e) {}
          var start = bars.firstIndex(), end = bars.lastIndex();
          for (var i = start; i <= end; i++) {
            var v = bars.valueAt(i);
            if (!v) continue;
            if (vr && vr.from != null && vr.to != null && (v[0] < vr.from || v[0] > vr.to)) continue;
            if (hi === null || v[2] > hi) hi = v[2];
            if (lo === null || v[3] < lo) lo = v[3];
          }
          // Fallback to full series if the visible-range filter matched nothing.
          if (hi === null || lo === null) {
            for (var j = start; j <= end; j++) {
              var w = bars.valueAt(j);
              if (!w) continue;
              if (hi === null || w[2] > hi) hi = w[2];
              if (lo === null || w[3] < lo) lo = w[3];
            }
          }
          return { current_price: current, visible_high: hi, visible_low: lo };
        } catch(e) { return { current_price: null, visible_high: null, visible_low: null }; }
      })()
    `);
  } catch {
    return { current_price: null, visible_high: null, visible_low: null };
  }
}

// Annotate a single price with its distance from spot and whether it falls within the
// visible price band (padded by half the band height so levels just off-screen still
// count as "on scale"). Returns only the fields it can compute.
export function annotatePrice(price, ctx) {
  const out = {};
  if (ctx && ctx.current_price != null && ctx.current_price !== 0) {
    out.distance_pct = Math.round(((price - ctx.current_price) / ctx.current_price) * 10000) / 100;
  }
  if (ctx && ctx.visible_high != null && ctx.visible_low != null) {
    const pad = (ctx.visible_high - ctx.visible_low) * 0.5;
    out.in_visible_range = price >= (ctx.visible_low - pad) && price <= (ctx.visible_high + pad);
  }
  return out;
}

// Build a study-level warning when some/all of its levels sit off the visible scale.
// Only fires when we actually have visible-range data (in_visible_range is a boolean).
export function offScaleWarning(annotated, ctx) {
  const scoped = annotated.filter(l => typeof l.in_visible_range === 'boolean');
  if (scoped.length === 0) return { off_scale_count: 0 };
  const off = scoped.filter(l => l.in_visible_range === false);
  if (off.length === 0) return { off_scale_count: 0 };
  const priceNote = ctx?.current_price != null ? ` (price is ~${ctx.current_price})` : '';
  const warning = off.length === scoped.length
    ? `All ${scoped.length} level(s) are off the visible price scale${priceNote} — likely stale/unusable at the current price.`
    : `${off.length} of ${scoped.length} level(s) are off the visible price scale${priceNote}.`;
  return { off_scale_count: off.length, warning };
}

export async function getOhlcv({ count, summary } = {}) {
  const limit = Math.min(count || 100, MAX_OHLCV_BARS);
  let data;
  try {
    data = await evaluate(`
      (function() {
        var bars = ${BARS_PATH};
        if (!bars || typeof bars.lastIndex !== 'function') return null;
        var result = [];
        var end = bars.lastIndex();
        var start = Math.max(bars.firstIndex(), end - ${limit} + 1);
        for (var i = start; i <= end; i++) {
          var v = bars.valueAt(i);
          if (v) result.push({time: v[0], open: v[1], high: v[2], low: v[3], close: v[4], volume: v[5] || 0});
        }
        return {bars: result, total_bars: bars.size(), source: 'direct_bars'};
      })()
    `);
  } catch { data = null; }

  if (!data || !data.bars || data.bars.length === 0) {
    throw new Error('Could not extract OHLCV data. The chart may still be loading.');
  }

  if (summary) {
    const bars = data.bars;
    const highs = bars.map(b => b.high);
    const lows = bars.map(b => b.low);
    const volumes = bars.map(b => b.volume);
    const first = bars[0];
    const last = bars[bars.length - 1];
    return {
      success: true, bar_count: bars.length,
      period: { from: first.time, to: last.time },
      open: first.open, close: last.close,
      high: Math.max(...highs), low: Math.min(...lows),
      range: Math.round((Math.max(...highs) - Math.min(...lows)) * 100) / 100,
      change: Math.round((last.close - first.open) * 100) / 100,
      change_pct: Math.round(((last.close - first.open) / first.open) * 10000) / 100 + '%',
      avg_volume: Math.round(volumes.reduce((a, b) => a + b, 0) / volumes.length),
      last_5_bars: bars.slice(-5),
    };
  }

  return { success: true, bar_count: data.bars.length, total_available: data.total_bars, source: data.source, bars: data.bars };
}

export async function getIndicator({ entity_id }) {
  const data = await evaluate(`
    (function() {
      var api = ${CHART_API};
      var study = api.getStudyById(${safeString(entity_id)});
      if (!study) return { error: 'Study not found: ' + ${safeString(entity_id)} };
      var result = { name: null, inputs: null, visible: null };
      try { result.visible = study.isVisible(); } catch(e) {}
      try { result.inputs = study.getInputValues(); } catch(e) { result.inputs_error = e.message; }
      return result;
    })()
  `);

  if (data?.error) throw new Error(data.error);

  let inputs = data?.inputs;
  if (Array.isArray(inputs)) {
    inputs = inputs.filter(inp => {
      if (inp.id === 'text' && typeof inp.value === 'string' && inp.value.length > 200) return false;
      if (typeof inp.value === 'string' && inp.value.length > 500) return false;
      return true;
    });
  }
  return { success: true, entity_id, visible: data?.visible, inputs };
}

export async function getStrategyResults() {
  const results = await evaluate(`
    (function() {
      try {
        var chart = ${CHART_API}._chartWidget;
        var sources = chart.model().model().dataSources();
        var strat = null;
        for (var i = 0; i < sources.length; i++) {
          var s = sources[i];
          if (s.metaInfo && s.metaInfo().is_price_study === false && (s.reportData || s.performance)) { strat = s; break; }
        }
        if (!strat) return {metrics: {}, source: 'internal_api', error: 'No strategy found on chart. Add a strategy indicator first.'};
        var metrics = {};
        if (strat.reportData) {
          var rd = typeof strat.reportData === 'function' ? strat.reportData() : strat.reportData;
          if (rd && typeof rd === 'object') {
            if (typeof rd.value === 'function') rd = rd.value();
            if (rd) { var keys = Object.keys(rd); for (var k = 0; k < keys.length; k++) { var val = rd[keys[k]]; if (val !== null && val !== undefined && typeof val !== 'function') metrics[keys[k]] = val; } }
          }
        }
        if (Object.keys(metrics).length === 0 && strat.performance) {
          var perf = strat.performance();
          if (perf && typeof perf.value === 'function') perf = perf.value();
          if (perf && typeof perf === 'object') { var pkeys = Object.keys(perf); for (var p = 0; p < pkeys.length; p++) { var pval = perf[pkeys[p]]; if (pval !== null && pval !== undefined && typeof pval !== 'function') metrics[pkeys[p]] = pval; } }
        }
        return {metrics: metrics, source: 'internal_api'};
      } catch(e) { return {metrics: {}, source: 'internal_api', error: e.message}; }
    })()
  `);
  return { success: true, metric_count: Object.keys(results?.metrics || {}).length, source: results?.source, metrics: results?.metrics || {}, error: results?.error };
}

export async function getTrades({ max_trades } = {}) {
  const limit = Math.min(max_trades || 20, MAX_TRADES);
  const trades = await evaluate(`
    (function() {
      try {
        var chart = ${CHART_API}._chartWidget;
        var sources = chart.model().model().dataSources();
        var strat = null;
        for (var i = 0; i < sources.length; i++) {
          var s = sources[i];
          if (s.metaInfo && s.metaInfo().is_price_study === false && (s.ordersData || s.reportData)) { strat = s; break; }
        }
        if (!strat) return {trades: [], source: 'internal_api', error: 'No strategy found on chart.'};
        var orders = null;
        if (strat.ordersData) { orders = typeof strat.ordersData === 'function' ? strat.ordersData() : strat.ordersData; if (orders && typeof orders.value === 'function') orders = orders.value(); }
        if (!orders || !Array.isArray(orders)) {
          if (strat._orders) orders = strat._orders;
          else if (strat.tradesData) { orders = typeof strat.tradesData === 'function' ? strat.tradesData() : strat.tradesData; if (orders && typeof orders.value === 'function') orders = orders.value(); }
        }
        if (!orders || !Array.isArray(orders)) return {trades: [], source: 'internal_api', error: 'ordersData() returned non-array.'};
        var result = [];
        for (var t = 0; t < Math.min(orders.length, ${limit}); t++) {
          var o = orders[t];
          if (typeof o === 'object' && o !== null) {
            var trade = {};
            var okeys = Object.keys(o);
            for (var k = 0; k < okeys.length; k++) { var v = o[okeys[k]]; if (v !== null && v !== undefined && typeof v !== 'function' && typeof v !== 'object') trade[okeys[k]] = v; }
            result.push(trade);
          }
        }
        return {trades: result, source: 'internal_api'};
      } catch(e) { return {trades: [], source: 'internal_api', error: e.message}; }
    })()
  `);
  return { success: true, trade_count: trades?.trades?.length || 0, source: trades?.source, trades: trades?.trades || [], error: trades?.error };
}

export async function getEquity() {
  const equity = await evaluate(`
    (function() {
      try {
        var chart = ${CHART_API}._chartWidget;
        var sources = chart.model().model().dataSources();
        var strat = null;
        for (var i = 0; i < sources.length; i++) {
          var s = sources[i];
          if (s.metaInfo && s.metaInfo().is_price_study === false && (s.reportData || s.performance)) { strat = s; break; }
        }
        if (!strat) return {data: [], source: 'internal_api', error: 'No strategy found on chart.'};
        var data = [];
        if (strat.equityData) {
          var eq = typeof strat.equityData === 'function' ? strat.equityData() : strat.equityData;
          if (eq && typeof eq.value === 'function') eq = eq.value();
          if (Array.isArray(eq)) data = eq;
        }
        if (data.length === 0 && strat.bars) {
          var bars = typeof strat.bars === 'function' ? strat.bars() : strat.bars;
          if (bars && typeof bars.lastIndex === 'function') {
            var end = bars.lastIndex(); var start = bars.firstIndex();
            for (var i = start; i <= end; i++) { var v = bars.valueAt(i); if (v) data.push({time: v[0], equity: v[1], drawdown: v[2] || null}); }
          }
        }
        if (data.length === 0) {
          var perfData = {};
          if (strat.performance) {
            var perf = strat.performance();
            if (perf && typeof perf.value === 'function') perf = perf.value();
            if (perf && typeof perf === 'object') { var pkeys = Object.keys(perf); for (var p = 0; p < pkeys.length; p++) { if (/equity|drawdown|profit|net/i.test(pkeys[p])) perfData[pkeys[p]] = perf[pkeys[p]]; } }
          }
          if (Object.keys(perfData).length > 0) return {data: [], equity_summary: perfData, source: 'internal_api', note: 'Full equity curve not available via API; equity summary metrics returned instead.'};
        }
        return {data: data, source: 'internal_api'};
      } catch(e) { return {data: [], source: 'internal_api', error: e.message}; }
    })()
  `);
  return { success: true, data_points: equity?.data?.length || 0, source: equity?.source, data: equity?.data || [], equity_summary: equity?.equity_summary, note: equity?.note, error: equity?.error };
}

export async function getQuote({ symbol, _deps } = {}) {
  const ev = _deps?.evaluate || evaluate;
  const evAsync = _deps?.evaluateAsync || evaluateAsync;
  // The chart holds bars for ONE symbol only. If the caller asks for a DIFFERENT
  // symbol, reading chart bars would silently return the wrong instrument — so we
  // detect that case and fetch a real snapshot from TradingView's quote endpoint
  // instead (same-origin from the chart page; does not disturb the active chart).
  const activeSym = await ev(
    `(function(){ try { return String(${CHART_API}.symbol()); } catch(e){ return ''; } })()`
  );
  const reqSym = symbol ? String(symbol) : '';
  const norm = (x) => String(x).toUpperCase();
  const tail = (x) => norm(x).split(':').pop();
  const sameSymbol = !reqSym
    || norm(reqSym) === norm(activeSym)
    || norm(activeSym).endsWith(':' + norm(reqSym))
    || tail(activeSym) === tail(reqSym);

  if (reqSym && !sameSymbol) {
    const snap = await evAsync(`
      (async function(){
        try {
          var url = 'https://scanner.tradingview.com/symbol?symbol=' + encodeURIComponent(${safeString(reqSym)})
            + '&fields=' + encodeURIComponent('close,open,high,low,volume,change,change_abs,description,exchange,type')
            + '&no_404=true';
          var r = await fetch(url, { credentials: 'omit' });
          if (!r.ok) return { __error: 'HTTP ' + r.status };
          return await r.json();
        } catch(e) { return { __error: String((e && e.message) || e) }; }
      })()
    `);
    if (!snap || snap.__error != null || snap.close == null) {
      throw new Error(
        `Could not retrieve quote for "${reqSym}"` +
        (snap && snap.__error ? ` (${snap.__error})` : '') +
        `. Active chart is "${activeSym}". Cross-symbol quotes use TradingView's snapshot API ` +
        `and need an exchange-qualified symbol (e.g. TVC:DXY, TVC:US10Y, OANDA:XAUUSD).`
      );
    }
    return {
      success: true, symbol: reqSym, source: 'snapshot',
      open: snap.open, high: snap.high, low: snap.low, close: snap.close, last: snap.close,
      change: snap.change, change_abs: snap.change_abs, volume: snap.volume,
      description: snap.description, exchange: snap.exchange, type: snap.type,
    };
  }

  const data = await ev(`
    (function() {
      var api = ${CHART_API};
      var sym = ${safeString(symbol || '')};
      if (!sym) { try { sym = api.symbol(); } catch(e) {} }
      if (!sym) { try { sym = api.symbolExt().symbol; } catch(e) {} }
      var ext = {};
      try { ext = api.symbolExt() || {}; } catch(e) {}
      var bars = ${BARS_PATH};
      var quote = { symbol: sym };
      if (bars && typeof bars.lastIndex === 'function') {
        var last = bars.valueAt(bars.lastIndex());
        if (last) { quote.time = last[0]; quote.open = last[1]; quote.high = last[2]; quote.low = last[3]; quote.close = last[4]; quote.last = last[4]; quote.volume = last[5] || 0; }
      }
      try {
        var bidEl = document.querySelector('[class*="bid"] [class*="price"], [class*="dom-"] [class*="bid"]');
        var askEl = document.querySelector('[class*="ask"] [class*="price"], [class*="dom-"] [class*="ask"]');
        if (bidEl) quote.bid = parseFloat(bidEl.textContent.replace(/[^0-9.\\-]/g, ''));
        if (askEl) quote.ask = parseFloat(askEl.textContent.replace(/[^0-9.\\-]/g, ''));
      } catch(e) {}
      try {
        var hdr = document.querySelector('[class*="headerRow"] [class*="last-"]');
        if (hdr) { var hdrPrice = parseFloat(hdr.textContent.replace(/[^0-9.\\-]/g, '')); if (!isNaN(hdrPrice)) quote.header_price = hdrPrice; }
      } catch(e) {}
      if (ext.description) quote.description = ext.description;
      if (ext.exchange) quote.exchange = ext.exchange;
      if (ext.type) quote.type = ext.type;
      return quote;
    })()
  `);
  if (!data || (!data.last && !data.close)) throw new Error('Could not retrieve quote. The chart may still be loading.');
  return { success: true, source: 'chart', ...data };
}

export async function getDepth() {
  const data = await evaluate(`
    (function() {
      var domPanel = document.querySelector('[class*="depth"]')
        || document.querySelector('[class*="orderBook"]')
        || document.querySelector('[class*="dom-"]')
        || document.querySelector('[class*="DOM"]')
        || document.querySelector('[data-name="dom"]');
      if (!domPanel) return { found: false, error: 'DOM / Depth of Market panel not found.' };
      var bids = [], asks = [];
      var rows = domPanel.querySelectorAll('[class*="row"], tr');
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        var priceEl = row.querySelector('[class*="price"]');
        var sizeEl = row.querySelector('[class*="size"], [class*="volume"], [class*="qty"]');
        if (!priceEl) continue;
        var price = parseFloat(priceEl.textContent.replace(/[^0-9.\\-]/g, ''));
        var size = sizeEl ? parseFloat(sizeEl.textContent.replace(/[^0-9.\\-]/g, '')) : 0;
        if (isNaN(price)) continue;
        var rowClass = row.className || '';
        var rowHTML = row.innerHTML || '';
        if (/bid|buy/i.test(rowClass) || /bid|buy/i.test(rowHTML)) bids.push({ price, size });
        else if (/ask|sell/i.test(rowClass) || /ask|sell/i.test(rowHTML)) asks.push({ price, size });
        else if (i < rows.length / 2) asks.push({ price, size });
        else bids.push({ price, size });
      }
      if (bids.length === 0 && asks.length === 0) {
        var cells = domPanel.querySelectorAll('[class*="cell"], td');
        var prices = [];
        cells.forEach(function(c) { var val = parseFloat(c.textContent.replace(/[^0-9.\\-]/g, '')); if (!isNaN(val) && val > 0) prices.push(val); });
        if (prices.length > 0) return { found: true, raw_values: prices.slice(0, 50), bids: [], asks: [], note: 'Could not classify bid/ask levels.' };
      }
      bids.sort(function(a, b) { return b.price - a.price; });
      asks.sort(function(a, b) { return a.price - b.price; });
      var spread = null;
      if (asks.length > 0 && bids.length > 0) spread = +(asks[0].price - bids[0].price).toFixed(6);
      return { found: true, bids: bids, asks: asks, spread: spread };
    })()
  `);

  if (!data || !data.found) throw new Error(data?.error || 'DOM panel not found.');
  return { success: true, bid_levels: data.bids?.length || 0, ask_levels: data.asks?.length || 0, spread: data.spread, bids: data.bids || [], asks: data.asks || [], raw_values: data.raw_values, note: data.note };
}

export async function getStudyValues({ _deps } = {}) {
  const ev = _deps?.evaluate || evaluate;
  const data = await ev(`
    (function() {
      var chart = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget;
      var model = chart.model();
      var sources = model.model().dataSources();
      var results = [];
      for (var si = 0; si < sources.length; si++) {
        var s = sources[si];
        if (!s.metaInfo) continue;
        try {
          var meta = s.metaInfo();
          var name = meta.description || meta.shortDescription || '';
          if (!name) continue;
          var values = {};
          try {
            var dwv = s.dataWindowView();
            if (dwv) {
              var items = dwv.items();
              if (items) {
                for (var i = 0; i < items.length; i++) {
                  var item = items[i];
                  if (item._value && item._value !== '∅' && item._title) values[item._title] = item._value;
                }
              }
            }
          } catch(e) {}
          if (Object.keys(values).length > 0) results.push({ name: name, values: values });
        } catch(e) {}
      }
      return results;
    })()
  `);
  return { success: true, study_count: data?.length || 0, studies: data || [] };
}

export async function getPineLines({ study_filter, verbose, _deps } = {}) {
  const ev = _deps?.evaluate || evaluate;
  const filter = study_filter || '';
  const raw = await ev(buildGraphicsJS('dwglines', 'lines', filter));
  if (!raw || raw.length === 0) return withHiddenWarning({ success: true, study_count: 0, studies: [] }, filter, ev);

  const ctx = await getPriceContext(ev);
  const studies = raw.map(s => {
    const hLevels = [];
    const seen = {};
    const allLines = [];
    for (const item of s.items) {
      const v = item.raw;
      const y1 = v.y1 != null ? Math.round(v.y1 * 100) / 100 : null;
      const y2 = v.y2 != null ? Math.round(v.y2 * 100) / 100 : null;
      if (verbose) allLines.push({ id: item.id, y1, y2, x1: v.x1, x2: v.x2, horizontal: v.y1 === v.y2, style: v.st, width: v.w, color: v.ci });
      if (y1 != null && v.y1 === v.y2 && !seen[y1]) { hLevels.push(y1); seen[y1] = true; }
    }
    hLevels.sort((a, b) => b - a);
    const levels = hLevels.map(price => ({ price, ...annotatePrice(price, ctx) }));
    const result = { name: s.name, total_lines: s.count, horizontal_levels: hLevels, levels, ...offScaleWarning(levels, ctx) };
    if (verbose) result.all_lines = allLines;
    return result;
  });
  return { success: true, study_count: studies.length, price_context: ctx, studies };
}

export async function getPineLabels({ study_filter, max_labels, verbose, _deps } = {}) {
  const ev = _deps?.evaluate || evaluate;
  const filter = study_filter || '';
  const raw = await ev(buildGraphicsJS('dwglabels', 'labels', filter));
  if (!raw || raw.length === 0) return withHiddenWarning({ success: true, study_count: 0, studies: [] }, filter, ev);

  const ctx = await getPriceContext(ev);
  const limit = max_labels || 50;
  const studies = raw.map(s => {
    let labels = s.items.map(item => {
      const v = item.raw;
      const text = v.t || '';
      const price = v.y != null ? Math.round(v.y * 100) / 100 : null;
      const dist = price != null ? annotatePrice(price, ctx) : {};
      if (verbose) return { id: item.id, text, price, ...dist, x: v.x, yloc: v.yl, size: v.sz, textColor: v.tci, color: v.ci };
      return { text, price, ...dist };
    }).filter(l => l.text || l.price != null);
    if (labels.length > limit) labels = labels.slice(-limit);
    return { name: s.name, total_labels: s.count, showing: labels.length, labels };
  });
  return { success: true, study_count: studies.length, price_context: ctx, studies };
}

export async function getPineTables({ study_filter, _deps } = {}) {
  const ev = _deps?.evaluate || evaluate;
  const filter = study_filter || '';
  const raw = await ev(buildGraphicsJS('dwgtablecells', 'tableCells', filter));
  if (!raw || raw.length === 0) return withHiddenWarning({ success: true, study_count: 0, studies: [] }, filter, ev);

  const studies = raw.map(s => {
    const tables = {};
    for (const item of s.items) {
      const v = item.raw;
      const tid = v.tid || 0;
      if (!tables[tid]) tables[tid] = {};
      if (!tables[tid][v.row]) tables[tid][v.row] = {};
      tables[tid][v.row][v.col] = v.t || '';
    }
    const tableList = Object.entries(tables).map(([tid, rows]) => {
      const rowNums = Object.keys(rows).map(Number).sort((a, b) => a - b);
      const formatted = rowNums.map(rn => {
        const cols = rows[rn];
        const colNums = Object.keys(cols).map(Number).sort((a, b) => a - b);
        return colNums.map(cn => cols[cn]).filter(Boolean).join(' | ');
      }).filter(Boolean);
      return { rows: formatted };
    });
    return { name: s.name, tables: tableList };
  });
  return { success: true, study_count: studies.length, studies };
}

export async function getPineBoxes({ study_filter, verbose, _deps } = {}) {
  const ev = _deps?.evaluate || evaluate;
  const filter = study_filter || '';
  const raw = await ev(buildGraphicsJS('dwgboxes', 'boxes', filter));
  if (!raw || raw.length === 0) return withHiddenWarning({ success: true, study_count: 0, studies: [] }, filter, ev);

  const ctx = await getPriceContext(ev);
  const studies = raw.map(s => {
    const zones = [];
    const seen = {};
    const allBoxes = [];
    for (const item of s.items) {
      const v = item.raw;
      const high = v.y1 != null && v.y2 != null ? Math.round(Math.max(v.y1, v.y2) * 100) / 100 : null;
      const low = v.y1 != null && v.y2 != null ? Math.round(Math.min(v.y1, v.y2) * 100) / 100 : null;
      if (verbose) allBoxes.push({ id: item.id, high, low, x1: v.x1, x2: v.x2, borderColor: v.c, bgColor: v.bc });
      if (high != null && low != null) { const key = high + ':' + low; if (!seen[key]) { zones.push({ high, low }); seen[key] = true; } }
    }
    zones.sort((a, b) => b.high - a.high);
    // Annotate each zone by its midpoint so callers can spot zones off the live scale.
    const annotatedZones = zones.map(z => ({ ...z, ...annotatePrice(Math.round(((z.high + z.low) / 2) * 100) / 100, ctx) }));
    const off = offScaleWarning(annotatedZones, ctx);
    const result = { name: s.name, total_boxes: s.count, zones: annotatedZones, off_scale_count: off.off_scale_count };
    if (off.warning) result.warning = off.warning;
    if (verbose) result.all_boxes = allBoxes;
    return result;
  });
  return { success: true, study_count: studies.length, price_context: ctx, studies };
}
