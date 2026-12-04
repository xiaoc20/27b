# DSH 本地改动审计（基线 0.1.5-rc.3）

> 目的：区分「官方 0.1.5-rc.3 已有」「本地整文件补丁」「本地插件/配置」，
> 为升级到最新桌面端做可移植性评估。本文只记录事实与建议，不改运行环境。

## 基线

- 官方包：`@deepseek-ai/dsh@0.1.5-rc.3`（`integrations/dsh/package.json`）。
- 本地安装：同版本，但 `scripts/configure-dsh.mjs` 会把部分官方包整文件替换，并在
  `runtime/dsh-home/profiles/web/cordis.patch.yml` 注入本地插件。
- 官方默认 web profile 可用 `dsh --profile web --dump-default-config` 导出。

## 官方 0.1.5-rc.3 已经有的（不要重复实现）

- `compaction-basic`、`tool-result-pruner`：压缩与工具结果裁剪。
- `repeat-tool-reminder`：重复工具调用提醒。
- `web`、`web-search-deepseek`、`web-fetch-http`：官方搜索/抓取。
- `ui-trajectory`、`ui-model-selection`、`ui-plan`、`ui-approval`、`ui-attachment`、
  `ui-workspace`、`ui-skill`、`ui-subagent`、`ui-schedule` 等 UI 包。
- `agent-instructions`、`agent-presets`、`session-title*`、`jobs`、`user-questions` 等。

## 本地改动清单

### A. 官方包整文件补丁（升级最大障碍）

| 目标 | 变更 | 目的 | 可移植性 |
|---|---|---|---|
| `dsh-compaction-basic/lib/index.js` | 45,981 B → 50,680 B，7 个 hunk | compaction 区间落盘（`dumpShadowedRegion`）、system head 禁止被压缩、若干防御性检查 | **低**：整文件替换，最新版 API 一变就失效 |
| `dsh-compaction-tool-result-pruner/lib/index.js` | 7,620 B → 12,724 B，2 个 hunk | 工具结果**产生时**裁剪 + 完全重复结果折叠，保住 prefix cache | **低**：整文件替换；但思路有价值，应优先找上游等价能力或改成插件 |
| `dsh-client-ui-workspace/lib/client.js` | 官方原包 → 131,365 B | 会话菜单增加「删除会话」，POST `/local/delete-session` | **低**：依赖 web 前端 bundle + webServer 路由；桌面端无监听端口时不可用 |
| `dsh-web-frontend/dist/index.html` | 官方 → 10,102 B，+约 276 行 CSS | 侧边栏自适应、隐藏工作区栏目/trajectory、模型/思考强度选择器宽度 | **很低**：类名 hash 一变就碎；桌面端通常不需要 |

### B. 本地插件（profile 级，可移植性较好）

- `local-web/request-router.mjs`：pre-step 注入精确算术、时效事实、停止搜索提示。
- `local-web/unverified-guard.mjs`：无证据时强制纠正价格/日期/版本。
- `local-web/web-provider.mjs` + `facts.mjs` / `google.mjs` / `devsearch.mjs` / `proxy.mjs`：
  本地搜索、汇率/天气/贵金属/BTC、Google News、GitHub/npm/HF 开发者搜索。
- `local-web/docs-index.mjs` / `docs-server.mjs`：本地文档 RAG（MCP `docs_search`/`docs_read`）。
- `local-web/browser-*.mjs`：浏览器 MCP。
- `local-agent/read-document.mjs`：Office/PDF 文本提取。
- `local-agent/edit-guard.mjs`、`tool-grounded-execution.mjs`、`tool-call-recovery.mjs`：
  工具可靠性增强。
- `local-agent/delete-session.mjs`：真删会话 + `api-session/removed`；依赖 webServer。
- `local-agent/initial-context-order.mjs`：默认 disabled，当前未启用。

### C. 配置/启动

- `scripts/configure-dsh.mjs`：
  - 固定 provider `ninfer-local`，指向 guard `1236`，设置模型名/上下文/vision/思考强度。
  - 禁用 `web-search-deepseek`、`web-fetch-http`、`ui-trajectory`、`repeat-tool-reminder`。
  - 注入 `web-local`、`initial-context-order`、`tool-grounded-execution`、
    `tool-call-recovery`、`edit-guard`、`delete-session`、`mcp-browser`、`mcp-docs`。
  - 清理退役 id（`task-ledger`/`state-card`/`todo-completion` 等）。
- `runtime/dsh-home/profiles/web/cordis.patch.yml`：手工追加 `request-router`、
  `unverified-guard`、`mcp-exa`、`read-document`（带 `?v=` 缓存破坏参数）。
