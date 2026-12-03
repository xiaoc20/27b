// SPDX-License-Identifier: Apache-2.0
// Generate configuration in this checkout's isolated DSH_HOME only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import { removeInjectedReminders } from './remove-dsh-reminders.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dsh = path.join(root, 'integrations/dsh');
const require = createRequire(path.join(dsh, 'package.json'));
const yaml = require('js-yaml');
const home = path.join(root, 'runtime/dsh-home');
process.env.DSH_HOME = home;
const profile = path.join(home, 'profiles/web');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config/local.json'), 'utf8'));

// Apply version-checked DSH & Cordis patches first before importing any DSH modules
const SUPPORTED_PATCH_VERSIONS = {
  'cordis-plugin-loader': '1.0.3',
  'dsh-app-boot': '0.1.5-rc.3',
  'dsh-agent-presets': '0.1.5-rc.3',
  'dsh-typert-loader': '0.1.5-rc.3',
  'dsh-compaction-basic': '0.1.5-rc.3',
  'dsh-compaction-tool-result-pruner': '0.1.5-rc.3',
};
for (const [pkg, expectedVersion] of Object.entries(SUPPORTED_PATCH_VERSIONS)) {
  const folder = path.join(dsh, 'node_modules/@deepseek-ai', pkg);
  const metadata = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
  if (metadata.version !== expectedVersion) {
    throw new Error(`Refusing to patch ${pkg} ${metadata.version}; supported: ${expectedVersion}`);
  }
  const target = path.join(folder, 'lib/index.js');
  const patchSource = path.join(dsh, 'patches', pkg + '.js');
  if (fs.existsSync(patchSource)) {
    const patched = fs.readFileSync(patchSource, 'utf8');
    if (fs.readFileSync(target, 'utf8') !== patched) {
      const backup = target + '.ninfer-original';
      if (!fs.existsSync(backup)) fs.copyFileSync(target, backup);
      fs.writeFileSync(target, patched);
    }
  }
}

// The sidebar session menu (rename/fork/archive) is hardcoded in the workspace
// client bundle, so the permanent-delete item is a whole-file patch like the
// host patches above.  Version-checked; skipped silently if dsh moved on.
const CLIENT_PATCHES = [
  { pkg: 'dsh-client-ui-workspace', version: '0.1.5-rc.3', file: 'lib/client.js', patch: 'dsh-client-ui-workspace-client.js' },
];
for (const { pkg, version, file, patch } of CLIENT_PATCHES) {
  const folder = path.join(dsh, 'node_modules/@deepseek-ai', pkg);
  const metadataFile = path.join(folder, 'package.json');
  if (!fs.existsSync(metadataFile)) continue;
  const metadata = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
  if (metadata.version !== version) {
    console.warn(`Skipping client patch for ${pkg} ${metadata.version}; supported: ${version}`);
    continue;
  }
  const target = path.join(folder, file);
  const patchSource = path.join(dsh, 'patches', patch);
  if (!fs.existsSync(patchSource) || !fs.existsSync(target)) continue;
  const patched = fs.readFileSync(patchSource, 'utf8');
  if (fs.readFileSync(target, 'utf8') !== patched) {
    const backup = target + '.ninfer-original';
    if (!fs.existsSync(backup)) fs.copyFileSync(target, backup);
    fs.writeFileSync(target, patched);
  }
}

// Ensure frontend index.html has layout scope fix & autofocus enhancements
const frontendIndexTarget = path.join(dsh, 'node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html');
const frontendIndexPatch = path.join(dsh, 'patches/dsh-web-frontend-index.html');
if (fs.existsSync(frontendIndexPatch) && fs.existsSync(path.dirname(frontendIndexTarget))) {
  const patchContent = fs.readFileSync(frontendIndexPatch, 'utf8');
  if (!fs.existsSync(frontendIndexTarget) || fs.readFileSync(frontendIndexTarget, 'utf8') !== patchContent) {
    fs.writeFileSync(frontendIndexTarget, patchContent);
  }
}

// Clean up any legacy junctions or fallback symlink directories so readdirp/chokidar
// never encounters Windows NTFS junction realpath (-4094 UNKNOWN) errors.
function removeLegacyFallbackDir(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      try {
        fs.unlinkSync(targetPath);
      } catch {
        fs.rmSync(targetPath, { recursive: true, force: true });
      }
      return;
    }
    if (stat.isDirectory()) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  } catch {}
}

