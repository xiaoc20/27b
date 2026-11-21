// Deterministic date and unit questions for the local 27B.
//
// A 27B gets weekday arithmetic, day counts and 斤/磅/°F conversions wrong often
// enough that the answer must not come from the model. These are closed-form
// lookups, so the router solves them before the first step and injects the
// result; anything ambiguous returns null and falls back to the tool notice.

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

// name -> { dim, factor, offset }; base = value * factor + offset, base unit is
// m (length), kg (mass), s (time), byte (data), °C (temperature).
const UNITS = {
  米: { dim: 'length', factor: 1 },
  公里: { dim: 'length', factor: 1000 },
  千米: { dim: 'length', factor: 1000 },
  km: { dim: 'length', factor: 1000 },
  里: { dim: 'length', factor: 500 },
  厘米: { dim: 'length', factor: 0.01 },
  cm: { dim: 'length', factor: 0.01 },
  毫米: { dim: 'length', factor: 0.001 },
  mm: { dim: 'length', factor: 0.001 },
  英里: { dim: 'length', factor: 1609.344 },
  mile: { dim: 'length', factor: 1609.344 },
  miles: { dim: 'length', factor: 1609.344 },
  英尺: { dim: 'length', factor: 0.3048 },
  ft: { dim: 'length', factor: 0.3048 },
  英寸: { dim: 'length', factor: 0.0254 },
  inch: { dim: 'length', factor: 0.0254 },
  海里: { dim: 'length', factor: 1852 },

  公斤: { dim: 'mass', factor: 1 },
  千克: { dim: 'mass', factor: 1 },
  kg: { dim: 'mass', factor: 1 },
  斤: { dim: 'mass', factor: 0.5 },
  克: { dim: 'mass', factor: 0.001 },
  吨: { dim: 'mass', factor: 1000 },
  磅: { dim: 'mass', factor: 0.45359237 },
  lb: { dim: 'mass', factor: 0.45359237 },
  lbs: { dim: 'mass', factor: 0.45359237 },
  盎司: { dim: 'mass', factor: 0.028349523125 },
  oz: { dim: 'mass', factor: 0.028349523125 },

  秒: { dim: 'time', factor: 1 },
  分钟: { dim: 'time', factor: 60 },
  小时: { dim: 'time', factor: 3600 },
  天: { dim: 'time', factor: 86400 },
  周: { dim: 'time', factor: 604800 },
  星期: { dim: 'time', factor: 604800 },

  B: { dim: 'data', factor: 1 },
  KB: { dim: 'data', factor: 1024 },
  MB: { dim: 'data', factor: 1024 ** 2 },
  GB: { dim: 'data', factor: 1024 ** 3 },
  TB: { dim: 'data', factor: 1024 ** 4 },
  KiB: { dim: 'data', factor: 1024 },
  MiB: { dim: 'data', factor: 1024 ** 2 },
  GiB: { dim: 'data', factor: 1024 ** 3 },
  TiB: { dim: 'data', factor: 1024 ** 4 },

  摄氏度: { dim: 'temp', factor: 1, offset: 0 },
  '°c': { dim: 'temp', factor: 1, offset: 0 },
  '℃': { dim: 'temp', factor: 1, offset: 0 },
  华氏度: { dim: 'temp', factor: 5 / 9, offset: -160 / 9 },
  '°f': { dim: 'temp', factor: 5 / 9, offset: -160 / 9 },
  '℉': { dim: 'temp', factor: 5 / 9, offset: -160 / 9 },
  开尔文: { dim: 'temp', factor: 1, offset: -273.15 },
  K: { dim: 'temp', factor: 1, offset: -273.15 },
};

function fmt(n) {
  if (!Number.isFinite(n)) return '';
  const rounded = Math.round(n * 1e4) / 1e4;
  if (Number.isInteger(rounded)) return rounded.toLocaleString('en-US');
  return String(rounded);
}

function unitHits(lower) {
  const names = Object.keys(UNITS).sort((a, b) => b.length - a.length);
  const hits = [];
  for (const name of names) {
    const needle = name.toLowerCase();
    let at = lower.indexOf(needle);
    while (at >= 0) {
      const overlaps = hits.some((hit) => at < hit.at + hit.len && hit.at < at + needle.length);
      if (!overlaps) hits.push({ name, at, len: needle.length });
      at = lower.indexOf(needle, at + needle.length);
    }
  }
  return hits.sort((a, b) => a.at - b.at);
}

