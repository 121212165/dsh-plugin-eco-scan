# ECO DATA 字段字典（唯一口径来源）

> 本文件是 `data/eco-data.json` 的**权威字段定义**。Agent 与报告禁止手写字段映射，只能引用本文件或机器可读的 `meta.columns`。生成器入口：`data/digest.mjs`（会在 digest 顶部打印列名表）。
>
> **维护约定**：第 1–4 节为第一批 #6（列定义）/ 第二批（富化字段）合入的列口径；第 5–7 节为第三批 #11（velocity）/ #14（heat / 下载语义）追加的语义段落。合并时已保留双方段落，不互相覆盖。

快照日期：`meta.date = 2026-11-16` ｜ 仓库数：38,549 ｜ 标签数：50

## 数据来源与快照

| 项 | 值 |
|---|---|
| 上游 | `eco-report-2026-11-06` / `index.html:165` `window.__DATA__` |
| 本库产物 | `data/eco-data.json`（`{meta, rows}`） |
| 快照日期 | `meta.date = 2026-11-16` |
| 规模 | 38,549 仓 / 50 标签 / 周下载合计 7,837,245 |

---

## 1. `rows[]` 逐列定义（18 列：14 核心列 + 4 富化列，位置数组）

| index | field | 含义 | 空值语义 / 注意事项 |
|---|---|---|---|
| 0 | `id` | `owner/repo` 全名 | 不会为 null |
| 1 | `score` | 综合分 = 四项百分位加权 + (1−coverage)×50 中性先验 | 不会为 null；`coverage=0` 时为 0 |
| 2 | `stars` | GitHub star 数 | 0 表示无 star，非 null |
| 3 | `weekly` | npm 最近一周下载量 | `null` = 未关联 npm 包或未取到下载数据（低信号来源之一） |
| 4 | `growthRawPct` | 原始环比增长百分比（未除 coverage） | `null` = 无可比快照 / 无增长信号 |
| 5 | `ageDays` | 仓库创建至今天数 | `null` = 未取到 `created_at` |
| 6 | `segIdx` | 主赛道数字下标（指向 `meta.segments` 数组） | 通常为整数 |
| 7 | `activity` | 活跃分（0–100） | 低分表示近期 push 弱；非 null |
| 8 | `archived` | 是否归档 0/1 | 非 null |
| 9 | `tags` | 能力标签**数字下标**数组（指向 `meta.tags`） | `[]` = 无能力标签；数字**不是** slug，见第 2 节 |
| 10 | `isEnriched` | 是否富化 0/1（README/npm 关键词补全能力标签，全库 174 仓） | 非 null。**不是 isMain**；旧简报此列写错过 |
| 11 | `coverage` | 信号覆盖率 = star 0.4 + 下载 0.3 + 增长 0.2 + 活跃 0.1 中已有项权重和 | 0 = 完全无信号；`coverage=1` 有 3,838 仓。**不是 isEnriched** |
| 12 | `lowSignal` | 低信号标志 0/1（`coverage < 0.5`） | 非 null；旧简报误记为 `x`/`y` 占位列 |
| 13 | `starVel` | star 增长速率（相邻快照 star 差） | **本快照全部 38,549 行均为 null**（无连续可比对快照）。是死列，但保留以维持位置兼容性；不要误当作有效指标 |
| 14 | `description` | 富化摘要文本（由能力标签名 + 主赛道 + score/coverage 生成），仅富化仓生成 | `null` = 非富化仓（`isEnriched=0`）或该快照无可生成摘要。摘要由真实标签数据派生，不是仓库名猜测 |
| 15 | `license` | 开源许可证 | `null` = **权威快照未提供**，需外部 GitHub API 补全；表示「未知」，不能解读为「无许可证」 |
| 16 | `latest_version` | 最新发布版本号 | `null` = **权威快照未提供**，需外部 GitHub/npm API 补全；表示「未知」，不能解读为「无发布」 |
| 17 | `owner` | 仓库归属者（`id` 中 `/` 之前的部分） | 通常非空；`id` 格式异常时为空串 |

