# 扫描链路优化：诊断报告与实施手册

> 代码基线：`main@fde776e`（2026-12-05）
> 数据快照：`eco.db`（2026-11-16 / 11-21 / 11-30 / 12-01 / 12-04 / 12-05）
> 诊断方式：5 个并行只读子代理 + 数据库副本基准测试
> 适用对象：接手实现的人 / 新窗口的 agent
> 结论：**链路可优化，且瓶颈不在“扫得不够多”，而在全量重写、映射污染、阶段耦合、口径失真。**

---

## 0. 一页结论

### 0.1 现状

| 指标 | 2026-12-04 | 2026-12-05（最新） |
|---|---:|---:|
| 扫描耗时 | 1,161,076 ms（19.4 min） | 2,320,440 ms（38.7 min） |
| 状态 | `partial` | `partial` |
| 仓库数 | 44,835 | 44,836 |
| npm 包写入 | 697 个（本轮） | **0 个（npm 阶段失败）** |
| 有周下载的仓库 | 1,787（4.0%） | 1,784（4.0%） |
| 有 release 的仓库 | 254（0.6%） | 254（0.6%） |
| 映射行数 | 2,043 | 2,043 |
| 校准 Spearman（velocity） | **-0.686** | 未产出 |
| Top-10 校准命中 | 0 | 未产出 |

12-05 这轮于 09:02:21 启动、09:41:17 结束，`via: rest`，错误包括 1 条 GraphQL `fetch failed`、20+ 条 npm `circuit open`、12 条 releases `circuit open`，但**仍然照常生成了全量快照和榜单**。

### 0.2 六个断点

1. **快照全量重写**：每轮给 44,836 个仓库写当日快照，其中 97% 与上期相同；每仓一次事务，实测 267.9 s。
2. **npm 映射污染 + 全量重建**：heuristic floor=0.3，1,170 行只对应 28 个包，单包最多 196 个仓库；周扫描每轮做 O(44.8k × ~1k) 启发式打分。
3. **releases 与主扫描耦合**：逐仓 REST、20 s 超时 ×4、host 级熔断，拖垮整轮；覆盖只有 254/44,836。
4. **周扫描与全量语料脱节**：默认只刷 ≤1,200 仓，却给全库写快照；全量发现靠人工 `full-corpus-sweep`，三条写路径无锁。
5. **无增量、无遥测、无失败门禁**：resume 只到 stage 级；没有阶段耗时/请求数/限流字段；npm 阶段 0 包仍产出榜单。
6. **评分口径失真**：跨期比较的不是同一个 npm 包，1,148 对只有 707 个不同包值，26 个包被多仓共用；滚动周窗口与 1/3/9 天不规则快照叠加，负相关是数据口径的产物。

### 0.3 目标

| 任务 | 频率 | 目标耗时 | 目标产出 |
|---|---|---:|---|
| 增量指标刷新 | 每日 | < 5 min | 刷新 `pushed_at` 近 1 天的 ~274 仓 + 新增映射 |
| 增量发现 | 每周 | < 15 min | `created:>=watermark` 新仓 + 语料对账 |
| 全量校准 | 每月 | < 10 min | 全量 stars/topics 刷新、release 全刷、覆盖率报告 |
| 映射覆盖 | 每周 | — | 映射仓库从 1,983 提到 ≥8,000（理论上限约 12.9k） |
| release 覆盖 | 每日 | — | 254 → 约 2,000（仅映射仓） |
| DB 体积 | 每月 | — | 115 MB → < 70 MB |

### 0.4 不要做的事

- 不要再靠重复跑全量 sweep 来提高“覆盖率”；当前 44.8k 语料已经够用，问题在映射和数据口径。
- 不要继续按仓库汇总 npm 周下载做跨期比较；必须先有包级身份。
- 不要让 releases 留在主扫描的串行链路上。
- 不要在未加锁的情况下同时跑 cron、内置调度器和手动 sweep。

---

## 1. 现状基线

### 1.1 代码与数据版本

- 仓库：`121212165/dsh-plugin-eco-scan`，最新 `main` 为 `fde776e`（`fix: preserve errors when resuming scans (#24)`）。
- 本机实际运行副本：`C:\Users\lenovo\dsh-plugin-eco-scan`，当前在 `fix/reserve-authoritative-npm-mappings` 分支（`f5751e4`），落后 `main` 两个提交；实施前需先同步。
- 数据目录：`C:\Users\lenovo\.dsh\eco-scan`。
- 周扫描入口：`run-weekly-scan.mjs` / `run-weekly-scan.ps1`，执行 `node --experimental-sqlite .\lib\cli.js scan --resume --json`。
- 全量语料入口：`scripts/full-corpus-sweep.mjs plan|fetch`（人工执行）。
- 内置调度：`src/core/scheduler.ts`（`off` / `every 6h` / `daily 03:30` UTC，`scheduleOnStart` 启动补扫）。

### 1.2 数据库规模（只读副本统计）

| 表 | 行数 | 说明 |
|---|---:|---|
| `repos` | 44,836 | 只增不删；archived 513 |
| `snapshots` | 211,562 | 6 个日期；12-04 单日 44,835 行 |
| `snapshot_segments` | 319,063 | 12-04 的 67,471/67,472 行与 `repo_segments` 相同 |
| `repo_segments` | 67,474 | 多标签分类结果 |
| `npm_packages` | 7,229 | 有统计的包 |
| `repo_npm_map` | 2,043 | 覆盖 1,983 个仓库（4.4%） |
| `release_cache` | 254 | 44,582 个仓库从未抓取 |
| `scans` | 6 | 无阶段耗时字段 |
| `scan_errors` | 104 | 文本截断，无法聚合 |
| `etag_cache` | 0 | 死表，未被使用 |

DB 文件：115.15 MB（29,479 页，freelist 84）。空间构成：

| 对象 | 约占用 |
|---|---:|
| `snapshots` 表 + 索引 | 45.75 MB |
| `snapshot_segments` | 43.75 MB |
| `repos` | 16.9 MB |
| `repo_segments` | 11.4 MB |
| `meta`（unmatched JSON） | 1.3 MB |
| 冗余索引 `idx_snapshots_repo` | 8.44 MB |

### 1.3 快照日期与语料

| 日期 | 快照行数 |
|---|---:|
| 2026-11-16 | 38,549 |
| 2026-11-21 | 40,769 |
| 2026-11-30 | 41,051 |
| 2026-12-01 | 44,252 |
| 2026-12-04 | 44,835 |
| 2026-12-05 | 44,836 |

- 语料来源不同：11-21 是 `full-corpus-sweep` 的 40,769 unique；12-01 又加入 3,483 个；12-04/12-05 的周扫描只新增 583 个左右。
- `repos` 只增不删，所以 44,836 不是“当前活跃生态”，而是历史累积集合；archived 513、超过 1 年未 push 的约 44,823（几乎全部，因为 `pushed_at` 最大值集中）。
- `corpus-complete` 当前被周扫描覆盖为 `0`，尽管 11-21 全量 sweep 记录 `complete=true`。

### 1.4 链路现状图

```
[人工]  full-corpus-sweep plan ──> 166 buckets ──> fetch ──> full-progress.jsonl
                                                              │
                                                              ├─ upsertRepo
                                                              └─ 当日全量 snapshot（44.8k）

[cron]  run-weekly-scan.mjs
          └─ eco-core scan --resume --json
               corpus（默认 ≤1,200 仓）─> details（GraphQL 25/批）─> npm（全量映射重建 + 下载）
               ─> releases（REST 250 仓）─> snapshot（全库 44,836 仓）

[内置]  scheduler（off / 6h / daily）─> 同一套 scan

[读]    top/diff/export/panel/calibrate/alerts ──> 按 scan_date 等值读取
```

三条写路径共享同一个 `eco.db`，没有跨进程锁；WAL 单写者，第二个写者等待 5 s 后报 `SQLITE_BUSY`。

---

## 2. 五个环节诊断

> 证据等级说明：
> - **实测**：来自 12-04/12-05 扫描 JSON，或数据库只读副本的 SQL 统计。
> - **副本基准**：在 `%TEMP%` 的数据库副本上复刻代码路径测得；测试期间有真实扫描并发，绝对值可能偏高，**相对倍数可信**。
> - **估算**：按 API 成本/请求量推算，需在实施后用真实 `rateLimit.cost` 校准。

