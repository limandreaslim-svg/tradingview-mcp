/**
 * Composite chart snapshot — one call that returns the decision-relevant state of the
 * chart (symbol/timeframe, live quote, visible indicator values, and Pine-drawn
 * levels/labels) instead of forcing the caller to chain chart_get_state +
 * data_get_study_values + quote_get + data_get_pine_lines + data_get_pine_labels.
 *
 * Each section is fetched independently and failures are isolated: if one read throws
 * (e.g. no strategy on chart, or a quote endpoint hiccup), its error lands in a
 * *_error field and the rest of the snapshot still comes back.
 */
import * as chart from './chart.js';
import * as data from './data.js';

const ALL_SECTIONS = ['quote', 'studies', 'pine_lines', 'pine_labels'];

export async function getSnapshot({ include, study_filter, _deps } = {}) {
  const want = (section) => !include || (Array.isArray(include) && include.includes(section));
  const snapshot = { success: true };

  try {
    const state = await chart.getState({ _deps });
    snapshot.symbol = state.symbol;
    snapshot.timeframe = state.resolution;
    snapshot.chart_type = state.chartType;
    snapshot.indicators = state.studies;
  } catch (err) {
    snapshot.state_error = err.message;
  }

  if (want('quote')) {
    try {
      const q = await data.getQuote({ _deps });
      snapshot.quote = {
        last: q.last ?? q.close, open: q.open, high: q.high, low: q.low,
        volume: q.volume, source: q.source,
      };
    } catch (err) { snapshot.quote_error = err.message; }
  }

  if (want('studies')) {
    try {
      const s = await data.getStudyValues({ _deps });
      snapshot.studies = s.studies;
    } catch (err) { snapshot.studies_error = err.message; }
  }

  if (want('pine_lines')) {
    try {
      const lines = await data.getPineLines({ study_filter, _deps });
      snapshot.pine_lines = lines.studies;
      if (lines.price_context) snapshot.price_context = lines.price_context;
      if (lines.warning) snapshot.pine_lines_note = lines.warning;
    } catch (err) { snapshot.pine_lines_error = err.message; }
  }

  if (want('pine_labels')) {
    try {
      const labels = await data.getPineLabels({ study_filter, _deps });
      snapshot.pine_labels = labels.studies;
    } catch (err) { snapshot.pine_labels_error = err.message; }
  }

  return snapshot;
}

export { ALL_SECTIONS };
