#!/usr/bin/env node
// Anthropic Messages router for Claude Code: only the 27B is special.
//
// Claude Code has one ANTHROPIC_BASE_URL per session, but it sends the chosen
// model id in every request body.  This tiny reverse proxy keeps one base URL:
//
//   local-27b / *27b*  ->  the user's local NInfer engine (127.0.0.1:1234)
//   every other model   ->  the user's OWN current Claude Code provider,
//                           read live from the cc-switch database
//                           (~/.cc-switch/cc-switch.db, app_type='claude').
//
// No cloud host is hardcoded here.  The fallback base URL and token come from
// the provider the user configured in cc-switch.  For local requests the auth
// header is stripped; for cloud requests the configured provider token is
// applied.  Streaming SSE is piped byte-for-byte; prompt content is never
// logged.  Selecting any non-27B model therefore keeps the exact current setup.
//
// Endpoint: http://127.0.0.1:1849
// Env:
//   CLAUDE_ROUTER_PORT                default 1849
//   CLAUDE_ROUTER_LOCAL               default http://127.0.0.1:1234
//   CLAUDE_ROUTER_LOCAL_MODELS        default local-27b,qwen3.8-27b
//   CLAUDE_ROUTER_FALLBACK_PROVIDER   provider name or id; default = cc-switch current
//   CLAUDE_ROUTER_CC_DB               default ~/.cc-switch/cc-switch.db
//   CLAUDE_ROUTER_LOG                 default <cwd>/runtime/logs/claude-router.log

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = Number(process.env.CLAUDE_ROUTER_PORT || 1849);
const HOST = process.env.CLAUDE_ROUTER_HOST || '127.0.0.1';
const LOCAL_BASE = new URL(process.env.CLAUDE_ROUTER_LOCAL || 'http://127.0.0.1:1234');
const LOCAL_MODELS = (process.env.CLAUDE_ROUTER_LOCAL_MODELS || 'local-27b,qwen3.8-27b')
  .split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
const FALLBACK_PROVIDER = process.env.CLAUDE_ROUTER_FALLBACK_PROVIDER || '';
const CC_DB = process.env.CLAUDE_ROUTER_CC_DB || path.join(os.homedir(), '.cc-switch', 'cc-switch.db');
const LOG = process.env.CLAUDE_ROUTER_LOG || path.join(process.cwd(), 'runtime', 'logs', 'claude-router.log');
const LOCAL_CONFIG = process.env.CLAUDE_ROUTER_LOCAL_CONFIG || path.join(process.cwd(), 'config', 'claude-router-local.json');
const MAX_BODY = 64 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = Number(process.env.CLAUDE_ROUTER_TIMEOUT_MS || 900_000);

let lastFallback = null;

function log(line) {
  const text = `${new Date().toISOString()} ${line}`;
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, text + '\n');
  } catch { /* logging must not break routing */ }
}

/** True when a model id belongs to the local 27B. */
export function isLocalModel(model) {
  const id = String(model ?? '').trim().toLowerCase();
  if (!id) return false;
  return LOCAL_MODELS.some(prefix => id === prefix || id.startsWith(prefix)) ||
    /(^|[^a-z])27b([^a-z]|$)/.test(id);
}

function isRouterUrl(value) {
  try {
    const url = new URL(value);
    return ['127.0.0.1', 'localhost', '::1'].includes(url.hostname) && Number(url.port) === PORT;
  } catch {
    return false;
  }
}

/** Model-specific tuning file; re-read per request so edits apply live. */
export function readLocalTuning() {
  try {
    return JSON.parse(fs.readFileSync(LOCAL_CONFIG, 'utf8'));
  } catch {
    return {};
  }
}

function appendSystemText(system, text) {
  if (Array.isArray(system)) return [...system, { type: 'text', text }];
  if (typeof system === 'string' && system.trim()) return [{ type: 'text', text: system }, { type: 'text', text }];
  return [{ type: 'text', text }];
}

