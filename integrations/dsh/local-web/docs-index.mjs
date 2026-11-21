// Local documentation index for the 27B: lexical BM25 over markdown/HTML notes.
//
// The model cannot recall the user's own tutorials and project docs, and a
// 27B at IQ3_S is worse at "read this 200-page folder and answer" than at
// reading five ranked excerpts. This module builds a small in-memory index at
// first use and keeps it until a file changes, so a search costs no network and
// no embedding model. It is deliberately lexical: Chinese text is indexed as
// bigrams, which is enough for finding the right section, and the caller is
// expected to read the section before quoting it.

import fs from 'node:fs';
import path from 'node:path';

const EXTS = new Set(['.md', '.markdown', '.mdx', '.txt', '.html', '.htm']);
const SKIP_DIR = /(?:^|[\\/])(?:node_modules|\.git|_retired|_retired-chat-client|dist|build|chatbuild|temp)(?:[\\/]|$)/i;
const SECRET = /(?:^|[\\/])(?:\.env|settings\.yaml|secrets?\.|credentials?|tokens?\.)/i;
const MAX_FILE = 2 * 1024 * 1024;
const CHUNK_CHARS = 900;
const CACHE_MS = 5 * 60 * 1000;

// Function words are dropped after bigramming so "一个"/"什么" do not match
// every heading, matching the web relevance filter.
const STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'how', 'why', 'are', 'was', 'were', 'you', 'your',
  '一个', '什么', '怎么', '可以', '我们', '你们', '他们', '这个', '那个', '哪些', '哪个', '有没', '没有',
  '是不', '不是', '现在', '今天', '明天', '昨天', '最近', '最新', '推荐', '帮我', '帮忙', '一下', '多少',
  '如何', '为什', '么样', '是什', '么是', '有什', '么好', '哪里', '或者', '还是', '然后', '因为', '所以',
  '但是', '如果', '以及', '并且', '就是', '这些', '那些', '这里', '那里', '需要', '应该', '已经',
]);

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
}

/** HTML is converted to text so the tutorial bundle is searchable too. */
export function htmlToText(html) {
  return decodeEntities(String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+/g, ' ');
}

function walk(root, files, depth = 0) {
  if (depth > 8) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR.test(full) || SECRET.test(full)) continue;
      walk(full, files, depth + 1);
    } else if (EXTS.has(path.extname(entry.name).toLowerCase())) {
      if (SECRET.test(full)) continue;
      files.push(full);
    }
  }
}

function chunkText(text, file) {
  const chunks = [];
  const lines = text.split(/\r?\n/);
  let heading = '';
  let buffer = [];
  let chars = 0;
  let start = 1;

  const flush = () => {
    const body = buffer.join('\n').trim();
    if (body.length >= 24) {
      chunks.push({ file, heading, line: start, text: body.slice(0, 3000) });
    }
    buffer = [];
    chars = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const head = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (head) {
      flush();
      heading = head[2].trim();
      start = i + 1;
      continue;
    }
    if (!buffer.length) start = i + 1;
    buffer.push(line);
    chars += line.length + 1;
    if (chars >= CHUNK_CHARS && !line.trim()) flush();
  }
  flush();
  return chunks;
}