### 2.1 GitHub 语料采集

#### 现状

- 常规扫描：`fetchCorpus` 优先 GraphQL 6 条查询（`topic:dsh-plugin`、`topic:dsh-plugins`、`dsh-plugin in:name`、`dsh-plugins in:name`、`deepseek-harness`、`cordis plugin in:description`），默认 `maxRepos=1200`、每查询最多 10 页 ×100；失败退回 REST search（按 stars 排序，仅 1,000 结果/查询，2 s 或 6.5 s 节流）。
- 全量扫描：`full-corpus-sweep.mjs` 用 8 条 base query，按 `created` 日期递归二分到 ≤1,000，单日超限再按 stars 分带、再按 `pushed` 二分；结果写 `full-progress-*.jsonl`，再一次性 upsert + 写快照。
- details：每 25 个仓库一批 GraphQL，取 CI workflows、`test`/`tests` 目录、contributors、最近 5 个已关闭 issue；TTL 6 h。

#### 根因与证据

1. **plan/fetch 两轮，count 请求白跑**
   `runPlan` 先整轮 count，再整轮 fetch（`scripts/full-corpus-sweep.mjs:199-211`）。11-21 日志统计约 330–350 次 count 请求；12-01 plan 用时约 13 分钟（09:46:44 → 09:59:14）后才开始 fetch。
2. **8 条 base query 高度重叠**
   12-01 progress 累计 65,190 条结果、去重后 43,122，**重复率 33.9%**；`dsh-plugin in:description` 独占仅 1 个仓库，与 `dsh-plugins in:description` 交集 8,403。仅删除重复查询就可少 16 个 bucket、约 9,164 条结果、约 92 页。
3. **空桶和低增益桶不剪枝**
   12-01 有 18 个 bucket 新增 unique=0、35 个 ≤10，占 164 个 bucket 的 21%；11-21 日志末尾 5 个 `scription` 桶新增 0，仍逐页拉完（`full-corpus-sweep.mjs:104-138`）。
4. **重试叠加放大故障**
   `graphql()` 内部重试 6 次（最长等 60 s，`:58-75`）× 整桶再重试 6 次（`:244-262`）× REST 兜底，单桶最坏 40+ 请求。12-05 一次 GraphQL `fetch failed` 就整体退回 REST，details 因 `via !== 'graphql'` 整段跳过（`src/core/scan.ts:153-178`）。
5. **周扫描与全量语料脱节**
   `run-weekly-scan.mjs` 没有传 `--max-repos`，`runScan` 默认 `maxRepos=1200`（`src/core/collectors/github.ts:203`）；但 snapshot 阶段对 `allRepos(db)` 全量 44,836 行写入（`src/core/scan.ts:282-305`）。结果是**只刷新 2.7% 的仓库，却生成 100% 的当日快照**。
6. **details 批量小、TTL 短、回退即跳过**
   `detailBatchSize=25`（`github.ts:250`），GraphQL `nodes(ids:)` 上限是 100；TTL 6 h（`scan.ts:155`）短于周扫周期；12-04 的 `details_fetched_at` 全库只有约 1,200 行，且停在 11-30。
7. **语料完整性语义被污染**
   周扫描用 REST 回退时 `corpus.complete=false`，写入 `corpus-complete=0`（`scan.ts:119`），覆盖了 11-21 全量 sweep 的 `true`。DB 只增不删，44,836 ≠ 当前活跃语料。

#### 优化项

| 优化项 | 改动点 | 预计收益 | 风险 | 验证 |
|---|---|---|---|---|
| plan/fetch 合并，惰性分桶 | 删除独立 `runPlan`；首页 `first:100` 复用返回的 `repositoryCount` 决定是否分裂（`full-corpus-sweep.mjs:77-83,199-211`） | count 请求 -330（约 -30%），plan 时间 -4~5 min | 索引漂移导致桶边界偏差 | dry-run 对比桶上界与实抓数 |
| 砍重复查询 | 8 → 5 条：去掉 `dsh-plugin in:description`、`dsh-plugins in:name` 等被覆盖查询（`:35-44`） | 请求 -14%，重复结果 -3 万条 | 漏 1–4 个仓库 | 与旧 union 求差集 |
| 增量发现 + `nodes(ids:)` 刷新 | 周任务改 `pushed:>=lastRun` + `created:>=lastRun`；新迁 `node_id` 后用 `nodes(ids:)` 100/批刷全库 stars/topics | 756 页 → 约 60 页；总量 1,106 → 约 510 请求（-54%） | topic 变更但无 push 会漏；改名需按 node ID 重写主键 | 月度全量对账 + 抽样 200 仓比 stars |
| details 批量化 | `detailBatchSize` 25 → 100；TTL 6 h → 168 h（`github.ts:250`、`scan.ts:155`） | 请求 48 → 12（当前 1,200 仓）；全量 1,792 → 448 | 单批失败影响 100 仓 | 重跑 1,200 仓看 enriched 数 |
| 分离 details 降级 | 即使 corpus 走 REST，也保留独立的 `nodes(ids:)` details 路径（`scan.ts:153`） | 12-05 这类 GraphQL 抖动不再让 details 整段丢失 | 需保留 node_id | 模拟 502 回归 |
| 语料完整性单独记录 | `corpus-complete` 只由全量 sweep 写；周扫描记录 `fresh7d/newCaptureRate/lastFullSweepAt` | 不再误报“语料未穷尽” | 字段迁移 | meta 值人工核对 |
| 语料清理 | archived 513；按 `pushed_at` 分层，超过 1 年未 push 的只保留历史快照、不参与刷新 | 活跃集合从 44.8k 降到约 20k（30 天内 19,988） | 历史榜单变化 | 对比 distinct 活跃仓库数 |

#### 目标方案

1. **每月全量 discovery**：5 条去重 query、惰性分桶、无独立 count 阶段；写 `meta.corpus_watermark`、`lastFullSweepAt`、unique 集合与 DB 差集。
2. **每周增量发现**：`created:>=watermark`（7 天约 913 仓）+ `pushed:>=7d`（4,274 仓）发现改名/换 topic。
3. **每日批量刷新**：`nodes(ids:)` 100/批，44.8k 约 449 请求、约 900 points（按 `topics(first:20)` 约 2 points/批估算），远低于 search 756 页。
4. **details 只对 push 变化或 30 天到期仓**，100/批；REST 路径也保留独立 details 能力。
5. **覆盖率语义**：只由全量 sweep 维护 `corpus-complete`；周扫描输出 `{fresh7d, newCaptureRate, lastFullSweepAt}`，并校验“`created:>=上次` 的搜索结果 100% 在库”。

---

### 2.2 npm 映射与下载

#### 现状

- 发现：`searchPackages` 3 个关键词（`keywords:dsh-plugin`、`keywords:deepseek-harness`、`dsh-plugin`）× 最多 4 页 × 250，硬上限 1,000 包（`src/core/collectors/npm.ts:27,36-38`）。
- 映射：`buildMappings` 用 `heuristicConfidence`（0.3–0.85）对**全部仓库 × 全部包名**打分（`src/core/mapping.ts:155-202`）；每次 `replaceMappings` 删除 `heuristic/registry/awesome` 三类并重建（`src/core/storage.ts:559-565`）。
- 下载：`fetchDownloadStats` 每次对全部映射包刷新：unscoped 走 bulk point（100 个/块、两周各一次），scoped 走 `downloads/range` 每包一次（默认预算 200，全量 enrich 用 900，并发 3）。
- 另有一套 `scripts/full-corpus-enrich.mjs`：倒排索引、只补缺失、`confidence >= 0.85`、保留已有映射；但它不在周扫描链路上。

#### 根因与证据

1. **不是“没发 npm”，是 search 召回不足**
   抽样 439 个仓库读取 `HEAD:package.json`：84.7% 有 package.json，371 个有 `name`，其中 52.3% 的包名在 npm 存在；**28.7%（126/439）包名存在且 `repository` 指回本仓库**，按此比例推算理论上限约 **12.9k 个仓库**。实际 registry 只有 873 条。原因是 npm search 只用了 3 个模糊词、硬上限 1,000 包，长尾包没有这些关键词。