历史坑：早期简报把 `row[10]` 写成 `isMain`、`row[11]` 写成 `isEnriched`、`row[12]`/`row[13]` 写成占位符。以本表为准。

富化字段（14–17）为第一批 #17 补齐：174 个 `isEnriched=1` 的仓库现在有可见摘要 + 标签，进入 `digest.md` 的 `## ENRICHED SAMPLES` 区。`license` / `latest_version` 在当前权威快照中恒为 `null`，仅保留字段位与明确的空值语义，待外部 API 补全后填充。

## 2. 两套标签 id 与转换方式

- `meta.tags[i].id` 是 **slug**（`rag` / `mcp` / `finance` / …）。
- `rows[].tags` 存的是 **数字下标**（8 / 13 / 47 / …），指向 `meta.tags`。
- `meta.tagIndex` 是权威映射：`{ slug: 数字下标 }`。转换必须用 `data/tag-index.mjs`：
  - `indexForSlug(meta, slug)` → 数字下标
  - `rowsForSlug(rows, meta, slug)` → 命中该 slug 的行
  - `assertSlugHits(rows, meta, slug)` → 命中行数，0 行时**抛错**（禁止静默空切片）
- 校验：`node data/validate.mjs` 会遍历全部 50 个 slug，确保每个转换后命中 ≥ 1 行。

## 3. 机器可读版本

`meta.columns` 是与本表一致的 JSON 数组（`{ index, field, meaning, nullSemantics }`）。`data/digest.mjs` 读取它并在 `digest.md` 的 `## COLUMN NAMES` 段打印；Agent 若需程序化取列名，读 `meta.columns`，不要复制本 Markdown 表格。

## 4. 评分与覆盖率口径（供解读，不作为字段映射）

- `coverage = (star>0 ? 0.4 : 0) + (weekly>0 ? 0.3 : 0) + (growth 有值 ? 0.2 : 0) + (pushDays 有值 ? 0.1 : 0)`
- `score = 四项百分位加权 + (1 − coverage) × 50`（缺项用中性先验 50 填补，不按 0 惩罚）
- `lowSignal = coverage < 0.5`（**字段 `row[12]` 的定义**）；榜单门禁阈值是 `coverage < 0.4`，两者不同，勿混用
- **榜单质量门禁（issue #19）**：主榜 / 推荐表先剔除 `row[8]=archived` 与 `row[11]=coverage<0.4`，再按 score 全局降序。门禁由 `data/quality-gate.mjs` 的 `passesQualityGate` / `mainBoard` 实现；`digest.md` 的 `## QUALITY GATE SELF-CHECK` 打印 `archived`、`lowSignal`、交集、排除合计、可入榜数，并断言「归档入榜=0、低信号入榜=0」。当前快照：归档 415、coverage<0.4 为 19,524、门禁排除 19,524+415−交集。
- Top60 榜单 = **全局 score 排序**（见 `digest.mjs` 的 `topByScore`），不再按 `r[10]===1 || r[2]>2000` 过滤；`topByScore` 保留为无门禁参照函数，实际发布的主榜是门禁后的 `mainBoard`

## 4b. 农场与重复簇去重口径（issue #20）