function parseDate(text) {
  const m = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/.exec(text);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date;
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function todayUtc() {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

/** Weekday of one date, and/or the day gap between two dates. */
export function solveDate(text) {
  const raw = String(text ?? '');
  if (!/(?:19|20)\d{2}/.test(raw)) return null;
  const first = parseDate(raw);
  if (!first) return null;
  // A second date can appear after the first; strip it before re-searching.
  const rest = raw.replace(/(?:19|20)\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?/, ' ');
  const second = parseDate(rest);

  if (/星期几|周几|礼拜几|what day/i.test(raw)) {
    const weekday = WEEKDAYS[first.getUTCDay()];
    return { expression: `${isoDate(first)} ${weekday}`, value: first.getUTCDay(),
      text: `${isoDate(first)} 是${weekday}` };
  }

  const wantsDays = /多少天|几天|相差|间隔|相距|还有多少天|多少日|days? between/i.test(raw);
  if (!wantsDays) return null;
  // With one explicit date, the other side is today/明天/昨天; "距离 2026-12-31
  // 还有多少天" must count forward, so the pair is ordered before subtracting.
  const anchor = second ? null : (/明天/.test(raw) ? addDays(todayUtc(), 1)
    : /昨天/.test(raw) ? addDays(todayUtc(), -1)
      : /今天|现在|今日|today|now/i.test(raw) ? todayUtc() : null);
  const other = second ?? anchor;
  if (!other) return null;
  const [from, to] = first <= other ? [first, other] : [other, first];
  const days = Math.round((to - from) / 86400000);
  const relation = `${isoDate(from)} 到 ${isoDate(to)}`;
  return { expression: `${relation} 相差 ${days} 天`, value: days, text: `${relation} 相差 ${days} 天` };
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 86400000);
}

// A bare 度 only means Celsius when the question contrasts it with Fahrenheit.
const TEMP_CONTEXT = /华氏|℉|°\s?f|degrees?\s*f/i;
function normalizeTemperature(raw) {
  if (!TEMP_CONTEXT.test(raw)) return raw;
  return raw
    .replace(/(\d+(?:\.\d+)?)\s*度(?!华)/g, '$1摄氏度')
    .replace(/多少度/g, '多少摄氏度');
}

/** Convert a quantity between two units of the same dimension. */
export function solveUnit(text) {
  const raw = normalizeTemperature(String(text ?? ''));
  // Without a conversion word, "16GB 显卡" or "4K 视频" must not be treated as
  // a unit question; both units and a request to compare them are required.
  if (!/等于|换算|折合|是多少|多少|几|转成|换成|convert/i.test(raw)) return null;
  const lower = raw.toLowerCase();
  const hits = unitHits(lower);
  if (hits.length < 2) return null;

  // Prefer the first pair that shares a dimension.
  let from = null;
  let to = null;
  for (let i = 0; i < hits.length && !from; i++) {
    for (let j = i + 1; j < hits.length; j++) {
      const a = UNITS[hits[i].name];
      const b = UNITS[hits[j].name];
      if (a.dim === b.dim && hits[i].name !== hits[j].name) {
        from = { ...hits[i], unit: a };
        to = { ...hits[j], unit: b };
        break;
      }
    }
  }
  if (!from || !to) return null;

  // The quantity must sit immediately before the source unit.
  const before = raw.slice(Math.max(0, from.at - 24), from.at);
  const qty = /(\d[\d,]*(?:\.\d+)?)\s*[^\d\s]{0,3}$/.exec(before);
  if (!qty) return null;
  const value = Number(qty[1].replace(/,/g, ''));
  if (!Number.isFinite(value)) return null;

  const base = value * from.unit.factor + (from.unit.offset ?? 0);
  const result = (base - (to.unit.offset ?? 0)) / to.unit.factor;
  const fromName = from.name;
  const toName = to.name;
  return { expression: `${fmt(value)} ${fromName} → ${toName}`, value: result,
    text: `${fmt(value)} ${fromName} = ${fmt(result)} ${toName}` };
}

/** Date or unit question, in one call. */
export function calc(text) {
  return solveDate(text) ?? solveUnit(text);
}

export { UNITS };