/**
 * Apply the local 27B tuning to one Anthropic request body.  Cloud bodies are
 * never touched.  The allowlist and prompt live in config/claude-router-local.json
 * so the user can iterate without editing code.
 * @param payload - parsed Anthropic request
 * @returns short diagnostics for the log
 */
export function applyLocalTuning(payload) {
  if (payload === null || typeof payload !== 'object') return 'tools=?';
  const tuning = readLocalTuning();
  let note = '';
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  if (Array.isArray(tuning.toolAllowlist) && tuning.toolAllowlist.length > 0) {
    const allow = new Set(tuning.toolAllowlist.map(String));
    const before = tools.length;
    payload.tools = tools.filter(tool => allow.has(String(tool?.name ?? '')));
    note = `tools=${before}->${payload.tools.length}`;
  } else {
    note = `tools=${tools.length}`;
  }
  if (typeof tuning.appendSystemPrompt === 'string' && tuning.appendSystemPrompt.trim()) {
    payload.system = appendSystemText(payload.system, tuning.appendSystemPrompt);
    note += ` sys+${tuning.appendSystemPrompt.length}ch`;
  }
  if (tuning.logToolNames !== false) {
    note += ` names=${tools.map(tool => String(tool?.name ?? '')).join(',')}`;
  }
  return note;
}

/**
 * Resolve the user's own fallback provider from cc-switch.  The current
 * provider is preferred, but a provider whose base URL is this router is
 * skipped (otherwise every cloud request would loop back here).  The caller
 * may pin a provider by name or id through CLAUDE_ROUTER_FALLBACK_PROVIDER.
 * @returns {{id:string,name:string,base:string,token:string}|null}
 */
export function readFallbackProvider() {
  try {
    const db = new DatabaseSync(CC_DB, { readOnly: true });
    const rows = db.prepare(
      "select id, name, is_current, settings_config from providers where app_type='claude'",
    ).all();
    db.close();
    const parsed = rows.map(row => {
      let env = {};
      try { env = JSON.parse(row.settings_config)?.env ?? {}; } catch { /* ignore malformed rows */ }
      return {
        id: String(row.id),
        name: String(row.name ?? ''),
        current: Boolean(row.is_current),
        base: String(env.ANTHROPIC_BASE_URL ?? ''),
        token: String(env.ANTHROPIC_AUTH_TOKEN ?? ''),
      };
    }).filter(provider => provider.base && !isRouterUrl(provider.base));
    let chosen = null;
    if (FALLBACK_PROVIDER) {
      chosen = parsed.find(provider => provider.name === FALLBACK_PROVIDER || provider.id === FALLBACK_PROVIDER) ?? null;
    }
    chosen ??= parsed.find(provider => provider.current) ?? null;
    chosen ??= parsed[0] ?? null;
    if (chosen) lastFallback = chosen;
    return chosen;
  } catch (error) {
    log(`cc-switch read failed: ${error?.message ?? error}`);
    return lastFallback;
  }
}

function joinUpstream(base, requestPath) {
  const prefix = base.replace(/\/+$/, '');
  const suffix = requestPath.startsWith('/') ? requestPath : `/${requestPath}`;
  return new URL(prefix + suffix);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function sendJson(response, statusCode, value) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': String(body.length),
  });
  response.end(body);
}

function anthropicError(response, statusCode, message, kind = 'api_error') {
  sendJson(response, statusCode, { type: 'error', error: { type: kind, message } });
}

function upstreamHeaders(request, local, fallback) {
  const headers = { ...request.headers };
  delete headers.host;
  delete headers.connection;
  delete headers['content-length'];
  delete headers['transfer-encoding'];
  headers['accept-encoding'] = 'identity';
  if (local) {
    delete headers.authorization;
    delete headers['x-api-key'];
  } else if (fallback?.token) {
    headers.authorization = `Bearer ${fallback.token}`;
    delete headers['x-api-key'];
  }
  return headers;
}

