// On-demand project memory retrieval for the local 27B.
//
// The model should not carry every memory shard in context. This index indexes
// only `_memory/` shards plus AGENTS/HANDOFF/MEMORY files, returns a compact
// ranked section list, and lets the model read one matched file/section.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tokenize } from './docs-index.mjs';

const EXTS = new Set(['.md', '.markdown', '.mdx', '.txt']);
const SKIP_DIR = /(?:^|[\\/])(?:node_modules|\.git|sessions|storages|dist|build|temp)(?:[\\/]|$)/i;
const SECRET = /(?:^|[\\/])(?:\.env|settings\.yaml|secrets?\.|credentials?|tokens?\.)/i;
const MEMORY_NAME = /^(?:AGENTS|HANDOFF|MEMORY)\.md$/i;
const MAX_FILE = 2 * 1024 * 1024;
const CHUNK_CHARS = 900;
const CACHE_MS = 5 * 60 * 1000;

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/** Configured roots; the global memory folder is always included. */
export function memoryRoots() {
  const configured = (process.env.NINFER_MEMORY_ROOTS ?? '').split(';').map(part => part.trim()).filter(Boolean);
  const roots = [path.join(dshHome(), 'memory'), ...configured];
  return [...new Set(roots)];
}

function isMemoryFile(file) {
  const base = path.basename(file);
  if (!EXTS.has(path.extname(base).toLowerCase())) return false;
  if (MEMORY_NAME.test(base)) return true;
  return /(?:^|[\\/])_memory(?:[\\/]|$)/i.test(file);
}

function isArchive(file) {
  return /(?:^|[\\/])archive(?:[\\/]|$)/i.test(file);
}

function walk(root, files, includeArchive, depth = 0) {
  if (depth > 6) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR.test(full) || SECRET.test(full)) continue;
      if (!includeArchive && isArchive(full)) continue;
      walk(full, files, includeArchive, depth + 1);
    } else if (entry.isFile() && isMemoryFile(full) && !SECRET.test(full)) {
      files.push(full);
    }
  }
}

/** Split optional YAML-ish frontmatter without adding a parser dependency. */
export function splitFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at < 0) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim().replace(/^["']|["']$/g, '');
    if (!key) continue;
    meta[key] = /^\[.*\]$/.test(value)
      ? value.slice(1, -1).split(',').map(item => item.trim()).filter(Boolean)
      : value;
  }
  return { meta, body: text.slice(match[0].length) };
}

