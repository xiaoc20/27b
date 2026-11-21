// read_document: budget-aware document reader for the local 27B.
//
// The model cannot open .docx/.xlsx/.pptx with the stock `read` tool, and it has
// no sense of how much context a file will cost. This tool does both: it
// extracts the text and refuses (with a concrete suggestion) when the file would
// blow the budget, so the turnaround is "here is the content" or "here is why
// I will not read it" instead of a silent context overflow.
import fs from 'node:fs';
import path from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const name = 'local-read-document';
export const inject = ['tools'];

const TEXT_EXT = new Set([
  '.md', '.txt', '.py', '.js', '.mjs', '.ts', '.json', '.yml', '.yaml', '.ps1',
  '.cmd', '.bat', '.html', '.htm', '.css', '.c', '.h', '.cpp', '.cu', '.log',
  '.ini', '.toml', '.csv', '.tsv', '.jinja', '.xml', '.sh', '.sql',
]);
const OFFICE_NEW = new Set(['.docx', '.xlsx', '.pptx']);
const OFFICE_OLD = new Set(['.doc', '.xls', '.ppt']);
const DEFAULT_MAX_TOKENS = 40000;
const HARD_MAX_FILES = 40;

/** Chinese characters count as one token each; everything else as four bytes. */
export function estimateTokens(text) {
  let han = 0;
  for (const ch of text) if (ch >= '一' && ch <= '鿿') han += 1;
  return han + Math.floor((text.length - han) / 4);
}

const stripTags = (xml) => xml.replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ');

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
    (n) => n.startsWith('word/') && n.endsWith('.xml') &&
      (n.includes('document') || n.includes('header') || n.includes('footer')),
  );
  return parts.map((n) => strFromU8(zip[n])).map(paragraphs).filter(Boolean).join('\n\n');
}

function extractPptx(zip) {
  const slides = Object.keys(zip)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]));
  return slides
    .map((n, i) => `--- slide ${i + 1} ---\n${stripTags(strFromU8(zip[n])).trim()}`)
    .join('\n\n');
}

function extractXlsx(zip) {
  const shared = [];
  if (zip['xl/sharedStrings.xml']) {
    const xml = strFromU8(zip['xl/sharedStrings.xml']);
    for (const si of xml.match(/<si>[\s\S]*?<\/si>/g) ?? []) shared.push(stripTags(si).trim());
  }
  const sheets = Object.keys(zip)
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]));
  const out = [];
  const seen = new Set();
  let cellCount = 0;
  for (const n of sheets) {
    const xml = strFromU8(zip[n]);
    const lines = [];
    for (const row of xml.match(/<row[\s\S]*?<\/row>/g) ?? []) {
      const cells = [];
      for (const cell of row.match(/<c[^>]*>[\s\S]*?<\/c>/g) ?? []) {
        const isString = /\bt="s"/.test(cell);
        const value = cell.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? '';
        if (isString) cells.push(shared[Number(value)] ?? '');
        else cells.push(value);
      }
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      cellCount += cells.filter((c) => c !== '').length;
      if (cells.some((c) => c !== '')) lines.push(cells.join('\t'));
    }
    const body = lines.join('\n');
    if (!body || seen.has(body)) continue;
    seen.add(body);
    out.push(`--- ${path.basename(n, '.xml')} ---\n${body}`);
  }
  return { text: out.join('\n\n'), cells: cellCount };
}

/** Returns { kind, text, bytes, cells } or throws with a user-facing message. */
export function extract(file) {
  const ext = path.extname(file).toLowerCase();
  const bytes = fs.statSync(file).size;
  if (OFFICE_OLD.has(ext)) {
    throw new Error(
      `${ext} 是旧版二进制格式，读不了；请先另存为 ${ext}x 再试（文件 ${(bytes / 1024).toFixed(1)} KB）`,
    );
  }
  if (OFFICE_NEW.has(ext)) {
    const zip = unzipSync(new Uint8Array(fs.readFileSync(file)));
    const body = ext === '.docx' ? { text: extractDocx(zip) }
      : ext === '.pptx' ? { text: extractPptx(zip) }
      : extractXlsx(zip);
    return { kind: ext.slice(1), text: body.text, cells: body.cells, bytes };
  }
  if (!TEXT_EXT.has(ext)) {
    throw new Error(`${ext || '无扩展名'} 不是可读的文本格式（可能是二进制/图片/压缩包）`);
  }
  const raw = fs.readFileSync(file);
  if (raw.subarray(0, 4096).includes(0)) throw new Error('文件看起来是二进制，不是文本');
  return { kind: 'text', text: raw.toString('utf8'), bytes };
}

function describeSize(bytes) {
  return bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * dsh rejects a tool result that cannot round-trip through JSON losslessly, and
 * an `undefined` property is exactly that. Drop them before returning.
 */
function lossless(value) {
  if (Array.isArray(value)) return value.map(lossless);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = lossless(v);
    }
    return out;
  }
  return value;
}

/**
 * Pure core so the behaviour can be tested without a dsh context.
 * Returns the tool's output object.
 */
export function readDocument({ file, page = 1, max_tokens = DEFAULT_MAX_TOKENS }) {
  return lossless(readDocumentInner({ file, page, max_tokens: max_tokens ?? DEFAULT_MAX_TOKENS }));
}

