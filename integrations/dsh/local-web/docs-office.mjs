// Bounded text extraction for local Office files, exposed through the docs MCP
// server. The model gets the text in one step instead of writing a Python
// script, and an oversized file is refused with a concrete next action.
import fs from 'node:fs';
import path from 'node:path';
import { strFromU8, unzipSync } from 'fflate';

const DEFAULT_MAX_TOKENS = 40000;
const HARD_MAX_FILES = 40;
const TEXT_EXT = new Set([
  '.md', '.txt', '.py', '.js', '.mjs', '.ts', '.json', '.yml', '.yaml', '.ps1',
  '.cmd', '.bat', '.html', '.htm', '.css', '.c', '.h', '.cpp', '.cu', '.log',
  '.ini', '.toml', '.csv', '.tsv', '.jinja', '.xml', '.sh', '.sql',
]);
const OFFICE_NEW = new Set(['.docx', '.xlsx', '.pptx']);
const OFFICE_OLD = new Set(['.doc', '.xls', '.ppt']);

const stripTags = xml => xml.replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ');

function paragraphs(xml) {
  return xml
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractDocx(zip) {
  const parts = Object.keys(zip).filter(
    name => name.startsWith('word/') && name.endsWith('.xml') &&
      (name.includes('document') || name.includes('header') || name.includes('footer')),
  );
  return parts.map(name => strFromU8(zip[name])).map(paragraphs).filter(Boolean).join('\n\n');
}

function slideNumbers(spec, total) {
  if (!spec) return Array.from({ length: total }, (_, i) => i + 1);
  const picked = new Set();
  for (const part of String(spec).split(',')) {
    const [left, right] = part.trim().split('-').map(Number);
    if (!Number.isFinite(left)) continue;
    const end = Number.isFinite(right) ? right : left;
    for (let n = Math.max(1, left); n <= Math.min(total, end); n++) picked.add(n);
  }
  return [...picked].sort((a, b) => a - b);
}

function extractPptx(zip, slidesSpec) {
  const slides = Object.keys(zip)
    .filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]));
  const picked = slideNumbers(slidesSpec, slides.length);
  return picked
    .map(n => `--- slide ${n} ---\n${stripTags(strFromU8(zip[slides[n - 1]])).trim()}`)
    .join('\n\n');
}

function extractXlsx(zip) {
  const shared = [];
  if (zip['xl/sharedStrings.xml']) {
    const xml = strFromU8(zip['xl/sharedStrings.xml']);
    for (const si of xml.match(/<si>[\s\S]*?<\/si>/g) ?? []) shared.push(stripTags(si).trim());
  }
  const sheets = Object.keys(zip)
    .filter(name => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]));
  const out = [];
  const seen = new Set();
  let cellCount = 0;
  for (const name of sheets) {
    const xml = strFromU8(zip[name]);
    const lines = [];
    for (const row of xml.match(/<row[\s\S]*?<\/row>/g) ?? []) {
      const cells = [];
      for (const cell of row.match(/<c[^>]*>[\s\S]*?<\/c>/g) ?? []) {
        const isString = /\bt="s"/.test(cell);
        const value = cell.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? '';
        cells.push(isString ? shared[Number(value)] ?? '' : value);
      }
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      cellCount += cells.filter(cell => cell !== '').length;
      if (cells.some(cell => cell !== '')) lines.push(cells.join('\t'));
    }
    const body = lines.join('\n');
    if (!body || seen.has(body)) continue;
    seen.add(body);
    out.push(`--- ${path.basename(name, '.xml')} ---\n${body}`);
  }
  return { text: out.join('\n\n'), cells: cellCount };
}

export function estimateTokens(text) {
  let han = 0;
  for (const ch of text) if (ch >= '一' && ch <= '鿿') han += 1;
  return han + Math.floor((text.length - han) / 4);
}

function extract(file, slides) {
  const ext = path.extname(file).toLowerCase();
  const bytes = fs.statSync(file).size;
  if (OFFICE_OLD.has(ext)) throw new Error(`${ext} 是旧版二进制格式，请先另存为 ${ext}x`);
  if (OFFICE_NEW.has(ext)) {
    const zip = unzipSync(new Uint8Array(fs.readFileSync(file)));
    const body = ext === '.docx' ? { text: extractDocx(zip) }
      : ext === '.pptx' ? { text: extractPptx(zip, slides) }
        : extractXlsx(zip);
    return { kind: ext.slice(1), text: body.text, cells: body.cells, bytes };
  }
  if (!TEXT_EXT.has(ext)) throw new Error(`${ext || '无扩展名'} 不是可读文本；PDF 请先转成文本`);
  const raw = fs.readFileSync(file);
  if (raw.subarray(0, 4096).includes(0)) throw new Error('文件看起来是二进制，不是文本');
  return { kind: 'text', text: raw.toString('utf8'), bytes };
}

/** Read one file under a token budget; returns a model-facing text block. */
export function readOffice({ file, page = 1, max_tokens = DEFAULT_MAX_TOKENS, slides } = {}) {
  const budget = Number.isFinite(max_tokens) && max_tokens > 0 ? max_tokens : DEFAULT_MAX_TOKENS;
  const target = String(file ?? '');
  let stat;
  try { stat = fs.statSync(target); } catch {
    return `[${path.basename(target)} · 未读取]\n找不到文件：${target}`;
  }
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(target, { withFileTypes: true })
      .filter(entry => entry.isFile()).slice(0, HARD_MAX_FILES)
      .map(entry => ({ path: path.join(target, entry.name), bytes: fs.statSync(path.join(target, entry.name)).size }))
      .sort((a, b) => b.bytes - a.bytes);
    return `这是目录，共 ${entries.length} 个文件；请指定其中一个：\n` +
      entries.map(entry => `  ${(entry.bytes / 1024).toFixed(1)} KB  ${entry.path}`).join('\n');
  }

  let extracted;
  try { extracted = extract(target, slides); } catch (error) {
    return `[${path.basename(target)} · 未读取]\n${error.message}`;
  }
  const { text, kind, bytes, cells } = extracted;
  // Spreadsheet cost tracks populated cells, not characters.
  const total = cells ? Math.max(estimateTokens(text), Math.round(cells * 2)) : estimateTokens(text);
  const head = `[${path.basename(target)} · ${kind} · 约 ${total.toLocaleString()} token · ${(bytes / 1024).toFixed(1)} KB]`;

  if (total <= budget) return `${head}\n\n${text}`;

  if (kind === 'text') {
    const pages = Math.ceil(total / budget);
    if (page > pages) return `${head}\npage=${page} 超出范围，全文共 ${pages} 页。`;
    const charsPerPage = Math.max(1, Math.floor((text.length * budget) / total));
    const start = (page - 1) * charsPerPage;
    return `${head}\n第 ${page}/${pages} 页（全文约 ${total.toLocaleString()} token）\n\n` +
      text.slice(start, start + charsPerPage);
  }
  const slideHint = kind === 'pptx' ? '可用 slides="1-5" 只读部分幻灯片。' : 'Office 文档不能分页，请换小文件或先用脚本提取指定段落。';
  return `${head}\n未读取：约 ${total.toLocaleString()} token，超过本次预算 ${budget.toLocaleString()}。${slideHint}`;
}
