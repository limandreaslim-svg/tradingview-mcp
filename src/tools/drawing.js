import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/drawing.js';

export function registerDrawingTools(server) {
  server.tool('draw_shape', 'Draw a shape/line on the chart', {
    shape: z.string().describe('Shape type: horizontal_line, vertical_line, trend_line, rectangle, text'),
    point: z.object({ time: z.coerce.number(), price: z.coerce.number() }).describe('{ time: unix_timestamp, price: number }'),
    point2: z.object({ time: z.coerce.number(), price: z.coerce.number() }).optional().describe('Second point for two-point shapes (trend_line, rectangle)'),
    overrides: z.string().optional().describe('JSON string of style overrides (e.g., \'{"linecolor": "#ff0000", "linewidth": 2}\')'),
    text: z.string().optional().describe('Text content for text shapes'),
  }, async ({ shape, point, point2, overrides, text }) => {
    try { return jsonResult(await core.drawShape({ shape, point, point2, overrides, text })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('draw_list', 'List all shapes/drawings on the chart. Hand-drawn horizontal lines are annotated with price, distance_pct from current price, and in_visible_range, with an off-scale warning for stale levels on a dead scale.', {}, async () => {
    try { return jsonResult(await core.listDrawings()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('draw_clear', 'Remove drawings from the chart. DESTRUCTIVE and not undoable. scope="all" wipes EVERY drawing (including hand-drawn analysis) and requires confirm=true. Use scope="horizontal_lines" or scope="by_name" (with name_filter) to remove only a subset.', {
    scope: z.enum(['all', 'horizontal_lines', 'by_name']).optional().describe('Which drawings to remove (default "all"). "all" requires confirm=true.'),
    confirm: z.coerce.boolean().optional().describe('Required true when scope="all" — guards against accidentally wiping every drawing.'),
    name_filter: z.string().optional().describe('Substring matched (case-insensitive) against drawing names. Required when scope="by_name".'),
  }, async ({ scope, confirm, name_filter }) => {
    try { return jsonResult(await core.clearDrawings({ scope, confirm, name_filter })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('draw_remove_one', 'Remove a specific drawing by entity ID', {
    entity_id: z.string().describe('Entity ID of the drawing to remove (from draw_list)'),
  }, async ({ entity_id }) => {
    try { return jsonResult(await core.removeOne({ entity_id })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('draw_get_properties', 'Get properties and points of a specific drawing', {
    entity_id: z.string().describe('Entity ID of the drawing (from draw_list)'),
  }, async ({ entity_id }) => {
    try { return jsonResult(await core.getProperties({ entity_id })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
