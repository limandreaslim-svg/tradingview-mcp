/**
 * Core drawing logic.
 */
import { evaluate as _evaluate, getChartApi as _getChartApi, safeString, requireFinite } from '../connection.js';
import { getPriceContext, annotatePrice, offScaleWarning } from './data.js';

function _resolve(deps) {
  return { evaluate: deps?.evaluate || _evaluate, getChartApi: deps?.getChartApi || _getChartApi };
}

export async function drawShape({ shape, point, point2, overrides: overridesRaw, text, _deps }) {
  const { evaluate, getChartApi } = _resolve(_deps);
  const overrides = overridesRaw ? (typeof overridesRaw === 'string' ? JSON.parse(overridesRaw) : overridesRaw) : {};
  const apiPath = await getChartApi();
  const overridesStr = JSON.stringify(overrides || {});
  const textStr = text ? JSON.stringify(text) : '""';

  const p1time = requireFinite(point.time, 'point.time');
  const p1price = requireFinite(point.price, 'point.price');

  const before = await evaluate(`${apiPath}.getAllShapes().map(function(s) { return s.id; })`);

  if (point2) {
    const p2time = requireFinite(point2.time, 'point2.time');
    const p2price = requireFinite(point2.price, 'point2.price');
    await evaluate(`
      ${apiPath}.createMultipointShape(
        [{ time: ${p1time}, price: ${p1price} }, { time: ${p2time}, price: ${p2price} }],
        { shape: ${safeString(shape)}, overrides: ${overridesStr}, text: ${textStr} }
      )
    `);
  } else {
    await evaluate(`
      ${apiPath}.createShape(
        { time: ${p1time}, price: ${p1price} },
        { shape: ${safeString(shape)}, overrides: ${overridesStr}, text: ${textStr} }
      )
    `);
  }

  await new Promise(r => setTimeout(r, 200));
  const after = await evaluate(`${apiPath}.getAllShapes().map(function(s) { return s.id; })`);
  const newId = (after || []).find(id => !(before || []).includes(id)) || null;
  const result = { entity_id: newId };
  return { success: true, shape, entity_id: result?.entity_id };
}

export async function listDrawings({ _deps } = {}) {
  const { evaluate, getChartApi } = _resolve(_deps);
  const apiPath = await getChartApi();
  // For horizontal lines, also pull the price off the first point so the level can be
  // annotated against the live scale — manually-drawn S/R lines drift onto dead scales
  // (e.g. an old line at ~200 while the instrument trades at ~4200) and should be flagged.
  const shapes = await evaluate(`
    (function() {
      var api = ${apiPath};
      var all = api.getAllShapes();
      return all.map(function(s) {
        var out = { id: s.id, name: s.name };
        try {
          if (String(s.name || '').toLowerCase().indexOf('horizontal') !== -1) {
            var shape = api.getShapeById(s.id);
            if (shape && shape.getPoints) {
              var pts = shape.getPoints();
              if (pts && pts.length && pts[0] && pts[0].price != null) out.price = Math.round(pts[0].price * 100) / 100;
            }
          }
        } catch(e) {}
        return out;
      });
    })()
  `);

  const list = shapes || [];
  const hasPriced = list.some(s => s.price != null);
  if (!hasPriced) return { success: true, count: list.length, shapes: list };

  const ctx = await getPriceContext(evaluate);
  const annotated = list.map(s => (s.price != null ? { ...s, ...annotatePrice(s.price, ctx) } : s));
  const priced = annotated.filter(s => typeof s.in_visible_range === 'boolean');
  const result = { success: true, count: annotated.length, shapes: annotated };
  if (priced.length) {
    result.price_context = ctx;
    const off = offScaleWarning(priced, ctx);
    result.off_scale_count = off.off_scale_count;
    if (off.warning) result.warning = off.warning;
  }
  return result;
}

