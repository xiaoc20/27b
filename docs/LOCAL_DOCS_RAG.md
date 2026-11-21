# Local documentation RAG for the 27B

The 27B cannot answer from the user's own notes: the tutorials in
`D:\AI使用教程` and the project docs in `E:\ai\ninfer\docs` are not in its
weights, and a 3-bit 27B is much worse at "read this 200-file folder" than at
reading five ranked excerpts. Retrieval is lexical on purpose — no embedding
model, no network, no extra VRAM.

## What is mounted

| File | Role |
| --- | --- |
| `integrations/dsh/local-web/docs-index.mjs` | index + BM25 ranking + file reader |
| `integrations/dsh/local-web/docs-server.mjs` | MCP stdio server exposing three tools |
| `integrations/dsh/local-web/docs-index.test.mjs` | 13 fixture checks (`node docs-index.test.mjs`) |

`configure-dsh.mjs` mounts the server as `mcp-docs` (owned entry, so reruns
keep it and a single `disabled: true` removes it):

```yaml
- id: mcp-docs
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: docs
    transport: stdio
    command: <node>
    args: [<repo>/integrations/dsh/local-web/docs-server.mjs]
    toolCallTimeoutMs: 30000
```

## Tools

- `docs_search(query, max=5, root?)` — ranked sections with file path, heading,
  first line, score and a 220-character excerpt.
- `docs_read(path, start?, offset?, lines=80)` — numbered lines from an indexed
  file; refuses paths outside the index. `offset` is accepted because models
  often reach for it instead of `start`.
- `docs_status()` — file/chunk counts, roots, build time. Use it when a search
  returns nothing.

The system prompt tells the model to search first, read before quoting, and
never invent a path; the tool descriptions repeat the same contract because a
3-bit model follows tool descriptions more reliably than prose.

## Index behaviour

- Extensions: `.md .markdown .mdx .txt .html .htm`; HTML is converted to text,
  `<script>`/`<style>` dropped.
- Roots default to `D:\AI使用教程`, `E:\ai\ninfer\docs`,
  `%USERPROFILE%\Documents`; override with `NINFER_DOCS_ROOTS`
  (`;`-separated, e.g. `NINFER_DOCS_ROOTS=D:\notes;E:\ai\research`).
- Skipped: `node_modules`, `.git`, `dist`, `build`, `temp`, `_retired*`, files
  over 2 MB, and secret-shaped names (`.env`, `settings.yaml`, `credentials*`).
- Chinese is indexed as bigrams with a stoplist; single Han characters are
  discarded because `的`/了 match every chunk and rank nothing.
- One index per process, rebuilt when the 5-minute window expires, so an edited
  note is found without restarting dsh. Current size: ~58 files / 788 chunks.

## Verification

```bash
cd E:/ai/ninfer/integrations/dsh/local-web
node docs-index.test.mjs          # index, Chinese search, HTML, paging, refusal
```

Manual MCP check (a JSONL file, not a shell one-liner — `printf` treats `\` as
an escape and produces invalid JSON, which the transport silently drops):

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"docs_search","arguments":{"query":"代理端口"}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"docs_read","arguments":{"path":"E:\\ai\\ninfer\\docs\\REQUEST_ROUTER.md","offset":94,"lines":3}}}
```

`docs_read` returns `"start": 94` and lines 94–96; `docs_status` reports the
roots and build time. End-to-end through dsh, a question about the proxy ports
configured in these notes is answered from `DEPLOYMENT_AGENT_GUIDE.md` instead
of from memory.

## Rollback

Set `disabled: true` on the `mcp-docs` entry in
`D:\ai\ninfer-dsh-home\profiles\web\cordis.patch.yml` and restart dsh
(`E:\ai\ninfer\runtime\dsh-home` is a junction to that home). The index lives only in
process memory, so nothing to clean up. Removing the code path entirely means
deleting the entry from `configure-dsh.mjs` and the four files above.