2. **heuristic 是主要污染源**
   `mapping.ts:61-77` 的规则允许 0.4（Levenshtein ≤2）、0.5（token 子集）、0.6（子串）命中；默认 floor=0.3（`:164`）。现有 1,170 行 heuristic 只对应 **28 个包名**，单包最多 **196 个仓库**（如 `ygc-dsh-plugin-autoupdate`）。**1,080 行（92%）低于 0.85**，但 `full-corpus-trim.mjs` 只在人工脚本里执行，周扫描不调用。
3. **周扫描每轮全量重建**
   `scan.ts:196-201` 用 `allRepos` × packages 全量打分；副本实测 44,836 × 1,000 包耗时 **516–642 s**（有并发扫描 I/O 干扰，量级可信）。`replaceMappings` 还会在 `npm search` 失败时把 registry 873 条一起删掉（`storage.ts:562`），造成“降级一轮，映射归零”。
4. **覆盖率不可比**
   44,836 行只有 **34,598 个不同仓库名**：`dsh-plugins` ×857、`dsh-plugin` ×152。按“一包一仓”trim 后只剩 **963 行 / 903 仓（2.0%）**。11-30 面板上的 16,059 周下载是共享包膨胀，12-04 的 1,787（4%）才是去重值。
5. **下载链路放大 429**
   周扫描只抓 901 个映射包名（234 个 scoped），200 次 range 调用；失败再回退 `point/last-week`（`npm.ts:196`）；bulk 100 个包名触发 Cloudflare 1015；断路器 5 次/60 s（`http.ts:105-106`），12-04 出现 17 条 `circuit open`，12-05 出现 20+ 条。
6. **search 无缓存**
   `etag_cache` 表存在但从未写入（`storage.ts:452`、`db.ts:128`），每周重复拉同样的 search 页。

#### 优化项

| 优化项 | 改动点 | 预计收益 | 风险 | 验证 |
|---|---|---|---|---|
| package.json 直取 | `github.ts:49-75` details 查询加 `object(expression:"HEAD:package.json"){ ... on Blob { text } }`，解析 `name`/`repository`；只跑未映射/新 push 仓 | registry 873 → 约 12k 仓（**+24pp**）；实测 25 仓/请求 = 1 配额点、31 KB、3.1 s | 同名撞车、monorepo 子包 | 抽 200 仓比对 npm `repository`，精度 >98% |
| 倒排唯一实现 | 以 `full-corpus-enrich.mjs:64-105` 为准：exact-stem 0.85、保留已有、只补缺失、写前 one-package-one-repo | 映射阶段 520–640 s → ≤36 s（增量 <15 s）；垃圾行 -92% | fork 同名 | DB 副本回放计时；断言每包 ≤1 仓 |
| 下载增量 + TTL | search weekly 优先；prev 复用上周 `range_week`；只刷新新包/超 7 天/Top 200 scoped | 请求 -30~50%（bulk 14→7，scoped 234→200；Top 200 覆盖 79% scoped 下载量） | Top-K 外增长缺失 | 全量/增量 weekly、growth 误差 <5% |
| 限速与缓存 | 按 host 令牌桶（npm 4–5 rps）、bulk 块 25–50、端点级断路器 + 抖动；search 写 `etag_cache` TTL 24 h | `circuit open` 17→0–2，重试 -60% | 限速过严拖长 | 重放 12-04 错误样本 |
| 部分搜索不覆盖写 | `scan.ts:202` 仅在 search 完整时 delete，否则 upsert | 防 registry 873→0 | 旧映射残留 | 注入失败页测试 |
| 修启发式 | floor 0.85；禁用纯子串/通用 token 匹配；`dsh-plugin` 这类通用名不参与 stem 匹配 | 消除单包 196 仓的克隆污染 | 覆盖略降 | 共享包计数=0 |

#### 目标映射管线（伪代码）

```
authoritative = manual ∪ awesome ∪ registry(search) ∪ packageJson
reserved = { p.name for p in authoritative }

for repo in repos without authoritative mapping:
    candidates = inverted_index.lookup(repo.stem)   # exact / prefix4 / prefix6 / tokens
    scored = [c for c in candidates if heuristic(repo, c) >= 0.85]
    best = max(scored, key=(confidence, name))
    if tie: ambiguous += 1; skip
    add(best)

for package in authoritative ∪ heuristic:
    keep only one repo: (confidence desc, stars desc, repo_id)
```

#### 目标下载管线

1. `npm_packages` 增加 `fetched_at` 判断：新包、`fetched_at` 超过 7 天、或周下载 Top 200 才刷新。
2. unscoped 包走 bulk point；scoped 包优先用 search 返回的 weekly，只有进入 Top 200 或新包才调用 `downloads/range`。
3. 把 `range_week / range_prev / growth_pct` 作为“上周窗口”缓存，跨扫描复用，避免每轮重算。
4. search 结果按关键词 + 页码写入 `etag_cache`，TTL 24 h；partial 结果不删除旧映射。

---

### 2.3 快照写入与 SQLite

#### 现状

`scan.ts:282-305` 对全部仓库逐个执行：

```
writeSnapshot(...)              # 单条 UPSERT
writeSnapshotSegments(...)      # 每个标签一条 INSERT OR REPLACE
replaceSegments(...)            # transaction() 内 DELETE + 逐条 INSERT
```

即使本轮只刷新了 1,200 个仓库，也会写 44,836 行快照。

#### 副本基准（44,836 仓库、67,474 标签，复刻 `scan.ts:282-305`）

| 场景 | 用时 | 语句/事务 | 备注 |
|---|---:|---|---|
| 现状：每仓一次事务 | **267.9 s** | 269,461 条写入 + 89,672 次 BEGIN/COMMIT；224,185 次 prepare | 4,836 事务 |
| 现状 + `cache_size=256MB` | 252.2 s | 同上 | 调缓存几乎无效，事务边界是主因 |
| 整批单事务（默认 2 MB cache） | 208.1 s | 1 事务，10 次 prepare | 页缓存抖动 |
| 整批单事务 + `cache_size=256MB` | **7.39 s**（复测 7.79 s） | 同上 | 36 倍 |
| + `mmap_size=256MB` | 42.4 s | 同上 | mmap 反而变慢，勿开 |
| 只写本轮 1,200 仓 | **0.45–1.02 s** | 7,445 条，1 事务 | 收益最大 |

分量（默认 cache）：upsert 113.6 s · `snapshot_segments` 21.4 s · `replaceSegments` 85.0 s。

#### 根因与证据

1. **全量重写**：12-04 快照与 `repos` 仅 **231** 个 stars 不同；12-01 → 12-04 的 44,252 行中 **36,961 行完全相同**。
2. **每仓事务**：44,836 次提交，约 5.6 ms/次（空事务 0.015 ms，代价在脏页 WAL 提交）。
3. **未设 cache_size**：`db.ts:161-171` 使用默认 `-2000`（2 MB）。
4. **循环内 prepare**：`storage.ts:135`、`:238` 每仓重新 prepare，实测 10.74 s。
5. **快照段重复存**：12-04 的 `snapshot_segments` 有 67,471/67,472 行与 `repo_segments` 相同；该表 319k 行占 43.7 MB。
6. **冗余索引**：`idx_snapshots_repo` 与 `UNIQUE(repo_id, scan_date)` 前缀重复，EXPLAIN 零使用，占 8.44 MB。
7. **DB 体积**：删 3 个旧日期（19.2 s）+ VACUUM（3.0 s）可从 115.15 MB 降到 62.50 MB；`created_at` 每日全同占约 5 MB。
8. **读路径也没调缓存**：overview 5.80 → 1.21 s、diffRows 3.88 → 0.91 s、segmentHeatmap 14.78 → 2.09 s、coverage 106 → 5.6 ms（加 `cache_size` 后）。

#### 优化项