- 实现在 `data/dedup.mjs`，digest 输出 `## FARM / DEDUP VIEW` 与 `## VERIFICATION BADGES` 两节。
- **农场**：单账号 `row[17]=owner` 仓库数 > 100（`FARM_OWNER_THRESHOLD`）即降权并单列「农场」分区，不进首选推荐。当前快照 5 个农场账号 / 1,905 仓（`uckkk` 1,296，其中 1,006 仓 score=48.8 且仅 3 仓有下载）。
- **basename 聚类去重**：取 `row[0]` 的仓库名，去掉 `dsh-` 或 `plugin-` 之一的前缀、尾部 `-plugin`、版本后缀与标点后归一化；同归一化名跨 owner 合并为一组（如 `dsh-purge` 28 仓 / `dsh-plugin-guard` 23 仓 / `dsh-guard` 23 仓）。`basenameClusters()` 出撞名视图，`sameOwnerClusters()` 出「同作者+近似名」视图，`dedupView()` 每组只留最高分代表。
- **验证徽章**：基于 `row[3]=weekly>0`（有下载）、`row[2]=stars>0`（有 star）、非农场三条件，输出 `✅ 已验证` / `⚠ 弱信号` / `⚠ 未验证` / `🚫 农场` 四级；`applyVerificationFilter()` 与 `node data/dedup.mjs --filter --downloads --no-farm` 提供一键过滤。主榜每行行尾显示徽章。
- **降权而非改分**：不修改 `row[1]=score`（保持 issue #12 的全局 score 排序契约），降权体现在「农场分区 + 去重视图 + 徽章过滤」三个消费入口。

---

## 5. velocity（增长率 / 连续快照）语义 — #11

`velocity` 描述**同一批仓库在相邻快照之间的可比较变化**；当前位于 `meta.counts.velocity`（不是 `meta.velocity`）。

| 字段 | 当前值 | 含义 |
|---|---|---|
| `prevDate` | `null` | 上一期可比较快照日期；`null` = 没有上一期 |
| `days` | `null` | 两期间隔天数；`null` = 无法计算 |
| `overlap` | `0` | 两期都有有效观测的仓库数；`0` = 没有任何可比较仓库 |
| `note` | `数据积累中：可比较的快照仓库太少` | 官方给出的不可用原因 |

**判据（`scripts/check-snapshot-readiness.mjs`）**

- 可做趋势判断的必要条件：`prevDate != null` 且 `days > 0` 且 `overlap >= 2`（推荐 `>= 3` 期）。
- 不满足时报告**必须**写「不可做趋势判断」；所有 `growth` / 增长率数字只是单快照样本信号，不构成严格趋势结论。

**守恒语义**

- `overlap = 0` 时**不要**用今天的 `npm_packages` 回填历史——那会伪造大量「零变化」配对（`eco-calibrate` 已有回归测试钉死这条污染）。
- `weekly = null`：该仓无周下载观测，不是 0；`prev = 0` 走贝叶斯平滑 `(weekly − prev)/(prev + 20)`，不产生无穷大。
- `growth = null` / 缺失：记为 `insufficient`（评分减半且不进榜单），不是 0 增长。

**校准步骤（velocity 可用后）**

1. `node scripts/check-snapshot-readiness.mjs` 退出码 0。
2. `npx eco-core calibrate`（或 `/eco-calibrate`）：T0 排名能否预测 T0→T1 的真实变化（Spearman 秩相关 + Top-K 命中 vs 基线）。
3. 把窗口日期、双边可测仓库对数、秩相关、Top-K 命中写回 README「趋势与校准状态」表与本段。

**当前结论（2026-11-16）**：单快照，`velocity` 三项全空；`/eco-calibrate` 用 v1 稀疏历史仅 09-30→10-17 一个窗口凑够 6 对且被单仓（−99.9%）主导，记为「暂不能下结论」。需连续每日快照积累后才闭环。

---

## 6. heat（标签热度周序列）语义 — #14

`meta.heat` 是**标签 × 近 26 周**的周下载量序列，元素为 `{tag: <标签id>, total: <26周合计>, cells: [<每周值>...]}`，周日期由 `meta.weeks[]` 给出（当前 2026-05-18 ~ 2026-11-09）。

**覆盖缺口（不得静默缺席）**

