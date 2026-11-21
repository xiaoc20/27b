import {
  isDevQuery, devQuery, githubQuery, formatGithubRepos, formatGithubRelease, formatNpm, formatHuggingFace, devSearch,
} from './devsearch.mjs';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
};

check('dev query: library ask', isDevQuery('推荐一个 Python 的 LRU 缓存库'));
check('dev query: github', isDevQuery('GitHub 上有没有好用的 markdown 编辑器'));
check('dev query: model', isDevQuery('Qwen3.8 最新版本更新了什么'));
check('not dev: write code', !isDevQuery('帮我写一个带 TTL 的 LRU 缓存'));
check('not dev: concept', !isDevQuery('解释一下 RAG 的原理'));
check('dev query cleanup', devQuery('Qwen3.8 最新版本更新了什么') === 'Qwen3.8',
  JSON.stringify(devQuery('Qwen3.8 最新版本更新了什么')));
const gh = githubQuery('推荐一个 Python 的 LRU 缓存库');
check('github query maps chinese', /cache/i.test(gh) && /language:python/i.test(gh) && !/[一-鿿]/.test(gh), JSON.stringify(gh));

const repos = formatGithubRepos({
  items: [
    { full_name: 'samber/hot', stargazers_count: 272, html_url: 'https://github.com/samber/hot',
      description: 'In-memory cache with TTL', language: 'Go', pushed_at: '2026-10-02T09:28:23Z' },
    { full_name: 'bad/url', stargazers_count: 1, html_url: 'https://evil.example/repo' },
  ],
});
check('github repos', repos.length === 1 && repos[0].title === 'samber/hot ★272'
  && repos[0].snippet.includes('TTL') && repos[0].snippet.includes('2026-10-02'), JSON.stringify(repos));

const release = formatGithubRelease('ollama/ollama', {
  tag_name: 'v0.40.12', published_at: '2026-10-27T00:07:12Z',
  name: 'v0.40.12', body: 'Liquid AI LFM3 support', html_url: 'https://github.com/ollama/ollama/releases/tag/v0.40.12',
});
check('github release', release.length === 1 && release[0].title === 'ollama/ollama v0.40.12'
  && release[0].snippet.includes('2026-10-27'), JSON.stringify(release));

const npm = formatNpm({
  objects: [{ package: { name: 'lru-cache', version: '11.5.3', date: '2026-09-18T23:46:33.023Z',
    description: 'A cache object', links: { npm: 'https://www.npmjs.com/package/lru-cache' } } }],
});
check('npm', npm.length === 1 && npm[0].title === 'lru-cache@11.5.3'
  && npm[0].snippet.includes('2026-09-18'), JSON.stringify(npm));

const hf = formatHuggingFace([{ id: 'Qwen/Qwen3.8-27B', pipeline_tag: 'text-generation',
  downloads: 7515620, lastModified: '2026-09-28T10:00:00Z' }]);
check('huggingface', hf.length === 1 && hf[0].title === 'Qwen/Qwen3.8-27B'
  && hf[0].snippet.includes('更新 2026-09-28'), JSON.stringify(hf));

process.env.NINFER_WEB_DEV = '0';
let refused = false;
try { await devSearch('lru cache library', { timeout: 1 }); }
catch (error) { refused = /disabled/.test(String(error)); }
check('off switch', refused);

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
