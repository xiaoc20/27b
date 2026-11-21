import { fetchFact } from 'file:///E:/ai/ninfer/integrations/dsh/local-web/facts.mjs';

const cases = [
  '现在美元兑人民币汇率多少？',
  '100 美元换多少人民币',
  '今天上海天气怎么样？',
  '比特币今天价格',
  '现在金价多少',
  '现在几点',
  '以太坊现在多少钱',
  '1990 年美元兑人民币汇率',
];

for (const text of cases) {
  const started = Date.now();
  const fact = await fetchFact(text, { timeoutMs: 8000 });
  const ms = Date.now() - started;
  console.log(`\n=== ${text} (${ms} ms) kind=${fact?.kind ?? 'null'}`);
  console.log(fact?.notice ?? '(no fact; router falls back to RSS)');
}