- 当前 `meta.heat` 只有 **18/50** 个标签；另有 32 个未入选。
- 重点标签 **47 金融/行情、36 数据库、34 统计/监控、35 导出/归档** 未入选 heat；「不在 heat」表示未进入输出筛选，**不代表领域冷**（34 统计在 `meta.lanes` 中有 weeklySum）。
- 处理规则：要么输出全部 50 个标签，要么显式声明筛选阈值并列出全部未入选标签。本库采用前者，复算产物见 `data/reports/HEAT-AUDIT.md`（由 `data/heat.mjs` 生成）。

**结构性断点与采集起始周**

- `meta.weeks` 前 12 周（2026-05-18 ~ 2026-08-03）各标签合计仅占其 26 周总量的 0.23%–4.99%（例：tag18 网页界面 30/8642 = 0.35%）；第 13 周（2026-08-10）单周突跳（tag18 = 1,688）。
- 声明**采集起始周 = 2026-08-10**（`meta.weeks[12]`），对应「断点后第一周」。**真实起始日期仍需数据提供方确认**（遗留风险）；`data/heat.mjs --start-week YYYY-MM-DD` 可覆盖。
- 断点前的 `0` 视为**无数据**，不是真实 0；不得用它作为「热度回升倍数」的基期（那会把无数据当基线伪造高倍数，如 tag18 相对前 12 周均值 675x）。

**趋势计算判据（复算脚本 `data/heat.mjs`）**

1. 只使用断点后窗口 `meta.weeks[12..]`（当前 14 周）；不足 8 周输出「窗口不足」。
2. 以「近 4 周均值 ÷ 前 4 周均值」作为趋势；前 4 周为 0 时输出「基期为0(无数据)→不算倍数」。
3. 报告模板 `data/reports/_TEMPLATE.md` 强制写「采集起始周」和「趋势判断」两行；agent 不得复述断点前的 0 为真实 0。

---

## 7. 下载量（downloads）语义 — #14

| 口径 | 字段/位置 | 含义与禁用规则 |
|---|---|---|
| npm 周下载 | `rows[3]=weekly`、`meta.downloadTop[].weekly`、`meta.heat.cells[]` | 一周窗口的 npm 下载；`null` = 无观测，**不是 0**；`weekly>0` 的仓仅 7,001/38,549（覆盖低，低信号仓需求可能被低估）。 |
| 上周下载 | 扫描器 `snapshots` 中 `npm_weekly` 前值 | 只在同一仓库相邻两期都有观测时存在；缺失时不伪造增长率。 |
| release 下载 | 扫描器 `release_downloads` / `adoption` | 生命周期累计值，与 npm 周下载**不同量纲**，仅作规模代理，不能与 `weekly` 直接相加或比较趋势。 |
| `meta.lanes[].weeklySum` | 赛道/标签维度的周下载合计 | 可用来给未入选 heat 的标签（如 34 统计）提供规模信号；不是周序列。 |
| `growth` / velocity | `rows[4]` / `meta.counts.velocity` | 见第 5 节 velocity 段；单快照时只作方向参考。 |

**统一禁用规则**：`null`/`—` 一律按「无数据」处理，不填 0；不同量纲不相加；报告必须带数据快照日期与来源，避免结果与快照对不上。

---

## 8. growth 口径、覆盖率与异常值（issue #15）

**字段**：`row[4]=growthRawPct`，本快照为原始环比百分比 `raw = (latest − prev) / prev × 100`，**未做平滑、无 minPrev 下限**。

| 口径 | 位置 | 公式 / 阈值 | 用途 |
|---|---|---|---|
| 原始 growth | `rows[4]` | `(latest−prev)/prev × 100`；`prev<=0` 或缺失 → `null` | 领域扫描的单快照方向信号；**必须带覆盖率注记** |
| 评分 velocity | `src/core/scoring.ts` | `g = (weekly−prev)/(prev + VELOCITY_PRIOR)`，`VELOCITY_PRIOR = 20`；`MIN_PREV_FOR_VELOCITY = 5`，`prev<5` → `insufficient`（半分且出榜） | 综合分的 velocity 分项 |
| 告警增长 | `src/core/alerts.ts` | `growth-pct` 规则默认 `minPrev = 20`，`prev<20` 不触发告警 | 运行时告警触发下限 |