function chunkFile(file, body) {
  const lines = body.split(/\r?\n/);
  const chunks = [];
  let heading = '';
  let buffer = [];
  let start = 1;
  let chars = 0;
  const flush = () => {
    const text = buffer.join('\n').trim();
    if (text.length >= 16) chunks.push({ file, heading, line: start, text: text.slice(0, 3000) });
    buffer = [];
    chars = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const head = /^(#{1,6})\s+(.+)$/.exec(lines[i].trim());
    if (head) {
      flush();
      heading = head[2].trim();
      start = i + 1;
      continue;
    }
    if (!buffer.length) start = i + 1;
    buffer.push(lines[i]);
    chars += lines[i].length + 1;
    if (chars >= CHUNK_CHARS && !lines[i].trim()) flush();
  }
  flush();
  if (!chunks.length) chunks.push({ file, heading: '', line: 1, text: body.trim().slice(0, 3000) });
  return chunks;
}

function countTerms(text) {
  const counts = new Map();
  for (const term of tokenize(text)) counts.set(term, (counts.get(term) ?? 0) + 1);
  return counts;
}

function buildIndex(roots, includeArchive) {
  const files = [];
  for (const root of roots) {
    const stat = (() => { try { return fs.statSync(root); } catch { return null; } })();
    if (!stat) continue;
    if (stat.isFile() && isMemoryFile(root)) files.push(root);
    else if (stat.isDirectory()) walk(root, files, includeArchive);
  }
  const chunks = [];
  const summaries = [];
  let scanned = 0;
  for (const file of [...new Set(files)]) {
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (stat.size > MAX_FILE) continue;
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const { meta, body } = splitFrontmatter(raw);
    if (!body.trim()) continue;
    scanned++;
    const firstHeading = /^#{1,6}\s+(.+)$/m.exec(body)?.[1]?.trim();
    summaries.push({
      path: file,
      title: String(meta.title || firstHeading || path.basename(file, path.extname(file))),
      stage: meta.stage || '全程',
      tags: Array.isArray(meta.tags) ? meta.tags : meta.tags ? [String(meta.tags)] : [],
      bytes: stat.size,
      updated: stat.mtime.toISOString(),
      archive: isArchive(file),
    });
    for (const chunk of chunkFile(file, body)) {
      chunk.meta = meta;
      chunks.push(chunk);
    }
  }
  const df = new Map();
  let total = 0;
  for (const chunk of chunks) {
    const haystack = `${chunk.meta?.title ?? ''} ${(chunk.meta?.tags ?? []).join(' ')} ${chunk.heading}\n${chunk.text}`;
    chunk.terms = countTerms(haystack);
    chunk.len = chunk.text.length;
    total += chunk.len;
    for (const term of chunk.terms.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  }
  return {
    files: scanned, chunks, df, summaries,
    avgdl: chunks.length ? total / chunks.length : 0,
    builtAt: Date.now(), roots,
  };
}

const cache = new Map();
function getIndex(roots, includeArchive, force = false) {
  const key = roots.join('|') + (includeArchive ? '|archive' : '');
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.time < CACHE_MS) return hit.index;
  const index = buildIndex(roots, includeArchive);
  cache.set(key, { index, time: Date.now() });
  return index;
}

function excerpt(text, queryTerms, width = 260) {
  const flat = text.replace(/\s+/g, ' ').trim();
  let at = -1;
  for (const term of queryTerms) {
    const found = flat.toLowerCase().indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at < 0) return flat.slice(0, width);
  const start = Math.max(0, at - 70);
  return (start ? '…' : '') + flat.slice(start, start + width) + (start + width < flat.length ? '…' : '');
}

/** Search only memory files; returns ranked sections, never whole documents. */
export function searchMemory(query, { root, max = 5, includeArchive = false } = {}) {
  const roots = root ? [root] : memoryRoots();
  const index = getIndex(roots, includeArchive);
  const queryTerms = [...new Set(tokenize(query))];
  if (!queryTerms.length || !index.chunks.length) {
    return { query, results: [], files: index.files, chunks: index.chunks.length, roots };
  }
  const N = index.chunks.length;
  const idf = new Map();
  for (const term of queryTerms) {
    const df = index.df.get(term) ?? 0;
    idf.set(term, Math.log(1 + (N - df + 0.5) / (df + 0.5)));
  }
  const scored = [];
  const normalize = value => String(value).replace(/\\/g, '/').toLowerCase();
  for (const chunk of index.chunks) {
    if (root && !normalize(chunk.file).startsWith(normalize(root))) continue;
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
      title: chunk.meta?.title,
      stage: chunk.meta?.stage ?? '全程',
      tags: chunk.meta?.tags ?? [],
      heading: chunk.heading,
      line: chunk.line,
      score: Number(score.toFixed(2)),
      excerpt: excerpt(chunk.text, queryTerms),
    })),
    files: index.files,
    chunks: index.chunks.length,
    roots,
  };
}

/** List shard metadata only; this is the cheap first step before search/read. */
export function listMemory({ root, includeArchive = false } = {}) {
  const roots = root ? [root] : memoryRoots();
  const index = getIndex(roots, includeArchive);
  return { files: index.summaries, roots, builtAt: new Date(index.builtAt).toISOString() };
}

/** Read one memory file, optionally a line range. */
export function readMemory(file, { start = 1, lines = 120 } = {}) {
  const target = String(file);
  if (!isMemoryFile(target) || SECRET.test(target)) throw new Error('不是记忆文件：' + target);
  const raw = fs.readFileSync(target, 'utf8');
  const { meta, body } = splitFrontmatter(raw);
  const all = body.split(/\r?\n/);
  const from = Math.max(1, start) - 1;
  const slice = all.slice(from, from + Math.max(1, Math.min(400, lines)));
  const header = meta.title ? `[${meta.title} · ${meta.stage ?? '全程'}]\n` : '';
  return {
    path: target,
    totalLines: all.length,
    start: from + 1,
    content: header + slice.map((line, i) => `${String(from + i + 1).padStart(5)} ${line}`).join('\n'),
  };
}

/** Read the nearest HANDOFF.md without loading any other shard. */
export function readHandoff({ root } = {}) {
  const roots = root ? [root] : memoryRoots();
  const candidates = [];
  for (const base of roots) {
    candidates.push(path.join(base, 'HANDOFF.md'));
    candidates.push(path.join(base, '_memory', 'HANDOFF.md'));
  }
  for (const file of candidates) {
    try {
      if (fs.statSync(file).isFile()) return { path: file, content: fs.readFileSync(file, 'utf8') };
    } catch { /* next candidate */ }
  }
  return { path: null, content: '' };
}

export function memoryStats({ root, includeArchive = false } = {}) {
  const roots = root ? [root] : memoryRoots();
  const index = getIndex(roots, includeArchive);
  return { files: index.files, chunks: index.chunks.length, roots, builtAt: new Date(index.builtAt).toISOString() };
}
