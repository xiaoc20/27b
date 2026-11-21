// SPDX-License-Identifier: Apache-2.0
// Human command: /delete-session [title fragment or id prefix].
//
// dsh ships /archive (hide) but no permanent session deletion.  Sessions live
// as zstd JSONL logs under $DSH_HOME/sessions/<workspace>/<session-id>/.
// This plugin removes that directory:
//   - a cold (not live) session is deleted immediately and removed from the
//     sidebar via the host's api-session/removed relay;
//   - a live session cannot be unlinked on Windows, so it is archived (hidden
//     now) and tombstoned; the next dsh start purges its files;
//   - the session running this command is never deletable.
// No model request, no network.  Only session ids returned by the host query
// service are ever used as paths.
import fs from 'node:fs';
import path from 'node:path';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';

export const name = 'local-delete-session';
export const inject = ['commands'];

const PENDING_FILE = 'delete-session-pending.json';
const SAFE_ID = /^session-[A-Za-z0-9-]{8,}$/;
const LIST_LIMIT = 15;
const PURGE_DELAY_MS = 5000;

function sessionsRoot() {
  return path.join(resolveDshHome(), 'sessions');
}

function pendingPath() {
  return path.join(resolveDshHome(), PENDING_FILE);
}

/** Read the tombstone list; any malformed file is treated as empty. */
export function readPending() {
  try {
    const value = JSON.parse(fs.readFileSync(pendingPath(), 'utf8'));
    return Array.isArray(value) ? value.filter(id => typeof id === 'string' && SAFE_ID.test(id)) : [];
  } catch {
    return [];
  }
}

