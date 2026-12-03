// Occurrence-time tool-result pruning and duplicate collapsing for dsh 0.2.2.
//
// The stock pruner rewrites results when compaction runs. By then the full
// result has already been sent once, so the provider prefix cache cannot help
// and the context already paid for it. This plugin runs on
// `tools/post-execute` and replaces the content before the result is committed:
//   - a result identical to an earlier one becomes a short pointer (dedupe);
//   - a result over the character budget keeps head + marker + tail (prune).
// Both are deterministic; switches exist for A/B testing.
import { createHash } from 'node:crypto';
import { appendFile } from 'node:fs/promises';

export const name = 'tool-result-at-occurrence';

const PRUNE_AT_OCCURRENCE = (process.env.DSH_PRUNE_AT_OCCURRENCE ?? '1') !== '0';
const DEDUPE_TOOL_RESULTS = (process.env.DSH_DEDUPE_TOOL_RESULTS ?? '1') !== '0';
const THRESHOLD_CHARS = Number(process.env.DSH_PRUNE_THRESHOLD_CHARS ?? 8192);
const HEAD_CHARS = Number(process.env.DSH_PRUNE_HEAD_CHARS ?? 4096);
const TAIL_CHARS = Number(process.env.DSH_PRUNE_TAIL_CHARS ?? 1024);
const DEDUPE_MIN_CHARS = Number(process.env.DSH_DEDUPE_MIN_CHARS ?? 512);
const DEDUPE_PREVIEW_CHARS = Number(process.env.DSH_DEDUPE_PREVIEW_CHARS ?? 400);
const DEDUPE_CACHE_LIMIT = Number(process.env.DSH_DEDUPE_CACHE_LIMIT ?? 512);
// The model asked for this file's content; the read tool already paginates.
// Truncating it at occurrence would silently remove what the model needs, so
// only exact duplicates are collapsed for these tools.
const PRUNE_EXEMPT_TOOLS = new Set((process.env.DSH_PRUNE_EXEMPT_TOOLS ?? 'read,read_image,docs_read,mcp__docs__docs_read,web_fetch,web_search')
  .split(',').map(value => value.trim()).filter(Boolean));
const LOG = process.env.DSH_TOOL_PRUNE_LOG;

const PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n';
const seen = new WeakMap();

