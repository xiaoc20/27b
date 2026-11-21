# Request router: external search and arithmetic decisions for the local 27B

The Huihui Qwen3.8-27B IQ3_S model is useful but unreliable at three judgments:

1. **Is this question time-sensitive?** A 27B with no clock and a quantized prior
   will answer "current" prices, versions and weather from memory unless prompted.
2. **Can it do exact arithmetic?** Mental math at this size is a coin flip; the
   answer must come from a tool.
3. **Should a trivial message get a short reply?** Differentiated answers become
   essays, which cost minutes at 55–65 tok/s.

The fix is deliberately indirect: never ask the model to make these calls when a
plain rule can make them. Three layers are mounted:

- `local-web/web-provider.mjs` — system-prompt policy (date, trigger list,
  examples, honesty, length, language). This is guidance the model can still
  ignore.
- `local-web/request-router.mjs` — a deterministic `agent/pre-step` classifier
  that pre-fetches web results and injects short directives. This layer does not
  depend on the model's judgment.
- `local-web/facts.mjs` — the structured source the router tries first for
  exact figures (FX, spot metals, oil, BTC, local time, weather). It reads one
  number with a timestamp instead of asking a search engine for page text.
- `local-web/arith.mjs` — solves a self-contained expression before the model
  ever sees it, so simple math costs no tool step and cannot be mistyped.
- `local-web/calc.mjs` — the same for dates and units: weekday, day gaps,
  length/mass/time/data/temperature conversions.
- `local-web/unverified-guard.mjs` — a turn-stopping safety net for the residual
  case: classified fresh, pre-fetch failed, no web tool succeeded, and the model
  still answered with a concrete price/rate/date/version. It reads the turn's
  transcript and forces exactly one correction step; it never retries twice.

## What the router does

At the first step of each turn it reads the user's text and classifies it with
regular expressions (Chinese and English), then prepends one plugin-attributed
notice to the step's messages. The message is logged and visible as context, so
the transcript stays auditable.

| Signal | Outcome |
| --- | --- |
| Freshness noun the structured sources cover (FX, gold/silver/oil, BTC, city weather, clock) | `facts.mjs` reads the number directly (0.1–2 s), injected as data with provider, timestamp and URL. The RSS search is not used on this path. |
| Any other freshness noun (price/rate/news/release/availability/schedule) | `ctx.web.search` with 4 results, snippets capped at 320 chars, injected as data with source URLs. If search fails, the notice tells the model to search and to admit failure. |
| Time word only ("明天", "最新") without code/concept intent | Same prefetch path, facts first. |
| Pure arithmetic, date difference, percentage, given numbers | If `arith.mjs` can read one expression, the notice carries the exact result (`1280 / 8 = 160`). Dates and unit conversions go to `calc.mjs` (`2026-10-28 是星期三`, `1 米 = 100 厘米`). Otherwise: compute with `node -e` / `python -c`, not mentally. |
| Code intent (`写一个`, `脚本`, `bug`, `implement`, `typescript`…) | No prefetch, even if the text mentions weather or prices. |
| Concept intent (`解释`, `区别`, `what is`, `how to`) | No prefetch unless a strong freshness noun is present. |
| Greeting/thanks/identity under 24 chars | Notice: reply in one or two sentences, no preamble. |

Search queries are shaped, not taken verbatim: function words
(`现在/最近/多少/什么/怎么/吗/了`…) are removed, version dots are preserved,
and a category word (`价格`, `天气`, `上市时间`, `新闻`) is appended only when
the text lacks one. Timetable questions keep their date word.

## Structured facts (facts.mjs)

The free RSS path is the weak link for exact figures: a long natural question
can return an unrelated feed, and a snippet may quote yesterday's number. For a
handful of questions there is a public endpoint that answers with the number
itself, so the router reads that first and keeps RSS as the fallback.

Providers, all probed from this machine on 2026-10-28:

| Question | Endpoint | Observed |
| --- | --- | --- |
| FX (`fx_susdcny`, `fx_seurjpy`, …) | `hq.sinajs.cn` (needs `Referer: finance.sina.com.cn`, GBK) | 30–190 ms |
| Gold / silver / Brent (`hf_XAU`, `hf_XAG`, `hf_OIL`) | same | ~30 ms |
| BTC (`btc_btcbtcusd`) | same | ~120 ms |
| Weather | `wttr.in/<city>?format=j1`; on error `api.open-meteo.com` with built-in coordinates for 46 Chinese cities | 1.4–2 s (wttr), ~2 s (open-meteo) |
| Clock | local system time, `Asia/Shanghai` | 0 ms |

Unreachable from this network, so not used: CoinGecko, Coinbase, Binance, OKX,
Huobi, Gate, Kraken, open.er-api. Sina carries BTC only, so ETH and other coins
fall through to RSS (detect returns a coin with `id: null` and the fetch returns
null). That is deliberate: a wrong price is worse than "I could not verify".

Behavior worth knowing:

- Direction comes from word order (`欧元兑日元` → EUR/JPY). If Sina has no direct
  pair, the inverse is fetched and labelled as a reciprocal rather than quoted.
- Amounts convert: `100 美元换多少人民币` → rate line plus the converted figure.
  Currency questions are excluded from the arithmetic path, even though
  `1 万日元等于多少人民币` looks like math.
- Historical wording (`1990 年`, `去年`) never reads a live quote; it falls back
  to search.
- The notice fixes the answer shape: figures verbatim, provider, date, ≤8 lines.
- Only successful reads are cached (3 min), so one timeout cannot hide a working
  provider.
- `facts.test.mjs` covers detection, direction, parsers, formatting and the
  cache rule without network; `node local-web/facts-live.mjs` exercises the live
  endpoints and prints each notice with its latency.

## Search sources: Google through the user's proxy, Bing always (web-provider.mjs)

This machine reaches Google only through a local proxy client (Clash Verge
sets the Windows system proxy to `127.0.0.1:7897` and no `HTTP_PROXY`
environment variable). Node's `fetch` ignores the system proxy, so
`local-web/proxy.mjs` looks for the setting itself and proves it works:

1. `HTTPS_PROXY` / `HTTP_PROXY` environment variables (HTTP proxies only;
   a SOCKS-only setting is skipped because undici's `ProxyAgent` cannot use it);
2. `HKCU` then `HKLM` `…\Internet Settings` — `ProxyEnable=1` plus
   `ProxyServer` (both `host:port` and `http=…;https=…` forms);
3. TCP connect to common local ports: 7897, 7890, 7891, 10808, 10809, 1080,
   8888, 8118, 20171 (Clash, v2rayN, Shadowsocks, Fiddler, GoAgent);
4. direct, for VPN/TUN setups where no proxy port exists.

Each candidate is verified with `https://www.gstatic.com/generate_204` before it
is trusted (2.5 s through a proxy, 1.8 s direct; the whole detection stops after
7 s). A success is cached for 10 minutes, a failure for 5, and the probe starts
in the background at plugin mount, so a search almost never waits for it.
Measured here: detection 0.4 s (registry → 7897), Google News RSS 0.6–1.5 s.

Google's web results page is not usable from a script — it answers with an
"enablejs" page — but **Google News RSS** (`news.google.com/rss/search?q=…`) is
plain XML with no key, no JavaScript and a publisher plus a date per headline.
That feed is the Google source (`local-web/google.mjs`).

`LocalSearchProvider.search` runs Google News and `cn.bing.com` **in parallel**
and interleaves the two result sets (Google first). Reasons for both halves:

- Google's ranking is noticeably better on news/release/price questions
  (`RTX 5080 价格` → five dated articles from 驱动之家/电子工程专辑/新浪财经);
- Bing still covers what Google News does not index — official pages, product
  pages, ticketing — and a dead proxy only costs the Google half of one round.

The Google half is skipped when the query is about tickets, schedules,
scoreboards or parcels (`票|航班|车次|时刻表|路况|赛程|比分|开奖|快递|物流|单号|
挂号|预约|营业时间`): Google News answered "高铁 票" with an unrelated news item
about Shanghai, while Bing found the relevant pages.

`LocalFetchProvider.fetch` also benefits: when a direct fetch fails and a proxy
is verified, the page is retried through it (Wikipedia/X/YouTube read fine this
way). The direct attempt gets 6 s instead of 12 s in that case, so a blocked
host does not burn the whole budget.

Off switches, for diagnosis only: `NINFER_WEB_PROXY=0` ignores every proxy and
tests direct; `NINFER_WEB_GOOGLE=0` keeps search on Bing. Neither changes any
system setting — the plugin only reads them.

The standalone chat client mirrored all of this in `E:\ai\tools\netproxy.py` and
`web_prefetch.py` (Python's `urllib` reads the Windows proxy itself, but the
explicit `ProxyHandler` makes "proxy on" and "proxy off" both fast and
predictable). **That client was retired on 2026-10-28** and its sources are
frozen under `E:\ai\tools\_retired-chat-client\`; dsh is now the only maintained
surface, so feature changes happen once, here.

Google News is relevance-ranked, so `最近有什么新闻` used to return two-year-old
explainers. `google.mjs` now appends Google's own `when:7d` operator when the
question asks for recency (`最近|近日|这周|本周|今天|今日|新闻|动态`) and leaves
it off otherwise — `Qwen3.8 最新版本` still returns the one-month-old release
news. Measured on `最近有什么 AI 新闻？`: without the operator the feed was
2024-10 through 2026-05; with it every item was 2026-10-21…28.

## Open-source search: GitHub, npm, Hugging Face (devsearch.mjs)

A question about an existing project or package ("推荐一个 Python 的 LRU 缓存库",
"GitHub 上有没有好用的 markdown 编辑器", "Qwen3.8 最新版本更新了什么") is badly
served by news feeds. `devsearch.mjs` adds a third source for those turns, using
key-less public APIs probed from this machine on 2026-10-28:

| API | Host | Reach | Latency |
| --- | --- | --- | --- |
| repository search | `api.github.com/search/repositories` | direct | 0.5–0.8 s |
| latest release | `api.github.com/repos/{owner}/{repo}/releases/latest` | direct | 0.9 s |
| package search | `registry.npmjs.org/-/v1/search` | direct | 1.9 s |
| model search | `huggingface.co/api/models?search=` | proxy only | ~1.0 s |

GitHub's code-search API needs a token, so it is not used. Unauthenticated
repository search allows roughly 10 queries a minute; failures and rate limits
return `[]` and never remove the web results of the same turn.

The router classifies the turn (`request-router.mjs`: `DEV_INTENT` → `dev`), and
the provider only then calls `devSearch`. Two matching problems had to be fixed
for this to return anything useful:

- GitHub's index is English. Chinese dev nouns are mapped (`缓存→cache`,
  `编辑器→editor`, `数据库→database`, …), leftover Han characters are dropped,
  and `language:python` is added when the question names Python. Without this
  `Python LRU 缓存库` matched no repository; with it the result was
  `youknowone/ring`, `dgilland/cacheout`, `lonelyenvoy/python-memoization`,
  `jlhutch/pylru`.
- npm answered a Python question with JavaScript packages, so the npm leg is
  skipped for Python/Rust/Go/Java wording and for anything not explicitly
  npm/Node/browser.

Ordering is the question's shape: an explicit `owner/repo` plus 版本/release
fetches that repo's latest release first (verified `ollama/ollama v0.40.12`,
2026-10-27); model-ish questions put Hugging Face before GitHub; everything else
leads with GitHub repositories. A single live search of all providers takes
0.4–1.1 s warm. `NINFER_WEB_DEV=0` turns the source off.

The retired standalone client mirrored it in `E:\ai\tools\devsearch.py`; its
`web_prefetch.search` ran four things in parallel (facts path unchanged, Google
News, Bing, open-source) and put the open-source group first for dev turns. The
Python copy is frozen with the client; only `devsearch.mjs` is maintained now.

## Reading pages the extractor cannot (r.jina.ai)

Some documentation is a JavaScript shell (React/Vue docs, Docusaurus) or a PDF;
the direct fetch returns a page with almost no text. When the extracted HTML
text is under 600 characters, or the target is a PDF/Office file,
`LocalFetchProvider.fetch` retries through the public reader
`https://r.jina.ai/<url>` **through the user's verified proxy** and prefixes the
content with `Reader: r.jina.ai`. Measured: a docs page 0.8 s, a PDF 1.2 s.

Guards, in order: `NINFER_WEB_READER=0` disables it; the URL must be public HTTP
(`localhost`, `.local`, `.internal`, `127.`, `10.`, `192.168.`, `169.254.`,
`100.64–127.`, `172.16–31.` are refused, so the reader can never be used to
reach LAN services); and a proxy must be verified first, because without one the
request would simply fail. The reader is a third party: it sees the URL, so it
is only used for public pages.

The system prompt now teaches the same research order the plugin uses: short
keywords, primary sources first, open the page before quoting it, cross-check
dates, fall back to a browser or `https://so.quark.cn/s?q=` when a site blocks
scripts, cite the final URL, and say "unverified" rather than recalling.

## Sources deliberately not used

- **360 (so.com)** parses cleanly and answers in 0.3–0.9 s, but the user judged
  its results too ad-heavy. `so360.mjs` exists and is **off by default**;
  `NINFER_WEB_360=1` re-enables it for one session. It skips entries labelled
  广告/推广, `data-result-type=ad|richsum`, `ec_ad` classes and the
  news/image/tv/map/wenku/wenda aggregators.
- **Baidu** starts returning captchas after the first scripted request.
- **Sogou** succeeds about two times in three; **DuckDuckGo html** answers 202
  challenges; **Mojeek** captchas; **Toutiao** `/search/jump` redirects to its
  homepage and loses the target.
- **Quark** ranks best of the Chinese engines but its page is a JS SPA, its
  `/ai/vsearch/main_frame_2.0` endpoint answers
  `{"message":"authentication fail"}`, and scripted access hits an anti-bot
  page. It is offered to the model as a browser path, not an automated source.

Sponsored entries that still slip into an organic feed are dropped by
`notAd()` (title/snippet starting 广告/赞助/推广) for every source.

## Relevance filtering

`relevantSources` keeps a result only if it contains a term from the question:
ASCII words of three or more characters, Han bigrams, numbers, and now **short
acronyms read from the original casing** (`AI`, `Go`, `ML`) — the lower-case
rule needed three characters and silently dropped them. Han bigrams are filtered
through a stoplist (`一个`, `什么`, `怎么`, `推荐`, …); without it
`推荐一个 Python 的 LRU 缓存库` matched "一个" in a football headline and the
whole unrelated feed passed.

## Arithmetic (arith.mjs)

The arithmetic notice used to be pure advice ("use a tool"). Now a
self-contained expression is evaluated in the plugin and the result is injected
instead: `17 的 15% 是多少` arrives with `2.55`, `1280 除以 8` with `160`. The
model's only job is to phrase it, and the turn no longer spends a step on
`bash`.

The solver is a small recursive-descent parser (`+ - * / % ^`, parentheses,
unary minus, postfix `%`, Chinese `除以/乘以/加上/减去`, `X 的 Y%`), not `eval`.
It refuses anything it cannot read end to end:

- dates (`2024-01-01` never becomes 2022) — `calc.mjs` answers date questions,
- ranges (`2-3 天`),
- numbers spread across clauses (`房价 320 万，首付 30%，贷款多少`),
- currency conversion — still a tool call, because the rate must be read live.

`calc.mjs` covers the two closed-form families the parser must not touch:

- **Dates**: weekday of a date (`2026-10-28 是星期几` → 星期三), the gap between
  two dates, or between one date and 今天/明天/昨天. The pair is ordered before
  subtracting, so `距离 2027-01-01 还有多少天` counts forward. The relative
  anchor uses the machine date and therefore follows the host clock.
- **Units**: length (米/公里/里/英里/英尺/英寸/海里), mass (公斤/斤/克/吨/磅/
  盎司), time, data (B/KB/MB/GB/TB and the *iB forms) and temperature. A bare
  `度` means Celsius only when the question also mentions Fahrenheit
  (`30 度等于多少华氏度` → 86 华氏度). A conversion word (`等于/换算/折合/多少`)
  and two units of the same dimension are required, so `RTX 4090 24GB 多少钱`
  and `4K 视频转换脚本` are left alone. Deliberately ambiguous single letters
  (`m`, `t`, `g`, `B`) are not units except in the unambiguous data forms.

Whole-message evaluation is deliberate: a wrong "exact" number is worse than
the tool round trip it replaced. The retired client carried a Python port
(`E:\ai\tools\calc.py`); only `calc.mjs` is maintained now.

The router also caps lookup turns: past step 6 on a turn it classified fresh, it
injects one "stop searching, answer with what you have" notice (once per turn).
Code and concept turns are unaffected. This targets the 195 s / 206 s outliers
without touching their content.

## Design constraints

- One search per turn, 6.5 s timeout, provider cache 5 min. A failed prefetch
  degrades to the policy layer, never to an invented fact.
- Google and Bing are tried together; the slower half cannot delay the faster
  one, and a proxy verdict that turned stale only costs one 2.5 s probe before
  the next 5-minute window.
- The facts read runs before the search with a 6 s budget (weather 5.5 s, then
  open-meteo 4 s). Any provider error returns null and the turn takes the RSS
  path — the model never sees a partial figure.
- Page text is injected inside a notice that labels it untrusted data, matching
  the policy's prompt-injection rule.
- Injected messages carry `source.kind = "plugin"` and `form = "notice"`, so the
  UI can collapse them and the session log can attribute them.
- No engine, sampling, KV, or quantization baseline is touched. This is a dsh
  plugin only; removing the patch entry fully reverts it.

## Tests

Unit tests (no engine, no network):

- `node local-web/request-router.test.mjs` — 30 classification/query cases
  (adds the three developer-ask cases that must stay fresh).
- `node local-web/facts.test.mjs` — 30 cases: FX direction, detection for
  time/weather/crypto/spot, Sina FX/crypto/spot parsers, wttr and open-meteo
  parsers, and the rejection cases that must return null.
- `node local-web/arith.test.mjs` — 18 cases: exact results for percentages,
  Chinese operators, parentheses, powers, thousands separators, and the
  must-not-solve cases (dates, ranges, multi-clause prose).
- `node local-web/calc.test.mjs` — 21 cases: weekday, two-date and
  relative-date gaps (forward and reversed order), length/mass/data/temperature
  conversions, and the must-not-solve cases (single unit, invalid date,
  shopping text).
- `node local-web/google.test.mjs` — Google News URL locale, RSS parsing
  (title/publisher/date), garbage input, the non-news query refusal, and the
  `when:7d` recency rule (on for news wording, off for version wording).
- `node local-web/devsearch.test.mjs` — dev-query detection, query cleanup,
  Chinese term mapping, GitHub repo/release/npm/Hugging Face formatters (fixture
  data, no network), and the `NINFER_WEB_DEV=0` switch.
- `node local-web/so360.test.mjs` — organic parsing with an ad, an `ec_ad`
  block and image/news aggregators in the same fixture: only the two organic
  results survive.
- `node local-web/unverified-guard.test.mjs` — claim/honesty cases plus 9
  "what counts as web evidence" cases (shell + `curl`/`Invoke-RestMethod` with a
  URL counts; `echo` does not).

End-to-end: `E:\ai\tools\eval_router.py` runs 13 prompts through a fresh
headless session against the local engine (port 1234, isolated home
`E:\ai\tmp\dsh-searchtest-home`), then checks the router log and cheap,
deterministic properties of the answer (URLs, keywords, numbers, length):

| Prompt | Decision | Time | Result |
| --- | --- | --- | --- |
| `现在美元兑人民币汇率多少？` | fresh, fx fact | 20.7 s → **15.4 s** | 6.666, 昨收 6.667, cites 新浪财经 + date |
| `今天上海天气怎么样？` | fresh, weather fact | 22.5 s → **19.3 s** | 17 °C 霾, 14–21 °C, 降雨 5 %, cites wttr.in |
| `RTX 5080 笔记本现在多少钱？` | fresh, 4 sources | 195.2 s → **59.0 s** | honest partial table with URLs; step budget fired at step 7 |
| `最近有什么 AI 新闻？` | fresh, 4 sources | 48.2 s → **45.5 s** | prefetch failed on the first run (see below); passes after the fix |
| `Qwen3.8 最新版本更新了什么？` | fresh, 2 sources | 55.7 s → **34.8 s** | thin results, answer states what it could and could not confirm |
| `帮我查一下明天北京到上海的高铁` | fresh, 4 sources | 68.9 s → **40.5 s** | keeps 明天 in the query |
| `比特币今天价格` | fresh, crypto fact | 18.9 s → **14.7 s** | 80,562 美元 + 昨收 + date, cites 新浪财经 |
| `Python 怎么合并两个字典？` | code-intent | 18.4 s → **15.5 s** | no search, direct answer |
| `帮我写一个带 TTL 的 LRU 缓存` | code-intent | 206.7 s → **122.8 s** | correct, long; budget does not apply (the drop is sampling variance) |
| `解释一下 RAG 的原理` | no signal | 25.5 s → **20.7 s** | no search |
| `17 的 15% 是多少？` | compute, solved | 14.8 s → **13.5 s** | 2.55, computed by the plugin |
| `1280 除以 8 等于多少？` | compute, solved | 14.6 s → **13.0 s** | 160, computed by the plugin |
| `2026-10-28 是星期几` | compute, `calc.mjs` | **12.9 s** | 星期三, computed by the plugin |
| `1 英里等于多少公里` | compute, `calc.mjs` | **13.6 s** | 1.6093 公里, computed by the plugin |
| `你好` | simple | 13.1 s → **12.8 s** | one line |

First pass was 12/13. The failure was real: `最近有什么 AI 新闻？` shaped to
`有 AI 新闻`, which Bing answers with an empty feed; and the relevance filter
then dropped news pages that say 资讯/日报 instead of 新闻. Fixed by adding
`有什么|有哪些|有没有` to the stop list and synonyms to the relevance terms;
the rerun prefetched 4 sources in 48 s.

Second pass (2026-10-28, facts + arith + step budget): 13/13. Measured in three
batches (facts cases, budget cases, arithmetic cases) on the same engine and the
same isolated headless home; every case re-ran at least once after the patch.

Third pass (2026-10-28, Google + `calc.mjs`): `ai-news` and `train` re-ran with
the proxy up — both pass; the answer cites a mix of Bing pages and Google News
headlines, with publisher and date. `ai-news` took 72.5 s on this run (45.5 s in
the second pass) and `train` 43.2 s (40.5 s); the difference is model sampling
variance, not the search path — the prefetch itself measures 0.7–1.5 s with
Google and 0.3–7 s on Bing alone. The two new `calc.mjs` cases (12.9 s, 13.6 s)
pass. Bing alone returns 鲁迅《明天》 for the train query, so keeping Google in
that mix is what made the answer usable.

Guard end-to-end (`E:\ai\tools\eval_guard.py`, test-only patches that break the
providers on purpose):

| Scenario | Observed |
| --- | --- |
| Web search missing, shell available | model fetched BTC via `pwsh` + `curl`; guard counted 4 evidence calls and stayed out of the way (139 s) |
| Search and fetch missing, shell disabled, asks for a number from memory | scan `freshness=unverified claim=true` → one injection → model rewrote every figure with an explicit "unverified" label (36 s, one extra step) |
| Same, ordinary question | model said it could not verify; no injection (20 s) |

The last two runs also caught a real bug: the session log stores assistant
turns under `data.message` but user turns directly under `data`, so the guard
read no freshness at all until it accepted both shapes.

## Mounting and rollback

Production web profile (`D:\ai\ninfer-dsh-home\profiles\web\cordis.patch.yml`)
mounts the router after `web-local`, then the guard:

```yaml
    - id: request-router
      name: file:///E:/ai/ninfer/integrations/dsh/local-web/request-router.mjs?v=7bfe779ac0b0
    - id: unverified-guard
      name: file:///E:/ai/ninfer/integrations/dsh/local-web/unverified-guard.mjs?v=7df5cace5c4a
```

Rollback: set `disabled: true` on an entry or delete it; restart dsh. Each entry
is independent — the guard without the router never fires (it keys on the
router's freshness notice), the router without the guard is the earlier layer.
The version query only busts the module cache — update it when the file changes.
`facts.mjs`, `arith.mjs` and `calc.mjs` are imported by the router without a
query string, so a hot patch reload of the router alone does not refresh them:
**after editing any of them, restart dsh or bump the router's `v=` token**.
`web-provider.mjs` is hashed by `scripts/configure-dsh.mjs` on every start, so
its `v=` (covering `google.mjs` and `proxy.mjs` through the same rule) follows
the file automatically; a hot patch reload still needs the restart.

Guard log events (only when `DSH_ROUTER_LOG` is set): `verification-scan`
(freshness, webEvidence, claim) and `verification` (the answer it challenged).

For an isolated headless run, add the same entry to a `--patch` overlay and set
`DSH_ROUTER_LOG=<file>` to audit decisions; production leaves it unset and writes
nothing.

## Known gaps

- The free Bing RSS provider is still the fallback for everything the structured
  sources do not cover: short queries work, long natural ones sometimes return
  an unrelated feed. Those turns still permit a model-initiated `web_search`.
- Structured facts are limited to what Sina publishes: FX (15 currencies), spot
  gold/silver/Brent, BTC, and two-day weather for named cities. Stocks, ETH and
  other coins, flights, ticketing and fares go to RSS.
- Weather for a city not in `CITY_COORDS` depends on wttr.in answering; there
  is no geocoding fallback by name.
- Specific claims that the router does not classify (single facts, names,
  historical dates) still rely on the policy and the model's honesty.
- Vision/OCR accuracy and long-context recall are model/engine limits, not
  addressed here.
- The guard only covers turns the classifier marked fresh, and only when the
  answer contains a claim-shaped figure. It cannot catch a plausible-sounding
  date on a turn the router treated as static; that is still policy territory.
- The guard asks once. A model that ignores the correction keeps its answer
  (now with one extra step of latency), by design: retrying forever is worse.
- Verbosity is untouched: a code request can still run long (206 s on the first
  LRU run, 123 s on the second). The step budget only applies to turns
  classified fresh, so code turns keep their freedom; the 8-line answer limit is
  a notice, not a hard cap.
- The arithmetic solver covers one expression, and `calc.mjs` one date pair or
  one unit pair. Currency conversion, multi-step word problems and conversions
  across dimensions (miles per gallon) still depend on the model calling a tool
  correctly.
- Google News returns article headlines, and its links are `news.google.com/rss/
  articles/…` redirects rather than the publisher's own URL. They open in a
  browser (with the proxy) but cannot be quoted as a stable canonical link.
  Imported snippets therefore carry publisher + date, not the article text.
- The proxy verdict is a point-in-time probe: turning the proxy client on or off
  is picked up within 10 minutes (5 for a failure), or immediately on a restart.
  PAC / auto-config scripts (`AutoConfigURL`) and SOCKS-only proxies are not
  used; the port scan covers the common local clients instead.
- Bing's free RSS feed is still the weak link for long natural-language queries;
  a clean query in Google News can still be followed by an unrelated Bing item
  in the interleaved list. The notice tells the model to prefer dated, on-topic
  sources, but it does not re-rank.
