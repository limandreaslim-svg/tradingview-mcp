import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/calendar.js';

export function registerCalendarTools(server) {
  server.tool('data_get_economic_calendar', 'Retrieve TradingView\'s economic / news calendar (releases, forecasts, importance). Scope it by explicit countries, or pass a trading symbol to auto-derive them (GBPJPY→GB,JP; XAUUSD→US; GBPUSD→GB,US). Times are returned in UTC and in the tz timezone (default Asia/Tokyo / JST).', {
    days: z.coerce.number().optional().describe('Rolling window size in days from `from` (default 7). Ignored if `to` is given.'),
    from: z.string().optional().describe('Start of window (ISO date/datetime). Default: now.'),
    to: z.string().optional().describe('End of window (ISO date/datetime). Overrides `days`.'),
    countries: z.array(z.string()).optional().describe('Country codes to include (e.g. ["US","GB","JP","EU"]). Omit to auto-derive from `symbol`; if neither is given, defaults to US, EU, GB, JP.'),
    symbol: z.string().optional().describe('Trading symbol to auto-scope countries (e.g. "GBPJPY", "XAUUSD", "CAPITALCOM:XAUUSD"). Ignored if `countries` is given.'),
    min_importance: z.enum(['low', 'medium', 'high']).optional().describe('Minimum importance to include (default "medium"). "high" = only major market-movers.'),
    tz: z.string().optional().describe('IANA timezone for the time_local field (default "Asia/Tokyo" = JST).'),
  }, async ({ days, from, to, countries, symbol, min_importance, tz }) => {
    try { return jsonResult(await core.getEconomicCalendar({ days, from, to, countries, symbol, min_importance, tz })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