for (const legacyPath of [
  path.join(root, 'runtime/node_modules'),
  path.join(root, 'node_modules'),
  path.join(home, 'node_modules'),
  path.join(home, 'profiles/node_modules'),
  path.join(profile, 'node_modules'),
  path.join(profile, '.dsh-module-fallback'),
]) {
  removeLegacyFallbackDir(legacyPath);
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text);
}
function document(file, fallback) {
  return fs.existsSync(file) ? yaml.load(fs.readFileSync(file, 'utf8')) ?? fallback : fallback;
}
function moduleURL(relative) {
  const file = path.join(dsh, relative);
  return pathToFileURL(file).href + '?v=' + crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
}
write(path.join(profile, 'package.json'), JSON.stringify({
  name: 'dsh-profile-ninfer-web', private: true, dependencies: {},
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'], patchReload: 'live' } },
}, null, 2) + '\n');
write(path.join(profile, 'cordis.yml'), '[]\n');
const settingsFile = path.join(home, 'settings.yaml');
const settings = document(settingsFile, {});
settings['llm-pi-ai'] ??= {};
settings['llm-pi-ai'].providers ??= {};
settings['llm-pi-ai'].providers['ninfer-local'] = {
  displayName: 'NInfer · RTX 5080 Laptop 16GB · KVMem', api: 'openai-completions',
  baseURL: `http://127.0.0.1:${cfg.GuardPort}/v1`, apiKeyEnv: 'NINFER_LOCAL_KEY', streamIdleTimeoutMs: 1800000,
  compat: { supportsDeveloperRole: false, supportsReasoningEffort: true,
    maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true },
  models: [{ id: cfg.ModelId, name: `Qwen3.8-27B ${cfg.ModelId.includes('huihui') ? 'Huihui' : cfg.ModelId.includes('swift15') ? 'Swift-1.5' : 'Heretic'} IQ3_S · ${Math.round(cfg.MaxContext / 1024)}K KVMem${cfg.Vision ? ' · Vision' : ''}`,
    contextWindow: cfg.MaxContext, maxTokens: 73728, input: cfg.Vision ? ['text', 'image'] : ['text'],
    reasoningEfforts: { low: 'low', medium: 'medium', xhigh: 'xhigh' } }],
};
// 125B / strata-flash has been retired; keep a single local provider.
delete settings['llm-pi-ai'].providers['strata-flash'];
settings['agent-default-model'] = { provider: 'ninfer-local', model: cfg.ModelId, reasoningEffort: cfg.ReasoningEffort };
settings['agent-presets'] ??= { default: 'ninfer-local' };
write(settingsFile, yaml.dump(settings, { lineWidth: 120, noRefs: true }));
const entries = [
  { id: 'web', config: { searchProvider: 'local-free', fetchProvider: 'local-http' } },
  { id: 'web-search-deepseek', disabled: true },
  { id: 'web-fetch-http', disabled: true },
  { id: 'ui-trajectory', disabled: true },
  // ui-model-selection stays enabled: it owns both the model picker and the
  // reasoning-effort picker in the chat header.
  // Repeated synthetic user reminders can replay task intent and restart work.
  { id: 'repeat-tool-reminder', disabled: true },
  { insert: [
    { id: 'web-local', name: moduleURL('local-web/web-provider.mjs') },
    { id: 'initial-context-order', name: moduleURL('local-agent/initial-context-order.mjs'),
      disabled: cfg.InitialContextOrder !== true },
    { id: 'tool-grounded-execution', name: moduleURL('local-agent/tool-grounded-execution.mjs'),
      disabled: cfg.ToolGroundedExecution === false },
    { id: 'tool-call-recovery', name: moduleURL('local-agent/tool-call-recovery.mjs') },
    { id: 'edit-guard', name: moduleURL('local-agent/edit-guard.mjs'),
      disabled: cfg.EditGuard === false },
    { id: 'delete-session', name: moduleURL('local-agent/delete-session.mjs') },
    { id: 'mcp-browser', name: '@deepseek-ai/dsh-mcp-client', config: {
      serverName: 'browser', transport: 'stdio', command: process.execPath,
      args: [path.join(dsh, 'local-web/browser-server.mjs')], cwd: path.join(dsh, 'local-web'),
      env: { TEMP: path.join(root, 'runtime/temp'), TMP: path.join(root, 'runtime/temp'), PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' },
      toolCallTimeoutMs: 60000, failOnStartupError: true,
    } },
    { id: 'mcp-docs', name: '@deepseek-ai/dsh-mcp-client', config: {
      serverName: 'docs', transport: 'stdio', command: process.execPath,
      args: [path.join(dsh, 'local-web/docs-server.mjs')], cwd: path.join(dsh, 'local-web'),
      env: { TEMP: path.join(root, 'runtime/temp'), TMP: path.join(root, 'runtime/temp') },
      toolCallTimeoutMs: 30000, failOnStartupError: true,
    } },
  ] },
];
// Preserve unrelated user patch entries; replace only entries owned by this installer.
const patchFile = path.join(profile, 'cordis.patch.yml');
const previous = document(patchFile, []);
// Retired ids stay owned so an upgrade removes their old loader entries.
const owned = new Set(['web', 'web-search-deepseek', 'web-fetch-http', 'repeat-tool-reminder', 'ui-trajectory', 'ui-model-selection', 'web-local', 'initial-context-order', 'todo-completion', 'tool-grounded-execution', 'tool-call-recovery', 'state-card', 'edit-guard', 'delete-session', 'task-ledger', 'mcp-browser', 'mcp-docs']);
const keep = previous.flatMap(entry => {
  if (owned.has(entry.id)) return [];
  if (entry.insert) { const insert = entry.insert.filter(row => !owned.has(row.id)); return insert.length ? [{ ...entry, insert }] : []; }
  return [entry];
});
write(patchFile, yaml.dump(removeInjectedReminders([...keep, ...entries], moduleURL('local-agent/tool-grounded-execution.mjs')), { lineWidth: 120, noRefs: true }));
for (const name of ['agent.cordis.yml', 'preset.yml']) {
  const dest = path.join(home, '.agent-presets/ninfer-local', name);
  if (!fs.existsSync(dest)) write(dest, fs.readFileSync(path.join(root, 'templates/dsh-preset', name), 'utf8'));
}
const instructions = path.join(home, 'AGENTS.md');
if (!fs.existsSync(instructions)) write(instructions, [
  '# Local Agent',
  'Use huashu-nuwa only when the user explicitly requests it. Never load it automatically.',
  'Keep todo_write accurate as verified work finishes; do not mark blocked work complete.',
  'Use browser_action reload for navigation, then read the page in a separate call.',
  '',
].join('\n'));
console.log('Configured isolated dsh home and version-checked DSH patches.');
