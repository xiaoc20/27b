import { createUserMessage } from '@deepseek-ai/dsh-llm';

export const name = 'unverified-guard';

/**
 * Safety net for the dangerous case the request router cannot fully close:
 * the router decided the turn needs current facts, its pre-fetch failed, the
 * model ran no successful web tool, and it still answered with a concrete
 * price, rate, date or version.
 *
 * Deterministic detection, one correction attempt. At turn-stopping the guard
 * reads the turn's transcript: an "unverified" freshness notice from
 * request-router plus a specific claim in the final answer forces one more
 * step asking the model to verify or label. It never tries twice, so a model
 * that still refuses cannot loop.
 */

const WEB_TOOL = /browser|web_?search|web_?fetch|(?:^|_)(?:search|fetch)(?:$|_)/i;
// A model that gives up on web_search often reaches the same data from the
// shell (`curl`, `Invoke-RestMethod`, a raw URL). That is still verification.
const SHELL_TOOL = /^(?:pwsh|powershell|bash|sh|shell|cmd|cmd\.exe|zsh)$/i;
const FETCH_CMD = /curl|wget|Invoke-(?:WebRequest|RestMethod)|https?:\/\//i;

export function isWebEvidence(exec) {
  if (WEB_TOOL.test(exec.name)) return true;
  if (!SHELL_TOOL.test(exec.name)) return false;
  const args = typeof exec.arguments === 'string' ? exec.arguments : JSON.stringify(exec.arguments ?? '');
  return FETCH_CMD.test(args);
}
const HONEST = /未核实|无法确认|未能(?:核实|验证|查到|找到)|无法(?:访问|获取|查到|查询)|没有实时|无实时|不确定|没(?:能)?查到|查不到|找不到|没有找到|无法查询/;
const CLAIM = new RegExp([
  '[¥￥]\\s?\\d',
  '\\d+(?:\\.\\d+)?\\s*(?:元|美元|万|亿)',
  '(?:汇率|价格|售价|报价|利率|股价|金价|油价|房价|市值|天气|气温)[^。\\n]{0,24}\\d',
  // A bare date is normally the harness-supplied "today"; only a release-style
  // date claim is worth challenging.
  '(?:发布|上市|开售|更新|生效|截止|到期|举行|召开)[^。\\n]{0,12}(?:20\\d{2}\\s*年\\s*\\d{1,2}\\s*月|20\\d{2}-\\d{2}-\\d{2})',
  '(?:最新|当前|现在)[^。\\n]{0,8}(?:版本|版)[^。\\n]{0,8}\\d+\\.\\d+',
].join('|'));

/** Pure decision, exported for tests. */
export function needsVerification({ freshness, webEvidence = 0, answer = '' }) {
  if (freshness !== 'unverified') return false;
  if (webEvidence > 0) return false;
  if (!answer || HONEST.test(answer)) return false;
  return CLAIM.test(answer);
}

function textOf(message) {
  return (message?.content ?? [])
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

/** The turn's freshness verdict and final answer, read from the durable log. */
function scanTurn(agent) {
  const session = agent.session;
  if (!session?.eventAt) return { freshness: null, answer: '' };
  let freshness = null;
  let answer = null;
  // eventAt is O(1); snapshotEvents would copy a 512K-context log every turn.
  for (let i = session.seq - 1; i >= 0; i--) {
    const event = session.eventAt(i);
    if (!event) break;
    if (event.type === 'turn/start') break;
    if (answer === null && event.type === 'assistant/message') {
      answer = textOf(event.data?.message);
      continue;
    }
    if (freshness === null && event.type === 'user/message') {
      // The durable log stores assistant turns under data.message but user
      // turns directly under data; accept both shapes.
      const message = event.data?.message ?? event.data;
      if (message?.source?.plugin !== 'request-router') continue;
      const text = textOf(message);
      if (!text.includes('[turn context — freshness]')) continue;
      freshness = /already searched the web/.test(text) ? 'prefetched' : 'unverified';
    }
  }
  return { freshness, answer: answer ?? '' };
}

const LOG = process.env.DSH_ROUTER_LOG;

async function log(entry) {
  if (!LOG) return;
  const { appendFile } = await import('node:fs/promises');
  await appendFile(LOG, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n').catch(() => {});
}

const CORRECTION = [
  '[turn context — verification]',
  'The answer above states a specific price, rate, date or version, but this turn has no verification: the harness pre-fetch failed and no web tool returned a result.',
  'Verify the figures now with web_search (or web_fetch on a known source), then correct the answer.',
  'If verification is impossible, rewrite those figures with an explicit "unverified" label instead of stating them as facts. Do not add new unsourced numbers.',
].join(' ');

export function apply(ctx) {
  const states = new WeakMap();

  ctx.on('agent/pre-step', ({ agent, step, turn }, next) => {
    if (step === 1) states.set(agent, { turn, webEvidence: 0, nagged: false });
    return next();
  });

  ctx.on('tools/post-execute', (exec, result, next) => {
    const state = exec.agent ? states.get(exec.agent) : undefined;
    if (state && result?.isError === false && isWebEvidence(exec)) state.webEvidence += 1;
    return next();
  });

  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    const state = states.get(agent);
    if (!state || state.turn !== turn || state.nagged) return;
    const { freshness, answer } = scanTurn(agent);
    const claim = needsVerification({ freshness, webEvidence: state.webEvidence, answer });
    log({ event: 'verification-scan', turn, freshness, webEvidence: state.webEvidence, claim });
    if (!claim) return;
    state.nagged = true;
    try {
      agent.inject(createUserMessage({
        content: [{ type: 'text', text: CORRECTION }],
        source: { kind: 'plugin', plugin: name, form: 'notice', summary: 'verification: verify or label unverified figures' },
      }));
      log({ event: 'verification', turn, answer: answer.slice(0, 300) });
    } catch (error) {
      log({ event: 'verification-failed', turn, error: String(error?.message ?? error) });
    }
  });
}
