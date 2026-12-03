// Client half of @local/delete-session: adds the sidebar/right-click menu item.
// Hand-authored in the classic dsh client-bundle format; the host plugin row
// (index.mjs) exposes POST /local/delete-session.
window.__ModuleLoader__.load({id:`@local/delete-session`,factory:require=>{var module={exports:{}};var exports=module.exports;Object.defineProperty(exports,Symbol.toStringTag,{value:`Module`});
const inject = ['contextMenus', 'sessions'];

// The main view holds a `mainView` reference on the session it displays.
// Other retained sessions (recently switched away) must stay deletable, so
// this is narrower than the Host's "any loaded session" notion.
function currentSessionId(ctx) {
  const byId = ctx.sessions && ctx.sessions.list && ctx.sessions.list.getSnapshot
    ? ctx.sessions.list.getSnapshot().byId : {};
  for (const [id, row] of Object.entries(byId || {})) {
    if (row && row.retainedBy && (row.retainedBy.mainView || 0) > 0) return id;
  }
  return '';
}

function apply(ctx) {
  ctx.effect(() => ctx.contextMenus.register({
    id: 'local.delete-session',
    target: 'session',
    order: 500,
    resolve: target => [{
      id: 'delete',
      label: '删除会话',
      danger: true,
      separatorBefore: true,
      failureLabel: '删除会话失败',
      run: async () => {
        const currentId = currentSessionId(ctx);
        if (currentId !== '' && target.sessionId === currentId) {
          ctx.contextMenus.notify('不能删除当前打开的会话，请先切换到其他会话', false);
          return;
        }
        try {
          const response = await fetch('/local/delete-session', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: target.sessionId, currentId }),
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok || data.ok === false) {
            ctx.contextMenus.notify(data.error || ('删除失败（HTTP ' + response.status + '）'), false);
            return;
          }
          ctx.contextMenus.notify(data.deleted ? '已永久删除会话' : '已移除会话，下次启动时清理文件', true);
        } catch (error) {
          ctx.contextMenus.notify('删除失败：' + (error && error.message ? error.message : error), false);
        }
      },
    }],
  }), 'delete-session: session menu');
}

exports.apply = apply;
exports.inject = inject;
return module.exports}});
