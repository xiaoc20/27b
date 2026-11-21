import { classify, searchQuery } from './request-router.mjs';

const cases = [
  // [text, expected fresh, expected compute, expected simple]
  ['今天上海天气怎么样？', true, false, false],
  ['RTX 5080 笔记本现在多少钱？', true, false, false],
  ['Qwen3.8 最新版本更新了什么？', true, false, false],
  ['最近有什么 AI 新闻？', true, false, false],
  ["what's the latest Node.js version?", true, false, false],
  ['现在美元兑人民币汇率多少', true, false, false],
  ['100 美元换多少人民币', true, false, false],
  ['1 万日元等于多少人民币', true, false, false],
  ['iPhone 18 什么时候上市', true, false, false],
  ['2026 年双十一什么时候开始', true, false, false],
  ['帮我查一下明天北京到上海的高铁', true, false, false],
  ['比特币今天价格', true, false, false],
  ['推荐一个 Python 的 LRU 缓存库', true, false, false],
  ['GitHub 上有没有好用的 markdown 编辑器', true, false, false],
  ['有没有开源的文本编辑器项目', true, false, false],

  ['Python 怎么合并两个字典？', false, false, false],
  ['帮我写一个带 TTL 的 LRU 缓存', false, false, false],
  ['解释一下 RAG 的原理', false, false, false],
  ['写一个查询今天天气的 Python 脚本', false, false, false],
  ['what is the difference between TCP and UDP', false, false, false],
  ['如何用 React 实现一个计数器', false, false, false],
  ['你好', false, false, true],
  ['谢谢！', false, false, true],
  ['在吗', false, false, true],
  ['帮我重构这段代码', false, false, false],

  ['12345 * 6789 等于多少', false, true, false],
  ['从 2024-01-01 到今天多少天', false, true, false],
  ['房价 320 万，首付 30%，贷款多少', false, true, false],
  ['17 的 15% 是多少', false, true, false],
  ['帮我算一下 8 个人 AA 这顿饭 1280 块', false, true, false],
];

let failed = 0;
for (const [text, fresh, compute, simple] of cases) {
  const got = classify(text);
  const ok = got.fresh === fresh && got.compute === compute && got.simple === simple;
  if (!ok) failed++;
  const marks = `${got.fresh ? 'F' : '-'}${got.compute ? 'C' : '-'}${got.simple ? 'S' : '-'}`;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${marks} ${JSON.stringify(text)}  why=${got.why} cats=${got.categories.join(',')}`);
  if (!ok) console.log(`     expected ${fresh ? 'F' : '-'}${compute ? 'C' : '-'}${simple ? 'S' : '-'}`);
}

// Query shaping: short, and no invented category words beyond a disambiguator.
const queries = [
  ['RTX 5080 笔记本现在多少钱？', ['time', 'money']],
  ['今天上海天气怎么样？', ['time', 'weather']],
  ['Qwen3.8 最新版本更新了什么？', ['time', 'release']],
];
for (const [text, cats] of queries) {
  const q = searchQuery(text, cats);
  console.log(`QUERY ${JSON.stringify(q)} (${q.length})`);
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
