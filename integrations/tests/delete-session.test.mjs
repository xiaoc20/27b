// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHandler, purgePending, readPending, findSessionDir } from '../dsh/local-agent/delete-session.mjs';

const A = 'session-aaaaaaaa-1111-2222-3333-444444444444';
const B = 'session-bbbbbbbb-1111-2222-3333-444444444444';
const C = 'session-cccccccc-1111-2222-3333-444444444444';
const CURRENT = 'session-dddddddd-1111-2222-3333-444444444444';

function tempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delete-'));
  process.env.DSH_HOME = home;
  return home;
}

function addSession(home, id, project = '--proj--') {
  const dir = path.join(home, 'sessions', project, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v3.jsonl.zstd'), 'x');
  return dir;
}

function ctxFor({ ids, titles = {}, live = new Set(), current = CURRENT }) {
  const calls = { archived: [], removed: [] };
  const records = ids.map((id, index) => ({
    header: { id, createdAt: 1000 + index, cwd: 'D:\\ai\\x' },
    live: live.has(id),
    persisted: true,
  }));
  return {
    calls,
    current,
    get(name) {
      if (name === 'sessionQuery') {
        return {
          listSessions: async () => records,
          readTitleSnapshots: async requested => requested.map(id => ({
            sessionId: id,
            status: 'fulfilled',
            value: { session: { id }, ...(titles[id] ? { title: { title: titles[id] } } : {}) },
          })),
        };
      }
      if (name === 'sessions') return { get: id => (live.has(id) ? { id } : undefined) };
      if (name === 'agents') return { get: id => (live.has(id) ? { id, status: 'idle' } : undefined) };
      if (name === 'workspaceRegistry') {
        return { archiveSession: async id => { calls.archived.push(id); } };
      }
      return undefined;
    },
    emit(event, id) { calls.removed.push([event, id]); },
  };
}

function invoke(ctx, rawInput) {
  return createHandler(ctx)({
    agent: { session: { header: { id: ctx.current } } },
    rawInput,
    signal: new AbortController().signal,
  });
}

test('deletes a cold session matched by title', async () => {
  const home = tempHome();
  const dir = addSession(home, A);
  const ctx = ctxFor({ ids: [CURRENT, A], titles: { [A]: '旧测试会话' } });
  const result = await invoke(ctx, '旧测试');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /已永久删除/);
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(ctx.calls.removed, [['api-session/removed', A]]);
});

test('deletes by id prefix and never touches the current session', async () => {
  const home = tempHome();
  const dir = addSession(home, A);
  const ctx = ctxFor({ ids: [CURRENT], titles: {} });
  const refused = await invoke(ctx, 'session-dddddddd');
  assert.equal(refused.kind, 'error');
  assert.match(refused.text, /当前会话/);
  assert.equal(fs.existsSync(dir), true);
});

test('deletes a live session immediately and drops it from the list', async () => {
  const home = tempHome();
  const dir = addSession(home, B);
  const ctx = ctxFor({ ids: [CURRENT, B], titles: { [B]: '打开中的会话' }, live: new Set([B]) });
  const result = await invoke(ctx, '打开中');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /已永久删除/);
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(ctx.calls.removed, [['api-session/removed', B]]);
  assert.deepEqual(readPending(), []);
});

test('falls back to a tombstone when an open log cannot be unlinked', async () => {
  const home = tempHome();
  const dir = addSession(home, B);
  const original = fs.rmSync;
  fs.rmSync = () => { throw new Error('EBUSY: resource busy or locked'); };
  try {
    const ctx = ctxFor({ ids: [CURRENT, B], titles: { [B]: '打开中的会话' }, live: new Set([B]) });
    const result = await invoke(ctx, '打开中');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /下次启动/);
    assert.deepEqual(ctx.calls.archived, [B]);
    assert.deepEqual(ctx.calls.removed, [['api-session/removed', B]]);
    assert.equal(fs.existsSync(dir), true);
    assert.deepEqual(readPending(), [B]);
  } finally {
    fs.rmSync = original;
  }
});

test('lists recent sessions when no argument is given', async () => {
  const home = tempHome();
  addSession(home, A);
  const ctx = ctxFor({ ids: [CURRENT, A], titles: { [A]: '旧测试' } });
  const result = await invoke(ctx, '   ');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /最近/);
  assert.match(result.text, /旧测试/);
  assert.equal(fs.existsSync(findSessionDir(A)), true);
});

test('ambiguous match refuses instead of guessing', async () => {
  const home = tempHome();
  addSession(home, A);
  addSession(home, B);
  const ctx = ctxFor({ ids: [CURRENT, A, B], titles: { [A]: '测试一', [B]: '测试二' } });
  const result = await invoke(ctx, '测试');
  assert.equal(result.kind, 'error');
  assert.match(result.text, /匹配到 2 个/);
  assert.equal(fs.existsSync(findSessionDir(A)), true);
  assert.equal(fs.existsSync(findSessionDir(B)), true);
});

test('startup purge deletes queued cold sessions and keeps live ones', async () => {
  const home = tempHome();
  const cold = addSession(home, A);
  const live = addSession(home, B);
  fs.writeFileSync(path.join(home, 'delete-session-pending.json'), JSON.stringify([A, B]));
  const ctx = ctxFor({ ids: [A, B], live: new Set([B]) });
  const removed = await purgePending(ctx);
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(cold), false);
  assert.equal(fs.existsSync(live), true);
  assert.deepEqual(readPending(), [B]);
});

test('rejects path-like input and unknown ids', async () => {
  const home = tempHome();
  addSession(home, A);
  const ctx = ctxFor({ ids: [CURRENT, A] });
  for (const bad of ['..\\..\\Windows', 'session-../../x', 'nothing-here']) {
    const result = await invoke(ctx, bad);
    assert.equal(result.kind, 'error');
  }
  assert.equal(fs.existsSync(findSessionDir(A)), true);
});