| 优化项 | 改动点 | 预计收益 | 风险 | 验证 |
|---|---|---|---|---|
| 单事务批写 | `scan.ts:282` 外层包一个 `transaction()` | 268 → 7.4 s | 崩溃丢当日部分行 | 计时、WAL |
| `cache_size` | `db.ts:169` 设 `-262144`，`mmap_size=0` | 208 → 7.4 s | RSS +约 256 MB | 计时、内存 |
| 只写变更仓 | 条件 upsert / 跳过未变仓 | 7.4 → 0.45–1.0 s | diff/overview 口径 | 行数、diff 对比 |
| 删冗余索引 | `db.ts:151` | -8.44 MB，写 -13% | 无 | EXPLAIN |
| 预编译复用 | `storage.ts:135/238` | -10.7 s | 无 | prepare 计数 |
| 清理旧日期 + VACUUM | 保留 3 天 + 月度 rollup | -52.65 MB | 历史丢失 | 体积 |
| 去 `created_at` | 迁移重建表 | -5 MB | 需迁移 | 体积 |

#### 存储层目标设计

1. **P0 先做无语义变更的批写**：单事务 + `cache_size`，不改查询口径。这是最低风险、最大即时收益。
2. **P1 再做事件化快照**：
   - `snapshots` 只在 `stars/npm_weekly/release_downloads/segment` 变化时写新行；未变仓不写。
   - 新增 `latest_snapshots(repo_id PK)` 物化当日全量，供 overview/topRows/coverage/panel 读取。
   - 或用 as-of 查询：`SELECT ... FROM snapshots WHERE repo_id=? AND scan_date<=? ORDER BY scan_date DESC LIMIT 1`，依赖 `(repo_id, scan_date)` 唯一索引。
   - `snapshot_segments` 只在标签变化时写事件，今日标签由 `repo_segments` 推导。
3. **SQL 模板**：

```sql
INSERT INTO snapshots (repo_id, scan_date, stars, npm_weekly, release_downloads,
                       segment, segment_confidence, created_at)
SELECT repo_id, :date, stars, npm_weekly, release_downloads, segment,
       segment_confidence, :now
FROM temp_stage
ON CONFLICT(repo_id, scan_date) DO UPDATE SET
  stars = excluded.stars,
  npm_weekly = excluded.npm_weekly,
  release_downloads = excluded.release_downloads,
  segment = excluded.segment,
  segment_confidence = excluded.segment_confidence
WHERE excluded.stars IS NOT snapshots.stars
   OR IFNULL(excluded.npm_weekly, -1) IS NOT IFNULL(snapshots.npm_weekly, -1)
   OR IFNULL(excluded.release_downloads, -1) IS NOT IFNULL(snapshots.release_downloads, -1)
   OR excluded.segment IS NOT snapshots.segment;
```

4. **PRAGMA 建议**：`cache_size=-262144`、`mmap_size=0`、`synchronous=NORMAL` 保持、`busy_timeout=5000–15000`、`wal_autocheckpoint=1000`；收尾 `PRAGMA optimize`，prune 后 `wal_checkpoint(TRUNCATE)` + `VACUUM`。

---

### 2.4 编排、调度、增量与 releases

#### 现状

- 三条写路径：`run-weekly-scan.mjs`（cron）、`src/core/scheduler.ts`（内置）、人工 `full-corpus-sweep.mjs`。
- `scan.ts:89` 的 resume 只看同一天未完成扫描；checkpoint 只到 stage 级（`corpus/details/npm/releases/snapshot`）。
- releases 在 `scan.ts:231-260`：从 `allRepos`（按 stars 排序）取前 250 个、TTL 24 h、逐仓 REST `releases?per_page=100&page=N`（最多 10 页）、并发 4、20 s 超时 ×4 次重试。
- `http.ts:105-128` 按 **host** 熔断，`api.github.com` 的 GraphQL、REST、releases 共用一个断路器；连续 5 次失败 → 60 s 冷却 → 半开单探针。
- `scan.ts:188/215/253/314` 错误只保留 20 条文本；`scans` 表没有阶段耗时、请求数、限流剩余等字段。

#### 根因与证据

1. **releases 是主要时间黑洞**
   12-04 的 19.4 分钟中约 15 分钟耗在 releases；12-05 有 12 条 `circuit open for api.github.com`。254 个缓存中只有 65 个有 npm 映射，44,582 个仓库从未抓取。
2. **host 级熔断放大故障**
   GraphQL 502 让 REST search 和 releases 一起被跳过；npm 的 429 让整个 `api.npmjs.org` 进入冷却。应按 `host + route` 拆分。
3. **三条写路径无锁**
   `plugin.ts:178-184` 的 `scanBusy` 只在进程内有效；cron 与内置调度可同时开两轮。WAL 单写者，第二个进程 `BEGIN IMMEDIATE` 等 5 s 后 `SQLITE_BUSY`；`startScan` 会多建一行，`latestOpenScan` 可能续到半成品。
4. **`scheduleOnStart` 撞车**
   `plugin.ts:221-225` 启动补扫只看 `latestSnapshotDate`，cron 正在跑时会再开一轮。
5. **checkpoint 粒度太粗**
   releases 失败/熔断后整段标记 done 或 partial，下一轮无法从“第 137 个仓库”继续。
6. **无遥测**
   没有 `stage_timings`、`requests`、`rate_limit_remaining`、`last_success_at`，无法判断 19.4 分钟花在哪里；错误是 20 条截断文本，不能 `GROUP BY`。
7. **`node_id` 未落库**
   `storage.ts:64-110` 的 `upsertRepo` 不保存 `nodeId`，schema 也没有该列；无法直接用 `nodes(ids:)` 批量刷新。

#### 增量可行性（副本实测）

| 条件 | 仓库数 | 占比 |
|---|---:|---:|
| `pushed_at >= now - 1 day` | 274 | 0.6% |
| `pushed_at >= now - 7 day` | 4,274 | 9.5% |
| `pushed_at >= now - 14 day` | 9,590 | 21.4% |
| `pushed_at >= now - 30 day` | 19,988 | 44.6% |
| `pushed_at >= now - 90 day` | 35,024 | 78.1% |
| `created >= now - 7 day` | 913 | 2.0% |
| archived | 513 | 1.1% |

SQL：

```sql
SELECT count(*) FROM repos WHERE pushed_at >= date('now', '-7 day');
```

- 每日刷 `pushed>=1d`（274 仓，25 仓/批）≈ 11 请求。
- 7 天滚动覆盖 4,274 仓 ≈ 171 请求/周。
- 每周全量发现 166 bucket × ≤10 页 ≤1,660 请求 ≈ 28 req/min，仍低于带 token 的 30 search/min。
- 日总量 <100 请求 ≈0.1 req/s，远低于 GitHub 5,000 points/hour 的上限（约 1.38/s）。

#### releases 推荐方案

**推荐 (c) + (b)：移出主扫描 + GraphQL 批量。**

1. 主扫描默认 `--skip-releases`，或新增独立命令 `eco-core releases --scope=mapped --batch=25`。
2. 候选 = `repo_npm_map` 覆盖的约 1,983 仓 ∪ `release_cache.downloads > 0` 的仓；TTL 7 天。
3. GraphQL 每批 25 仓：

```graphql
nodes(ids: $ids) {
  ... on Repository {
    id
    releases(last: 20) {
      nodes {
        releaseAssets(first: 10) {
          totalCount
          nodes { downloadCount }
        }
      }
    }
  }
}
```

4. **口径注意**：GraphQL `last:20` 是“最近 20 个 release”，不是当前 REST 的“全部 release 累计”。若要保持历史可比，保留 REST 全量口径用于 Top 200，GraphQL `last:20` 作为新指标 `release_downloads_recent`，不要直接替换旧列。
5. 请求量：约 1,983 仓 ≈ 80 批/天；失败面从 2,500 个 REST 请求降到 80 个 GraphQL 批次。
6. 兜底：REST 仍保留，只对 GraphQL 失败的批次重试；超时 8 s、重试 1 次。

#### 优化项