export function tokenize(text) {
  const out = [];
  const lower = String(text).toLowerCase();
  for (const match of lower.matchAll(/[a-z][a-z0-9_.+#-]{1,}|[\u4e00-\u9fff]+|\d{2,}/g)) {
    const word = match[0];
    if (/^[\u4e00-\u9fff]/.test(word)) {
      // Single Han characters ("\u7684", "\u4e86") match everything and rank nothing.
      if (word.length === 1) continue;
      for (let i = 0; i < word.length - 1; i++) {
        const bigram = word.slice(i, i + 2);
        if (!STOP.has(bigram)) out.push(bigram);
      }
    } else if (!STOP.has(word)) out.push(word);
  }
  return out;
}

function countTerms(text) {
  const counts = new Map();
  for (const term of tokenize(text)) counts.set(term, (counts.get(term) ?? 0) + 1);
  return counts;
}

/** @returns {{chunks:any[], df:Map<string,number>, avgdl:number, files:number, builtAt:number, roots:string[]}} */
export function buildIndex(roots) {
  const files = [];
  for (const root of roots) {
    const stat = (() => { try { return fs.statSync(root); } catch { return null; } })();
    if (!stat) continue;
    if (stat.isFile() && EXTS.has(path.extname(root).toLowerCase())) files.push(root);
    else if (stat.isDirectory()) walk(root, files);
  }
  const chunks = [];
  let scanned = 0;
  for (const file of files) {
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (stat.size > MAX_FILE) continue;
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (/\.html?$/i.test(file)) text = htmlToText(text);
    if (!text.trim()) continue;
    scanned++;
    chunks.push(...chunkText(text, file));
  }
  // df is per chunk: a term that appears in one long tutorial must not outweigh
  // a term that appears across several documents.
  const df = new Map();
  let total = 0;
  for (const chunk of chunks) {
    chunk.terms = countTerms(chunk.heading + '\n' + chunk.text);
    chunk.len = chunk.text.length;
    total += chunk.len;
    for (const term of chunk.terms.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  }
  return { chunks, df, avgdl: chunks.length ? total / chunks.length : 0, files: scanned, builtAt: Date.now(), roots };
}

let cache = { index: null, time: 0 };

export function rootsFromEnv() {
  const configured = process.env.NINFER_DOCS_ROOTS;
  if (configured) return configured.split(';').map((part) => part.trim()).filter(Boolean);
  const home = process.env.USERPROFILE || 'C:/Users';
  return [
    'D:\\AI使用教程',
    'E:\\ai\\ninfer\\docs',
    path.join(home, 'Documents'),
  ].filter((root, index, all) => all.indexOf(root) === index);
}

export function getIndex({ force = false } = {}) {
  if (!force && cache.index && Date.now() - cache.time < CACHE_MS) return cache.index;
  cache = { index: buildIndex(rootsFromEnv()), time: Date.now() };
  return cache.index;
}

function excerpt(text, queryTerms, width = 220) {
  const flat = text.replace(/\s+/g, ' ').trim();
  let at = -1;
  for (const term of queryTerms) {
    const found = flat.toLowerCase().indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at < 0) return flat.slice(0, width);
  const start = Math.max(0, at - 60);
  return (start ? '…' : '') + flat.slice(start, start + width) + (start + width < flat.length ? '…' : '');
}

/**
 * Rank chunks against a query. BM25 with k1=1.2, b=0.75; title/heading terms are
 * counted twice because a section heading is a strong signal of its topic.
 */
export function searchDocs(query, { max = 5, root, index = getIndex() } = {}) {
  const queryTerms = [...new Set(tokenize(query))];
  if (!queryTerms.length || !index.chunks.length) return { query, results: [], files: index.files, chunks: index.chunks.length };
  const N = index.chunks.length;
  const idf = new Map();
  for (const term of queryTerms) {
    const df = index.df.get(term) ?? 0;
    idf.set(term, Math.log(1 + (N - df + 0.5) / (df + 0.5)));
  }
  const scored = [];
  for (const chunk of index.chunks) {
    if (root && !chunk.file.toLowerCase().startsWith(root.toLowerCase())) continue;
    let score = 0;
    for (const term of queryTerms) {
      const tf = chunk.terms.get(term) ?? 0;
      if (!tf) continue;
      const norm = 1.2 * (1 - 0.75 + 0.75 * chunk.len / (index.avgdl || 1));
      score += idf.get(term) * (tf * (1 + tf)) / (tf + norm);
    }
    if (score > 0) scored.push({ chunk, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return {
    query,
    results: scored.slice(0, Math.max(1, Math.min(10, max))).map(({ chunk, score }) => ({
      path: chunk.file,
      heading: chunk.heading,
      line: chunk.line,
      score: Number(score.toFixed(2)),
      excerpt: excerpt(chunk.text, queryTerms),
    })),
    files: index.files,
    chunks: index.chunks.length,
  };
}

/** Read one indexed file, optionally a line range; refuses files outside the roots. */
export function readDoc(file, { start = 1, lines = 80, index = getIndex() } = {}) {
  const known = index.chunks.some((chunk) => chunk.file.toLowerCase() === String(file).toLowerCase());
  if (!known) throw new Error('File is not in the documentation index: ' + file);
  const text = fs.readFileSync(file, 'utf8');
  const content = /\.html?$/i.test(file) ? htmlToText(text) : text;
  const all = content.split(/\r?\n/);
  const from = Math.max(1, start) - 1;
  const slice = all.slice(from, from + Math.max(1, Math.min(400, lines)));
  return {
    path: file,
    totalLines: all.length,
    start: from + 1,
    content: slice.map((line, i) => `${String(from + i + 1).padStart(5)} ${line}`).join('\n'),
  };
}

export function indexStats() {
  const index = getIndex();
  return { files: index.files, chunks: index.chunks.length, roots: index.roots, builtAt: new Date(index.builtAt).toISOString() };
}