**「README minPrev:20 对不上」的澄清**：README 的 `minPrev:20` 是**告警规则**的触发下限，不是 `rows[4]` 的门槛；平滑公式里的 `+20` 是贝叶斯先验分母；评分体系的 `MIN_PREV_FOR_VELOCITY` 是 **5**。三者名字里都有「prev/20」但是三个不同概念，不能互相替代。

**覆盖率纪律（强制）**：本快照 growth 仅 5,639 / 38,549 有值，覆盖 **14.6%**（缺失 32,910）。任何引用 growth 的报告/榜单必须写「n=5,639，覆盖 14.6%」，由 `data/growth-quality.mjs` 的 `growthCoverageNote()` 生成；中位数等统计量只能解释为「有值样本的中位数」，不可当全量结论。

**异常值清洗**：`|growth| > 100 且 stars < 100` 标记为异常（本快照 145 个），不进增长榜；原始极值 max=2607.4、min 见 digest `## GROWTH QUALITY`。`rankGrowthSafe()` 在排序前剔除异常值，`growthFlag()` 在榜单行内打 `⚠异常(未清洗)`。

**当前结论**：单快照 `velocity` 三项全空，growth 只是单期样本信号。连续快照积累后应按第 5 节做校准，再谈趋势。

---

## 9. 垂直领域 / 安全子类分类法（issue #16）

**设计**：新增 `vertical`（多标签）与 `security.subclass`（二级）两个维度，与既有 50 个 capability 标签**正交**。`rows[]` 仍为 18 列位置数组（issue #17 契约不变）；派生标签在分析时由 `data/taxonomy.mjs` 计算，不写回 `rows[]`。

- **vertical 取值**：`education` 教育/学术、`healthcare` 医疗/健康、`finance` 金融/行情、`gov` 政企/合规、`content` 内容创作、`ecommerce` 电商/零售、`general` 通用/未分类。
  - `general` 是**兜底桶**：无关键词垂直信号即落入，不表示"确认属于通用行业"。
  - 空值语义：一行可有 0 个（→ `general`）、1 个或多个 vertical；多标签时各 vertical 的统计仓数**不可相加**。
  - 赋值来源：`data/rules.mjs` 的关键词规则 + 排除词表，全部标注「未校验/假阳性风险」（issue #18），不是人工标注真值。
- **security subclass**：仅当 `rows[9]` 含 capability `security`（slug 索引 39，可用 `meta.tagIndex` 转换）时才参与二级划分，取值为 `audit` 审计 / `masking` 脱敏 / `access-control` 权限 / `supply-chain` 供应链 / `compliance-retention` 合规留存。
  - 空值语义：安全标签仓若未命中任何子类关键词 → `unsegmented`（未细分），不等于"没有子类需求"。非安全标签仓的 subclass 恒为空。
- **两个 rollup（可复算）**：
  - `capabilityVerticalRollup(rows, meta, {granularity:'fam'|'tag'})` → capability × vertical 交叉表（默认 14 个 capability family，`tag` 粒度覆盖全部 50 标签）。
  - `verticalRollup(rows, meta)` → 每个 vertical 的仓数 / ★med / weekly / +growth / new≤30d 与 top capability。
  - digest 在 `## TAXONOMY SCHEMA`、`## CAPABILITY × VERTICAL ROLLUP`、`## VERTICAL ROLLUP`、`## SECURITY SUBCLASS ROLLUP` 四节打印，均由上述函数生成。

---

## 10. 关键词→领域辅助打标与置信度（issue #18）

**实现**：`data/rules.mjs`。关键词只对 `row[0]` 的**仓库 basename**匹配（不匹配 owner，消除 `songoao25` 之类的 owner 假阳性）；短词允许子串以覆盖 `eduwork`，但受排除词表硬 veto。