- `runtime/dsh-home/AGENTS.md`：本地联网/文档/回答规则。
- `start.ps1`：先 guard 后 dsh，dsh 失败只回收 dsh；`GUARD_MAX_TOKENS=500000`。

### D. 外部 guard

- `integrations/cache_guard.mjs`（1236）：消息收缩/修复、ETA 压缩、prefix cache 保护。
- 不在 dsh 包内；桌面端若直连引擎，默认不会经过它。

## 哪些思路不一定对（建议重新评估）

1. **整文件替换官方包**：目前升级 dsh 的最大障碍。除确有必要的 compaction/pruner
   行为外，其余应改为插件/配置。
2. **前端 CSS 整文件补丁**：依赖构建后的类名 hash，维护成本高；桌面端应丢弃。
3. **禁用 `repeat-tool-reminder`**：可能让 27B 在工具循环里更早跑飞；建议在新版上
   重新测试后再决定。
4. **`delete-session` 的客户端 bundle 补丁**：web 专用；桌面端无 `/local/delete-session`
   路由时应改为桌面原生会话管理或直接放弃。
5. **`initial-context-order` 默认关闭**：保留但不用，建议删除或明确启用。
6. **`cache_guard`**：与上游 compaction/pruner 可能重叠；需要 A/B 验证是否仍有收益。
7. **禁用官方 web 搜索/抓取**：本地 `web-provider` 失败时没有回退；建议保留官方路径
   作为 fallback，或在新版中验证本地路径的稳定性。

## 保留 / 测试 / 丢弃建议

- **优先保留并移植**：`request-router`、`web-provider` + facts/search、docs RAG、
  `read-document`、`mcp-exa`、`mcp-browser`、`mcp-docs`、模型 provider 配置。
- **必须测试后再定**：compaction-basic 补丁、tool-result-pruner 补丁、
  `cache_guard`、`tool-grounded-execution`、`edit-guard`、`tool-call-recovery`、
  `repeat-tool-reminder` 是否禁用。
- **建议丢弃/仅 web 保留**：前端 CSS 补丁、`delete-session` 客户端补丁（桌面端）、
  `initial-context-order`。
- **移植原则**：优先 profile 插件/MCP，不要整文件替换；本地插件保持独立目录，
  通过 `cordis.patch.yml` 挂载，升级时只改版本与挂载点。

## 测试计划

### Phase 0：当前 0.1.5-rc.3 基线（已完成）

- 本地插件单测全通过：delete-session、request-router、docs-index、facts、arith、
  calc、devsearch、unverified-guard。
- 待做：web 端到端冒烟（模型短问答、router 算术、docs_search、长会话 compaction、
  delete-session）。

### Phase 1：0.1.5-rc.3 清理版（不改当前运行环境）

- 在独立 `DSH_HOME` / 独立 checkout 中：官方包 + 仅本地插件挂载，不使用整文件 UI 补丁。
- 逐项 A/B：compaction 补丁、pruner 补丁、cache_guard、repeat-tool-reminder。
- 验收：短问答、工具调用、router 事实/算术、docs RAG、长会话压缩与恢复。

### Phase 2：最新桌面端（隔离 DSH_HOME）

- 官方桌面预览安装到独立目录/`DSH_HOME`，不碰当前 `~/.codex` 与现有 dsh web。
- 先接本地模型（guard 1236 或引擎 1234），跑短问答/工具调用。
- 按 Phase 1 的保留清单逐个移植插件；每移植一个跑对应测试。
- 桌面端无 webServer 的功能（delete-session 路由、前端 CSS）单独决定替代方案或放弃。
- 保持当前 web profile 可回滚；确认桌面端稳定后再切换。

## 回滚

- 当前 dsh 安装：`integrations/dsh/node_modules` 已有 `.ninfer-original` 的补丁备份；
  前端 index.html 和 client.js 建议在改动前另存。
- `runtime/dsh-home` 与 `scripts/configure-dsh.mjs` 改动前备份。
- 桌面端始终使用独立 `DSH_HOME`，不覆盖现有 web profile。

## 0.2.2 上游能力与替代（2026-12-03 补充）

官方桌面端内置 dsh 0.2.2-rc.5，以下能力已经存在，移植前先判断是否重复：

