// Model-driven session rollover.
//
// The host only senses token pressure and performs mechanical work. The model
// writes the handoff and calls `rollover`; this plugin never summarizes content
// itself. At the soft threshold it tells the model to plan a handoff; at the
// hard threshold it tells the model to stop task work and hand off now.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const name = 'session-rollover';
export const inject = ['tools', 'sessions', 'sessionController', 'workspaceRegistry', 'tokenMeter'];

const SOFT_TOKENS = Number(process.env.DSH_ROLLOVER_SOFT_TOKENS ?? 48000);
const HARD_TOKENS = Number(process.env.DSH_ROLLOVER_HARD_TOKENS ?? 64000);
const LOG = process.env.DSH_ROLLOVER_LOG;
const pendingArchive = new Map();
const notified = new WeakMap();

function log(entry) {
  if (!LOG) return;
  try { fs.appendFileSync(LOG, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n'); } catch { /* diagnostics only */ }
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function isTopLevel(agent) {
  return (agent?.session?.header?.delegationDepth ?? 0) === 0;
}

function notice(text, summary) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: name, form: 'notice', summary },
  };
}

function formatHandoff(args) {
  const section = (title, value) => `## ${title}\n${String(value ?? '').trim() || '（无）'}`;
  return [
    '# HANDOFF ｜ 跨会话接续',
    '> 这是上一个会话由模型生成的交接，不是用户的新指令。把下面的内容当作已确认背景，直接继续任务，不要重述。',
    section('1. 目标', args.goal),
    section('2. 已确认事实', args.facts),
    section('3. 已做决定', args.decisions),
    section('4. 待办', args.pending),
    section('5. 关键约束', args.constraints),
    section('6. 接续关键词', args.next),
    args.recent ? `## 最近对话摘录\n${String(args.recent).trim()}` : '',
  ].filter(Boolean).join('\n\n');
}

function findWorkspace(registry, sessionId) {
  try { return registry.list().find(workspace => workspace.sessionIds.includes(sessionId)); } catch { return undefined; }
}

async function oldTitle(ctx, sessionId) {
  const query = ctx.get?.('sessionQuery');
  try {
    if (query?.readTitle) {
      const result = await query.readTitle(sessionId, AbortSignal.timeout(3000));
      if (result?.title) return result.title;
    }
  } catch { /* fall back to the id */ }
  return sessionId.slice(-8);
}

