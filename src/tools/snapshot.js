import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/snapshot.js';

export function registerSnapshotTools(server) {
  server.tool('chart_snapshot', 'One-call chart snapshot: symbol, timeframe, indicators, live quote, all visible study values, and Pine-drawn levels/labels (with off-scale annotations). Replaces chaining chart_get_state + data_get_study_values + quote_get + data_get_pine_lines.', {
    include: z.array(z.enum(['quote', 'studies', 'pine_lines', 'pine_labels'])).optional().describe('Sections to include (omit for all). State (symbol/timeframe/indicators) is always returned.'),
    study_filter: z.string().optional().describe('Substring to target a specific Pine indicator for the pine_lines/pine_labels sections.'),
  }, async ({ include, study_filter }) => {
    try { return jsonResult(await core.getSnapshot({ include, study_filter })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
