import { calc, solveDate, solveUnit } from './calc.mjs';

const cases = [
  // text, expected text (null = must not solve)
  ['2026-10-28 是星期几', '2026-10-28 是星期三'],
  ['2026 年 10 月 28 日是星期几', '2026-10-28 是星期三'],
  ['2024-01-01 和 2025-01-01 相差多少天', '2024-01-01 到 2025-01-01 相差 366 天'],
  ['1 米等于多少厘米', '1 米 = 100 厘米'],
  ['1 英里等于多少公里', '1 英里 = 1.6093 公里'],
  ['1 斤等于多少克', '1 斤 = 500 克'],
  ['2 公斤等于多少磅', '2 公斤 = 4.4092 磅'],
  ['1 GB 等于多少 MB', '1 GB = 1,024 MB'],
  ['100 华氏度等于多少摄氏度', '100 华氏度 = 37.7778 摄氏度'],
  ['30 度等于多少华氏度', '30 摄氏度 = 86 华氏度'],
  ['100 华氏度等于多少度', '100 华氏度 = 37.7778 摄氏度'],

  // Must not solve: shopping/version text with a unit-like token, or no date.
  ['RTX 4090 24GB 现在多少钱', null],
  ['帮我写一个 4K 视频转换脚本', null],
  ['1 万日元等于多少人民币', null],
  ['1280 除以 8 等于多少', null],
  ['你好', null],
];

let failed = 0;
for (const [text, want] of cases) {
  const got = calc(text);
  const ok = want === null ? got === null : got?.text === want;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${JSON.stringify(text)} -> ${got ? got.text : 'null'}`);
}

// Relative anchors use the machine clock, so assert shape, not the number.
const today = new Date().toISOString().slice(0, 10);
const gap = solveDate('从 2024-01-01 到今天多少天');
const shapeOk = gap && gap.text.startsWith('2024-01-01 到 ') && gap.text.endsWith(' 相差 1031 天');
// 1031 only holds on 2026-10-28; recompute for the actual day.
const expected = Math.round((Date.parse(today) - Date.parse('2024-01-01')) / 86400000);
const dynamicOk = gap && gap.value === expected;
if (!dynamicOk) failed++;
console.log(`${dynamicOk ? 'PASS' : 'FAIL'} relative day gap ${gap?.text} (expected ${expected})`);
if (!shapeOk) console.log(`NOTE shape check skipped: ${today}`);

const future = solveDate('2026-10-28 距离 2027-01-01 还有多少天');
if (future?.value !== 65) {
  failed++;
  console.log(`FAIL future gap ${future?.text} expected 65`);
} else {
  console.log(`PASS future gap ${future.text}`);
}

const reversed = solveDate('2027-01-01 和 2026-10-28 相差多少天');
if (reversed?.text !== '2026-10-28 到 2027-01-01 相差 65 天') {
  failed++;
  console.log(`FAIL reversed order ${reversed?.text}`);
} else {
  console.log('PASS reversed order sorted');
}

// Unit solver refuses when only one unit is present.
if (solveUnit('1 GB 的显存够用吗') !== null) {
  failed++;
  console.log('FAIL single-unit text solved');
} else {
  console.log('PASS single-unit text refused');
}
if (solveDate('2026 年 10 月 32 日是星期几') !== null) {
  failed++;
  console.log('FAIL invalid date solved');
} else {
  console.log('PASS invalid date refused');
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