export async function getProperties({ entity_id, _deps }) {
  const { evaluate, getChartApi } = _resolve(_deps);
  const apiPath = await getChartApi();
  const result = await evaluate(`
    (function() {
      var api = ${apiPath};
      var eid = ${safeString(entity_id)};
      var props = { entity_id: eid };
      var shape = api.getShapeById(eid);
      if (!shape) return { error: 'Shape not found: ' + eid };
      var methods = [];
      try { for (var key in shape) { if (typeof shape[key] === 'function') methods.push(key); } props.available_methods = methods; } catch(e) {}
      try { var pts = shape.getPoints(); if (pts) props.points = pts; } catch(e) { props.points_error = e.message; }
      try { var ovr = shape.getProperties(); if (ovr) props.properties = ovr; } catch(e) {
        try { var ovr2 = shape.properties(); if (ovr2) props.properties = ovr2; } catch(e2) { props.properties_error = e2.message; }
      }
      try { props.visible = shape.isVisible(); } catch(e) {}
      try { props.locked = shape.isLocked(); } catch(e) {}
      try { props.selectable = shape.isSelectionEnabled(); } catch(e) {}
      try {
        var all = api.getAllShapes();
        for (var i = 0; i < all.length; i++) { if (all[i].id === eid) { props.name = all[i].name; break; } }
      } catch(e) {}
      return props;
    })()
  `);
  if (result?.error) throw new Error(result.error);
  return { success: true, ...result };
}

export async function removeOne({ entity_id, _deps }) {
  const { evaluate, getChartApi } = _resolve(_deps);
  const apiPath = await getChartApi();
  const result = await evaluate(`
    (function() {
      var api = ${apiPath};
      var eid = ${safeString(entity_id)};
      var before = api.getAllShapes();
      var found = false;
      for (var i = 0; i < before.length; i++) { if (before[i].id === eid) { found = true; break; } }
      if (!found) return { removed: false, error: 'Shape not found: ' + eid, available: before.map(function(s) { return s.id; }) };
      api.removeEntity(eid);
      var after = api.getAllShapes();
      var stillExists = false;
      for (var j = 0; j < after.length; j++) { if (after[j].id === eid) { stillExists = true; break; } }
      return { removed: !stillExists, entity_id: eid, remaining_shapes: after.length };
    })()
  `);
  if (result?.error) throw new Error(result.error);
  return { success: true, entity_id: result?.entity_id, removed: result?.removed, remaining_shapes: result?.remaining_shapes };
}

// Removing drawings is destructive and cannot be undone, so wiping EVERYTHING
// (scope 'all') requires an explicit confirm flag. Narrower scopes ('horizontal_lines',
// 'by_name') let callers prune a subset without risking hand-drawn analysis.
export async function clearDrawings({ scope = 'all', confirm = false, name_filter, _deps } = {}) {
  const { evaluate, getChartApi } = _resolve(_deps);
  const apiPath = await getChartApi();

  if (scope === 'all') {
    if (!confirm) {
      let count;
      try { count = await evaluate(`${apiPath}.getAllShapes().length`); } catch { count = 'all'; }
      throw new Error(
        `Refusing to remove ${count} drawing(s) without confirmation. scope="all" deletes EVERY drawing on ` +
        `the chart — including hand-drawn analysis — and cannot be undone. Re-call with confirm=true to proceed, ` +
        `or use scope="horizontal_lines" or scope="by_name" (with name_filter) to remove a subset.`
      );
    }
    await evaluate(`${apiPath}.removeAllShapes()`);
    return { success: true, scope: 'all', removed: 'all_shapes' };
  }

  if (scope === 'by_name' && !name_filter) {
    throw new Error('scope="by_name" requires name_filter (a substring matched against drawing names).');
  }
  if (scope !== 'horizontal_lines' && scope !== 'by_name') {
    throw new Error(`Unknown scope "${scope}". Use "all" (with confirm=true), "horizontal_lines", or "by_name".`);
  }

  const result = await evaluate(`
    (function() {
      var api = ${apiPath};
      var scope = ${safeString(scope)};
      var nameFilter = ${safeString(name_filter || '')}.toLowerCase();
      var all = api.getAllShapes();
      var removed = [];
      for (var i = 0; i < all.length; i++) {
        var s = all[i];
        var nm = String(s.name || '');
        var match = false;
        if (scope === 'horizontal_lines') match = nm.toLowerCase().indexOf('horizontal') !== -1;
        else if (scope === 'by_name') match = nameFilter && nm.toLowerCase().indexOf(nameFilter) !== -1;
        if (match) { try { api.removeEntity(s.id); removed.push({ id: s.id, name: nm }); } catch(e) {} }
      }
      return { removed: removed, remaining: api.getAllShapes().length };
    })()
  `);
  return {
    success: true, scope, name_filter: name_filter || null,
    removed_count: result?.removed?.length || 0, removed: result?.removed || [],
    remaining_shapes: result?.remaining,
  };
}
