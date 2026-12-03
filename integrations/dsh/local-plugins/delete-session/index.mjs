// SPDX-License-Identifier: Apache-2.0
// Human command: /delete-session [title fragment or id prefix].
//
// dsh ships /archive (hide) but no permanent session deletion.  Sessions live
// as zstd JSONL logs under $DSH_HOME/sessions/<workspace>/<session-id>/.
// This plugin removes that directory:
//   - a cold (not live) session is deleted immediately and removed from the
//     sidebar via the host's api-session/removed relay;
//   - a live session is removed from the sidebar immediately; its files are
//     unlinked at once when Windows allows it, otherwise tombstoned and purged
//     on the next dsh start;
//   - the session running this command is never deletable.
// No model request, no network.  Only session ids returned by the host query
// service are ever used as paths.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function resolveDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

export const name = 'local-delete-session';
export const inject = ['commands'];

const PENDING_FILE = 'delete-session-pending.json';
const SAFE_ID = /^session-[A-Za-z0-9-]{8,}$/;
const LIST_LIMIT = 15;
const PURGE_DELAY_MS = 5000;
export const DELETE_ROUTE = '/local/delete-session';
const MAX_BODY_BYTES = 8 * 1024;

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
 * Remove one session: delete its directory, fall back to archive + tombstone
 * when Windows keeps the log open, and always drop it from the sidebar.
 * Shared by the /delete-session command and the sidebar delete button route.
 * @param ctx - host context with optional workspaceRegistry service and emitter.
 * @param id - exact session id (already validated against SAFE_ID).
 * @returns deletion outcome; ok=false means no storage directory was found.
 */
export async function removeSession(ctx, id) {
  if (!SAFE_ID.test(id)) return { ok: false };
  const dir = findSessionDir(id);
  if (dir === null) return { ok: false };

  // Remove the files first.  A live session may hold its log open on Windows,
  // in which case the unlink fails and we fall back to archive + tombstone.
  let deleted = false;
  let unlinkError = null;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    try { fs.rmSync(path.join(resolveDshHome(), 'storages', 'session_projcache', 'sessions', id + '.json'), { force: true }); } catch { /* cache hint only */ }
    deleted = true;
  } catch (error) {
    unlinkError = error;
  }

  // The sidebar is driven by the host's session list.  Archive hides a live
  // session; the removed relay is what actually drops it from the open list.
  // Both are best-effort: a missing service must not leave the row visible.
  let archiveError = null;
  if (!deleted) {
    try {
      await ctx.get?.('workspaceRegistry')?.archiveSession?.(id);
    } catch (error) {
      archiveError = error;
    }
  }
  try { ctx.emit?.('api-session/removed', id); } catch { /* list refresh is best-effort */ }

  const pending = readPending();
  if (deleted) {
    if (pending.includes(id)) writePending(pending.filter(pendingId => pendingId !== id));
    return { ok: true, deleted: true };
  }
  if (!pending.includes(id)) writePending([...pending, id]);
  return { ok: true, deleted: false, unlinkError, archiveError };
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

    const outcome = await removeSession(ctx, target.id);
    if (!outcome.ok) {
      return { kind: 'error', text: `找不到会话 ${target.id} 的存储目录（可能已被删除）。` };
    }
    if (outcome.deleted) {
      return { kind: 'success', text: `已永久删除会话 ${label}（${target.id}）。` };
    }
    const reason = outcome.unlinkError?.message ? `（${outcome.unlinkError.message}）` : '';
    const archiveNote = outcome.archiveError ? `；归档接口报错：${outcome.archiveError.message}` : '';
    return {
      kind: 'success',
      text: `已从会话列表移除 ${label}（${target.id}）${reason}${archiveNote}。文件将在下次启动 dsh 时自动删除。`,
    };
  };
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(payload));
}

/**
 * Build the host route behind the sidebar's 删除会话 menu item.  The browser
 * posts { id, currentId }; the route validates the id, refuses the session the
 * caller is looking at, and reuses the same removal path as the command.
 * Security matches the other host routes: connection.requestRejection is the
 * Host/Origin fence plus login-token cookie check.
 * @param ctx - host context (optional connection service).
 * @returns an HTTP handler for webServer.register({ kind: 'exact' }).
 */
export function createDeleteRoute(ctx) {
  return async (req, res) => {
    const rejection = ctx.get?.('connection')?.requestRejection?.(req);
    if (rejection !== undefined) {
      res.statusCode = rejection;
      res.end(rejection === 401 ? 'unauthorized' : 'forbidden');
      return;
    }
    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('allow', 'POST');
      res.end();
      return;
    }
    let body = '';
    try {
      for await (const chunk of req) {
        body += chunk;
        if (body.length > MAX_BODY_BYTES) {
          sendJson(res, 413, { ok: false, error: '请求体过大' });
          return;
        }
      }
    } catch {
      sendJson(res, 400, { ok: false, error: '读取请求失败' });
      return;
    }
    let payload = null;
    try { payload = JSON.parse(body); } catch { payload = null; }
    const id = String(payload?.id ?? '');
    const currentId = String(payload?.currentId ?? '');
    if (!SAFE_ID.test(id)) {
      sendJson(res, 400, { ok: false, error: '会话 id 无效' });
      return;
    }
    if (id === currentId) {
      sendJson(res, 409, { ok: false, error: '不能删除当前打开的会话' });
      return;
    }
    const outcome = await removeSession(ctx, id);
    if (!outcome.ok) {
      sendJson(res, 404, { ok: false, error: '找不到会话存储目录（可能已被删除）' });
      return;
    }
    sendJson(res, 200, { ok: true, deleted: outcome.deleted });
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
  ctx.inject?.(['webServer'], webCtx => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: DELETE_ROUTE,
      handler: createDeleteRoute(webCtx),
    }), `delete-session: POST ${DELETE_ROUTE}`);
  });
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