- `dsh-fs-observation-policy`：read-before-edit、文件变更后拒绝写入 —— 本地 `edit-guard` 的替代。
- `dsh-tool-fs` / `dsh-tool-str-replace-editor`：读/写/编辑、图片读取、原子替换 —— 本地编辑工具的基础。
- `dsh-office-kit` / `dsh-tool-office` / `dsh-skill-office`：Office 渲染、转换、重算；偏“看页面/转格式”，不等于文本抽取。
- `dsh-web` + `dsh-tool-web`：`web_search`/`web_fetch`，支持 `ctx.web.registerSearchProvider()` 注册自定义 provider。
- `dsh-compaction-basic`：自动压缩、`/compact`、overflow 重试；`dsh-compaction-tool-result-pruner` 在压缩触发时裁剪工具结果。
- `dsh-repeat-tool-reminder`：3/5/8 次重复提醒，默认启用。
- `dsh-agent-loop`：工具结果 `tools/post-execute`、`tools/result`、未完成调用的 `TOOL_OUTCOME_UNKNOWN`/`TOOL_NOT_STARTED` 处理。
- `dsh-session*`：会话归档；未发现永久删除 API。
- `dsh-computer-use`：桌面/浏览器操作 provider。

### 修正后的保留/替代矩阵

| 本地项 | 0.2.2 替代 | 建议 |
|---|---|---|
| compaction-basic 整文件补丁 | 上游自动压缩/溢出重试；dump/系统头保护可另做插件 | **不整文件移植**，先测上游 |
| tool-result-pruner 整文件补丁 | 上游只在压缩触发时裁剪；occurrence-time/dedupe 可用 `tools/post-execute` 插件实现 | **改为插件原型**，不 patch |
| client UI delete-session | 上游只有归档；无永久删除 API | 桌面端**不做**客户端补丁；需要永久删除再写 host 插件 |
| frontend index.html CSS | 桌面端有自己的布局 | **丢弃** |
| 禁用 repeat-tool-reminder | 上游默认 3/5/8 次提醒 | **不要移植禁用**，保留上游 |
| edit-guard | `dsh-fs-observation-policy` | **优先用上游**，本地不移植 |
| tool-call-recovery | `dsh-agent-loop` 的未完成调用处理 | 先测上游；不重复 |
| tool-grounded-execution | 上游工具/权限管线 + 提示词 | 先测；可能不需要 |
| initial-context-order | 上游 agent-loop 的 prompt/series 机制 | **丢弃** |
| request-router | 无直接上游等价；可做 `agent/pre-step` 插件 | **先在 0.2.2 上测量收益**，再决定 |
| unverified-guard | 无直接上游等价；可做插件 | 先测量是否真的减少编造 |
| docs RAG（MCP） | 上游 skill/session search 不覆盖本地 BM25 文档库 | **保留移植**（低风险） |
| read-document | Office kit 偏渲染/转换，不提供 cheap 文本抽取 | 有 Office 文本需求就保留；否则丢弃 |
| mcp-browser | `dsh-computer-use` / `dsh-tool-web` | 先评估用途；无特殊需求就丢 |
| mcp-exa | 上游 web provider 之外的外部搜索 | 使用就保留 |
| cache_guard | 上游 compaction/prefix-cache 感知 | 先 A/B；可能丢弃 |

**结论**：优先移植 docs RAG（MCP）、read-document（按需）、request-router/unverified-guard（先测量）；把 pruner 的 occurrence-time 逻辑改成 0.2.2 的 `tools/post-execute` 插件；其余整文件补丁、UI 补丁、重复的上游能力不移植。

## 0.2.2 桌面端已验证：docs RAG（2026-12-04）

已确认可用，保留。desktop profile 的 `mcp-manager` 配置（`$DSH_HOME/profiles/desktop/cordis.patch.yml`）：

```yaml
- id: mcp-manager
  config:
    servers:
      docs:
        transport: stdio
        command: "C:/Program Files/nodejs/node.exe"
        args:
          - "E:/ai/ninfer/integrations/dsh/local-web/docs-server.mjs"
        cwd: "E:/ai/ninfer/integrations/dsh/local-web"
        env:
          TEMP: "E:/ai/ninfer/runtime/temp"
          TMP: "E:/ai/ninfer/runtime/temp"
        toolCallTimeoutMs: 30000
        startupTimeoutMs: 30000
        enabled: true
```

同时禁用全局 MCP resources 工具，避免模型误走 `list_mcp_resources`：

```yaml
- id: mcp-resources
  disabled: true
```

`$DSH_HOME/AGENTS.md` 需要明确规则（新会话才加载）：