const server = http.createServer(async (request, response) => {
  const started = Date.now();
  const requestPath = request.url || '/';

  if (requestPath === '/health') {
    const fallback = readFallbackProvider();
    sendJson(response, 200, {
      ok: true,
      local: LOCAL_BASE.origin,
      localModels: LOCAL_MODELS,
      fallback: fallback ? { name: fallback.name, base: fallback.base } : null,
      note: 'non-27B requests use the cc-switch provider above',
    });
    return;
  }

  // Claude Code gateway discovery is optional; a static local list is enough.
  if (requestPath === '/v1/models' && request.method === 'GET') {
    sendJson(response, 200, {
      object: 'list',
      data: LOCAL_MODELS.map(id => ({
        id,
        type: 'model',
        display_name: id === 'local-27b' ? 'Local Qwen3.8-27B' : id,
      })),
    });
    return;
  }

  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    anthropicError(response, error.statusCode || 400, error.message, 'invalid_request_error');
    return;
  }

  let model = '';
  let payload = null;
  if (body.length > 0) {
    try {
      payload = JSON.parse(body.toString('utf8'));
      model = String(payload?.model ?? '');
    } catch { /* keep empty */ }
  }

  const local = isLocalModel(model);
  let tuningNote = '';
  if (local && payload !== null) {
    tuningNote = applyLocalTuning(payload);
    body = Buffer.from(JSON.stringify(payload));
  }
  const fallback = local ? null : readFallbackProvider();
  if (!local && fallback === null) {
    anthropicError(response, 503,
      '找不到可用的非 27B provider 配置。请在 CC Switch 里选中你的云端 provider，或设置 CLAUDE_ROUTER_FALLBACK_PROVIDER。');
    return;
  }

  const base = local ? LOCAL_BASE : new URL(fallback.base);
  const target = joinUpstream(base.href, requestPath);
  const transport = target.protocol === 'https:' ? https : http;
  const headers = upstreamHeaders(request, local, fallback);

  const proxyRequest = transport.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    method: request.method,
    path: target.pathname + target.search,
    headers,
    timeout: UPSTREAM_TIMEOUT_MS,
  }, upstreamResponse => {
    response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
    upstreamResponse.on('error', () => response.destroy());
    log(`path=${requestPath} model=${model || '-'} route=${local ? 'local' : `cloud:${fallback.name || fallback.id}`} status=${upstreamResponse.statusCode} ms=${Date.now() - started} bytes=${body.length}${tuningNote ? ` ${tuningNote}` : ''}`);
  });

  proxyRequest.on('timeout', () => {
    proxyRequest.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' }));
  });
  proxyRequest.on('error', error => {
    const refused = error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND';
    if (local && refused) {
      log(`model=${model} route=local status=503 ${error.code}`);
      anthropicError(response, 503,
        '本地 27B 引擎没有在运行。请先启动 E:\\ai\\ninfer\\start.cmd（只需引擎时用 start.ps1 -EngineOnly），或切换到其他模型。');
      return;
    }
    log(`model=${model || '-'} route=${local ? 'local' : `cloud:${fallback.name || fallback.id}`} status=502 ${error.code || error.message}`);
    if (!response.headersSent) anthropicError(response, 502, `上游请求失败：${error.message}`);
    else response.destroy();
  });

  proxyRequest.end(body);
});

server.listen(PORT, HOST, () => {
  const fallback = readFallbackProvider();
  log(`listening http://${HOST}:${PORT} local=${LOCAL_BASE.origin} fallback=${fallback ? `${fallback.name} ${fallback.base}` : 'NONE'}`);
  console.log(`claude-router listening http://${HOST}:${PORT} fallback=${fallback ? fallback.name : 'NONE'}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log(`stopping (${signal})`);
    server.close(() => process.exit(0));
  });
}
