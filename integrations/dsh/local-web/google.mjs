// Google as a free search source, when the machine can actually reach it.
//
// Google's web results page requires JavaScript (it answers a scraping request
// with an "enablejs" page), but Google News RSS is a plain, key-less, stable
// feed that returns dated headlines with a publisher for any query. That feed
// is what this module uses; proxy detection lives in proxy.mjs. The caller
// falls back to Bing when Google is unreachable or returns nothing relevant.

import { DOMParser } from 'linkedom';
import { googleFetch, resolveGoogle } from './proxy.mjs';

const HAN = /[一-鿿]/;
// Google News only indexes articles. Ticket, schedule, scoreboard and parcel
// questions need an official page, and the feed's near-miss headlines ("上海
// 高铁涨价") read as noise, so those queries are left to Bing.
const NOT_NEWS = /票|航班|车次|时刻表|路况|赛程|比分|开奖|快递|物流|单号|挂号|预约|营业时间/;

function plain(value) {
  return String(value ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// Google News returns relevance-ranked articles, which for "最近有什么新闻"
// can mean a two-year-old explainer. Its own `when:` operator makes the feed
// actually recent; it is only added for questions that ask for recency.
const RECENCY = /最近|近日|这周|本周|今天|今日|新闻|动态/;

export function googleNewsURL(query) {
  const zh = HAN.test(query);
  const locale = zh
    ? { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' }
    : { hl: 'en-US', gl: 'US', ceid: 'US:en' };
  const q = RECENCY.test(query) && !/when:/i.test(query) ? query + ' when:7d' : query;
  return 'https://news.google.com/rss/search?' + new URLSearchParams({ q, ...locale });
}

/** @returns {{url:string,title:string,snippet:string}[]} */
export function parseGoogleNews(xml) {
  let document;
  try { document = new DOMParser().parseFromString(xml, 'text/xml'); } catch { return []; }
  const sources = [];
  for (const item of document.querySelectorAll('item')) {
    const url = item.querySelector('link')?.textContent?.trim();
    if (!url || !/^https?:\/\//.test(url)) continue;
    const title = plain(item.querySelector('title')?.textContent).slice(0, 120);
    if (!title) continue;
    const publisher = plain(item.querySelector('source')?.textContent);
    const date = plain(item.querySelector('pubDate')?.textContent);
    const day = /(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})/.exec(date);
    const stamp = day ? `${day[3]}-${String(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
      .indexOf(day[2]) + 1).padStart(2, '0')}-${day[1].padStart(2, '0')}` : '';
    sources.push({ url, title, snippet: [publisher, stamp].filter(Boolean).join(' · ') });
  }
  return sources;
}

/**
 * Search Google News and return sources already filtered by the caller's
 * relevance rules. Throws when Google is unreachable so the caller can fall
 * back without a special case; returns [] for a feed with no items.
 */
export async function googleNewsSearch(query, { signal, timeout = 5000, filter, maxResults = 5 } = {}) {
  // Escape hatch: NINFER_WEB_GOOGLE=0 keeps search on Bing even with a proxy up.
  if (process.env.NINFER_WEB_GOOGLE === '0') throw new Error('google disabled');
  const status = await resolveGoogle();
  if (!status.reachable) throw new Error('google unreachable');
  if (NOT_NEWS.test(query)) throw new Error('not a news query');
  const response = await googleFetch(googleNewsURL(query), { signal, timeout });
  if (response.status !== 200) throw new Error('HTTP ' + response.status);
  const xml = await response.text();
  const all = parseGoogleNews(xml).slice(0, 24);
  if (!all.length) return [];
  const kept = filter ? filter(query, all) : all;
  // Google News ranks by relevance itself; when the lexical filter disagrees
  // with every headline, trust the engine rather than returning nothing.
  return (kept.length ? kept : all).slice(0, maxResults);
}

export { resolveGoogle };