```markdown
# 本地文档检索
- 用户问“本地文档 / 教程 / 我们以前怎么配置 / 项目文档”时，使用 MCP 工具 `mcp__docs__docs_search`。
- 不要用 `grep` / `glob` 搜工作区代替，也不要用 `list_mcp_resources`；`docs` 服务没有 MCP resources，只有工具。
- `docs_search` 用短关键词（中文直接搜，max 5），命中后用 `mcp__docs__docs_read` 读对应文件和段落，引用时给出 path、heading、line。
- 索引覆盖 `D:\AI使用教程`、`E:\ai\ninfer\docs`、`C:\Users\xiaocheng20\Documents`。
```

实测（新会话）：

- 工具数 36（base 33 + docs 3，resources 3 已移除）
- `docs_search` 3 次、`docs_read` 4 次
- 最终 1,124 token / 13.9 s / cache 98%，引用 `D:\AI使用教程\教程合集.html` 等原文
- 旧会话（未加载 AGENTS.md）用 grep/glob/read，最终 2,079 token / 27.7 s

结论：docs RAG 对本地 Markdown/HTML 文档有价值，保留；`mcp-resources` 禁用；AGENTS.md 规则必须在新会话生效。下一步只在实测到缺口时再考虑 router/unverified-guard，不盲目移植。

### 追加：Office 文本抽取做进 docs MCP（2026-12-04）

实测发现模型读 `.pptx` 会自己写 python-pptx 脚本：能读，但用了 5 步、65 秒、69K token，还在
默认工作区留下脚本。现改为 docs MCP 的 `docs_office_read` 工具：

- `local-web/docs-office.mjs`：用 `fflate` 解 zip，抽 `docx` / `xlsx` / `pptx` 文本；
  文本文件按 token 预算分页；PPT 支持 `slides="1-5"`。
- `docs-server.mjs` 增加工具 `docs_office_read`（`file`、`slides`、`page`、`max_tokens`），
  直接返回可读文本，不再让模型写抽取脚本。
- `local-web/package.json` 增加 `fflate@0.8.2`；MCP server 需要重启（重启桌面端）。
- `$DSH_HOME/AGENTS.md` 增加规则：Office/文本文件走 `docs_office_read`，不要写 Python/Node
  抽取脚本；PDF 暂不支持，先转文本。

实测：同一份 24 页 PPTX，`docs_office_read` 读第 1 页 79 token；模型第一次把路径多打一个
字母，浪费了两次 glob，纠正后 1 步拿到原文。路径拼写仍由模型负责，工具不猜文件名。

## 桌面端删除会话插件（2026-12-04，已验证）

上游 0.2.2 只有归档，没有永久删除；本插件提供 **斜杠命令** `/delete-session` 和
**会话右键/⋯ 菜单按钮「删除会话」**，不改官方前端 bundle。

### 包结构

`integrations/dsh/local-plugins/delete-session/`

- `package.json`：`@local/delete-session`，同时声明 host bundle 和 client half：
  ```json
  "exports": {
    ".": "./index.mjs",
    "./client": "./client.js",
    "./package.json": "./package.json"
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web" }
  }
  ```
- `cordis.patch.yml`：**必须用 `insert`**，顶层行会被当成覆盖已有 id：
  ```yaml
  - insert:
      - id: delete-session
        name: '@local/delete-session'
  ```
- `index.mjs`：host 半。命令实现基于旧 `local-agent/delete-session.mjs`，改为自包含
  `resolveDshHome()`；`removeSession` 额外清理
  `storages/session_projcache/sessions/<id>.json`。`apply()` 同时注册
  `POST /local/delete-session`，供菜单按钮调用。
- `client.js`：手写的 dsh classic client bundle，`ctx.contextMenus.register({ target: 'session' })`
  增加「删除会话」动作。它通过 `ctx.sessions.list` 里 `retainedBy.mainView > 0` 识别
  当前主视图会话，只保护这一个；最近切走、仍被内存保留的会话仍可删除。按钮点击后 POST
  `{ id, currentId }`，成功/失败都用 `ctx.contextMenus.notify` 提示。
- host 路由只拒绝 `id === currentId`，不再用 `sessions.get(id) !== undefined` 当“打开中”：
  切走的历史会话在桌面端仍会被保留，用它判断会让按钮几乎删不掉任何会话。被打开的非当前
  会话如果文件被 Windows 锁住，`removeSession` 会退回归档 + tombstone。

### 安装到 desktop profile

```powershell
$env:DSH_HOME='E:\ai\dsh-desktop-test'
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add "file:E:/ai/ninfer/integrations/dsh/local-plugins/delete-session"
```

