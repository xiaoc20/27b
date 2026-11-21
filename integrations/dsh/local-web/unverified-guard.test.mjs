import { isWebEvidence, needsVerification } from './unverified-guard.mjs';

const cases = [
  // [freshness, webEvidence, answer, expected]
  ['unverified', 0, '今天美元兑人民币约 1 美元 = 6.6668 元。', true],
  ['unverified', 0, 'RTX 5080 笔记本现在价格大约 16999 元。', true],
  ['unverified', 0, '最新版本是 v3.8.1，发布于 2026 年 8 月。', true],
  ['unverified', 1, '今天美元兑人民币约 1 美元 = 6.6668 元。', false],
  ['prefetched', 0, '今天美元兑人民币约 1 美元 = 6.6668 元。', false],
  ['unverified', 0, '我无法确认当前汇率，建议查询银行牌价。', false],
  ['unverified', 0, '没能查到今天的比特币价格，搜索接口都失败了。', false],
  ['unverified', 0, '今天（2026年10月28日）的汇率需要查证。', false],
  ['unverified', 0, '用 Map 实现 LRU，访问时 delete 再 set 即可。', false],
  ['unverified', 0, 'const answer = 42; // code has numbers but no claim', false],
  ['unverified', 0, '该版本发布于 2026-09-01。', true],
  ['unverified', 0, '股价目前是 128.4 美元。', true],
  ['unverified', 0, '', false],
];

let failed = 0;
for (const [freshness, webEvidence, answer, expected] of cases) {
  const got = needsVerification({ freshness, webEvidence, answer });
  const ok = got === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${got} expected ${expected} :: ${answer.slice(0, 50)}`);
}
const EVIDENCE = [
  // [tool name, arguments, expected]
  ['web_search', '{}', true],
  ['web_fetch', '{"url":"https://example.com"}', true],
  ['browser_open', '{"url":"https://example.com"}', true],
  ['pwsh', '{"command":"curl.exe -s https://api.binance.com/api/v3/ticker/price"}', true],
  ['pwsh', '{"command":"Invoke-RestMethod -Uri https://api.coingecko.com/x"}', true],
  ['pwsh', '{"command":"echo hello"}', false],
  ['bash', '{"command":"python -c 1"}', false],
  ['todo_write', '{}', false],
  ['read_file', '{"path":"notes.txt"}', false],
];

for (const [name, args, expected] of EVIDENCE) {
  const got = isWebEvidence({ name, arguments: args });
  const ok = got === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} evidence ${name} -> ${got} expected ${expected}`);
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
