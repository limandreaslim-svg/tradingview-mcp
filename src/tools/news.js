import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/news.js';

export function registerNewsTools(server) {
  server.tool('data_get_news', 'Retrieve structured news headlines from TradingView\'s news feed (title, source, timestamp, url, related symbols). Pass a symbol to scope it (XAUUSD, GBPJPY, or exchange-qualified like OANDA:GBPUSD); omit for top market news. Returns headlines only, not full articles. Timestamps in UTC + tz (default Asia/Tokyo / JST). lang defaults to "en" (e.g. "ja" for Japanese).', {
    symbol: z.string().optional().describe('Symbol to scope headlines (e.g. "XAUUSD", "GBPJPY", "OANDA:GBPUSD"). Bare symbols get an exchange prefix auto-added. Omit for top market news.'),
    max: z.coerce.number().optional().describe('Max headlines to return (default 20).'),
    lang: z.string().optional().describe('Language code (default "en"; "ja" for Japanese, etc.).'),
    tz: z.string().optional().describe('IANA timezone for published_local (default "Asia/Tokyo" = JST).'),
  }, async ({ symbol, max, lang, tz }) => {
    try { return jsonResult(await core.getNews({ symbol, max, lang, tz })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
