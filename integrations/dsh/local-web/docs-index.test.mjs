import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex, searchDocs, readDoc, htmlToText, tokenize, indexStats } from './docs-index.mjs';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-index-'));
fs.writeFileSync(path.join(dir, 'rates.md'), [
  '# 汇率说明',
  '',
  '客户端通过新浪财经接口读取美元兑人民币汇率，不经过搜索引擎。',
  '如果接口失败，会退回 Google 新闻和 Bing 的网页结果。',
  '',
  '## 代理',
  '',
  '代理探测依次检查环境变量、注册表和常见端口 7897、7890。',
].join('\n'));
fs.writeFileSync(path.join(dir, 'memory.html'), [
  '<html><body><h1>显存配置</h1><p>KV 缓存使用 rk4v4，DeviceKV 为 65536。</p>',
  '<script>var hidden = "不应出现";</script></body></html>',
].join(''));

const index = buildIndex([dir]);
check('index files', index.files === 2, String(index.files));
check('index chunks', index.chunks.length >= 2, String(index.chunks.length));
check('html stripped', index.chunks.some(c => c.text.includes('rk4v4')));

const rates = searchDocs('美元兑人民币汇率', { max: 3, index });
check('search chinese', rates.results[0]?.path.endsWith('rates.md'), JSON.stringify(rates.results[0]));
check('search heading kept', rates.results[0]?.heading === '汇率说明', rates.results[0]?.heading);

const kv = searchDocs('显存 KV', { max: 3, index });
check('search html doc', kv.results.some(r => r.path.endsWith('memory.html')), JSON.stringify(kv.results.map(r => r.path)));

const stopped = tokenize('推荐一个 Python 的 LRU 缓存库');
check('stoplist bigrams', !stopped.includes('一个') && !stopped.includes('的'), JSON.stringify(stopped));
check('acronym term', stopped.includes('lru') || stopped.includes('LRU'.toLowerCase()), JSON.stringify(stopped));

const read = readDoc(path.join(dir, 'rates.md'), { start: 3, lines: 1, index });
check('read numbered', /^\s+3 客户端/.test(read.content), JSON.stringify(read.content));

let refused = false;
try { readDoc(path.join(os.tmpdir(), 'not-indexed.md'), { index }); } catch { refused = true; }
check('read outside index refused', refused);

check('html entity', htmlToText('<p>a&nbsp;b &amp; c</p>').includes('a b & c'));

// indexStats uses the cached real index; just require a sane shape.
const stats = indexStats();
check('stats shape', typeof stats.files === 'number' && Array.isArray(stats.roots), JSON.stringify(stats));

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