- **排除词表**（`EXCLUDE_TERMS`）：`wallpaper`（挡 `paper`）、`classic`（挡 `class`）、`schedule`（挡 `edu`，因 `schedule` 含 `edu` 子串）、`simplify`/`simulator`/`similar`（挡 `sim`）、`doctor`/`triage` + `preset`/`provider`/`memory` 上下文（医疗工具隐喻）、`deck`（技能集）、`bottom-info-bar`（信息栏，挡 `song`）。
- **置信度**：`KEYWORD_RULES` 每条给出 0.35–0.95 的规则先验，随命中一起输出；它是规则强度，不是判定真值。
- **语义二次校验**：`semanticVerify(row, meta, classification)` 基于 `row[14]=description`（来自 #17）+ `row[9]` 能力标签名做 capability 一致性确认；无 description 的 38,375 仓返回 `unavailable`。**重要限制**：本快照的 description 是「能力标签名 + 主赛道 + score/coverage」派生的摘要，**不是原始 README**；因此「capability 一致性确认」不等于真实语义确认，所有命中仍标注「未校验/假阳性风险」。
- **禁止直接当领域总量**：digest 的 `## DOMAIN KEYWORD HITS` 只给命中数 / 排除数 / 未校验数 / 一致性确认数，并显式声明不可作领域总量。
- **回归基线**：`REGRESSION_CASES` 钉死 5 个已知案例（wallpaper / schedule / classic / simplify / 工具隐喻 doctor），要求全部排除或降级；`## KEYWORD REGRESSION` 打印 PASS/FAIL。

---

## 11. 留存代理指标与下载语义（issue #22）

**下载语义（覆盖并强化第 7 节）**：`row[3]=weekly` 与 `meta.downloadTop[].weekly` 是**装机代理，不是活跃用户数**。周下载只说明「装了多少次」，不能推断「多少人在用」，也不能跨量纲与 release 累计下载相加；`null` 是无观测，不是 0。

**待补快照字段**（`data/retention.mjs` 的 `RETENTION_FIELDS`，当前权威快照全部缺失 → 真实留存**不可计算**）：

| 字段 | 含义 | 用途 |
|---|---|---|
| `installs_new` | 本期首次安装数 | 新装机代理 |
| `installs_returning` | 本期复装 / 回访安装数 | 留存代理 |
| `weekly_prev` | 上一连续快照周下载 | 连续序列代理 |

**代理公式（字段到位后启用）**：

- `returningShare = installs_returning / (installs_new + installs_returning)`（复装占比）；
- `reinstallRatio = installs_returning / weekly_prev`（回访比，`weekly_prev<=0` → null）；
- `continuity = min(1, weekly / weekly_prev)`（连续性代理，仅为周下载比值封顶，不等同留存率）。

三者均为代理指标，不能当真实 7 日留存 / 卸载率；需要连续每日快照才能真正闭环。

**存量留存风险标注**：`weekly ≥ 1000 且 growth < 0` 标为 `⚠ 存量留存风险`，**不列入首选推荐**。当前 `meta.downloadTop` 中 11/20 为负增长，典型 `dsh-pet` −33.4% / `dsh-skins` −25.7% / `dsh-deep-whale` −23.2%。digest 在 `## RETENTION PROXY & RISK` 与下载榜行内标注。

---

## 12. SQLite 扫描器 schema v4 口径（2026-12 起）

> 本节对应 `src/core/db.ts` 的 migration v4（P1/P2 增量与包级快照改造）。前 1–11 节描述的是 `data/eco-data.json` 快照产物；本节描述 `eco.db` 的**实时扫描库**，两者不是同一份数据，字段不可混用。

**新增/变更表**

