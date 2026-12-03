import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { searchDocs, readDoc, indexStats } from './docs-index.mjs';
import { readOffice } from './docs-office.mjs';
import { searchMemory, listMemory, readMemory, readHandoff, memoryStats } from './memory-index.mjs';

// Exposes the local documentation index as MCP tools. The index is built on the
// first call (a few hundred markdown files take well under a second) and is
// rebuilt when its 5-minute window expires, so a note edited on disk is found
// without restarting dsh.

const object = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const string = description => ({ type: 'string', description });

export const docsTools = [
  {
    name: 'docs_search',
    description: 'Search the user\'s local documentation (tutorials in D:\\AI使用教程 and project docs in E:\\ai\\ninfer\\docs) by keyword. Use it whenever the question is about "our docs", "the tutorial", "how did we configure X", or any local project knowledge that may have been written down. Results are ranked sections with file path, line and excerpt; read the section with docs_read before quoting it. Chinese and English queries both work.',
    inputSchema: object({
      query: string('Keywords, not a full question. Example: "显存 KV 配置" or "proxy detection".'),
      max: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum results, default 5.' },
      root: string('Optional folder path prefix to restrict the search, e.g. D:\\AI使用教程.'),
    }, ['query']),
  },
  {
    name: 'docs_read',
    description: 'Read one file returned by docs_search. Returns numbered lines; use start/lines to page through a long document. Only files inside the indexed documentation roots can be read.',
    inputSchema: object({
      path: string('Exact file path from a docs_search result.'),
      start: { type: 'integer', minimum: 1, description: 'First line, 1-based. Default 1. "offset" is accepted too.' },
      offset: { type: 'integer', minimum: 1, description: 'Alias for start (first line number).' },
      lines: { type: 'integer', minimum: 1, maximum: 400, description: 'How many lines, default 80.' },
    }, ['path']),
  },
  {
    name: 'docs_office_read',
    description: 'Read a local .docx, .xlsx, .pptx, or text file directly, with a token budget. Use this instead of writing a Python/Node extraction script: it returns the document text in one step. For a large .pptx, pass slides="1-5" to read only part. PDF is not supported; convert it to text first.',
    inputSchema: object({
      file: string('Absolute file path, e.g. C:\\Users\\me\\Desktop\\report.pptx.'),
      slides: string('Optional .pptx slide selection: "3", "1-5", or "1,4,9-12".'),
      page: { type: 'integer', minimum: 1, description: 'For a long text file, the 1-based page to read. Default 1.' },
      max_tokens: { type: 'integer', minimum: 1000, maximum: 120000, description: 'Token budget, default 40000.' },
    }, ['file']),
  },
  {
    name: 'memory_handoff',
    description: 'Read only the current HANDOFF.md for a project (or the global memory root). Use this when the user says "继续 / 接着上次 / 读档" before searching anything else. Returns path and content; empty when no HANDOFF exists.',
    inputSchema: object({
      root: string('Optional project root, e.g. C:\\Users\\me\\Documents\\deepseek-harness\\default-workspace\\my-project. Omit for configured roots.'),
    }),
  },
  {
    name: 'memory_list',
    description: 'List project/global memory shard metadata only (path, title, stage, tags, size, updated) without loading their text. Use it when you do not know which shard exists; then search or read only the relevant one.',
    inputSchema: object({
      root: string('Optional project root; omit to list configured memory roots.'),
      includeArchive: { type: 'boolean', description: 'Include _memory/archive files, default false.' },
    }),
  },
  {
    name: 'memory_search',
    description: 'Search project/global memory shards on demand and return ranked headings with short excerpts and file paths. Use this instead of reading every file; after a hit, call memory_read for that path and line. Chinese and English both work.',
    inputSchema: object({
      query: string('Keywords, not a full question. Example: "显存 KV" or "deploy rollback".'),
      root: string('Optional project root to restrict the search.'),
      max: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum results, default 5.' },
      includeArchive: { type: 'boolean', description: 'Include archived stages, default false.' },
    }, ['query']),
  },
  {
    name: 'memory_read',
    description: 'Read one memory file returned by memory_list/memory_search. Returns numbered lines; use start/lines to page. Only _memory shards and AGENTS/HANDOFF/MEMORY files are accepted.',
    inputSchema: object({
      path: string('Exact path from a memory_list/memory_search result.'),
      start: { type: 'integer', minimum: 1, description: 'First line, 1-based. Default 1.' },
      lines: { type: 'integer', minimum: 1, maximum: 400, description: 'How many lines, default 120.' },
    }, ['path']),
  },
  {
    name: 'memory_status',
    description: 'Report how many memory files/sections the memory index covers and which roots are active. Use it only when memory_search returns nothing or paths look wrong.',
    inputSchema: object({
      root: string('Optional project root.'),
      includeArchive: { type: 'boolean', description: 'Include archived stages, default false.' },
    }),
  },
  {
    name: 'docs_status',
    description: 'Report how many files and sections the local documentation index covers, which roots are indexed, and when it was built. Use it when a search returns nothing to check whether the folder is indexed at all.',
    inputSchema: object(),
  },
];

const server = new Server({ name: 'local-docs', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: docsTools }));
let pending = Promise.resolve();
server.setRequestHandler(CallToolRequestSchema, request => {
  const run = pending.then(async () => {
    const args = request.params.arguments ?? {};
    try {
      let value;
      switch (request.params.name) {
        case 'docs_search': value = searchDocs(String(args.query), { max: args.max, root: args.root }); break;
        case 'docs_read': value = readDoc(String(args.path), { start: args.start ?? args.offset, lines: args.lines }); break;
        case 'docs_office_read': value = readOffice({
          file: String(args.file), page: args.page, max_tokens: args.max_tokens, slides: args.slides,
        }); break;
        case 'memory_handoff': value = readHandoff({ root: args.root ? String(args.root) : undefined }); break;
        case 'memory_list': value = listMemory({
          root: args.root ? String(args.root) : undefined, includeArchive: args.includeArchive === true,
        }); break;
        case 'memory_search': value = searchMemory(String(args.query), {
          root: args.root ? String(args.root) : undefined, max: args.max,
          includeArchive: args.includeArchive === true,
        }); break;
        case 'memory_read': value = readMemory(String(args.path), { start: args.start, lines: args.lines }); break;
        case 'memory_status': value = memoryStats({
          root: args.root ? String(args.root) : undefined, includeArchive: args.includeArchive === true,
        }); break;
        case 'docs_status': value = indexStats(); break;
        default: throw new Error('Unknown docs tool.');
      }
      return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: String(error?.message ?? error) }] };
    }
  });
  pending = run.catch(() => {});
  return run;
});

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await server.close().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdin.on('end', shutdown);
await server.connect(new StdioServerTransport());
