// 360 Search (so.com) as a free, key-less Chinese web source.
//
// Probed from this machine on 2026-10-28: the HTML results page answers in
// 0.3–0.9 s directly (no proxy needed) and returned real results on every try,
// while Baidu started serving its security-verification page after the first
// query. Bing's RSS is weak on Chinese product/price wording; 360 fills that
// gap for the local model.
//
// Results are ordinary <li class="res-list"> blocks. The real target URL is in
// data-mdurl; without it the so.com/link redirect still works in a browser.

import { parseHTML } from 'linkedom';
import { fetch } from 'undici';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36';
// Aggregator/AI-answer/ad-platform hosts: not pages the model can cite.
const VOID_HOST = /^(?:news|image|tv|map|ai|wenku|wenda)\./;

function plain(value) {
  return String(value ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** @returns {{url:string,title:string,snippet:string}[]} */
export function parseSo360(html) {
  const { document } = parseHTML(String(html ?? ''));
  const sources = [];
  const seen = new Set();
  for (const item of document.querySelectorAll('li.res-list')) {
    const anchor = item.querySelector('h3 a');
    if (!anchor) continue;
    const title = plain(anchor.textContent).slice(0, 120);
    if (!title) continue;
    // Sponsored blocks carry a 广告/推广 label; they are not evidence.
    const label = plain(item.querySelector('.mh, .res-list-title, .label')?.textContent);
    if (/广告|推广/.test(label)) continue;
    // Sponsored and AI-summary blocks: 360 tags them with data-result-type or
    // an ec_ad class; neither is a page the model can cite as a source.
    if (/^(?:ad|richsum)$/i.test(item.getAttribute('data-result-type') ?? '')) continue;
    if (/\bec_ad\b|res-list-ad|data-tuiguang/i.test(item.outerHTML.slice(0, 600))) continue;
    let url = (anchor.getAttribute('data-mdurl') || item.getAttribute('data-mdurl') ||
      anchor.getAttribute('href') || '').trim();
    if (!url) continue;
    if (url.startsWith('//')) url = 'https:' + url;
    let parsed;
    try { parsed = new URL(url); } catch { continue; }
    if (!/^https?:$/.test(parsed.protocol)) continue;
    // News/video/image/map aggregations are not pages the model can cite.
    if (VOID_HOST.test(parsed.hostname) || /360kan\.com$/.test(parsed.hostname)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    let snippet = plain(item.querySelector('.res-desc, .res-comm-con, p')?.textContent);
    // 360 appends the site name to snippets ("…内容。www.example.com反馈").
    snippet = snippet.replace(/\s*[·\s]*[a-zA-Z0-9.-]+\s*反馈$/, '').slice(0, 500);
    sources.push({ url, title, snippet });
    if (sources.length >= 16) break;
  }
  return sources;
}

export async function so360Search(query, { signal, timeout = 5000, filter, maxResults = 6 } = {}) {
  if (process.env.NINFER_WEB_360 === '0') throw new Error('360 disabled');
  const timeoutSignal = AbortSignal.timeout(timeout);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch('https://www.so.com/s?q=' + encodeURIComponent(query), {
    headers: {
      'User-Agent': UA,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Accept: 'text/html,application/xhtml+xml',
      Referer: 'https://www.so.com/',
    },
    signal: combined,
    redirect: 'follow',
  });
  if (response.status !== 200) throw new Error('HTTP ' + response.status);
  const html = await response.text();
  if (/安全验证|验证码|captcha/i.test(html.slice(0, 4000))) throw new Error('360 verification page');
  const all = parseSo360(html);
  if (!all.length) throw new Error('no parseable results');
  const kept = filter ? filter(query, all) : all;
  return (kept.length ? kept : all).slice(0, maxResults);
}