function log(entry) {
  if (!LOG) return;
  appendFile(LOG, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n').catch(() => {});
}

function textOf(blocks) {
  let out = '';
  for (const block of blocks ?? []) {
    if (block && block.type === 'text' && typeof block.text === 'string') out += block.text;
  }
  return out;
}

// Production shell results append a per-invocation temp path:
//   [output truncated; full output: C:\...\dsh-subprocess-...-1-....log]
// ANSI colour and CRLF also vary without changing the output. Normalize those
// before hashing so a repeated command still counts as a duplicate.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const TRUNC_FOOTER = /\r?\n?\[output truncated; full output: [^\]\r\n]+\]\s*$/;

export function normalizeForDigest(text) {
  return text
    .replace(ANSI, '')
    .replace(/\r\n?/g, '\n')
    .replace(TRUNC_FOOTER, '')
    .replace(/[ \t]+$/gm, '')
    .trimEnd();
}

function digest(text) {
  return createHash('sha1').update(text).digest('hex');
}

function measure(blocks) {
  let chars = 0;
  for (const block of blocks ?? []) {
    if (block?.type === 'text') chars += Array.from(block.text).length;
  }
  return chars;
}

/** Replace the middle of an over-budget text while keeping non-text blocks. */
export function pruneContent(blocks, config = {}) {
  const threshold = config.thresholdChars ?? THRESHOLD_CHARS;
  const head = config.headChars ?? HEAD_CHARS;
  const tail = config.tailChars ?? TAIL_CHARS;
  const total = measure(blocks);
  if (total <= threshold) return null;
  const removedStart = head;
  const removedEnd = total - tail;
  const pruned = [];
  let consumed = 0;
  let markerInserted = false;
  for (const block of blocks) {
    if (block.type !== 'text') {
      pruned.push(block);
      continue;
    }
    const points = Array.from(block.text);
    const blockStart = consumed;
    const blockEnd = blockStart + points.length;
    const headEnd = Math.min(points.length, Math.max(0, removedStart - blockStart));
    const tailStart = Math.min(points.length, Math.max(0, removedEnd - blockStart));
    const marker = blockStart < removedEnd && blockEnd > removedStart && !markerInserted ? PRUNE_MARKER : '';
    if (marker.length > 0) markerInserted = true;
    const text = points.slice(0, headEnd).join('') + marker + points.slice(tailStart).join('');
    if (text.length > 0) pruned.push({ ...block, text });
    consumed = blockEnd;
  }
  if (!markerInserted) return null;
  const after = measure(pruned);
  if (after >= total || after > threshold) return null;
  return pruned;
}

/** Replace a byte-identical result with a pointer to the earlier call. */
export function collapseDuplicate(blocks, earlierCallId, minChars = DEDUPE_MIN_CHARS) {
  const text = textOf(blocks);
  if (text.length < minChars) return null;
  return [{
    type: 'text',
    text: '[... duplicate tool result collapsed ...]\n' +
      'This call returned the same output as earlier call ' + earlierCallId +
      ' (volatile paths and ANSI colour ignored); the earlier result is kept in the conversation. Preview:\n' +
      text.slice(0, DEDUPE_PREVIEW_CHARS) + '\n',
  }];
}

function agentSeen(exec) {
  if (exec.agent === undefined) return null;
  let map = seen.get(exec.agent);
  if (map === undefined) {
    map = new Map();
    seen.set(exec.agent, map);
  }
  return map;
}

/**
 * Decide the replacement content for one tool result.
 * @returns replacement blocks, or null when the result stays unchanged.
 */
export function replaceContent(exec, result) {
  const blocks = result.content ?? [];
  const text = textOf(blocks);
  if (text.length === 0) return null;
  // Collapsing mixed content could hide an image behind identical text.
  const allText = blocks.every(block => block?.type === 'text');

  const map = agentSeen(exec);
  if (DEDUPE_TOOL_RESULTS && allText && map !== null && text.length >= DEDUPE_MIN_CHARS) {
    // Outcome is part of identity: identical text with a different error state
    // must not collapse, or a failure could hide behind an earlier success.
    const hash = (result.isError ? 'error|' : 'ok|') + digest(normalizeForDigest(text));
    const earlier = map.get(hash);
    if (earlier !== undefined) {
      const collapsed = collapseDuplicate(blocks, earlier);
      if (collapsed !== null) return { content: collapsed, kind: 'dedupe:' + earlier, charsBefore: text.length, charsAfter: textOf(collapsed).length };
    } else {
      if (map.size >= DEDUPE_CACHE_LIMIT) map.delete(map.keys().next().value);
      map.set(hash, exec.callId ?? '(earlier call)');
    }
  }

  if (PRUNE_AT_OCCURRENCE && !PRUNE_EXEMPT_TOOLS.has(exec.name)) {
    const pruned = pruneContent(blocks);
    if (pruned !== null) return { content: pruned, kind: 'prune', charsBefore: text.length, charsAfter: textOf(pruned).length };
  }
  return null;
}

export function apply(ctx) {
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    if (decision.kind !== 'accept') return decision;
    // A value replacement elsewhere owns the whole projection; content and
    // value are mutually exclusive in the pipeline.
    if (Object.hasOwn(decision, 'value')) return decision;
    // Nested dispatches feed their owning tool, not the model; direct calls
    // without an agent have no per-conversation duplicate scope.
    if (exec.parent !== undefined || exec.agent === undefined) return decision;
    const content = decision.content ?? result.content;
    try {
      const replacement = replaceContent(exec, { ...result, content });
      // Metadata only: logging `content` here would copy every pruned result
      // into the debug log and defeat the point of pruning.
      log({
        event: replacement === null ? 'keep' : replacement.kind,
        tool: exec.name, callId: exec.callId, agent: exec.agent.id,
        len: textOf(content).length, sha1: digest(textOf(content)).slice(0, 12),
        ...(replacement === null ? {} : {
          charsBefore: replacement.charsBefore,
          charsAfter: replacement.charsAfter,
        }),
      });
      if (replacement === null) return decision;
      return { ...decision, content: replacement.content };
    } catch (error) {
      log({ event: 'skipped', tool: exec.name, error: String(error?.message ?? error) });
      return decision;
    }
  });
}