| 表 | 主键 | 口径 |
|---|---|---|
| `latest_snapshots` | `repo_id` | 每个仓库当前最新状态（stars / npm_weekly / release_downloads / segment）。扫描结束批量物化；`latest` / `top` / `overview` / `coverage` 读取最新合格日时优先用它，保证「只写变化仓」后榜单仍完整。 |
| `snapshot_npm` | `(scan_date, repo_id, npm_name)` | 包级窗口快照。`weekly` = `range_start..range_end` 的 7 天下载，`prev` = 紧邻的前 7 天；`mapping_source` ∈ manual/awesome/registry/heuristic，`mapping_version` 为生成该映射的扫描时间戳。跨期比较必须按 `npm_name` 对齐，禁止用「仓库下所有包求和」做包级增长。 |
| `mapping_unmatched` | `repo_id` | 本轮未匹配到 npm 包的仓库（替代旧 `meta.mapping-unmatched-list` 的 1.3 MB JSON 单行）。 |
| `mapping_ambiguous` | `(repo_id, candidate)` | heuristic 出现同分候选时记录全部候选；这些仓库**不写入映射**，避免任意选择。 |
| `snapshot_monthly` | `(month, segment)` | 裁剪旧日期前生成的月度聚合（仓库数、stars、周下载合计），供长期趋势读取。 |
| `scan_stages` | `(scan_id, stage)` | 每阶段 `started_at / duration_ms / requests / items / errors / rate_limit_remaining`。 |
| `scan_errors` | `id` | 聚合错误：`host / status / kind / occurrences`，可按来源 `GROUP BY`。 |
| `scan_lock` | `id=1` | 跨进程单实例扫描锁（owner + pid + 心跳），30 分钟无心跳可被接管。 |

**快照事件语义（v4 变更）**

- `snapshots` 自 v4 起是**变更事件表**：只有当 `stars / npm_weekly / release_downloads / segment / segment_confidence` 至少一项变化时才写当天行；不再每轮重写 44.8k 行。
- 读取任意历史日期 `D` 时使用 as-of 语义：取每个仓库 `scan_date <= D` 的最新一行。最新合格日直接读 `latest_snapshots`，两者在完整扫描后等价。
- 因此 `snapshots` 单日行数**不再等于当日仓库总数**；`latest_snapshots` 行数才是当前语料规模。不要用某日 `snapshots` 行数判断扫描覆盖。
- `qualifies` 门禁不变：`latest` 只接受 `scans.status='ok'`，或 checkpoint 含 `snapshot` + `npm` 且 `repo_count >= 上一合格日 90%`；否则回退上一合格日。

**评分与校准口径（P1-3）**

- `velocity` 优先使用 `snapshot_npm` 的**同一 npm 包**窗口值：`weekly(T1) vs weekly(T0)`，仅当 T0/T1 的 `npm_name` 相同才视为 `packageStable=true`；包不稳定时标记但可回退到 `prev` 窗口，不得静默当成零变化。
- `top` 榜剔除 `archived` 仓库；`release_downloads` 在 adoption 分项按 99 分位 winsorize（仅影响评分，展示值保持真实值）。
- 校准默认 fail-closed：`n_eff < 30` 或窗口数 `< 2` 或覆盖 `< 20%` 时输出 `not_identifiable`，不输出负 ρ、不伪造相关；只有可识别时才输出 Spearman、Top-K 命中与 bootstrap 95% CI。
- `weekly = null` / `range_prev = null` 始终表示**未观测**，不是 0；`prev=0` 仍走 `(weekly-prev)/(prev+20)` 平滑。release 累计下载与 npm 周下载不同量纲，不得相加。

**维护与裁剪**

- `eco-core maintenance --keep-days N --vacuum`：保留最近 N 个快照日期，先写 `snapshot_monthly`，再删除更早的 `snapshots` / `snapshot_segments`，最后 `wal_checkpoint(TRUNCATE)` + `VACUUM` + `PRAGMA optimize`。
- `mapping --unmatched` 直接读 `mapping_unmatched` / `repo_npm_map`，不再解析 meta JSON。
- npm search 页写 `etag_cache`（key 前缀 `npm-search:`，TTL 24h）；`etag_cache.fetched_at` 是唯一 TTL 依据。