然后把 `@local/delete-session` 加入 `profiles/desktop/package.json` 的 `dsh.profile.bundles`（安装时若包已带 `dsh.bundle`，manager 会自动选中；本机因先装后加 manifest，手工补选）。已安装副本在 `profiles/desktop/node_modules/@local/delete-session/`。

**注意**：如果修改了包内文件而安装方式是 `file:`，pnpm 复制的是快照；需要重新 `remove` + `add`，或手动把 `package.json`/`cordis.patch.yml`/`index.mjs`/`client.js` 同步到安装副本。client half 由 host 的 client-modules 扫描 `dsh.client` 后自动提供，不需要单独的 bundle 行；改完 `client.js` 要重启桌面端（或等 HMR）才生效。

### 使用

- `/delete-session`：列出最近会话（当前/打开中标记），不删除。
- `/delete-session <标题片段|session-id>`：永久删除匹配的唯一会话。
- 会话行右键（或行尾 ⋯ 菜单）→「删除会话」：按钮删除；当前主视图会话会被拦下并提示。
- 当前正在运行的会话拒绝删除。
- 文件被 Windows 锁住时退回归档 + tombstone，下次 dsh 启动 5 秒后 purge。

### 实测

- 新会话才能拿到最新命令目录；旧会话缓存可能看不到命令。
- 插件页显示 `@local/delete-session` `data-plugin-status="running"`。
- 斜杠菜单出现 `delete-session`。
- 端到端（命令）：新建一次性会话「删除测试」→ 切回文档会话 → `/delete-session session-e44e865c-...` → UI 显示 `已永久删除会话「删除测试」...`，目标目录 `exists=false`。
- 端到端（按钮，2026-12-04）：新建会话「仅回复OK」→ 在会话行右键，菜单出现「删除会话」；
  当前会话点击 → toast「不能删除当前打开的会话，请先切换到其他会话」且文件仍在；
  切到另一会话后再点 → toast「已永久删除会话」，行消失，目标目录 `exists=false`。
- **手动启动桌面端的坑**：必须带 `NINFER_LOCAL_KEY=local`（用户环境变量已设置，但从旧进程
  继承的 shell 可能没有）。缺这个变量时 `llm-pi-ai` 因 `MISSING_CREDENTIAL` 被跳过，模型
  选择器只剩云端 DeepSeek；带上后显示 `NInfer IQ3_S 27B / Medium`。

## 桌面端移植：request-router + unverified-guard（2026-12-04，已验证）

本地 0.1.5 的两个 pre-step 插件已改成 0.2.2 profile 插件，不替换官方包。

### 包结构

`integrations/dsh/local-plugins/request-router/`

- `package.json`：`@local/request-router`，`dsh.bundle.patch` 指向 `cordis.patch.yml`。
- `cordis.patch.yml`：`insert` 一行 `id: request-router`。
- `index.mjs`：从 `local-web/request-router.mjs` 移植。分类规则、`searchQuery`、预算/停止搜索
  逻辑不变；只改了两处兼容：
  - 不再 import `@deepseek-ai/dsh-llm`（profile 插件不保证解析运行时包），notice 消息用
    `node:crypto.randomUUID()` 自己构造。
  - session format v4 明确拒绝 `source.kind === 'plugin'`；改用本插件自己的 source kind
    `'request-router'`（v4 只拒绝 `plugin`，未知 kind 允许）。
- `facts.mjs` / `arith.mjs` / `calc.mjs`：从 `local-web/` 原样复制，保持包自包含。

`integrations/dsh/local-plugins/unverified-guard/`

- `package.json` + `cordis.patch.yml` 同上，`id: unverified-guard`。
- `index.mjs`：只在「router 的 freshness notice 为 unverified + 本轮无 web 证据 + 最终答案含
  具体价格/汇率/日期/版本」时，`agent.inject()` 一条纠正消息；每轮最多一次。
- 兼容改动：`source.kind = 'unverified-guard'`；扫描 router notice 时改看
  `message.source.kind === 'request-router'`（原来看 `source.plugin`）。0.2.2 的
  `agent/turn-stopping` payload 仍带 `agent`（dispatcher 自动注入），`agent.inject()` 可用。

### 安装

```powershell
$env:DSH_HOME='E:\ai\dsh-desktop-test'
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add "file:E:/ai/ninfer/integrations/dsh/local-plugins/request-router"
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add "file:E:/ai/ninfer/integrations/dsh/local-plugins/unverified-guard"
```

带 `dsh.bundle.patch` 的包会被自动加进 `dsh.profile.bundles`。改包内文件后同样要同步安装副本
并重启；`DSH_ROUTER_LOG` 可指向一个文件，记录分类与预取决策。

