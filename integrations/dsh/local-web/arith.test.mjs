import { solve } from './arith.mjs';

const cases = [
  // text, expected value (null = must not solve)
  ['17 的 15% 是多少？', 2.55],
  ['1280 除以 8 等于多少？', 160],
  ['12345 * 6789 等于多少', 83810205],
  ['(3 + 4) * 5 是多少', 35],
  ['2^10 等于多少', 1024],
  ['1,280 + 720 等于多少', 2000],
  ['100 * 30% 等于多少', 30],
  ['100 的 30% 是多少', 30],
  ['320 乘以 0.85 等于多少', 272],
  ['3.5 + 4.25 是多少', 7.75],

  // Must not solve: multi-clause, dates, prose with scattered numbers.
  ['从 2024-01-01 到今天多少天', null],
  ['房价 320 万，首付 30%，贷款多少', null],
  ['帮我算一下 8 个人 AA 这顿饭 1280 块', null],
  ['17 的 15 是多少', null],
  ['你好', null],
  ['解释一下 RAG 的原理', null],
  ['1 万日元等于多少人民币', null],
  ['2026 年 3 月 5 日是星期几', null],
];

let failed = 0;
for (const [text, want] of cases) {
  const got = solve(text);
  const value = got ? got.value : null;
  const ok = want === null ? got === null : Math.abs(value - want) < 1e-9;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${JSON.stringify(text)} -> ${got ? `${got.expression} = ${value}` : 'null'}`);
}

// Formatting: integers get thousands separators, fractions stay short.
const big = solve('12345 * 6789 等于多少');
if (big && big.text !== '12345 * 6789 = 83,810,205') {
  failed++;
  console.log(`FAIL format ${big.text}`);
} else {
  console.log(`PASS format ${big?.text}`);
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
