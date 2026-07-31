/**
 * Core indicator settings logic.
 */
import { evaluate, safeString } from '../connection.js';

const CHART_API = 'window.TradingViewApi._activeChartWidgetWV.value()';

// TradingView's createStudy() needs the indicator's FULL name; common short names/
// abbreviations silently add nothing. This maps the abbreviations people actually type
// to the canonical study names so callers don't have to memorize them.
const INDICATOR_ALIASES = {
  'rsi': 'Relative Strength Index',
  'ema': 'Moving Average Exponential',
  'sma': 'Moving Average',
  'ma': 'Moving Average',
  'wma': 'Moving Average Weighted',
  'vwma': 'Moving Average Volume Weighted',
  'bb': 'Bollinger Bands',
  'bollinger': 'Bollinger Bands',
  'bollinger bands': 'Bollinger Bands',
  'macd': 'MACD',
  'vwap': 'VWAP',
  'atr': 'Average True Range',
  'adx': 'Average Directional Index',
  'stoch': 'Stochastic',
  'stochastic': 'Stochastic',
  'stoch rsi': 'Stochastic RSI',
  'stochrsi': 'Stochastic RSI',
  'cci': 'Commodity Channel Index',
  'obv': 'On Balance Volume',
  'mfi': 'Money Flow Index',
  'roc': 'Rate Of Change',
  'vol': 'Volume',
  'volume': 'Volume',
  'supertrend': 'Supertrend',
  'ichimoku': 'Ichimoku Cloud',
  'psar': 'Parabolic SAR',
  'parabolic sar': 'Parabolic SAR',
  'pivot': 'Pivot Points Standard',
  'pivots': 'Pivot Points Standard',
};

// Resolve an indicator name/abbreviation to its canonical TradingView study name.
// Exact (case-insensitive) alias match only — anything unrecognized is returned
// unchanged so full names and custom indicators pass straight through.
export function resolveIndicatorName(name) {
  if (!name) return name;
  return INDICATOR_ALIASES[String(name).trim().toLowerCase()] || name;
}

export async function setInputs({ entity_id, inputs: inputsRaw }) {
  const inputs = inputsRaw ? (typeof inputsRaw === 'string' ? JSON.parse(inputsRaw) : inputsRaw) : undefined;
  if (!entity_id) throw new Error('entity_id is required. Use chart_get_state to find study IDs.');
  if (!inputs || typeof inputs !== 'object' || Object.keys(inputs).length === 0) {
    throw new Error('inputs must be a non-empty object, e.g. { length: 50 }');
  }

  const inputsJson = JSON.stringify(inputs);

  const result = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var study = chart.getStudyById(${safeString(entity_id)});
      if (!study) return { error: 'Study not found: ' + ${safeString(entity_id)} };
      var currentInputs = study.getInputValues();
      var overrides = ${inputsJson};
      var updatedKeys = {};
      for (var i = 0; i < currentInputs.length; i++) {
        if (overrides.hasOwnProperty(currentInputs[i].id)) {
          currentInputs[i].value = overrides[currentInputs[i].id];
          updatedKeys[currentInputs[i].id] = overrides[currentInputs[i].id];
        }
      }
      study.setInputValues(currentInputs);
      return { updated_inputs: updatedKeys };
    })()
  `);

  if (result && result.error) throw new Error(result.error);
  return { success: true, entity_id, updated_inputs: result.updated_inputs };
}

export async function toggleVisibility({ entity_id, visible }) {
  if (!entity_id) throw new Error('entity_id is required. Use chart_get_state to find study IDs.');
  if (typeof visible !== 'boolean') throw new Error('visible must be a boolean (true or false)');

  const result = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var study = chart.getStudyById(${safeString(entity_id)});
      if (!study) return { error: 'Study not found: ' + ${safeString(entity_id)} };
      study.setVisible(${visible});
      var actualVisible = study.isVisible();
      return { visible: actualVisible };
    })()
  `);

  if (result && result.error) throw new Error(result.error);
  return { success: true, entity_id, visible: result.visible };
}