function writePending(ids) {
  const unique = [...new Set(ids)];
  const target = pendingPath();
  const temp = `${target}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(temp, JSON.stringify(unique), 'utf8');
  fs.renameSync(temp, target);
}

/** Find the stored directory for one exact session id, if it exists. */
export function findSessionDir(id) {
  if (!SAFE_ID.test(id)) return null;
  const root = sessionsRoot();
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(root, entry.name, id);
    if (fs.existsSync(candidate)) return candidate;
  }
  const direct = path.join(root, id);
  return fs.existsSync(direct) ? direct : null;
}

function isLive(ctx, id) {
  const sessions = ctx.get?.('sessions');
  if (sessions?.get?.(id) !== undefined) return true;
  return ctx.get?.('agents')?.get?.(id)?.status === 'running';
}

function currentId(invocation) {
  return String(invocation.agent?.session?.header?.id ?? invocation.agent?.id ?? '');
}

function clip(text, max = 48) {
  const clean = String(text ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

async function titlesFor(query, ids, signal) {
  const titles = new Map();
  try {
    if (typeof query.readTitleSnapshots === 'function') {
      const observations = await query.readTitleSnapshots(ids, signal);
      for (const item of observations) {
        if (item?.status === 'fulfilled' && item.value?.title?.title) {
          titles.set(String(item.sessionId), item.value.title.title);
        }
      }
    } else if (typeof query.readTitle === 'function') {
      for (const id of ids) {
        const title = await query.readTitle(id, signal).catch(() => undefined);
        if (title?.title) titles.set(id, title.title);
      }
    }
  } catch {
    // Titles are presentation only; id matching still works without them.
  }
  return titles;
}

function renderRows(rows, current, liveIds) {
  return rows.map(({ id, title }, index) => {
    const marks = [];
    if (id === current) marks.push('当前');
    else if (liveIds.has(id)) marks.push('打开中');
    const suffix = marks.length ? ` (${marks.join('/')})` : '';
    return `${index + 1}. ${title ? `「${clip(title)}」` : '(无标题)'} ${id}${suffix}`;
  }).join('\n');
}

/**
 * Build the command handler.  Exported so tests can drive it without Cordis.
 * @param ctx - host context with optional sessionQuery / sessions / agents /
 *   workspaceRegistry services and an event emitter.
 * @returns the /delete-session handler.
 */
export function createHandler(ctx) {
  return async (invocation) => {
    const query = ctx.get?.('sessionQuery');
    if (!query?.listSessions) {
      return { kind: 'error', text: '会话查询服务不可用，无法删除。' };
    }
    const signal = invocation.signal;
    let records;
    try {
      records = await query.listSessions(signal);
    } catch (error) {
      return { kind: 'error', text: `读取会话列表失败：${error?.message ?? error}` };
    }
    const rows = records
      .filter(record => SAFE_ID.test(String(record?.header?.id ?? '')))
      .map(record => ({ id: String(record.header.id), createdAt: Number(record.header.createdAt) || 0 }))
      .sort((left, right) => right.createdAt - left.createdAt);
    const ids = rows.map(row => row.id);
    const titles = await titlesFor(query, ids, signal);
    const current = currentId(invocation);
    const liveIds = new Set(ids.filter(id => isLive(ctx, id)));
    const withTitles = rows.map(row => ({ ...row, title: titles.get(row.id) ?? '' }));
    const raw = String(invocation.rawInput ?? '').trim();

    if (!raw) {
      if (withTitles.length === 0) return { kind: 'success', text: '没有可删除的会话。' };
      return {
        kind: 'success',
        text: [
          `最近 ${Math.min(withTitles.length, LIST_LIMIT)} 个会话：`,
          renderRows(withTitles.slice(0, LIST_LIMIT), current, liveIds),
          '',
          '用法：/delete-session 标题片段 或 /delete-session session-xxxx',
          '当前会话不能删除；打开中的会话会先隐藏，重启 dsh 后清理文件。',
        ].join('\n'),
      };
    }

    const needle = raw.toLowerCase();
    const exact = withTitles.filter(row => row.id.toLowerCase() === needle ||
      row.id.toLowerCase() === `session-${needle}` ||
      (needle.startsWith('session-') && row.id.slice(8).toLowerCase() === needle.slice(8)));
    let matches = exact;
    if (matches.length === 0) {
      matches = withTitles.filter(row => row.id.toLowerCase().startsWith(needle) ||
        (needle.startsWith('session-') && row.id.slice(8).toLowerCase().startsWith(needle.slice(8))) ||
        row.title.toLowerCase().includes(needle));
    }

    if (matches.length === 0) {
      return { kind: 'error', text: `没有找到匹配「${clip(raw)}」的会话。\n\n最近会话：\n${renderRows(withTitles.slice(0, LIST_LIMIT), current, liveIds)}` };
    }
    if (matches.length > 1) {
      return {
        kind: 'error',
        text: [
          `「${clip(raw)}」匹配到 ${matches.length} 个会话，请给更精确的片段：`,
          renderRows(matches.slice(0, LIST_LIMIT), current, liveIds),
        ].join('\n'),
      };
    }

    const target = matches[0];
    const label = target.title ? `「${clip(target.title)}」` : '(无标题)';
    if (target.id === current) {
      return { kind: 'error', text: `不能删除正在运行的当前会话 ${label}。先新建会话，再删除它。` };
    }

    if (isLive(ctx, target.id)) {
      try {
        await ctx.get?.('workspaceRegistry')?.archiveSession?.(target.id);
      } catch (error) {
        return { kind: 'error', text: `归档失败：${error?.message ?? error}` };
      }
      const pending = readPending();
      if (!pending.includes(target.id)) writePending([...pending, target.id]);
      return {
        kind: 'success',
        text: `已从列表移除「${target.title || target.id}」。该会话正在打开中，文件将在下次启动 dsh 时自动删除。`,
      };
    }

    const dir = findSessionDir(target.id);
    if (dir === null) {
      return { kind: 'error', text: `找不到会话 ${target.id} 的存储目录（可能已被删除）。` };
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      return { kind: 'error', text: `删除失败：${error?.message ?? error}` };
    }
    try { ctx.emit?.('api-session/removed', target.id); } catch { /* list refresh is best-effort */ }
    const pending = readPending();
    if (pending.includes(target.id)) writePending(pending.filter(id => id !== target.id));
    return { kind: 'success', text: `已永久删除会话 ${label}（${target.id}）。` };
  };
}

/**
 * Delete tombstoned sessions whose files were still open when they were
 * requested.  Called shortly after dsh starts, when no live session can hold
 * them.  Live ids stay queued for the next start.
 * @param ctx - host context (sessions service optional).
 * @returns number of directories actually removed.
 */
export async function purgePending(ctx) {
  const ids = readPending();
  if (ids.length === 0) return 0;
  const keep = [];
  let removed = 0;
  for (const id of ids) {
    if (isLive(ctx, id)) { keep.push(id); continue; }
    const dir = findSessionDir(id);
    if (dir === null) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed++;
    } catch {
      keep.push(id);
    }
  }
  writePending(keep);
  return removed;
}

/** @param ctx - host context carrying the command registry. */
export function apply(ctx) {
  ctx.effect(() => {
    const timer = setTimeout(() => {
      purgePending(ctx).catch(() => { /* keep tombstones for the next start */ });
    }, PURGE_DELAY_MS);
    return () => clearTimeout(timer);
  }, 'delete-session: startup purge');
  ctx.effect(() => {
    const dispose = ctx.commands.register({
      name: 'delete-session',
      description: '删除会话：永久移除本地会话记录（当前会话不可删）',
      input: { hint: '会话标题片段或 session-id；留空列出最近会话' },
      handler: createHandler(ctx),
    });
    console.log('[delete-session] /delete-session registered');
    return dispose;
  }, 'delete-session: /delete-session');
}
