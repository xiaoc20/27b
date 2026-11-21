// Open-source project search for the local 27B: GitHub, npm, Hugging Face.
//
// These are key-less public APIs, probed from this machine on 2026-10-28:
// GitHub repository search (0.8 s, direct), GitHub latest release (0.9 s),
// npm registry search (1.9 s, direct), Hugging Face model search (1.0 s, through
// the user's proxy only — the host is blocked directly). GitHub's code-search
// API needs a token, so repositories/releases are used instead.
//
// The caller only runs this for developer-flavoured queries; general web search
// still supplies news and pages. A rate-limited or failed provider returns []:
// it must never remove the web results the turn already has.

import { fetch } from 'undici';
import { proxyAwareFetch, resolveGoogle } from './proxy.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36';
const CACHE_TTL_MS = 5 * 60 * 1000;

const cache = new Map();

// A question about an existing project/package/model, rather than one asking
// for code to be written. "帮我写一个 LRU 缓存" stays on the model; "推荐一个
// LRU 缓存库" goes to GitHub.
const DEV_QUERY = new RegExp([
  'github', 'gitlab', 'gitee', 'open[- ]?source', '开源',
  '仓库', '代码库', '\\brepo(?:sitory)?\\b', '\\blibrary\\b', '\\bpackage\\b',
  '\\bnpm\\b', '\\bpip\\b', '\\bpypi\\b', '\\bcargo\\b', '\\bcrates\\b',
  '\\bsdk\\b', '框架', '插件', '组件库', '模型库',
  '\\bhuggingface\\b', '\\bllama\\.cpp\\b', '\\bvllm\\b',
  '\\b(?:qwen|llama|deepseek|mistral|gemma|ollama)[a-z0-9.-]*',
  '有没有.*(?:库|框架|工具|插件)', '有什么.*(?:库|框架|工具|插件)', '推荐.*(?:库|框架|工具|插件)',
].join('|'), 'i');

// Words that make an API query worse (they match README prose, not the project
// name) without adding a term the index can use.
const DEV_STOP = /(?:最新版本|最新|版本|更新|发布|什么|有哪些|有没有|推荐|开源|项目|仓库|代码库|的|了|吗|呢|吧|请问|帮我|找一下|找|一个|现成)/g;

export function isDevQuery(query) {
  return DEV_QUERY.test(String(query ?? ''));
}

/** Strip question filler; "Qwen3.8 最新版本更新了什么" -> "Qwen3.8". */
export function devQuery(query) {
  const cleaned = String(query ?? '').replace(DEV_STOP, ' ').replace(/\s+/g, ' ').trim();
  return (cleaned || String(query ?? '').trim()).slice(0, 100);
}

// GitHub's index is mostly English. A few Chinese dev nouns map to the word
// their repositories actually use; without this "Python LRU 缓存库" matches no
// repository at all, while "Python LRU cache" returns exactly the right ones.
const TERM_MAP = [
  ['缓存', 'cache'], ['编辑器', 'editor'], ['数据库', 'database'], ['爬虫', 'crawler'],
  ['队列', 'queue'], ['框架', 'framework'], ['插件', 'plugin'], ['压缩', 'compress'],
  ['解析', 'parser'], ['命令行', 'cli'], ['日志', 'log'], ['加密', 'encrypt'],
  ['异步', 'async'], ['并发', 'concurrency'], ['测试', 'test'], ['图片', 'image'],
  ['下载', 'download'], ['文本', 'text'], ['网络', 'network'], ['文件', 'file'],
  ['搜索', 'search'], ['代理', 'proxy'], ['部署', 'deploy'], ['监控', 'monitor'],
];