### 实测（desktop profile，NInfer IQ3_S 27B / Medium）

| 输入 | 结果 | 用时/步数 |
|---|---|---|
| `算一下 12345 * 6789 等于多少` | 直接答 `83,810,205`，未调用工具 | 20 s / 1 步 |
| `今天美元兑人民币汇率多少` | 新浪财经在岸价 6.66，带时间与来源 | 7 s / 1 步 |
| `你好` | 一句短回复 | 1 s（另一次 16 s，模型波动） / 1 步 |
| `最近有什么 AI 新闻` | 预取 4 条来源并逐条引用 | 7 s / 1 步 |

`router.log` 对应记录：`computed=12345 * 6789 = 83,810,205`、`fact=fx`、
`injected="freshness: 4 sources pre-fetched"`；普通 `你好` 一轮后 guard 记录
`verification-scan ... claim=false`，没有误触发。测试会话已用「删除会话」按钮清理。

## 桌面端移植：occurrence-time 工具结果裁剪（2026-12-04，已验证）

`integrations/dsh/local-plugins/tool-result-at-occurrence/`，包名
`@local/tool-result-at-occurrence`，不替换官方 pruner。

### 为什么不用原来的整文件 patch

先比较了四条路：

| 方案 | 时机 | 问题 |
|---|---|---|
| 上游 `dsh-compaction-tool-result-pruner` | 压缩触发时 | 完整结果已经发过一次，prefix cache 已经付过费；替换旧结果会让从改动点开始的缓存失效 |
| 本地 0.1.5 整文件 patch | `session/event` 后追加 replacement | 依赖 session surface 内部结构，升级易碎 |
| 原生终端 `maxResultBytes` | 工具返回时 | 默认 262144 字节太高，且只管终端，不管 MCP/web |
| **`tools/post-execute` 改 content**（选用） | 结果提交前 | 官方扩展点；只改模型可见投影，保留 `value`/`meta`/错误身份；不产生额外事件 |

`tools/post-execute` 的 `accept { content }` 正好在 tool/result 落盘前替换内容，所以第一次
发给模型的就是裁剪后的版本，prefix cache 不需要回退。

### 策略（刻意保守）

- **先去重，再裁剪**。
- 去重只处理“全 text block、同 agent、错误状态相同”的结果；mixed content（图片等）不折叠，
  避免用相同文本遮住不同图片。每个 agent 的摘要表上限 512 条。
- 摘要前做归一化：去 ANSI、CRLF→LF、去掉 pwsh/bash 的
  `[output truncated; full output: <每次不同的临时路径>]` 尾注。否则重复命令因为临时路径不同
  永远算不上“相同输出”。
- 裁剪默认 `thresholdChars=8192 / headChars=4096 / tailChars=1024`，与上游一致。
- **豁免** `read`、`read_image`、`docs_read`、`mcp__docs__docs_read`、`web_fetch`、
  `web_search`：这些是模型主动要的文件/资料内容，发生时就砍掉中段会直接损害任务；只对它们
  做完全重复折叠。终端、MCP 工具等噪声输出才裁剪。
- 跳过 nested dispatch（`exec.parent` 存在）和无 agent 的直接调用。
- 可用环境变量关闭/调整：`DSH_PRUNE_AT_OCCURRENCE=0`、`DSH_DEDUPE_TOOL_RESULTS=0`、
  `DSH_PRUNE_THRESHOLD_CHARS`、`DSH_PRUNE_HEAD_CHARS`、`DSH_PRUNE_TAIL_CHARS`、
  `DSH_PRUNE_EXEMPT_TOOLS`、`DSH_DEDUPE_MIN_CHARS`、`DSH_DEDUPE_CACHE_LIMIT`；
  `DSH_TOOL_PRUNE_LOG` 记录 `keep/prune/dedupe` 元数据（不记录正文）。

### 实测

同一会话连续两轮运行 3000 行输出命令（要求保留输出，不能加 `Out-Null`）：

| 轮次 | 工具结果 | 处理 | 本轮用时 |
|---|---|---|---|
| 第一轮 | 64,138 字符 | `prune` → 5,159 字符 | 27 s |
| 第二轮 | 64,138 字符（临时路径不同） | `dedupe` → 615 字符指针 | 3 s |

两轮合计 token 从对比运行的约 107K 降到 52.7K，缓存命中 74%–85%。`tool-prune.log` 里
`event=prune/dedupe` 的 `charsBefore/charsAfter` 与上表一致。测试会话已用「删除会话」按钮清理。

