// Project lifecycle commands: list projects and remove an unused project
// together with its workspace registration, sessions, project memory and
// (on explicit purge) its directory. Trash is the default; deletion is never
// silent: a dry-run plan is returned unless `confirm` is present.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const name = 'local-project-admin';
export const inject = ['commands', 'workspaceRegistry', 'sessions'];

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function clip(text, max = 80) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? value.slice(0, max - 1) + '…' : value;
}

function bytes(n) {
  if (n > 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  if (n > 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

function dirSize(target) {
  let total = 0;
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else { try { total += fs.statSync(full).size; } catch { /* ignore */ } }
    }
  };
  try { if (fs.statSync(target).isDirectory()) walk(target); else total = fs.statSync(target).size; } catch { /* missing */ }
  return total;
}

function safeSlug(text) {
  return String(text).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'project';
}

function findWorkspace(registry, needle) {
  const list = registry.list();
  const exact = list.filter(w => w.id === needle || w.title === needle);
  if (exact.length === 1) return exact[0];
  const byPath = list.filter(w => path.resolve(w.path) === path.resolve(needle));
  if (byPath.length === 1) return byPath[0];
  const loose = list.filter(w => w.title.toLowerCase().includes(needle.toLowerCase()) || w.path.toLowerCase().includes(needle.toLowerCase()));
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) return { ambiguous: loose };
  return null;
}