| 优化项 | 改动点 | 收益 | 风险 | 验证 |
|---|---|---|---|---|
| P0 单实例锁/队列 | `db.ts`、`storage.ts:339`、`plugin.ts:178` 加 `scan_lock` + 心跳 30 s、30 min 过期 | 消除并发写/重复 scan 行 | 崩溃残留锁 | 双进程并发，第二个应排队/退出 |
| P0 阶段遥测 + 错误聚合 | 新增 `scan_stages`；`scan_errors` 加 host/status/kind 并 UPSERT 计数；`http.ts:190` 回传 `x-ratelimit-remaining` | 从 20 条文本变 `GROUP BY` | 迁移 v3 | `eco-core sql "select stage,host,status,count(*)..."` |
| P0 releases 分离 | `scan.ts:231-260` 移出；独立命令 + GraphQL 批量 | 覆盖 254→约 2,000，主扫描 -8~15 min | 指标口径变化 | 对比 `release_cache` 行数/轮 |
| P0 断点细化 | `scan.ts:91-99` 存 per-stage cursor；`full-corpus-sweep.mjs:230` 入 DB | 熔断不整段重跑 | checkpoint 兼容 | kill 后 `--resume` 请求数下降 |
| P0 `node_id` 落库 | schema 加列、`storage.ts:64` 写入并回填 | 批量刷新可用 | 回填需一次搜索 | `select count(node_id) from repos` |
| P1 编排拆分/as-of 快照 | `cli.ts:105` 加 mode；`queries.ts:68` 改按 repo 最新行 | 日写 4k 行而非 44.8k | 查询改动面大 | 日增快照行数、Top 结果一致 |
| P1 npm 轮转 + 断路器分桶 | `npm.ts:266` 游标配额；`http.ts:65` 按 endpoint 分 key | 消除固定 stale/串扰 | 限流仍存在 | 429 率、覆盖数 |
| P2 scheduleOnStart/etag | `plugin.ts:221` 先查锁与 open scan；启用 `etag_cache` | 启动不撞车、search 复用 | 低 | 重启日志无“跳过/重复” |

#### 目标编排

```
每日 02:00 UTC   eco-core scan --mode=incremental --since=1d
                 └─ nodes(ids:) 274 仓 + 新增映射 + 下载增量 + 变更快照
每周日 03:00 UTC eco-core discover --since=<corpus_watermark>
                 └─ created:>=watermark + pushed:>=7d，更新 corpus_watermark
每日 04:00 UTC   eco-core releases --scope=mapped --batch=25
                 └─ GraphQL 25 仓/批，TTL 7 天
每月 1 日 05:00  eco-core scan --mode=full --reconcile
                 └─ 全量 stars/topics 对账 + release 全刷 + 校准回填
任意时刻         eco-core job run ──> scan_lock（pid + heartbeat，30 min 过期）
```

---

### 2.5 评分、校准与导出

#### 现状

- 评分：`0.4 × velocity + 0.3 × adoption + 0.2 × quality + 0.1 × maintenance`（`src/core/scoring.ts:9`）。
- velocity：`(weekly − prev) / (prev + 20)` 后 `50 + 50·tanh(g)`；`prev < 5` 或缺失标记 `insufficient`，分数减半并从榜单剔除。
- cohort：赛道 × 仓库年龄（`new/young/established`），MAD 3σ 外 ×0.5（`scoring.ts:119-134`）。
- 校准：`calibrate.ts` 对 T0/T1 两期都有周下载的仓库计算实际平滑增长，与 T0 的 velocity/综合分做 Spearman，再与“T0 周下载最大者”基线比 Top-K。
- 导出：`buildExport` 每次重新 `scoredSet`，`topRows` 内部又算一次；`segmentHeatmap` 连接 319k 行 `snapshot_segments`。

#### 复算证据（12-01 → 12-04）

- 1,148 个可比较对（报告 1,102，差异来自 maintenance 的 `now`）；velocity Spearman **-0.685**、综合分 **-0.566**、基线 **-0.529**，Top-10 命中 **0/0/0**。
- `prev` 分位：63 / 1,156 / 1,798 / 5,046 / 293,468，没有大量小基数；不是“小基数抖动”那么简单。
- 实际变化：730 跌 / 153 平 / 265 涨，Δ 中位 **-354**；`to/from` 中位比 0.694。
- **伪重复**：1,148 对只有 **707 个不同 `from` 值**（1156×146、8974×100、103410×16）；26 个包被多仓共用，最多 196 仓（1,168/2,043 映射行）；18 个仓多包求和。按包去重后 747 组，ρv **-0.812**。
- **映射漂移**：1,128/1,148 的 `to` 等于当前包 weekly，只有 9 个 `from` 等于当前包 `range_prev`，171 个明显漂移。预测 v=100 的样本实际变化：+35%、-84%、-76%、-86%、-90%、-86%、-71%、-96% 等。
- **outlier 退化**：cohort 27 组，可评分组中位 24、最小 1；**1,125/1,183 = 95%** 被判 outlier，Top-10 全中；quality=40 有 914 个（缺数据恒 40）。
- 12-05 扫描期间最新日期只有 2,106 行、399 周下载（0.9%），`latest` 仍被读取；现在虽已完成，但 `status=partial` 仍未设门禁。

#### 根因

1. **快照没有包身份**：`snapshots.npm_weekly` 是“仓库所有映射包周下载之和”，映射每轮重建；跨期比较的是不同包。
2. **heuristic 多对一**：`mapping.ts` 允许多仓同包；`full-corpus-trim` 不在周扫描链路。
3. **降级破坏映射**：`storage.ts:559-565` 在 npm search 部分失败时删除 registry 映射；12-04 只抓 697 包 → 1,787 weekly。
4. **1 天预测 3 天 + 滚动周重叠**：`scoring.ts:50-53`、`calibrate.ts:114-147`；12-01 的 score 用 11-30→12-01 的增长，预测 12-01→12-04，窗口长度不一致。
5. **outlier 规则在 MAD=0 时误伤**：`sigma > 0` 判断不足，score 相同或极集中时仍会把绝大多数标为异常；rank 是组内排名，榜单却是全局排序。
6. **量纲/质量**：adoption 混入 release 累计下载（`scoring.ts:60-64`）；quality 缺数据恒 40（`:66-71`）；`queries.ts:373-385` 只统计 `withWeekly`。
7. **latest 无完整性过滤**：`storage.ts:159-168`、`queries.ts:69`、`exporters.ts:38-45` 直接取最大日期。

#### 性能

副本实测（Node 25）：

| 操作 | 用时 |
|---|---:|
| `scoredSet`（12-04） | 6.6 s |
| `topRows`（12-04） | 6.6 s |
| `diffRows` | 2.6 s |
| `overview` | 2.5 s |
| `snapshotExportRows` | 0.75 s |
| `segmentHeatmap`（join 319k 行） | 65 s |
| `allSegments` | 24 s |
| `buildExportLike`（12-05） | 48.8 s |

EXPLAIN 均命中 `idx_snapshots_date`/主键；瓶颈是 319k `snapshot_segments` 随机回表和 `buildExport` 重复 `scoredSet`（`exporters.ts:38` 与 `queries.ts:136`）。README 的 10k 快照/110ms 基准不适用于当前规模。

#### 优化项

| 优化项 | 改动点 | 预计收益 | 风险 | 验证 |
|---|---|---|---|---|
| 包级快照 | 新增 `snapshot_npm(pkg, range_start, range_end, mapping_ver)`，主包聚合 | 消除映射漂移，可信度↑↑ | 迁移/回填 | 同包配对率 >95% |
| 映射唯一门禁 | 一包一仓；共享包剔除/降权；仅 registry/manual/awesome + 唯一 0.85 heuristic | n_eff 707，Top-10 去克隆 | 覆盖下降 | 共享映射行=0 |
| 完整快照门禁 | `latest` 要求 checkpoint 含 `snapshot` 且 `repo_count >= 上期 90%` | 面板不再读半成品 | 漏最新 | coverage 稳定 |
| 日历周增长 | 完整非重叠 7 天、同包，`g = ln(Wt / Wt-1)` 或 `Δ/天数` | 消重叠噪声 | 需两周数据 | 稳定子集 ρ/CI |
| 校准改造 | 按包去重 + walk-forward 多窗口 + bootstrap CI + n_eff；<30 包/<2 窗口报不可做 | 防假负相关 | 实现量 | 回测 IC/CI |
| 导出性能 | `scoredSet` 只算一次；覆盖索引；SQL 聚合段；预计算日聚合；cache/mmap | 65 s → <2 s | 迁移 | 12-04 build <5 s |
| 榜单分层 | 增长榜只做 velocity；adoption/release 另榜；quality/maintenance 做门禁 | Top 不再全是“大包” | 口径变化 | 人工抽查 20 条 |

#### 目标评分/校准

