import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/news.js';

export function registerNewsTools(server) {
  server.tool('data_get_news', 'Retrieve structured news headlines from TradingView (title, source, timestamp, url, related symbols). Scope by a single `symbol`, several `symbols` (fanned out + merged), a `drivers` bundle that covers an instrument AND what moves it (gold=XAUUSD+DXY+US10Y), and/or a `category` (economic/index/forex/...). Omit all for top market news. Multi-scope results are deduped, sorted newest-first, and each item is tagged with matched_scopes. Headlines only, not full articles. Times in UTC + tz (default JST); lang default en.', {
    symbol: z.string().optional().describe('Single symbol to scope headlines (e.g. "XAUUSD", "GBPJPY", "OANDA:GBPUSD"). Bare symbols get an exchange prefix auto-added.'),
    symbols: z.array(z.string()).optional().describe('Multiple symbols to cover in one call; each is fetched and the results merged + deduped (e.g. ["XAUUSD","TVC:DXY","TVC:US10Y"]).'),
    drivers: z.enum(['gold', 'xauusd', 'gbpusd', 'gbpjpy']).optional().describe('Convenience bundle covering an instrument AND its drivers. gold/xauusd = XAUUSD + DXY (dollar) + US10Y (yields); gbpusd = GBPUSD + DXY + US10Y; gbpjpy = GBPJPY + DXY. Use this to get "what moves gold", not just "news tagged gold".'),
    category: z.enum(['base', 'economic', 'index', 'forex', 'futures', 'stock']).optional().describe('Add a topic feed as an extra scope. "economic" = macro/data-release news. Combinable with symbols/drivers.'),
    max: z.coerce.number().optional().describe('Max headlines to return after merging (default 20).'),
    lang: z.string().optional().describe('Language code (default "en"; "ja" for Japanese, etc.).'),
    tz: z.string().optional().describe('IANA timezone for published_local (default "Asia/Tokyo" = JST).'),
  }, async ({ symbol, symbols, drivers, category, max, lang, tz }) => {
    try { return jsonResult(await core.getNews({ symbol, symbols, drivers, category, max, lang, tz })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