function findSessionDirs(sessionId) {
  const root = path.join(dshHome(), 'sessions');
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === sessionId) { found.push(full); continue; }
      walk(full, depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

function projectArtifacts(root) {
  const candidates = ['_memory', 'AGENTS.md', 'HANDOFF.md', 'MEMORY.md'];
  return candidates.map(name => path.join(root, name)).filter(file => fs.existsSync(file));
}

function movePath(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.cpSync(src, dest, { recursive: true, force: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

function assertSafePurge(root) {
  const resolved = path.resolve(root);
  const home = path.resolve(os.homedir());
  if (!resolved || resolved === home || resolved === path.dirname(resolved)) throw new Error('拒绝删除用户主目录或磁盘根目录。');
  if (resolved === path.resolve(dshHome())) throw new Error('拒绝删除 DSH_HOME。');
  if (resolved.split(path.sep).filter(Boolean).length < 3) throw new Error('路径层级太浅，拒绝 purge。');
}

function planFor(workspace, currentSessionId) {
  const root = workspace.path;
  const sessions = workspace.sessionIds.filter(id => id !== currentSessionId);
  const memory = projectArtifacts(root);
  const memoryBytes = memory.reduce((sum, file) => sum + dirSize(file), 0);
  return {
    workspace, root, sessions, memory, memoryBytes,
    lines: [
      `项目：${workspace.title}  (${workspace.id})`,
      `路径：${root}`,
      `会话：${workspace.sessionIds.length} 个${workspace.sessionIds.includes(currentSessionId) ? '（含当前会话）' : ''}`,
      `记忆：${memory.length} 项，约 ${bytes(memoryBytes)}`,
      ...memory.map(file => `  - ${path.relative(root, file)}`),
      '',
      '默认只移入回收站，不碰源码目录；加 `purge` 才会连项目目录一起永久删除。',
      `执行：/project-delete ${workspace.title} confirm        （移到回收站）`,
      `      /project-delete ${workspace.title} confirm purge （连项目目录永久删除）`,
    ],
  };
}

async function removeProject(ctx, workspace, currentSessionId, purge) {
  if (workspace.sessionIds.includes(currentSessionId)) {
    return { kind: 'error', text: '目标项目包含当前会话，先切换到其他 workspace 再删除。' };
  }
  const registry = ctx.get('workspaceRegistry');
  const plan = planFor(workspace, currentSessionId);
  const trash = path.join(dshHome(), 'trash-projects', `${new Date().toISOString().replace(/[:.]/g, '-')}-${safeSlug(workspace.title)}`);
  const moved = [];

  // Stop and archive any live session before removing its log.
  for (const id of plan.sessions) {
    try {
      const live = ctx.get('sessions')?.get?.(id);
      if (live) await registry.archiveSession?.(id, { stopActivity: true });
    } catch { /* the log removal below still reports a locked file */ }
  }

  try {
    if (purge) assertSafePurge(plan.root);
    if (purge) {
      for (const file of plan.memory) fs.rmSync(file, { recursive: true, force: true });
      fs.rmSync(plan.root, { recursive: true, force: true });
    } else {
      for (const file of plan.memory) {
        const dest = path.join(trash, 'project', path.relative(plan.root, file));
        movePath(file, dest);
        moved.push(dest);
      }
    }
    for (const id of plan.sessions) {
      for (const dir of findSessionDirs(id)) {
        const dest = path.join(trash, 'sessions', id);
        if (purge) fs.rmSync(dir, { recursive: true, force: true });
        else { movePath(dir, dest); moved.push(dest); }
      }
      const cacheFile = path.join(dshHome(), 'storages', 'session_projcache', 'sessions', id + '.json');
      if (fs.existsSync(cacheFile)) {
        if (purge) fs.rmSync(cacheFile, { force: true });
        else { const dest = path.join(trash, 'project-cache', id + '.json'); movePath(cacheFile, dest); moved.push(dest); }
      }
    }
    if (!purge) {
      fs.mkdirSync(trash, { recursive: true });
      fs.writeFileSync(path.join(trash, 'manifest.json'), JSON.stringify({
        time: new Date().toISOString(), workspace: { id: workspace.id, title: workspace.title, path: workspace.path },
        sessions: plan.sessions, memory: plan.memory.map(file => path.relative(plan.root, file)), mode: 'trash',
      }, null, 2), 'utf8');
    }
    const deleted = await registry.delete(workspace.id);
    return {
      kind: 'success',
      text: [
        purge ? `已永久删除项目「${workspace.title}」及其记忆、会话和目录。` : `已删除项目「${workspace.title}」，数据移入回收站。`,
        `workspace 注册：${deleted ? '已移除' : '未找到'}`,
        `会话日志：${plan.sessions.length} 个`,
        purge ? '源码目录：已删除' : `源码目录：保留（${plan.root}）`,
        purge ? '' : `回收站：${trash}`,
      ].filter(Boolean).join('\n'),
    };
  } catch (error) {
    return { kind: 'error', text: `删除失败：${error?.message ?? error}` };
  }
}

export function apply(ctx) {
  ctx.effect(() => ctx.commands.register({
    name: 'projects',
    description: '列出项目/workspace：路径、会话数、记忆大小，用于清理过期项目',
    input: { hint: '无需参数' },
    handler: async () => {
      const list = ctx.get('workspaceRegistry').list();
      if (!list.length) return { kind: 'success', text: '没有已注册的项目。' };
      const lines = ['项目列表：'];
      for (const w of list) {
        const memory = projectArtifacts(w.path);
        const size = memory.reduce((sum, file) => sum + dirSize(file), 0);
        lines.push(`- ${w.title}  ${w.id.slice(0, 8)}  ${w.sessionIds.length} 会话  ${bytes(size)} 记忆`);
        lines.push(`  ${w.path}`);
      }
      lines.push('', '删除前先看 /project-delete <标题> 的计划。');
      return { kind: 'success', text: lines.join('\n') };
    },
  }), 'project-admin: /projects');

  ctx.effect(() => ctx.commands.register({
    name: 'project-delete',
    description: '删除过期项目：workspace、会话、_memory/AGENTS/HANDOFF 一起处理；默认进回收站',
    input: { hint: '<项目标题|id> [confirm] [purge]' },
    handler: async invocation => {
      const raw = String(invocation.rawInput ?? '').trim();
      const tokens = raw.split(/\s+/).filter(Boolean);
      const purge = tokens.includes('purge');
      const confirm = tokens.includes('confirm');
      const words = tokens.filter(token => token !== 'purge' && token !== 'confirm');
      if (!words.length) return { kind: 'error', text: '用法：/project-delete <项目标题|id> [confirm] [purge]' };
      const needle = words.join(' ');
      const found = findWorkspace(ctx.get('workspaceRegistry'), needle);
      if (!found) return { kind: 'error', text: `没有找到项目「${needle}」。先运行 /projects。` };
      if (found.ambiguous) {
        return { kind: 'error', text: `「${needle}」匹配到多个项目：\n${found.ambiguous.map(w => `- ${w.title} (${w.id})`).join('\n')}` };
      }
      const currentId = invocation.agent?.session?.header?.id ?? '';
      if (!confirm) return { kind: 'success', text: planFor(found, currentId).lines.join('\n') };
      return removeProject(ctx, found, currentId, purge);
    },
  }), 'project-admin: /project-delete');
}