1. 目标改为“**未来完整日历周、同一 npm 包**”的 log 增长；只对两周完整、包稳定的样本打标。
2. 分开“增长榜”和“规模榜”：velocity 只做增长；adoption/release 另榜；quality/maintenance 做门禁而非权重。
3. 校准按包去重、多期 walk-forward，输出 Spearman/IC、Top-K、bootstrap 95% CI、n_eff、分 cohort；基线同窗口同包。
4. fail-closed：`n_eff < 30` 或 `<2` 个窗口或覆盖 `<20%` → `not_identifiable`，不输出负 ρ。
5. `data_quality` 标签：`snapshot_complete/mapping_source/mapping_collision/package_stable/window_days/repo_flags`；榜单只对可靠子集排名；archived（513）、fork/空仓、共享包、release-only 排除。
6. 异常值 winsorize：例如 `dsh-mobile-plugin` 10.58M vs prev 258k（40×）标 anomaly，先缩放/剔除再算 adoption。

---

## 3. 横向收敛：六条主线

| # | 主线 | 现状 | 目标 | 对应章节 |
|---|---|---|---|---|
| 1 | 全量重写 → 增量/事件 | 每轮 44.8k 行快照、97% 不变 | 只写变化 + latest 物化 | 2.3 / 2.4 |
| 2 | 映射污染 → 零猜测 + 唯一性 | 2,043 行、1,170 行 heuristic 只对应 28 包 | package.json + registry 为主，一包一仓 | 2.2 |
| 3 | 阶段耦合 → 拆分/隔离 | releases 拖垮主扫描；host 级熔断串扰 | releases 独立任务；断路器按 route | 2.4 |
| 4 | 无锁/无遥测 → job runner | 三写路径、20 条错误文本 | scan_lock + scan_stages + 聚合 | 2.4 |
| 5 | 口径失真 → 包级 + 非重叠窗口 | 滚动周下载按仓求和，ρ=-0.686 | 包级快照 + 日历周 + walk-forward | 2.5 |
| 6 | 数据体积 → 索引/保留/导出 | 115 MB、65 s 热力图、48.8 s 导出 | <70 MB、导出 <5 s | 2.3 / 2.5 |

---

## 4. 目标架构

### 4.1 命令面

```sh
# 每日增量
eco-core scan --mode=incremental --since=1d

# 每周增量发现
eco-core discover --since=<corpus_watermark>

# 每日 release（独立）
eco-core releases --scope=mapped --batch=25

# 每月全量对账
eco-core scan --mode=full --reconcile

# 统一任务入口（加锁、排队、写 scan_stages）
eco-core job run daily|weekly|monthly|releases

# 健康检查（非零退出用于告警）
eco-core health --check
```

### 4.2 数据流

```
GitHub search (created/pushed 增量)
        │
        ├─ repos (node_id, stars, pushed_at, topics, pkg_name, pkg_repo)
        │
        ├─ repo_npm_map (manual/awesome/registry/packageJson/heuristic)
        │        │
        │        └─ npm_packages (weekly, range_week, range_prev, fetched_at)
        │
        ├─ release_cache (mapped 仓, TTL 7d)
        │
        ├─ snapshots (只写变化) ──> latest_snapshots (物化)
        │        │
        │        └─ snapshot_npm (包级窗口)
        │
        └─ scan_stages / scan_errors / scan_lock (可观测性)
```

### 4.3 新增表/字段（schema v3 建议）

```sql
ALTER TABLE repos ADD COLUMN node_id TEXT;
ALTER TABLE repos ADD COLUMN pkg_name TEXT;
ALTER TABLE repos ADD COLUMN pkg_repo TEXT;
ALTER TABLE repos ADD COLUMN last_seen_at TEXT;

CREATE TABLE IF NOT EXISTS scan_stages (
  scan_id INTEGER NOT NULL,
  stage TEXT NOT NULL,
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  items INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  rate_limit_remaining INTEGER,
  PRIMARY KEY (scan_id, stage)
);

CREATE TABLE IF NOT EXISTS scan_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL,
  pid INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshot_npm (
  repo_id TEXT NOT NULL,
  npm_name TEXT NOT NULL,
  range_start TEXT NOT NULL,
  range_end TEXT NOT NULL,
  weekly INTEGER,
  prev INTEGER,
  mapping_source TEXT NOT NULL,
  mapping_version TEXT NOT NULL,
  PRIMARY KEY (repo_id, npm_name, range_start, range_end)
);
```

迁移要求：`node_id` 回填需要一次全量 GraphQL 搜索或 REST；`pkg_name/pkg_repo` 可以在下一次 package.json 抓取时回填。

### 4.4 关键算法

**增量刷新**：

```
watermark = meta.last_incremental_at
ids = SELECT id FROM repos WHERE pushed_at >= watermark OR created_at >= watermark
for batch in chunks(ids, 100):
    nodes(ids) -> stars/topics/pushedAt/isArchived + package.json
    update repos
    if archived: mark and skip future refresh
for repo in changed_repos:
    refresh npm stats if stale
    write snapshot only if values changed
meta.last_incremental_at = now
```

**映射**：见 2.2 伪代码；权威来源优先，heuristic 只补缺，一包一仓。

**快照**：见 2.3 SQL；批内单事务，5k 一批（崩溃最多丢 5k 行）。

**校准**：

```
for each package with two complete calendar weeks:
    g = ln(weekly_t1 / weekly_t0)
join prediction at t0
spearman(pred, g), topk overlap, bootstrap CI
if n_eff < 30 or windows < 2: return not_identifiable
```

---

## 5. 实施计划

> 顺序原则：**先做无口径变更的止血（P0-1），再做映射止血（P0-2），然后拆 releases（P0-4）；P0-3 与 P0-5 可并行。P1 必须在 P0 的回归通过后开始。**

### P0-1 存储批写 + 缓存 + 冗余索引

**目标**：snapshot 阶段从 268 s 降到 <10 s，不改查询口径。

**改动文件**：

- `src/core/db.ts`
  - `openDb` 增加 `PRAGMA cache_size = -262144`、`PRAGMA mmap_size = 0`、`busy_timeout`。
  - 迁移 v3：`DROP INDEX IF EXISTS idx_snapshots_repo`；评估删除 `idx_repo_segments_segment`、`idx_npm_weekly`（先 EXPLAIN 确认无使用）。
- `src/core/storage.ts`
  - 把 `writeSnapshot`/`writeSnapshotSegments`/`replaceSegments` 的 prepare 结果缓存到模块级 `WeakMap<EcoDb, PreparedStatement>`，避免每仓 prepare。
- `src/core/scan.ts`
  - snapshot 循环外层包 `transaction(db, () => { ... })`；建议每 5,000 仓一个事务，兼顾崩溃恢复。
  - `getReleaseCache` 在循环外一次性查出 `Map<repoId, cache>`，不要每仓 SELECT。

**验收**：

- 在 DB 副本上复刻 `scan.ts:282-305`，44,836 仓 <10 s。
- `npm run check` 全绿。
- 对比修改前后同一日期的 `snapshots` 行数与值一致（除时间戳）。

**回滚**：保留旧函数路径，按环境变量/开关切换；迁移只删索引，可重建。

### P0-2 映射唯一化 + 倒排索引

**目标**：npm 阶段从数分钟降到 <60 s；垃圾映射 -90%；每包最多一个仓库。

**改动文件**：

- `src/core/mapping.ts`
  - 新增 `buildMappingsIndexed`（复用 `full-corpus-enrich.mjs:64-105` 的倒排：exact stem、prefix4、prefix6、tokens）。
  - `heuristicFloor` 默认 0.85；禁用纯子串/通用 token 规则；`dsh-plugin` 这类通用名不参与 stem 匹配。
  - 增加 one-package-one-repo 收尾：按 `(confidence, stars)` 保留唯一仓库；manual/registry 冲突时人工优先。
- `src/core/scan.ts`
  - `buildMappings` 改为 `buildMappingsIndexed`；只对“未映射仓库 + 新包”打分。
  - `replaceMappings` 只在 `search.complete` 时删除旧映射；部分失败时 upsert。
- `scripts/full-corpus-trim.mjs`
  - 把 trim 逻辑抽成库函数，周扫描直接调用；脚本保留为运维入口。

**验收**：