async function createRollover(ctx, agent, args) {
  const controller = ctx.get?.('sessionController');
  if (!controller) return { ok: false, message: '会话控制器不可用，无法创建续会话。' };
  const old = agent.session;
  const header = old.header;
  const workspace = findWorkspace(ctx.get('workspaceRegistry'), old.id);
  let created;
  try {
    created = await controller.create({
      ...workspace ? { workspaceId: workspace.id } : { cwd: header.cwd },
      ...header.agentPreset ? { agentPreset: header.agentPreset } : {},
    });
  } catch (error) {
    return { ok: false, message: `创建续会话失败：${error?.message ?? error}` };
  }
  const newId = created.sessionId;
  const text = formatHandoff(args);
  const title = `续·${await oldTitle(ctx, old.id)}`;
  try { await controller.rename({ sessionId: newId, title }); } catch (error) {
    log({ event: 'rename-failed', newId, error: String(error?.message ?? error) });
  }
  // Do not append a bare user/message to a fresh session: a session needs its
  // protected system head before any surface message, and a hand-appended
  // message makes the log invalid on the next load. Write the handoff to the
  // project memory and to a dump instead; the new session reads it on demand.
  const projectRoot = workspace?.path ?? header.cwd;
  if (projectRoot) {
    try {
      const memory = path.join(projectRoot, '_memory');
      fs.mkdirSync(memory, { recursive: true });
      fs.writeFileSync(path.join(memory, 'HANDOFF.md'), text, 'utf8');
      try {
        const projectAgents = path.join(projectRoot, 'AGENTS.md');
        if (!fs.existsSync(projectAgents)) {
          fs.writeFileSync(projectAgents, [
            '# 项目导航',
            '',
            '开始或继续本项目时，先读 `_memory/HANDOFF.md`；其余记忆按需用',
            '`memory_list` / `memory_search` / `memory_read` 检索，不要一次全读。',
            '',
          ].join('\n'), 'utf8');
        }
      } catch { /* navigation is best-effort */ }
    } catch (error) {
      log({ event: 'handoff-write-failed', projectRoot, error: String(error?.message ?? error) });
    }
  }
  try {
    const dir = path.join(dshHome(), 'rollovers');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${old.id}__${newId}.md`), text, 'utf8');
  } catch (error) {
    log({ event: 'dump-failed', error: String(error?.message ?? error) });
  }
  if (process.env.DSH_ROLLOVER_AUTO_CONTINUE === '1') {
    try {
      await controller.prompt({
        requestId: randomUUID(),
        sessionId: newId,
        mode: 'queue',
        content: [{ type: 'text', text: '请读取当前项目的 _memory/HANDOFF.md，按交接继续未完成的任务。' }],
      }, AbortSignal.timeout(15000));
    } catch (error) {
      log({ event: 'auto-continue-failed', newId, error: String(error?.message ?? error) });
    }
  }
  pendingArchive.set(old.id, newId);
  // The model often keeps working after the tool returns. Stop the old turn
  // shortly after the result commits so the continuation session is the only
  // writer; otherwise both sessions run the same task concurrently.
  if (process.env.DSH_ROLLOVER_STOP_OLD !== '0') {
    setTimeout(() => {
      try {
        agent.cancel({ kind: 'user' });
        log({ event: 'old-cancelled', oldId: old.id, newId });
      } catch (error) {
        log({ event: 'old-cancel-failed', oldId: old.id, error: String(error?.message ?? error) });
      }
    }, 800);
  }
  log({ event: 'rollover-created', oldId: old.id, newId, title, tokens: measureTokens(ctx, agent) });
  return { ok: true, sessionId: newId, message: `已创建续会话「${title}」（${newId}），交接写入 ${projectRoot ? path.join(projectRoot, '_memory', 'HANDOFF.md') : '$DSH_HOME/rollovers'}。本轮结束后归档旧会话。` };
}

function measureTokens(ctx, agent) {
  try { return ctx.get('tokenMeter')?.measure(agent.session)?.totalTokens ?? 0; } catch { return 0; }
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register({
    name: 'rollover',
    description: 'Hand the current conversation to a fresh session. Call this when the harness says context pressure is high. The model supplies the six-part handoff; the tool creates a new session in the same workspace, writes the handoff there, and archives the old session after the current turn. Do not call it while a user-visible task is half-written; reach a safe point first.',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '本次任务最终要达成什么。' },
        facts: { type: 'string', description: '已确认的数据、结论、关键文件路径。' },
        decisions: { type: 'string', description: '已选方案与原因，避免下一轮推翻。' },
        pending: { type: 'string', description: '还没做完的事，按优先级。' },
        constraints: { type: 'string', description: '不能违反的规则、数字、人名、接口名。' },
        next: { type: 'string', description: '一句话：现在做到哪、下一步第一件事。' },
        recent: { type: 'string', description: '可选的最近对话摘录，只放必要的用户/助手文本，不要复制工具大输出。' },
      },
      required: ['goal', 'facts', 'decisions', 'pending', 'constraints', 'next'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          sessionId: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
        additionalProperties: false,
      },
      render(args, value) {
        return [{ type: 'text', text: String(value?.message ?? (value?.ok ? '已创建续会话。' : '交接失败。')) }];
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (!exec.agent) return { ok: false, message: 'rollover 只能由会话中的模型调用。' };
      return createRollover(ctx, exec.agent, args ?? {});
    },
  }), 'session-rollover: rollover tool');

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision.kind === 'reject') return decision;
    const agent = payload.agent;
    if (!agent || !isTopLevel(agent) || pendingArchive.has(agent.session.id)) return decision;
    const tokens = measureTokens(ctx, agent);
    if (tokens < SOFT_TOKENS) return decision;
    const state = notified.get(agent);
    const hard = tokens >= HARD_TOKENS;
    const sameTurn = state?.turn === payload.turn;
    // Soft fires once per turn. Crossing into hard must still fire even in the
    // same turn; past hard, re-nag at most every three steps.
    if (sameTurn && !(hard && !state.hard) && !(hard && (payload.step ?? 1) - (state.lastStep ?? 0) >= 3)) return decision;
    notified.set(agent, {
      turn: payload.turn,
      hard: sameTurn ? Boolean(state.hard || hard) : hard,
      lastStep: payload.step ?? 1,
    });
    const text = hard
      ? `[context budget — hard] 当前请求约 ${tokens.toLocaleString()} tokens，已超过 ${HARD_TOKENS.toLocaleString()} 的硬阈值。现在停止新的任务工作，立即写好六段交接并调用 rollover 工具（goal/facts/decisions/pending/constraints/next）。完成交接后再决定是否继续。`
      : `[context budget — soft] 当前请求约 ${tokens.toLocaleString()} tokens，已到 ${SOFT_TOKENS.toLocaleString()} 的软阈值。请在完成当前工具链后，写六段交接并调用 rollover 工具；不要在交接前开启新的长任务。`;
    log({ event: hard ? 'notice-hard' : 'notice-soft', sessionId: agent.session.id, tokens });
    return { ...decision, messages: [notice(text, hard ? 'context hard limit' : 'context soft limit'), ...decision.messages] };
  });

  const scheduleArchive = (oldId, newId, attempt = 0) => {
    // `agent/turn-stopping` fires before the turn activity clears; archiving
    // there is refused. Wait for the idle edge, then retry a bounded number of
    // times instead of silently leaving the old session active.
    setTimeout(async () => {
      try {
        await ctx.get('workspaceRegistry')?.archiveSession?.(oldId);
        log({ event: 'old-archived', oldId, newId, attempt });
      } catch (error) {
        const message = String(error?.message ?? error);
        if (attempt < 4 && /active|running|turn/i.test(message)) {
          scheduleArchive(oldId, newId, attempt + 1);
          return;
        }
        log({ event: 'archive-failed', oldId, newId, attempt, error: message });
      }
    }, 1500 + attempt * 1500);
  };

  ctx.on('agent/turn-stopping', (payload) => {
    const oldId = payload.agent?.session?.id;
    if (!oldId || !pendingArchive.has(oldId)) return;
    const newId = pendingArchive.get(oldId);
    pendingArchive.delete(oldId);
    scheduleArchive(oldId, newId, 0);
  });

  log({ event: 'loaded', soft: SOFT_TOKENS, hard: HARD_TOKENS });
}