注意：模型可能自作主张给命令加 `| Out-Null`，这样结果本来是 `(no output)`，测不到裁剪；
测试提示必须明确“不要 Out-Null/重定向，并保留输出”。

## 桌面端会话接力 session-rollover（2026-12-04，原型已验证）

目标不是原地压缩，而是：**到阈值 → 模型写 handoff → 新会话继续 → 旧会话归档**。客户端只感知
token 压力和做机械动作，摘要由模型自己写。

`integrations/dsh/local-plugins/session-rollover/`

- `index.mjs`：host 半。
  - 在 `agent/pre-step` 用 `ctx.tokenMeter.measure()` 读总 prompt tokens；软阈值 / 硬阈值
    通过环境变量 `DSH_ROLLOVER_SOFT_TOKENS` / `DSH_ROLLOVER_HARD_TOKENS` 配置。
  - 软阈值：注入 notice，让模型在安全点写六段交接并调用 `rollover` 工具。
  - 硬阈值：更强指令，且跨入硬阈值时同回合也会再提示；之后每 3 步再催一次。
  - `rollover` 工具参数：`goal/facts/decisions/pending/constraints/next/recent`。工具只做机械
    动作：新建同 workspace / 同 agentPreset 会话、把 handoff 写到项目
    `_memory/HANDOFF.md` 和 `$DSH_HOME/rollovers/<old>__<new>.md`、改标题
    `续·<原标题>`，并在回合结束后归档旧会话。
  - **新会话不直接 append user message**：新会话还没有 protected system head，直接写 user/message
    会让日志在下次加载时报 `system/message requires a protected first surface head`。现在续会话
    保持空白，模型在新会话里按 AGENTS.md 指引读取 `_memory/HANDOFF.md`；需要自动继续时设
    `DSH_ROLLOVER_AUTO_CONTINUE=1`，用 `sessionController.prompt()` 发一条“读 HANDOFF 继续”
    的合法 prompt。
  - 模型调用 rollover 后常会继续干活，导致旧/新会话并行。工具在结果提交后 800ms 调
    `agent.cancel({kind:'user'})` 停旧 turn（`DSH_ROLLOVER_STOP_OLD=0` 可关闭），再由
    turn-stopping 延迟重试归档。
  - **项目隔离**：一个项目一个 workspace。不要用默认工作区根作为所有项目的 cwd；
    `NINFER_MEMORY_ROOTS` 只放全局 `$DSH_HOME/memory`，项目根由工具参数显式传入，避免
    memory_search 跨项目命中。
- `client.js`：轮询 `ctx.sessions.list`，发现标题以 `续·` 开头的新会话就
  `uiWorkspace.openSession()`；不做任何摘要。
- `package.json` 同时声明 host bundle 和 `dsh.client`，和 delete-session 一样手工写 classic
  bundle。

### 实测（便利店项目）

用 `C:\Users\xiaocheng20\Documents\deepseek-harness\default-workspace\convenience-store`
做测试项目，临时把阈值设为软 18K / 硬 22K：

- 模型完成 `index.html/style.css/app.js/test.mjs` 后，在 **26,864 tokens** 调用 rollover；
  handoff 六段完整，包含文件、测试结果、决定、约束和接续关键词。
- 新会话 `session-36bf...` 自动打开；旧会话在回合结束后归档成功
  （`rollover.log: old-archived attempt:0`）。
- 在新会话输入“按交接继续，完成最后的用户总结”，24 秒给出正确总结，没有重做项目。
- 模型还自己发现 handoff 里“12 项测试”与 `test.mjs` 实际 11 项不一致，并修正了记忆文件；
  说明交接内容是可审的，不是黑盒摘要。

雨夜便利店场景（独立 workspace `rainy-convenience`）：

- 模型在 **58,153 tokens** 触发 rollover；handoff 约 4.9KB，记录了 4 个文件、待验证项、
  msedge 路径和已知 z-fighting 疑点。
- 新续会话自动打开；旧会话当时仍在跑，后来补了 `agent.cancel`；这是“工具返回后旧 turn
  继续”的真实问题。
- 本地 27B 写出了约 44KB 的 `app.js`（Three.js 经典脚本、手写轨道控制、toon + inverted
  hull、程序化招牌、雨/水洼、入场时间线）。它没有完成自己的 headless 验证，我修了三个
  视觉 bug：玻璃 outline 壳挡住店内、店内点光在屋顶打光斑、雨/水洼父节点 `visible=false`
  导致不显示；并调低相机、改成自发光店内材质。最终 `index.html` 可直接双击打开。

