// Client half of @local/session-rollover: watches for a newly created session
// titled "续·..." and opens it. The host writes the handoff; this half only
// performs navigation.
window.__ModuleLoader__.load({id:`@local/session-rollover`,factory:require=>{var module={exports:{}};var exports=module.exports;Object.defineProperty(exports,Symbol.toStringTag,{value:`Module`});
const inject = ['sessions', 'uiWorkspace'];
const PREFIX = '续·';

function apply(ctx) {
  const opened = new Set();
  let initialized = false;

  function scan() {
    let state;
    try { state = ctx.sessions?.list?.getSnapshot?.(); } catch { return; }
    if (!state?.ids) return;
    for (const id of state.ids) {
      const row = state.byId?.[id];
      if (!row || typeof row.displayTitle !== 'string' || !row.displayTitle.startsWith(PREFIX)) continue;
      if (!initialized) { opened.add(id); continue; }
      if (opened.has(id)) continue;
      opened.add(id);
      try { ctx.uiWorkspace?.openSession?.(id); } catch { /* navigation is best-effort */ }
    }
    initialized = true;
  }

  const timer = setInterval(scan, 1500);
  ctx.effect(() => () => clearInterval(timer), 'session-rollover: open new session');
  scan();
}

exports.apply = apply;
exports.inject = inject;
return module.exports}});