- `SELECT npm_name, count(*) FROM repo_npm_map GROUP BY 1 HAVING count(*) > 1` 为空（manual 多仓需显式例外表）。
- heuristic 行数从 1,170 降到合理范围；映射阶段 <60 s。
- 抽样 100 条映射，人工/自动比对 registry repository URL，精度 >98%。

**回滚**：保留旧 `buildMappings` 导出，开关切换。

### P0-3 package.json 直取

**目标**：映射仓库从 1,983 提到 ≥8,000。

**改动文件**：

- `src/core/types.ts`：`RepoFacts` 增加 `pkgName`、`pkgRepository`。
- `src/core/collectors/github.ts`
  - `DETAILS_QUERY` 增加 `packageJson: object(expression: "HEAD:package.json") { ... on Blob { text } }`。
  - `applyDetails` 解析 JSON，提取 `name` 与 `repository`；解析失败不报错，置 null。
  - 只对 `!hasAuthoritativeMapping && (pushedAt changed || detailsFetchedAt 过期)` 的仓库抓取。
- `src/core/db.ts` / `storage.ts`：`repos` 加 `pkg_name`、`pkg_repo` 列并 upsert。
- `src/core/mapping.ts`：`packageJsonMappings(repos)` 产出 source=`registry`、confidence=1。
- `src/core/scan.ts`：映射来源合并 manual → awesome → packageJson → registry(search) → heuristic。

**验收**：

- 映射仓库数 ≥8,000；抽样 200 仓的 `pkg_name` 与 npm registry 一致率 >98%。
- GraphQL 单批 25 仓成本 ≈1 point、~31 KB；记录 `rateLimit.cost`。
- monorepo 不把子包错误归到根仓：只有 `repository.url` 指回本仓才接受。

**风险**：同名包、fork、monorepo；用 repository URL 校验兜底，无法确认的降为 heuristic/不映射。

### P0-4 releases 独立

**目标**：主扫描不再被 releases 拖垮；release 覆盖 254 → 约 2,000。

**改动文件**：

- `src/cli.ts`：新增 `releases --scope=mapped --batch=25`；`scan` 增加 `--with-releases`（默认关闭）。
- `src/core/scan.ts`：releases 阶段默认跳过；保留 `--with-releases` 兼容旧行为。
- `src/core/collectors/releases.ts`：新增 GraphQL 批量函数；REST 保留为兜底。
- `src/core/scheduler.ts` / `plugin.ts`：调度器在主扫描后调用独立的 releases 任务，或交给 cron。
- `src/core/http.ts`：断路器 key 改为 `host + route`；releases 超时 8 s、重试 1 次；分页 2 页上限（全量口径任务可单独放宽）。

**验收**：

- 主扫描耗时下降 ≥8 min；releases 覆盖 ≥1,900。
- 注入 502/超时，主扫描仍能完成 corpus/npm/snapshot。
- `release_cache` 行数、每仓下载值抽样与 REST 全量对比，差异 <1%（若用 GraphQL `last:20`，单独字段标注 recent）。

### P0-5 单实例锁 + 遥测 + 失败门禁

**目标**：消除并发写；从“20 条错误文本”变成可聚合诊断；失败扫描不产出误导榜单。

**改动文件**：

- `src/core/db.ts`：新增 `scan_lock`、`scan_stages` 迁移。
- `src/core/storage.ts`：`acquireLock/renewLock/releaseLock`；`startScan` 前检查；`recordStage`。
- `src/core/scan.ts`：每个 stage 记录 start/end、requests、items、errors；`finishScan` 写汇总。
- `src/core/http.ts`：暴露请求计数与 `x-ratelimit-remaining` 回调。
- `src/core/health.ts`（或 `storage.health`）：`--check` 规则：最近成功 >26 h、`corpus-complete=0`、锁心跳超时 → 非零退出。
- `src/core/queries.ts` / `exporters.ts`：`latest` 只接受 `scans.status='ok'` 或 checkpoint 含 `snapshot` 且 `repo_count >= 上期 90%`。

**验收**：

- 两个进程同时启动，第二个排队或退出，不出现 `SQLITE_BUSY`。
- `eco-core sql "select stage, sum(duration_ms), sum(requests), sum(errors) from scan_stages group by 1"` 可读。
- 12-05 这种 `npm 0 包 + partial` 的扫描不会更新面板/榜单（或明确标注 partial）。

### P1-1 增量刷新与 node_id

**目标**：日增量 <5 min；周发现 <15 min。

**改动**：

- schema v3 加 `repos.node_id`；`upsertRepo` 写入；一次性回填（GraphQL 搜索或 REST）。
- `github.ts` 新增 `refreshReposByIds(http, ids, { batchSize: 100 })`，用 `nodes(ids:)` 取 stars/topics/pushedAt/isArchived。
- `scan.ts` 新增 `mode=incremental`：`pushed_at >= since` + `created_at >= since`；只写变化仓。
- `cli.ts` 增加 `--mode`、`--since`；`job run daily` 封装。

**验收**：

- 每日刷新 274 仓 ≈11 请求；7 天回填 4,274 仓 ≈171 请求。
- 日扫描 <5 min；抽样 200 仓 stars 与 GitHub 一致。

### P1-2 as-of 查询 / latest 物化

**目标**：只写变化仓后，overview/top/panel 仍然完整。

**改动**：

- 方案 A（推荐）：新增 `latest_snapshots(repo_id PK)`，每轮批量 upsert；读路径改为读 latest 表。
- 方案 B：查询改 as-of：

```sql
SELECT s.* FROM snapshots s
JOIN (SELECT repo_id, MAX(scan_date) d FROM snapshots WHERE scan_date <= :date GROUP BY repo_id) x
  ON x.repo_id = s.repo_id AND x.d = s.scan_date;
```

- `queries.ts:68-92`、`exporters.ts`、`panel.ts` 统一走新入口；增加回归测试对比旧口径。

**验收**：

- 同一数据下，新查询的 overview/top 与旧全量快照结果一致。
- 日快照写入从 44,836 行降到约 4k 行。

### P1-3 包级快照与校准 v2

**目标**：跨期比较同一包；校准输出可信区间，数据不足时 fail-closed。

**改动**：

- `snapshot_npm` 表（见 4.3）；`scan.ts` 写入每个映射包的窗口值。
- `scoring.ts`：velocity 只用包级数据；adoption 与 release 分榜；quality/maintenance 做门禁。
- `calibrate.ts`：按包去重、多窗口 walk-forward、bootstrap CI、`n_eff`；<30 包/<2 窗口返回 `not_identifiable`。
- `queries.ts`：榜单只对 `data_quality` 可靠子集排名；winsorize 极端值。

**验收**：

- 12-01→12-04 用包级数据复算，输出 n_eff、CI、Top-K；若仍不可识别，明确报“不可做”。
- 共享包映射行=0；archived/fork/空仓不进入榜单。

### P2 整理

1. 删除 `idx_snapshots_repo`、`idx_repo_segments_segment`、`idx_npm_weekly`（先 EXPLAIN）。
2. 旧日期裁剪 + 月度 rollup + VACUUM；目标 DB <70 MB。
3. `buildExport` 只算一次 `scoredSet`；`segmentHeatmap` 改 SQL 聚合/覆盖索引；目标导出 <5 s。
4. `meta` 里的 unmatched/ambiguous JSON 拆表，避免 1.3 MB 单行。
5. 语料清理：archived、空描述、fork、超过 1 年未 push 的仓库分层；保留历史快照。
6. `etag_cache` 启用或删除；search 结果 TTL 24 h。
7. 文档：把 `data/DATA-DICTIONARY.md` 的字段口径同步到新表。

---

## 6. 验收基准与复现

### 6.1 SLO

| 指标 | 现状 | 目标 |
|---|---:|---:|
| 日增量扫描 | 无 | <5 min，<100 请求 |
| 周增量发现 | 12.5 min（fetch） | <15 min |
| 月全量对账 | 19–39 min | <10 min |
| 主扫描 release 覆盖 | 254 | ≥1,900 |
| 映射仓库 | 1,983 | ≥8,000 |
| 映射冲突（同包多仓） | 1,168 行 / 26 包 | 0（manual 例外除外） |
| 快照阶段耗时 | 268 s | <10 s |
| DB 体积 | 115 MB | <70 MB |
| 面板/导出 | 65 s / 48.8 s | <5 s |
| 校准 | ρ=-0.686，无 CI | 输出 n_eff/CI；不足则 `not_identifiable` |