生产阈值建议用实测曲线决定，不用 0.5：

| 实际 prompt tokens | 冷预填充 | 预填充速度 |
|---:|---:|---:|
| 17,833 | 23.8 s | 748 tok/s |
| 35,608 | 65.1 s | 547 tok/s |
| 53,383 | 130.7 s | 409 tok/s |
| 70,048 | 204.6 s | 342 tok/s |

70K 的暗号检索仍正确，先崩的是延迟。推荐软 48K / 硬 64K 总 prompt tokens（含约 11.5K
系统提示和工具定义），更保守可 40K / 56K。compaction 只留作单回合溢出兜底。

## 桌面端按需记忆检索 memory MCP（2026-12-04，已验证）

问题：`_memory/` 分片不是每次都要读；全量加载会撑上下文，grep/glob 又会读一堆无关文件。

`local-web/memory-index.mjs` + `docs-server.mjs` 新增工具：

- `memory_handoff(root?)`：只读当前 `HANDOFF.md`，用于“继续/读档”。
- `memory_list(root?, includeArchive?)`：只列标题、阶段、标签、大小、更新时间，不读正文。
- `memory_search(query, root?, max?, includeArchive?)`：BM25 检索记忆分片，返回 path、
  heading、line、excerpt、stage、tags。
- `memory_read(path, start?, lines?)`：只读命中的那一段，带行号。
- `memory_status`：索引统计。
- 只索引 `_memory/` 分片和 `AGENTS/HANDOFF/MEMORY.md`；`_memory/archive/` 默认跳过；
  支持 frontmatter 的 `title/tags/stage`。
- 根目录来自 `NINFER_MEMORY_ROOTS`（分号分隔），desktop profile 配了
  `E:/ai/dsh-desktop-test/memory`、默认工作区、`E:/ai/projects`；MCP server 需重启。

`$DSH_HOME/AGENTS.md` 增加按需读取规则：不要一次读所有 `_memory`；先 `memory_handoff`，
不知道分片就 `memory_list`，查具体规则用 `memory_search`，只对命中 path 调 `memory_read`；
archive 默认不读。

实测（新会话，便利店项目）：

- 模型只调用 `memory_search("金额 预算 库存 约束")` → 命中 `03-铁律与踩坑.md` →
  `memory_read` 该文件，3 步、33 秒，正确回答“金额只能用整数分、库存不足拒绝结账”，
  并引用 path；没有读其它分片，没有 grep/glob。
- 修复了 `memory-index.mjs` 的 Windows 路径分隔符比较（`\` vs `/`）导致 root 过滤为空的问题。

## 项目生命周期：/project-delete（2026-12-04，已验证）

过期项目需要连同 workspace 注册、会话日志、`_memory/`、`AGENTS.md`、`HANDOFF.md` 一起清理。
插件 `integrations/dsh/local-plugins/project-admin/`：

- `/projects`：列出每个 workspace 的标题、id、路径、会话数、记忆大小。
- `/project-delete <标题|id>`：只出计划，不动文件；计划里列出会话数、记忆文件和两种执行方式。
- `/project-delete <标题|id> confirm`：默认**移入回收站**
  `$DSH_HOME/trash-projects/<时间戳>-<标题>/`，包含项目记忆、会话日志、projcache 和
  `manifest.json`；workspace 注册被移除；**源码目录保留**。
- `/project-delete <标题|id> confirm purge`：永久删除项目记忆、会话日志和**整个项目目录**；
  拒绝用户主目录、DSH_HOME、磁盘根目录、层级过浅的路径。
- 目标包含当前会话时拒绝；其它活动会话先 `archiveSession(..., {stopActivity:true})` 再删日志。
- 只删项目本地记忆；`$DSH_HOME/memory` 里可能引用该项目的全局笔记不会自动删，需人工处理。

实测：创建一次性 workspace `project-delete-test`（1 个会话、29 B 记忆、`source.txt`），
`/project-delete project-delete-test confirm` 后 workspace 注册消失、会话目录消失、
`_memory/AGENTS.md` 移入回收站，`source.txt` 保留。

### 暂不移植

- `edit-guard`、`tool-call-recovery`：0.2.2 已有 `dsh-fs-observation-policy` 与 agent-loop
  的未完成调用处理，先不重复。
- `read-document`：依赖 `@deepseek-ai/dsh-tools` + `fflate`，且上游 Office kit 是否够用尚未
  实测；有明确 Office 文本需求再上。
- `unverified-guard` 的失败分支目前只做了纯函数单测和正常轮 smoke，尚未人为制造“预取失败”
  的端到端场景。