export function githubQuery(query) {
  let q = devQuery(query);
  for (const [zh, en] of TERM_MAP) q = q.split(zh).join(' ' + en + ' ');
  // Drop brand words and any leftover Chinese: the repository index matches
  // English names/descriptions, and "GitHub markdown editor" is worse than
  // "markdown editor".
  q = q.replace(/\bgithub\b/gi, ' ');
  q = q.replace(/[一-鿿]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (/\bpython\b/i.test(query) && !/language:/i.test(q)) q += ' language:python';
  return q.slice(0, 120);
}

function getJSON(url, { signal, timeout = 5000, viaProxy = false } = {}) {
  return (async () => {
    if (viaProxy) {
      const status = await resolveGoogle().catch(() => null);
      if (!status?.reachable) throw new Error('proxy not available');
    }
    const timeoutSignal = AbortSignal.timeout(timeout);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const send = viaProxy ? proxyAwareFetch : fetch;
    const response = await send(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/json',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: combined,
      redirect: 'follow',
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response.json();
  })();
}

/** @returns {{url:string,title:string,snippet:string}[]} */
export function formatGithubRepos(data) {
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.slice(0, 4).map((item) => ({
    url: String(item?.html_url ?? ''),
    title: `${item?.full_name ?? ''} ★${item?.stargazers_count ?? 0}`,
    snippet: [
      item?.description,
      item?.language,
      item?.pushed_at ? '最近提交 ' + String(item.pushed_at).slice(0, 10) : '',
    ].filter(Boolean).join(' · ').slice(0, 500),
  })).filter((source) => /^https:\/\/github\.com\//.test(source.url));
}

export function formatGithubRelease(repo, data) {
  if (!data?.tag_name) return [];
  return [{
    url: String(data.html_url ?? `https://github.com/${repo}/releases`),
    title: `${repo} ${data.tag_name}`,
    snippet: [
      data.published_at ? '发布于 ' + String(data.published_at).slice(0, 10) : '',
      data.name ? String(data.name).slice(0, 100) : '',
      String(data.body ?? '').replace(/\s+/g, ' ').slice(0, 320),
    ].filter(Boolean).join(' · '),
  }];
}

export function formatNpm(data) {
  const objects = Array.isArray(data?.objects) ? data.objects : [];
  return objects.slice(0, 3).flatMap((object) => {
    const pkg = object?.package;
    if (!pkg?.name || !pkg?.version) return [];
    return [{
      url: String(pkg.links?.npm ?? 'https://www.npmjs.com/package/' + pkg.name),
      title: `${pkg.name}@${pkg.version}`,
      snippet: [pkg.description, pkg.date ? String(pkg.date).slice(0, 10) : '']
        .filter(Boolean).join(' · ').slice(0, 500),
    }];
  });
}

export function formatHuggingFace(data) {
  const models = Array.isArray(data) ? data : [];
  return models.slice(0, 3).flatMap((model) => {
    if (!model?.id) return [];
    return [{
      url: 'https://huggingface.co/' + model.id,
      title: model.id,
      snippet: [
        model.pipeline_tag,
        model.downloads != null ? '下载 ' + model.downloads : '',
        model.lastModified ? '更新 ' + String(model.lastModified).slice(0, 10) : '',
      ].filter(Boolean).join(' · '),
    }];
  });
}

async function githubRepos(query, options) {
  const q = githubQuery(query) || query.slice(0, 100);
  const data = await getJSON('https://api.github.com/search/repositories?q=' +
    encodeURIComponent(q) + '&sort=stars&order=desc&per_page=5', options);
  return formatGithubRepos(data);
}

// Explicit "owner/repo" or a github.com URL: fetch that repository's latest
// release, which states the current version and date exactly.
const REPO_MENTION = /(?:github\.com\/)?([A-Za-z0-9][A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9][A-Za-z0-9_.-]{1,60})/;

async function githubRelease(query, options) {
  if (!/github|release|发布|版本|更新|latest/i.test(query)) return [];
  const match = REPO_MENTION.exec(query);
  if (!match) return [];
  const repo = match[1].replace(/\.git$/, '');
  const data = await getJSON(`https://api.github.com/repos/${repo}/releases/latest`, options);
  return formatGithubRelease(repo, data);
}

async function npmPackages(query, options) {
  // A Python/Rust/Go question must not be answered with JavaScript packages.
  if (/python|pip|pypi|rust|cargo|golang|java\b/i.test(query)) return [];
  if (!/npm|node(?:\.js)?|javascript|typescript|前端|react|vue|package|library|插件/i.test(query)) return [];
  const data = await getJSON('https://registry.npmjs.org/-/v1/search?text=' +
    encodeURIComponent(devQuery(query)) + '&size=5', options);
  return formatNpm(data);
}

async function huggingfaceModels(query, options) {
  if (!/huggingface|模型|model|qwen|llama|deepseek|mistral|gemma|llm|ollama|vllm/i.test(query)) return [];
  const data = await getJSON('https://huggingface.co/api/models?search=' +
    encodeURIComponent(query) + '&limit=5&sort=downloads&direction=-1',
    { ...options, viaProxy: true });
  return formatHuggingFace(data);
}

/**
 * Developer sources for one query, deduplicated. Failures and rate limits are
 * swallowed: the web engines still supply the turn.
 */
export async function devSearch(query, { signal, maxResults = 4, timeout = 5000 } = {}) {
  if (process.env.NINFER_WEB_DEV === '0') throw new Error('dev search disabled');
  const key = devQuery(query);
  if (!key) return [];
  const hit = cache.get(key);
  if (hit && Date.now() - hit.time < CACHE_TTL_MS) return hit.sources.slice(0, maxResults);
  const options = { signal, timeout };
  // Order matters: results are merged in task order and cut at maxResults, so
  // the source that fits the question leads. The release lookup uses the
  // original wording (owner/repo, "版本"), which devQuery strips.
  const modelish = /huggingface|模型|model|qwen|llama|deepseek|mistral|gemma|llm|ollama|vllm/i.test(query);
  const npmish = !/python|pip|pypi|rust|cargo|golang|java\b/i.test(query) &&
    /npm|node(?:\.js)?|javascript|typescript|前端|react|vue|package|library|插件/i.test(query);
  const tasks = [['release', () => githubRelease(query, options)]];
  if (modelish) tasks.push(['huggingface', () => huggingfaceModels(key, options)]);
  if (npmish) tasks.push(['npm', () => npmPackages(key, options)]);
  tasks.push(['github', () => githubRepos(query, options)]);
  const settled = await Promise.allSettled(tasks.map(([, run]) => run()));
  const sources = [];
  const seen = new Set();
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    for (const source of result.value) {
      if (!source.url || seen.has(source.url)) continue;
      seen.add(source.url);
      sources.push(source);
    }
  }
  if (cache.size >= 64) cache.delete(cache.keys().next().value);
  cache.set(key, { time: Date.now(), sources });
  return sources.slice(0, maxResults);
}