function readDocumentInner({ file, page, max_tokens }) {
  const budget = Number.isFinite(max_tokens) && max_tokens > 0 ? max_tokens : DEFAULT_MAX_TOKENS;
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { ok: false, kind: 'missing', tokens: 0, bytes: 0, hint: `找不到文件：${file}` };
  }
  if (stat.isDirectory()) {
    const entries = fs
      .readdirSync(file, { withFileTypes: true })
      .filter((e) => e.isFile())
      .slice(0, HARD_MAX_FILES)
      .map((e) => {
        const full = path.join(file, e.name);
        let tokens = -1;
        try {
          const { text, cells } = extract(full);
          tokens = cells ? Math.max(estimateTokens(text), Math.round(cells * 2)) : estimateTokens(text);
        } catch { tokens = -1; }
        return { path: full, bytes: fs.statSync(full).size, tokens };
      })
      .sort((a, b) => b.bytes - a.bytes);
    const total = entries.reduce((sum, e) => sum + Math.max(0, e.tokens), 0);
    return {
      ok: false, kind: 'directory', tokens: total, bytes: 0, files: entries,
      hint: `这是目录，共列出 ${entries.length} 个文件，合计约 ${total.toLocaleString()} token。` +
        '请指定其中一个文件再读，不要整个目录读进来。',
    };
  }
  let extracted;
  try {
    extracted = extract(file);
  } catch (error) {
    return { ok: false, kind: 'unsupported', tokens: 0, bytes: stat.size, hint: error.message };
  }
  const { text, kind, bytes, cells } = extracted;
  // A spreadsheet's cost tracks cell count, not characters: "12" is one token in
  // BPE even though it is two bytes, so a dense numeric sheet costs far more than
  // len/4 suggests. Take the larger of the two estimates.
  const total = cells ? Math.max(estimateTokens(text), Math.round(cells * 2)) : estimateTokens(text);
  if (total <= budget) {
    return {
      ok: true, kind, tokens: total, bytes, content: text,
      hint: total > budget * 0.6 ? `较大（约 ${total.toLocaleString()} token），回答请直接给结论。` : undefined,
    };
  }
  const pages = Math.ceil(total / budget);
  const suggestion = kind === 'text'
    ? `可以用 page=2..${pages} 分段读取，每次约 ${budget.toLocaleString()} token。`
    : 'Office 文档不能分段，请改用摘要方式：先让对方用脚本提取关键段落，或换一个小一些的文件。';
  if (kind === 'text' && page > 1) {
    const charsPerPage = Math.max(1, Math.floor((text.length * budget) / total));
    const start = (page - 1) * charsPerPage;
    if (start >= text.length) {
      return { ok: false, kind, tokens: total, bytes, hint: `page=${page} 超出范围，全文共 ${pages} 页。` };
    }
    const slice = text.slice(start, start + charsPerPage);
    return {
      ok: true, kind, tokens: estimateTokens(slice), bytes, content: slice,
      hint: `第 ${page}/${pages} 页（全文约 ${total.toLocaleString()} token）。`,
    };
  }
  return {
    ok: false, kind, tokens: total, bytes,
    hint: `太大：约 ${total.toLocaleString()} token，超过本次预算 ${budget.toLocaleString()}。${suggestion}`,
  };
}

/** What the model actually reads: the content, or the refusal with its reason. */
export function renderText(args, value) {
  const name = path.basename(String(args.file ?? ''));
  if (value.ok) {
    const head = `[${name} · ${value.kind} · 约 ${value.tokens.toLocaleString()} token]`;
    return value.hint ? `${head} ${value.hint}\n\n${value.content}` : `${head}\n\n${value.content}`;
  }
  if (value.kind === 'directory') {
    const lines = (value.files ?? []).map(
      (f) => `  ${(f.bytes / 1024).toFixed(1)} KB  ${f.tokens < 0 ? '(读不了)' : `约 ${f.tokens} token`}  ${f.path}`,
    );
    return `${value.hint}\n${lines.join('\n')}`;
  }
  return `[${name} · 未读取 · ${value.kind}]\n${value.hint ?? '未知原因'}`;
}

export function apply(ctx) {
  const tool = defineTool({
    name: 'read_document',
    description:
      'Read a text, Word (.docx), Excel (.xlsx) or PowerPoint (.pptx) file with a token budget. ' +
      'Call this instead of read for Office files, and for any file you suspect is large. ' +
      'It returns the content when the file fits, or a refusal that states the size and what to do instead. ' +
      'Never claim to have read a file unless this returned ok:true.',
    parameters: {
      file: { type: 'string', required: true, description: 'Absolute path to the file (or a directory to list its files with sizes).' },
      page: { type: 'number', description: 'For text files larger than the budget: 1-based page number, default 1.' },
      max_tokens: { type: 'number', description: 'Token budget for this read, default 40000.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          kind: { type: 'string', required: true },
          tokens: { type: 'number', required: true },
          bytes: { type: 'number', required: true },
          content: { type: 'string' },
          hint: { type: 'string' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                bytes: { type: 'number', required: true },
                tokens: { type: 'number', required: true },
              },
            },
          },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: renderText(args, value) }];
      },
    },
    async execute(args) {
      return readDocument(args);
    },
    presentCall(args) {
      return { card: 'generic', title: `读取 ${path.basename(String(args.file ?? ''))}`, kind: 'read', rawInput: String(args.file ?? '') };
    },
  });
  ctx.tools.register(tool);
}