### 6.2 复现命令

```powershell
# 1. 复制数据库（不要直接读正在写入的 eco.db）
$src = "$env:USERPROFILE\.dsh\eco-scan"
$dst = "$env:TEMP\eco-db-copy"
New-Item -ItemType Directory -Force $dst | Out-Null
Copy-Item "$src\eco.db" "$dst\eco.db" -Force
Copy-Item "$src\eco.db-wal" "$dst\eco.db-wal" -Force -ErrorAction SilentlyContinue

# 2. 查询增量规模
& 'C:\Program Files\nodejs\node.exe' --experimental-sqlite -e @'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.TEMP + "/eco-db-copy/eco.db", { readOnly: true });
for (const days of [1,7,14,30,90]) {
  console.log(days, db.prepare("select count(*) n from repos where pushed_at >= date('now', ?)").get(`-${days} day`).n);
}
'@

# 3. 回归
npm run check
node --test "test/core/**/*.test.ts"

# 4. 只读诊断
npx eco-core health
npx eco-core mapping --unmatched
```

### 6.3 回归对比方法

1. 在 DB 副本上跑修改前的 snapshot 循环，记录时间、行数、checksum。
2. 用同一副本跑修改后的路径，比较：
   - `snapshots` 行数、`stars/npm_weekly/release_downloads/segment` 分布；
   - `overview/topRows` 的 Top 20 差异；
   - `segmentHeatmap`、`buildExport` 输出内容（忽略时间戳）。
3. 用 12-04/12-05 两轮报告做端到端对比：status、覆盖数、错误聚合、耗时。

---

## 7. 风险与回滚

| 风险 | 影响 | 缓解 |
|---|---|---|
| 单事务过大导致崩溃丢当日数据 | 快照缺失 | 每 5,000 仓一个事务；写 `scan_stages` 记录进度；`--resume` 从最后批次继续 |
| 只写变化仓导致读路径缺行 | 榜单/面板少仓 | 同步上线 `latest_snapshots` 或 as-of 查询；回归测试对比旧口径 |
| package.json 解析错误 | 映射错误 | 只接受 repository URL 指回本仓；解析失败置 null；抽样验收 |
| GraphQL `nodes(ids:)` 成本/限流 | 批量刷新失败 | 记录 `rateLimit.cost`；100/批、失败退避；保留 REST 兜底 |
| releases 口径变化 | 历史不可比 | GraphQL 用新列 `release_downloads_recent`，旧列保留 REST 全量 |
| 映射唯一化降低覆盖 | 周下载仓库变少 | 先提高 package.json 召回，再收紧 heuristic；分阶段发布 |
| 删旧日期/索引 | 历史查询失败 | 先备份/导出；迁移可重建索引；保留月度 rollup |
| 锁残留 | 后续任务无法启动 | 心跳 30 s、30 min 过期；`eco-core job unlock --force` |

**回滚原则**：每个 P0 用独立 commit/PR；保留旧函数与开关；schema 迁移只做加法，删索引用 `IF EXISTS` 且可重建。

---

## 8. 新窗口开工提示

### 8.1 环境

- 实施工作副本建议：`C:\Users\lenovo\dsh-plugin-eco-scan`（当前在 `fix/reserve-authoritative-npm-mappings`，先同步）。
- 本文档分支：`docs/scan-pipeline-optimization`（提交后推送）。
- 数据目录：`C:\Users\lenovo\.dsh\eco-scan`；**基准测试只用副本**，不要直接读正在写入的 `eco.db`。
- Node：`C:\Program Files\nodejs\node.exe`（v25.7.0，`--experimental-sqlite`）。

### 8.2 第一批动作

```powershell
cd C:\Users\lenovo\dsh-plugin-eco-scan
git fetch origin
git checkout docs/scan-pipeline-optimization
git pull
git checkout -b feat/scan-pipeline-p0

# 先做 P0-1（存储批写 + cache + 索引），再做 P0-2（映射）
npm run check
```

### 8.3 完成定义

- `npm run check` 全绿。
- 在 DB 副本上：snapshot 阶段 <10 s；映射阶段 <60 s；主扫描不跑 releases。
- 同数据回归：Top 20 差异可解释；`scans`/`scan_stages` 有阶段耗时；`health --check` 可用。
- 提交信息按 Conventional Commits，一个 PR 只做一组 P0。

### 8.4 给新窗口的阅读顺序

1. 本文档第 0、2、5 节。
2. `README.md`「采集与可靠性」「映射」「评分口径」。
3. `data/DATA-DICTIONARY.md`、`data/AGENT_BRIEF.md`（字段口径唯一来源）。
4. `src/core/scan.ts` → `storage.ts` → `mapping.ts` → `collectors/*` → `db.ts`。
5. 测试：`test/core/scan.test.ts`、`test/core/mapping.test.ts`、`test/core/exporters.test.ts`、`test/core/db.test.ts`。

---

## 附录 A：证据来源

| 证据 | 来源 |
|---|---|
| 12-04 扫描耗时/覆盖/错误 | `C:\Users\lenovo\.dsh\eco-scan\weekly-scan-2026-12-04.summary.json` |
| 12-05 扫描耗时/覆盖/错误 | `C:\Users\lenovo\.dsh\eco-scan\weekly-scan-2026-12-05.json` |
| DB 行数/体积/日期 | `%TEMP%\eco-db-copy\eco.db` 只读查询（2026-12-05） |
| 全量 sweep 166 buckets / 40,769 unique | `C:\Users\lenovo\.dsh\eco-scan\fetch-2026-11-21.log` |
| 12-01 plan/fetch 时间 | `fetch-2026-12-01` 产物与 `full-progress-2026-12-01.jsonl` |
| 快照基准 267.9 s → 7.39 s | 子代理在 DB 副本复刻 `scan.ts:282-305` |
| 映射基准 516–642 s | 子代理在 DB 副本复刻 `buildMappings`（有并发 I/O 干扰） |
| package.json 抽样 439 仓 | 子代理只读 GitHub 抽样 |
| 校准复算 1,148 对 / 707 unique | 子代理用只读副本复算 |
| 导出耗时 | 子代理在副本上跑 `buildExportLike`/`segmentHeatmap` |

**注意**：副本基准期间有一个真实扫描在并发运行，所有绝对耗时可能偏高 10–40%；相对倍数（批量 vs 每仓事务、全量 vs 增量）是可信的。实施后请用 `scan_stages` 的真实数据替换估算。

## 附录 B：代码位置索引

| 主题 | 文件:行 |
|---|---|
| 扫描编排/阶段 | `src/core/scan.ts:80-336` |
| 快照循环 | `src/core/scan.ts:262-310` |
| 扫描 resume | `src/core/scan.ts:89-99` |
| 映射 API | `src/core/mapping.ts:155-202` |
| heuristic 规则 | `src/core/mapping.ts:61-77` |
| npm search | `src/core/collectors/npm.ts:27-64` |
| 下载统计 | `src/core/collectors/npm.ts:210-290` |
| GitHub 查询 | `src/core/collectors/github.ts:15-75` |
| details 批量 | `src/core/collectors/github.ts:244-278` |
| releases | `src/core/collectors/releases.ts:23-62` |
| HTTP/熔断 | `src/core/http.ts:73-232` |
| DB/schema/PRAGMA | `src/core/db.ts:20-175` |
| 快照写入 | `src/core/storage.ts:135-243` |
| 映射替换 | `src/core/storage.ts:559-565` |
| 扫描记录 | `src/core/storage.ts:339-425` |
| 评分 | `src/core/scoring.ts:50-137` |
| 校准 | `src/core/calibrate.ts:99-147` |
| 查询 | `src/core/queries.ts:68-144` |
| 导出 | `src/core/exporters.ts:38-45` |
| 全量 sweep | `scripts/full-corpus-sweep.mjs:35-333` |
| 全量 enrich | `scripts/full-corpus-enrich.mjs:64-168` |
| 全量 trim | `scripts/full-corpus-trim.mjs:16-60` |
| 周扫描运行器 | `C:\Users\lenovo\.dsh\eco-scan\run-weekly-scan.mjs` |
