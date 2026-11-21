import { googleNewsURL, parseGoogleNews, googleNewsSearch } from './google.mjs';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
};

const zh = googleNewsURL('AI 新闻');
check('url zh', zh.includes('hl=zh-CN') && zh.includes('ceid=CN%3Azh-Hans'), zh);
const en = googleNewsURL('RTX 5080 price');
check('url en', en.includes('hl=en-US') && en.includes('ceid=US%3Aen'));
const recent = decodeURIComponent(googleNewsURL('最近有什么 AI 新闻？'));
check('recency operator for news', recent.includes('when:7d'), recent);
check('recency does not apply to versions', !googleNewsURL('Qwen3.8 最新版本').includes('when%3A'));

const RSS = `<?xml version="1.0"?><rss><channel>
<item><title>RTX 5080 price jumps - Test Daily</title>
<link>https://news.google.com/rss/articles/abc</link>
<pubDate>Mon, 26 Oct 2026 06:49:00 GMT</pubDate>
<source url="https://example.com">Test Daily</source></item>
<item><title>no link item</title></item>
</channel></rss>`;
const items = parseGoogleNews(RSS);
check('parse count', items.length === 1, String(items.length));
check('parse fields', items[0]?.title === 'RTX 5080 price jumps - Test Daily'
  && items[0]?.snippet === 'Test Daily · 2026-10-26', JSON.stringify(items[0]));

check('parse garbage', parseGoogleNews('<rss>').length === 0);

// A ticket query must be refused before any network call.
let refused = false;
try { await googleNewsSearch('明天北京到上海的高铁 票', { timeout: 1 }); }
catch (error) { refused = /not a news query|unreachable/.test(String(error)); }
check('ticket query refused', refused);

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
