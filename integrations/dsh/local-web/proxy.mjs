// Detect whether this machine can reach Google, and through which proxy.
//
// The user's proxy client (Clash / v2rayN / ...) sets a Windows system proxy but
// no HTTP_PROXY environment variable, and Node's fetch ignores the system proxy
// entirely. So we look at three places ourselves — environment, registry, common
// local ports — then prove the result by fetching a 204 from gstatic. The answer
// is cached: successes for 10 minutes, failures for 5, so a search pays the probe
// at most once in a while and never blocks on a dead proxy every turn.
//
// Nothing here changes the global proxy settings; it only reads them.

import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { ProxyAgent, fetch } from 'undici';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36';
const PROBE_URL = 'https://www.gstatic.com/generate_204';
const PROBE_TIMEOUT_OK = 2500;
const PROBE_TIMEOUT_DIRECT = 1800;
const PORT_TIMEOUT = 250;
const TTL_OK = 10 * 60 * 1000;
const TTL_FAIL = 5 * 60 * 1000;
// Local proxy clients seen in the wild: Clash/Clash Verge/Mihomo, v2rayN,
// Shadowsocks, Fiddler/Charles, and the old GoAgent port.
const CANDIDATE_PORTS = [7897, 7890, 7891, 10808, 10809, 1080, 8888, 8118, 20171];

/** @typedef {{reachable:boolean, proxy:string|null, source:string, at:number, detail:string}} Verdict */

let verdict = /** @type {Verdict|null} */ (null);
let pending = /** @type {Promise<Verdict>|null} */ (null);
let agent = /** @type {ProxyAgent|null} */ (null);

function httpOnly(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'http://' + raw;
  try {
    const url = new URL(normalized);
    // undici's ProxyAgent speaks HTTP CONNECT; a SOCKS-only setting is skipped
    // rather than failing every Google request later.
    if (!/^https?:$/.test(url.protocol) || !url.hostname) return null;
    return url.href.replace(/\/$/, '');
  } catch { return null; }
}

function fromEnvironment() {
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const found = httpOnly(process.env[name]);
    if (found) return found;
  }
  return null;
}

/**
 * reg.exe collapses a doubled backslash in argv, so the key is written with two
 * backslashes per separator on purpose; a single one arrives as no separator.
 */
function fromRegistry() {
  if (process.platform !== 'win32') return null;
  for (const hive of ['HKCU', 'HKLM']) {
    const key = hive + '\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const result = spawnSync('reg', ['query', key], { encoding: 'utf8', windowsHide: true, timeout: 2000 });
    if (result.status !== 0 || !result.stdout) continue;
    if (!/ProxyEnable\s+REG_DWORD\s+0x0*1\b/.test(result.stdout)) continue;
    const server = /ProxyServer\s+REG_SZ\s+(\S+)/.exec(result.stdout)?.[1];
    if (!server) continue;
    // "host:port", or the per-protocol form "http=h:p;https=h:p".
    const mapped = /(?:^|;)(?:https|http)=([^;]+)/.exec(server)?.[1];
    const host = httpOnly(mapped ?? server);
    if (host) return host;
  }
  return null;
}

function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(PORT_TIMEOUT, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function probeThrough(proxyUrl) {
  const dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
  const timeout = proxyUrl ? PROBE_TIMEOUT_OK : PROBE_TIMEOUT_DIRECT;
  try {
    const response = await fetch(PROBE_URL, {
      dispatcher,
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(timeout),
      redirect: 'follow',
    });
    await response.body?.cancel().catch(() => {});
    return response.status === 204 || response.status === 200;
  } catch {
    return false;
  } finally {
    if (proxyUrl) await dispatcher?.close().catch(() => {});
  }
}

/** Candidate proxies, cheapest signal first; null means "try a direct connection". */
async function candidates() {
  const list = [];
  // Escape hatch: NINFER_WEB_PROXY=0 ignores every proxy and tests only direct.
  if (process.env.NINFER_WEB_PROXY === '0') return [{ proxy: null, source: 'direct' }];
  const env = fromEnvironment();
  if (env) list.push({ proxy: env, source: 'env' });
  const registry = fromRegistry();
  if (registry && registry !== env) list.push({ proxy: registry, source: 'registry' });
  for (const port of CANDIDATE_PORTS) {
    const url = 'http://127.0.0.1:' + port;
    if (list.some((item) => item.proxy === url)) continue;
    if (await portOpen(port)) list.push({ proxy: url, source: 'port' });
  }
  list.push({ proxy: null, source: 'direct' });
  return list;
}

async function detect() {
  const started = Date.now();
  const tried = [];
  for (const candidate of await candidates()) {
    // A dead proxy plus a blocked direct route must not cost a long turn: stop
    // after ~7 s and report unreachable; the failure verdict is cached anyway.
    if (Date.now() - started > 7000) break;
    const ok = await probeThrough(candidate.proxy);
    tried.push(`${candidate.source}${candidate.proxy ? ' ' + candidate.proxy : ''}: ${ok ? 'ok' : 'fail'}`);
    if (ok) {
      if (candidate.proxy && agent) await agent.close().catch(() => {});
      agent = candidate.proxy ? new ProxyAgent(candidate.proxy) : null;
      return { reachable: true, proxy: candidate.proxy, source: candidate.source, at: Date.now(), detail: tried.join('; ') };
    }
  }
  if (agent) { await agent.close().catch(() => {}); agent = null; }
  return { reachable: false, proxy: null, source: 'none', at: Date.now(), detail: tried.join('; ') };
}

/** Cached verdict; concurrent callers share one probe. */
export function resolveGoogle({ force = false } = {}) {
  const now = Date.now();
  if (!force && verdict && now - verdict.at < (verdict.reachable ? TTL_OK : TTL_FAIL)) {
    return Promise.resolve(verdict);
  }
  if (!pending) {
    pending = detect()
      .catch(() => ({ reachable: false, proxy: null, source: 'none', at: Date.now(), detail: 'probe error' }))
      .then((result) => { verdict = result; pending = null; return result; });
  }
  return pending;
}

/** Probe in the background at startup so the first search does not wait. */
export function warmGoogle() {
  resolveGoogle().catch(() => {});
}

/**
 * Fetch a URL through the detector's verdict: the proxy when Google needs one,
 * a plain connection when it does not. Returns the undici Response.
 */
export async function googleFetch(url, { signal, timeout = 8000, headers = {} } = {}) {
  const status = await resolveGoogle();
  if (!status.reachable) throw new Error('Google is not reachable (no proxy, or the proxy does not connect).');
  const timeoutSignal = AbortSignal.timeout(timeout);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  return fetch(url, {
    dispatcher: agent ?? undefined,
    headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8', ...headers },
    signal: combined,
    redirect: 'follow',
  });
}

/**
 * Fetch through the detected route, for pages that may be blocked directly
 * (Wikipedia, X, YouTube) while the proxy is running. Behaves like a plain
 * fetch when Google is reachable without one.
 */
export function proxyAwareFetch(url, options = {}) {
  return fetch(url, { ...options, dispatcher: agent ?? options.dispatcher });
}

/** The current verdict without triggering a probe. */
export function googleStatus() {
  return verdict ? { ...verdict } : null;
}

/** Drop the cached verdict — used by tests. */
export function resetGoogle() {
  verdict = null;
  pending = null;
}

export { fromEnvironment as proxyFromEnvironment, fromRegistry as proxyFromRegistry, portOpen, CANDIDATE_PORTS, TTL_OK, TTL_FAIL };
